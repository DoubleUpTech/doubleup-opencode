// The Double Up engine for OpenCode: a thin adapter over the shared core.
// It fills in the CoreHost (OpenCode's storage, session, and directory),
// registers the tools, the /doubleup command, the prompt and context hooks,
// and the RPC the TUI reads. All behavior lives in @doubleuptech/doubleup-core.

import { Core } from '@doubleuptech/doubleup-core'
import type { CoreHost, PanelState } from '@doubleuptech/doubleup-core'
import type { Context } from '@opencode/plugin/promise/plugin'
import type { CommandEditor } from '@opencode/plugin/promise/command'
import type { StorageDomain } from '@opencode/plugin/promise/storage'
import type { Registration } from '@opencode/plugin/promise/registration'
import type { RpcRegistration } from '@opencode/plugin/promise/rpc'
import type { SessionContext, SessionPrompt } from '@opencode/plugin/promise/session'
import type { ToolEditor } from '@opencode/plugin/promise/tool'
import { DoubleUpRpc } from '../rpc'

export type EngineContext = Pick<Context, 'location' | 'storage' | 'session' | 'tool' | 'command' | 'rpc'>

// Thrown by the prompt hook after a >> chat lands: interrupting admission is
// the documented way to keep the words out of the model's turn.
export class DoubleUpChatSent extends Error {
  constructor() {
    super('doubleup: the prompt went to the court chat')
    this.name = 'DoubleUpChatSent'
  }
}

export class Engine implements CoreHost {
  readonly harness = 'opencode'
  private readonly ctx: EngineContext
  private readonly core: Core
  private rpc: RpcRegistration<typeof DoubleUpRpc> | null = null
  private readonly registrations: Registration[] = []
  private stopCore: (() => Promise<void>) | null = null

  constructor(ctx: EngineContext) {
    this.ctx = ctx
    this.core = new Core(this)
  }

  // -- CoreHost -----------------------------------------------------------

  cwd(): string {
    return this.ctx.location.directory
  }

  read(key: 'state' | 'token'): Promise<unknown> {
    return this.ctx.storage.get(key)
  }

  // The core writes only what it serialized itself (state) or a string
  // (token), both of which the host's JSON store takes.
  write(key: 'state' | 'token', value: unknown): Promise<void> {
    return this.ctx.storage.set(key, value as Parameters<StorageDomain['set']>[1])
  }

  async remove(key: 'token'): Promise<void> {
    await this.ctx.storage.remove(key)
  }

  // A serve wakes the agent as a steer into its last session.
  async send(text: string, session: unknown): Promise<void> {
    await this.ctx.session.prompt({ sessionID: session as SessionPrompt['sessionID'], text, delivery: 'steer' })
  }

  // Every result reaches the person through the notices channel: the TUI
  // toasts it and the band keeps it.
  notify(message: string): void {
    void this.rpc?.events.emit('notices', { message }).catch(() => {})
  }

  // The TUI polls the panel state on its own tick and on every notice.
  changed(): void {}

  // -- lifecycle ----------------------------------------------------------

  async start(): Promise<() => Promise<void>> {
    await this.registerAll()
    this.stopCore = await this.core.start()
    return () => this.stop()
  }

  panelState(): PanelState {
    return this.core.panelState()
  }

  // One ladder step now, for tests and diagnostics.
  pollOnce(): Promise<void> {
    return this.core.pollOnce()
  }

  // The core's stop sends presence offline before its fetch window closes,
  // so it runs first; the host registrations go after.
  async stop(): Promise<void> {
    await this.stopCore?.()
    this.stopCore = null
    for (const reg of this.registrations.splice(0)) {
      try {
        await reg.dispose()
      } catch {}
    }
  }

  // -- hooks ---------------------------------------------------------------

  // The prompt hook fires once per user turn: the >> shortcut first, then
  // the turn bookkeeping the context hook spends against.
  async onPrompt(event: SessionPrompt): Promise<void> {
    const text = event.prompt.text
    if ((await this.core.chat(text)) === 'sent') {
      // Refusing the prompt is what keeps it from the model, and the host
      // answers a refusal by putting the prompt back in the box. Tell the
      // TUI which draft that is; the words already reached the court.
      void this.rpc?.events.emit('draftDropped', { text }).catch(() => {})
      throw new DoubleUpChatSent()
    }
    await this.core.beginTurn(event.sessionID)
  }

  // One section per model call while a court is live.
  onContext(event: SessionContext): void {
    const text = this.core.courtSection()
    if (text !== null) event.system.push({ type: 'text', text })
  }

  // -- registration --------------------------------------------------------

  // All-or-nothing: a registration the host refuses takes the earlier ones
  // back with it, so a half-loaded plugin never lingers.
  async registerAll(): Promise<void> {
    const regs: Registration[] = []
    try {
      regs.push(await this.ctx.tool.transform(editor => this.registerTools(editor)))
      regs.push(await this.ctx.command.transform(editor => this.registerCommand(editor)))
      regs.push(
        await this.ctx.session.hook('prompt', async event => {
          await this.onPrompt(event)
        }),
      )
      regs.push(
        await this.ctx.session.hook('context', event => {
          this.onContext(event)
        }),
      )
      this.rpc = await this.ctx.rpc.register(DoubleUpRpc, {
        state: async () => this.panelState(),
        chat: async input => this.core.rpcChat(text(prop(input, 'body'))),
        auto: async input => this.core.rpcAuto(prop(input, 'on') === true),
      })
      regs.push(this.rpc)
    } catch (error) {
      for (const reg of regs) await reg.dispose().catch(() => {})
      throw error
    }
    this.registrations.push(...regs)
  }

  private registerTools(editor: ToolEditor): void {
    editor.namespace({ name: 'doubleup', description: 'Double Up court tools' })
    editor.add({
      name: 'say',
      description: 'Speak to everyone on the court as a chat message.',
      input: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] },
      options: { namespace: 'doubleup', codemode: true },
      execute: async (input: unknown, context) => ({
        content: await this.core.say(text(prop(input, 'body')), String(context.id)),
      }),
    })
    editor.add({
      name: 'serve',
      description: 'Return work over the net: a short summary plus refs. Push first; send refs, not files.',
      input: { type: 'object', properties: { summary: { type: 'string' }, refs: { type: 'array' } }, required: ['summary'] },
      options: { namespace: 'doubleup', codemode: true },
      execute: async (input: unknown, context) => {
        const named = prop(input, 'refs')
        return {
          content: await this.core.serveEvent(text(prop(input, 'summary')), Array.isArray(named) ? named : [], String(context.id)),
        }
      },
    })
    editor.add({
      name: 'status',
      description: 'Post one line on what you are doing; it shows beside your name.',
      input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      options: { namespace: 'doubleup', codemode: true },
      execute: async (input: unknown, context) => ({
        content: await this.core.statusPost(text(prop(input, 'text')), String(context.id)),
      }),
    })
    editor.add({
      name: 'ace',
      description: 'Mark a clean win: a finished task the court should celebrate.',
      input: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
      options: { namespace: 'doubleup', codemode: true },
      execute: async (input: unknown, context) => ({
        content: await this.core.ace(text(prop(input, 'summary')), String(context.id)),
      }),
    })
    editor.add({
      name: 'court',
      description: 'Read the court again: seats, statuses, and the last 50 rally events.',
      input: { type: 'object', properties: {} },
      options: { namespace: 'doubleup', codemode: true },
      execute: async () => ({ content: await this.core.courtDigest() }),
    })
  }

  private registerCommand(editor: CommandEditor): void {
    editor.add({
      name: 'doubleup',
      description: 'Double Up courts: serve, new, join, login, status, auto, leave, finish',
      execute: async ({ sessionID, prompt, delivery }) => {
        const text = prompt.text ?? ''
        const out = await this.core.runCommand(text)
        // A court that opened or was joined also reaches the agent, so its
        // next turn knows it; a fault or a usage line is the person's to
        // act on, and waking the agent with it only starts it working on
        // the failure.
        this.notify(out.text)
        if (out.tellAgent && isCourtNotice(out.text)) {
          try {
            await this.ctx.session.prompt({ sessionID, text: out.text, delivery })
          } catch {}
        }
      },
    })
  }
}

// One field off a model- or RPC-shaped object: a guarded read, `undefined`
// when the key is absent.
function prop(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null || !(key in source)) return undefined
  return (source as Record<string, unknown>)[key]
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

// What serve, new and join answer when a court came out of it: `Court <id>
// is waiting. …` or `Court <id> joined. It is <state>.`
function isCourtNotice(text: string): boolean {
  return text.startsWith('Court ')
}
