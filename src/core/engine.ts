// The Double Up engine for OpenCode: one class owning the court state, the
// poll loop, the tools, the /doubleup command, the prompt and context hooks,
// auto-return, presence, and the RPC the TUI reads. src/index.ts is wiring.

import type { Context } from '@opencode/plugin/promise/plugin'
import type { CommandEditor } from '@opencode/plugin/promise/command'
import type { Registration } from '@opencode/plugin/promise/registration'
import type { RpcRegistration } from '@opencode/plugin/promise/rpc'
import type { SessionContext as ContextEvent, SessionPrompt as PromptEvent } from '@opencode/plugin/promise/session'
import type { ToolEditor } from '@opencode/plugin/promise/tool'
import { DoubleUpRpc } from '../rpc'
import type { PanelState } from '../rpc'
import {
  applyFeed,
  authorizeRequest,
  baseUrl,
  bodyOf as bodyBy,
  feedRequest,
  meRequest,
  parseAuthorizeResponse,
  parseFeedResponse,
  parseMeResponse,
  parseTokenResponse,
  tokenRequest,
} from './api'
import type { Authorization, Feed, FeedResult, HttpRequest } from './api'
import {
  autoReturnRequest,
  chatRequest,
  courtDigestRequest,
  courtFromMatch,
  eventRequest,
  finishRequest,
  joinRequest,
  newClientId,
  parseCourtResult,
  parseJoinArg,
  parseServeTarget,
  presenceRequest,
  renameRequest,
  revokeRequest,
  serveRequest,
  statusRequest,
} from './court'
import type { ServeTarget } from './court'
import { buildCourtDigest, buildCourtSection } from './compose'
import { ACTIVE_MS, nextInterval } from './ladder'
import { gitFacts, hostnameBestEffort } from './git'
import type { DoubleUpState, FeedEvent, SeatJson } from './state'

export type EngineContext = Pick<Context, 'location' | 'storage' | 'session' | 'tool' | 'command' | 'rpc'>

// Thrown by the prompt hook after a >> chat lands: interrupting admission is
// the documented way to keep the words out of the model's turn.
export class DoubleUpChatSent extends Error {
  constructor() {
    super('doubleup: the prompt went to the court chat')
    this.name = 'DoubleUpChatSent'
  }
}

const DEFAULT_STATE: DoubleUpState = {
  wokenEventIds: [],
  lastSeq: 0,
  seenEventIds: [],
  turnCount: 0,
  lastBranch: null,
  injectedEventIds: [],
  inbox: [],
  seats: null,
  matchState: null,
  volleyCount: 0,
  rallyCap: 0,
}

const REQUEST_TIMEOUT_MS = 10_000
const TOKEN_DEADLINE_MS = 15 * 60 * 1000

interface SendResult {
  status: number
  body: unknown
}

export class Engine {
  private readonly ctx: EngineContext
  private state: DoubleUpState = { ...DEFAULT_STATE }
  private interval = ACTIVE_MS
  private turnInjectedIds: string[] = []
  private turnBranchChanged = false
  private lastSessionID: PromptEvent['sessionID'] | null = null
  private lastNotice: string | null = null
  private stopped = false
  private pollTimer: Timer | undefined
  private loopWake: (() => void) | null = null
  private readonly abort = new AbortController()
  private readonly registrations: Registration[] = []
  private rpc: RpcRegistration<typeof DoubleUpRpc> | null = null

  constructor(ctx: EngineContext) {
    this.ctx = ctx
  }

  // -- lifecycle ----------------------------------------------------------

  async start(): Promise<() => Promise<void>> {
    await this.restore()
    await this.registerAll()
    this.startLoop()
    return () => this.stop()
  }

  // The poll loop's current pace, for tests and diagnostics.
  get pollIntervalMs(): number {
    return this.interval
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    clearTimeout(this.pollTimer)
    this.loopWake?.()
    // Presence offline rides the still-open fetch window; the abort that
    // kills in-flight requests comes after.
    await this.presence(false)
    this.abort.abort()
    for (const reg of this.registrations.splice(0)) {
      try {
        await reg.dispose()
      } catch {}
    }
  }

  // -- storage -----------------------------------------------------------

  // Every mutation persists: state (minus the token) under `state`, the
  // token alone under `token`, mirroring the mod's store split.
  private update(fn: (s: DoubleUpState) => DoubleUpState): void {
    this.state = fn(this.state)
    void this.persist()
  }

  private async persist(): Promise<void> {
    const { token, ...rest } = this.state
    try {
      // The state crosses into the JSON store as a real JSON value; the
      // round-trip also drops undefined fields the revive tolerates.
      await Promise.all([
        this.ctx.storage.set('state', JSON.parse(JSON.stringify(rest))),
        token === undefined ? this.ctx.storage.remove('token') : this.ctx.storage.set('token', token),
      ])
    } catch {}
  }

  // After a restart with a stored token: put the state back, then retake
  // the most recent waiting-or-live court. Best effort throughout.
  private async restore(): Promise<void> {
    try {
      const savedState = await this.ctx.storage.get('state')
      // A blob from before uuid ids carries no lastSeq and is declined
      // whole: the token below still restores, and /me retakes the court.
      if (typeof savedState === 'object' && savedState !== null && 'lastSeq' in savedState) {
        this.state = { ...DEFAULT_STATE, ...reviveState(savedState) }
      }
      const savedToken = await this.ctx.storage.get('token')
      if (typeof savedToken === 'string') {
        this.state = { ...this.state, token: savedToken }
        await this.restoreCourt()
      }
    } catch {}
  }

  private async restoreCourt(): Promise<void> {
    const s = this.state
    if (s.token === undefined || s.matchId !== undefined) return
    const base = baseUrl()
    try {
      const meRes = await this.send(meRequest(base, s.token))
      const me = parseMeResponse(meRes.status, meRes.body)
      if (me.kind !== 'me') return
      const live = me.matches.filter(m => m.state === 'waiting' || m.state === 'live')
      const latest = live[live.length - 1]
      if (!latest) return
      const res = await this.send(courtDigestRequest(base, s.token, latest.id))
      const out = parseCourtResult(res.status, res.body)
      if (out.kind !== 'match') return
      if (this.state.matchId === undefined) this.update(st => ({ ...st, ...courtFromMatch(out.match) }))
    } catch {}
  }

  // -- http ---------------------------------------------------------------

  private async send(req: HttpRequest): Promise<SendResult> {
    const signal = AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), this.abort.signal])
    const res = await fetch(req.url, { ...req.init, signal })
    // Empty bodies (304s, bare 500s) reject json(); they are still a status.
    return { status: res.status, body: await bodyBy(res).catch(() => null) }
  }

  // -- poll loop ----------------------------------------------------------

  private startLoop(): void {
    void (async () => {
      while (!this.stopped) {
        await this.sleep(this.interval)
        if (this.stopped) return
        await this.pollOnce()
      }
    })()
  }

  private sleep(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    this.loopWake = resolve
    this.pollTimer = setTimeout(resolve, ms)
    return promise
  }

  private wait(ms: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, ms)
    return promise
  }

  // One ladder step: pull the feed, fold it in, and hand serves over.
  // A dropped request or a bad body must never kill the loop.
  async pollOnce(): Promise<void> {
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) {
      this.interval = nextInterval(this.interval, false)
      return
    }
    try {
      const res = await this.send(feedRequest(baseUrl(), s.token, s.matchId, s.lastSeq))
      const out: FeedResult = parseFeedResponse(res.status, res.body)
      if (out.kind === 'unauthorized') {
        this.update(st => ({ ...st, token: undefined }))
        this.notify('Signed out of Double Up. Run /doubleup login.')
        return
      }
      if (out.kind === 'gone') {
        this.update(st => ({ ...st, matchId: undefined, seats: null, matchState: null }))
        return
      }
      if (out.kind === 'feed') {
        this.update(st => applyFeed(st, out.feed))
        const hadWork = out.feed.events.length > 0
        if (hadWork) await this.reactToServe(out.feed)
        this.interval = nextInterval(this.interval, hadWork)
        return
      }
      this.interval = nextInterval(this.interval, false)
    } catch {
      // Hold the pace and try again on the next tick.
    }
  }

  // A serve crossed the net: hand the ball to the agent — one prompt per
  // serve id, only when the server says wake (auto-return on, match live,
  // under the cap) — and ring the bell otherwise.
  private async reactToServe(feed: Feed): Promise<void> {
    const agentSeat =
      (feed.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent') ??
      (this.state.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent')
    for (const ev of feed.events) {
      if (!(ev.kind === 'serve' && ev.side === 'them')) continue
      const already = this.state.wokenEventIds.includes(ev.id)
      if (!already) {
        this.update(st => ({ ...st, wokenEventIds: [...st.wokenEventIds, ev.id].slice(-100) }))
      }
      if (already) continue
      if (feed.wake && agentSeat !== undefined && this.lastSessionID !== null) {
        try {
          await this.ctx.session.prompt({
            sessionID: this.lastSessionID,
            text: `Ball from ${ev.name}: ${ev.body} Return it.`,
            delivery: 'steer',
          })
        } catch {
          this.notify(`Double Up serve from ${ev.name}: ${ev.body}`)
        }
      } else {
        this.notify(`Double Up serve from ${ev.name}: ${ev.body}`)
      }
    }
  }

  // -- hooks ---------------------------------------------------------------

  // The prompt hook fires once per user turn: the >> shortcut first, then
  // the turn bookkeeping the context hook spends against.
  async onPrompt(event: PromptEvent): Promise<void> {
    const text = event.prompt.text
    if (typeof text === 'string' && text.startsWith('>>')) {
      const body = text.slice(2).trim()
      const s = this.state
      if (body && s.token !== undefined && s.matchId !== undefined) {
        const req = chatRequest(baseUrl(), s.token, s.matchId, body, newClientId('say'))
        let sent = false
        try {
          const res = await this.send(req)
          if (res.status === 201) {
            sent = true
            this.notify('Sent to the court.')
          } else {
            this.notify('Fault: the court did not take that. Try again.')
          }
        } catch {
          // The person's words are never lost: let the prompt through.
        }
        if (sent) {
          // Refusing the prompt is what keeps it from the model, and the host
          // answers a refusal by putting the prompt back in the box. Tell
          // the TUI which draft that is; the words already reached the court.
          const rpc = this.rpc
          if (rpc !== null) void rpc.events.emit('draftDropped', { text }).catch(() => {})
          throw new DoubleUpChatSent()
        }
        return
      }
    }
    await this.turnStart(event.sessionID)
  }

  private async turnStart(sessionID: PromptEvent['sessionID']): Promise<void> {
    this.lastSessionID = sessionID
    // A working session leans in: the person is at the net.
    this.interval = ACTIVE_MS
    // Sweep the last turn's injections into spent memory, per turn.
    const swept = [...new Set([...this.state.injectedEventIds, ...this.turnInjectedIds])].slice(-500)
    this.turnInjectedIds = []
    let branch: string | null = null
    try {
      branch = (await gitFacts(this.ctx.location.directory)).branch
    } catch {}
    this.turnBranchChanged =
      branch !== null && this.state.lastBranch !== null && branch !== this.state.lastBranch
    this.update(s => ({
      ...s,
      turnCount: s.turnCount + 1,
      lastBranch: branch ?? s.lastBranch,
      injectedEventIds: swept,
    }))
  }

  // One section per model call while a court is live. Fresh bodies ride
  // every call of the turn; the next turn's prompt hook sweeps them into
  // spent ids, after which only the reminder line shows.
  onContext(event: ContextEvent): void {
    if (this.state.matchId === undefined) return
    const section = buildCourtSection(this.state, {
      statusReminder: this.state.turnCount % 5 === 0,
      branchChanged: this.turnBranchChanged,
    })
    if (section === null) return
    for (const id of section.injectedIds) {
      if (!this.turnInjectedIds.includes(id)) this.turnInjectedIds.push(id)
    }
    event.system.push({ type: 'text', text: section.text })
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
        chat: async input => this.rpcChat(text(prop(input, 'body'))),
        auto: async input => this.rpcAuto(prop(input, 'on') === true),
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
        content: await this.say(text(prop(input, 'body')), String(context.id)),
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
          content: await this.serveEvent(text(prop(input, 'summary')), Array.isArray(named) ? named : [], String(context.id)),
        }
      },
    })
    editor.add({
      name: 'status',
      description: 'Post one line on what you are doing; it shows beside your name.',
      input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      options: { namespace: 'doubleup', codemode: true },
      execute: async (input: unknown, context) => ({
        content: await this.statusPost(text(prop(input, 'text')), String(context.id)),
      }),
    })
    editor.add({
      name: 'ace',
      description: 'Mark a clean win: a finished task the court should celebrate.',
      input: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] },
      options: { namespace: 'doubleup', codemode: true },
      execute: async (input: unknown, context) => ({
        content: await this.ace(text(prop(input, 'summary')), String(context.id)),
      }),
    })
    editor.add({
      name: 'court',
      description: 'Read the court again: seats, statuses, and the last 50 rally events.',
      input: { type: 'object', properties: {} },
      options: { namespace: 'doubleup', codemode: true },
      execute: async () => ({ content: await this.courtDigest() }),
    })
  }

  private registerCommand(editor: CommandEditor): void {
    editor.add({
      name: 'doubleup',
      description: 'Double Up courts: serve, new, join, login, status, auto, leave, finish',
      execute: async ({ sessionID, prompt, delivery }) => {
        const out = await this.runCommand(prompt.text ?? '')
        // Every result reaches the person through the notices channel
        // (the TUI toasts it and the band keeps it). A court that opened
        // or was joined also reaches the agent, so its next turn knows it;
        // a fault or a usage line is the person's to act on, and waking
        // the agent with it only starts it working on the failure.
        this.notify(out.text)
        if (out.tellAgent && isCourtNotice(out.text)) {
          try {
            await this.ctx.session.prompt({ sessionID, text: out.text, delivery })
          } catch {}
        }
      },
    })
  }

  // -- /doubleup command ---------------------------------------------------

  async runCommand(args: string): Promise<{ text: string; tellAgent: boolean }> {
    const arg = args.trim()
    if (arg === '' || arg === 'login') return { text: await this.login(), tellAgent: false }
    if (arg === 'logout') return { text: await this.logout(), tellAgent: false }
    if (arg.startsWith('name')) return { text: await this.rename(arg.slice('name'.length).trim()), tellAgent: false }
    if (arg === 'status') return { text: this.statusInfo(), tellAgent: false }
    if (arg.startsWith('serve')) return { text: await this.serveCourt(arg.slice('serve'.length).trim()), tellAgent: true }
    if (arg === 'new' || arg.startsWith('new ')) return { text: await this.newCourt(arg.slice('new'.length).trim()), tellAgent: true }
    if (arg.startsWith('join')) return { text: await this.joinCourt(arg.slice('join'.length).trim()), tellAgent: true }
    if (arg === 'auto on' || arg === 'auto off') return { text: await this.setAuto(arg === 'auto on'), tellAgent: false }
    if (arg === 'leave') return { text: await this.leave(), tellAgent: false }
    if (arg === 'finish') return { text: await this.finish(), tellAgent: false }
    return {
      text: 'Try: /doubleup login, serve, new, join, name, auto on|off, leave, finish, logout, status.',
      tellAgent: false,
    }
  }

  private async login(): Promise<string> {
    const base = baseUrl()
    try {
      const res = await this.send(authorizeRequest(base))
      const az = parseAuthorizeResponse(res.status, res.body, base)
      void this.pollForToken(base, az)
      return `Approve this device on the web:\n  ${az.verification_url}\nCode: ${az.user_code}`
    } catch {
      return 'Fault: could not reach the court service. Try again.'
    }
  }

  // Poll for the token in the background; the human approves on the web.
  // Bounded by wall clock, not iterations.
  private async pollForToken(base: string, az: Authorization): Promise<void> {
    const deadline = Date.now() + TOKEN_DEADLINE_MS
    let deviceName = 'opencode'
    try {
      const host = await hostnameBestEffort()
      if (host !== null) deviceName = `opencode on ${host}`
    } catch {}
    while (!this.stopped && Date.now() < deadline) {
      try {
        const res = await this.send(tokenRequest(base, az.device_code, deviceName))
        const out = parseTokenResponse(res.status, res.body)
        if (out.kind === 'token') {
          this.update(s => ({ ...s, token: out.token }))
          this.notify('Ace. Double Up is in.')
          return
        }
        if (out.kind === 'expired') break
      } catch {
        // A blip retries on the next tick.
      }
      await this.wait(az.interval * 1000)
    }
    this.notify('That code ran out. Run /doubleup login again.')
  }

  private async logout(): Promise<string> {
    const s = this.state
    if (s.token !== undefined) {
      try {
        await this.send(revokeRequest(baseUrl(), s.token))
      } catch {}
    }
    this.update(st => ({ ...st, token: undefined }))
    return 'Logged out. The device is off the court for good.'
  }

  private async rename(name: string): Promise<string> {
    const s = this.state
    if (s.token === undefined) return 'Not logged in. Run /doubleup login.'
    if (!name || name.length > 100) return 'Try: /doubleup name <up to 100 characters>.'
    try {
      const res = await this.send(renameRequest(baseUrl(), s.token, name))
      return res.status === 200 ? `This device is now "${name}".` : 'Fault: the rename did not land. Try again.'
    } catch {
      return 'Fault: the rename did not land. Try again.'
    }
  }

  private statusInfo(): string {
    const s = this.state
    if (s.token === undefined) return 'Not logged in. Run /doubleup login.'
    if (s.matchId === undefined) return 'Signed in. No court joined yet.'
    const where = s.matchState !== null ? `Court ${s.matchId} is ${s.matchState}.` : `Court ${s.matchId} is fresh.`
    return `Signed in. ${where} Rally ${s.volleyCount}/${s.rallyCap}`
  }

  // Serve opens a court: the argument is a title, or an email to invite.
  private async serveCourt(arg: string): Promise<string> {
    const target = parseServeTarget(arg)
    const title = arg.trim() && target.kind === 'link' ? arg.trim() : 'New court'
    return this.openCourt(title, target)
  }

  // /doubleup new: a fresh court with a link invite, titled by the argument.
  // The court it replaces is released only once the new one exists, so a
  // create that fails leaves the device on the old one, still online.
  private async newCourt(arg: string): Promise<string> {
    const before = this.state
    const out = await this.openCourt(arg.trim() || 'New court', { kind: 'link' })
    if (this.state.matchId !== before.matchId) await this.presence(false, before)
    return out
  }

  // Create the match and keep the seats in state. The repo rides along,
  // read best-effort.
  private async openCourt(title: string, target: ServeTarget): Promise<string> {
    const s = this.state
    if (s.token === undefined) return 'Not logged in. Run /doubleup login.'
    let remote: string | null = null
    try {
      remote = (await gitFacts(this.ctx.location.directory)).remote
    } catch {}
    try {
      const res = await this.send(serveRequest(baseUrl(), s.token, title, remote, target, 'opencode'))
      const out = parseCourtResult(res.status, res.body)
      if (out.kind === 'refused') return out.fault ?? 'Fault: the court could not be created. Check the invite and try again.'
      if (out.kind === 'not_found') return 'Fault: we could not reach the court service. Try again.'
      this.update(st => ({ ...st, ...courtFromMatch(out.match) }))
      void this.presence(true)
      const invite = out.inviteToken
        ? `Invite link: ${baseUrl()}/courts/${out.match.id}?invite=${out.inviteToken}`
        : target.kind === 'email'
          ? `Invite sent to ${target.email}.`
          : 'Invite created.'
      return `Court ${out.match.id} is waiting. ${invite}`
    } catch {
      return 'Fault: we could not reach the court service. Try again.'
    }
  }

  // Join takes a court id or a full invite link; the local repo rides
  // along so both sides of the court know both repos.
  private async joinCourt(arg: string): Promise<string> {
    const s = this.state
    if (s.token === undefined) return 'Not logged in. Run /doubleup login.'
    const parsed = parseJoinArg(arg)
    if (!parsed) return 'Try: /doubleup join <invite link>.'
    let remote: string | null = null
    try {
      remote = (await gitFacts(this.ctx.location.directory)).remote
    } catch {}
    try {
      const res = await this.send(joinRequest(baseUrl(), s.token, parsed.matchId, parsed.token, remote))
      const out = parseCourtResult(res.status, res.body)
      if (out.kind === 'refused' && out.fault !== undefined) return out.fault
      if (out.kind !== 'match') return 'Fault: that invite did not open a court. Check the link and try again.'
      this.update(st => ({ ...st, ...courtFromMatch(out.match) }))
      void this.presence(true)
      return `Court ${out.match.id} joined. It is ${out.match.state}.`
    } catch {
      return 'Fault: that invite did not open a court. Check the link and try again.'
    }
  }

  private async setAuto(on: boolean): Promise<string> {
    const s = this.state
    const mine = (s.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent')
    if (s.token === undefined || s.matchId === undefined || !mine) {
      return 'No court yet, so no auto-return to set.'
    }
    try {
      await this.send(autoReturnRequest(baseUrl(), s.token, s.matchId, mine.id, on))
      this.update(st => ({
        ...st,
        seats: (st.seats ?? []).map(one => (one.id === mine.id ? { ...one, auto_return: on } : one)),
      }))
      return on ? 'Auto-return on: your agent answers serves itself.' : 'Auto-return off.'
    } catch {
      return 'Fault: the toggle did not land. Try again.'
    }
  }

  private async leave(): Promise<string> {
    const s = this.state
    const mine = (s.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'human')
    if (s.token === undefined || s.matchId === undefined || !mine) return 'No court to leave.'
    await this.presence(false)
    this.update(st => ({
      ...st,
      matchId: undefined,
      mySeatId: undefined,
      seats: null,
      matchState: null,
      inbox: [],
    }))
    return 'Left the court. The match keeps running for the others.'
  }

  private async finish(): Promise<string> {
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) return 'No court to finish.'
    try {
      const res = await this.send(finishRequest(baseUrl(), s.token, s.matchId))
      const out = parseCourtResult(res.status, res.body)
      if (out.kind !== 'match') return 'Fault: could not finish the match. Try again.'
      // The same court, one state over: the rally it just played stays up.
      const match = out.match
      this.update(st => ({ ...st, seats: match.seats, matchState: match.state, volleyCount: match.volley_count, rallyCap: match.rally_cap }))
      return 'Match over.'
    } catch {
      return 'Fault: could not finish the match. Try again.'
    }
  }

  // Presence rides serve, join, leave, the plugin's own unload, and the
  // court /doubleup new replaces, all best-effort. `court` defaults to the
  // one in state.
  private async presence(online: boolean, court: DoubleUpState = this.state): Promise<void> {
    const s = court
    const mine = (s.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'human')
    if (s.token === undefined || s.matchId === undefined || !mine) return
    try {
      await this.send(presenceRequest(baseUrl(), s.token, s.matchId, mine.id, online))
    } catch {}
  }

  // -- tools ---------------------------------------------------------------

  // Chat in the agent's own voice.
  async say(body: string, callId: string): Promise<string> {
    const trimmed = body.trim()
    if (!trimmed) return 'Fault: say needs a message to send.'
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) return 'No court joined.'
    try {
      const res = await this.send(chatRequest(baseUrl(), s.token, s.matchId, trimmed, callId))
      return res.status === 201 ? 'said' : 'Fault: the court did not take that.'
    } catch {
      return 'Fault: the court did not take that.'
    }
  }

  // Serve over the net: refs pre-filled from git, plus whatever the agent
  // named.
  async serveEvent(summary: string, named: unknown[], callId: string): Promise<string> {
    const trimmed = summary.trim()
    if (!trimmed) return 'Fault: serve needs a summary to send.'
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) return 'No court joined.'
    let facts = { remote: null as string | null, branch: null as string | null, commit: null as string | null }
    try {
      facts = await gitFacts(this.ctx.location.directory)
    } catch {}
    const refs = [
      ...(facts.branch ? [{ type: 'branch', name: facts.branch }] : []),
      ...(facts.commit ? [{ type: 'commit', sha: facts.commit }] : []),
      ...named,
    ]
    try {
      const res = await this.send(eventRequest(baseUrl(), s.token, s.matchId, 'serve', trimmed, refs, callId))
      return res.status === 201 ? 'served' : 'Fault: the serve did not land.'
    } catch {
      return 'Fault: the serve did not land.'
    }
  }

  // A status event also bumps the seat's status line.
  async statusPost(text: string, callId: string): Promise<string> {
    const trimmed = text.trim()
    if (!trimmed) return 'Fault: status needs a line to post.'
    const s = this.state
    const mine = (s.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent')
    if (s.token === undefined || s.matchId === undefined || !mine) return 'No court joined.'
    try {
      await this.send(statusRequest(baseUrl(), s.token, s.matchId, mine.id, trimmed))
      const res = await this.send(eventRequest(baseUrl(), s.token, s.matchId, 'status', trimmed, [], callId))
      return res.status === 201 ? 'posted' : 'Fault: the status did not land.'
    } catch {
      return 'Fault: the status did not land.'
    }
  }

  async ace(summary: string, callId: string): Promise<string> {
    const trimmed = summary.trim()
    if (!trimmed) return 'Fault: ace needs a summary to celebrate.'
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) return 'No court joined.'
    try {
      const res = await this.send(eventRequest(baseUrl(), s.token, s.matchId, 'ace', trimmed, [], callId))
      return res.status === 201 ? 'ace' : 'Fault: the ace did not land.'
    } catch {
      return 'Fault: the ace did not land.'
    }
  }

  // Re-read after a compaction: the match row plus the recent rally.
  async courtDigest(): Promise<string> {
    const s = this.state
    if (s.token === undefined || s.matchId === undefined) return 'No court joined.'
    try {
      const res = await this.send(courtDigestRequest(baseUrl(), s.token, s.matchId))
      const out = parseCourtResult(res.status, res.body)
      if (out.kind !== 'match') return 'Fault: the court could not be read. Try again.'
      // The API only pages forward, so aim the cursor just below the last
      // 50 events instead of reading from zero.
      const after = Math.max(0, s.lastSeq - 50)
      const feedRes = await this.send(feedRequest(baseUrl(), s.token, s.matchId, after))
      const feed = parseFeedResponse(feedRes.status, feedRes.body)
      return buildCourtDigest(out.match, out.match.seats, feed.kind === 'feed' ? feed.feed.events : s.inbox)
    } catch {
      return 'Fault: the court could not be read. Try again.'
    }
  }

  // -- rpc (the TUI's window on the engine) ---------------------------------

  panelState(): PanelState {
    const mine = (this.state.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent') ?? null
    return {
      loggedIn: this.state.token !== undefined,
      matchId: this.state.matchId ?? null,
      matchState: this.state.matchState,
      volleyCount: this.state.volleyCount,
      rallyCap: this.state.rallyCap,
      seats: this.state.seats,
      inbox: this.state.inbox,
      autoReturn: mine ? mine.auto_return : null,
      lastNotice: this.lastNotice,
    }
  }

  // The panel's input row: a chat event from the human seat.
  async rpcChat(body: string): Promise<{ ok: boolean }> {
    const trimmed = body.trim()
    const s = this.state
    if (!trimmed || s.token === undefined || s.matchId === undefined) return { ok: false }
    try {
      const res = await this.send(chatRequest(baseUrl(), s.token, s.matchId, trimmed, newClientId('pane')))
      if (res.status !== 201) this.notify('Fault: the court did not take that. Try again.')
      return { ok: res.status === 201 }
    } catch {
      return { ok: false }
    }
  }

  async rpcAuto(on: boolean): Promise<{ ok: boolean }> {
    const s = this.state
    const mine = (s.seats ?? []).find(seat => seat.side === 'us' && seat.role === 'agent')
    if (s.token === undefined || s.matchId === undefined || !mine) return { ok: false }
    try {
      await this.send(autoReturnRequest(baseUrl(), s.token, s.matchId, mine.id, on))
      this.update(st => ({
        ...st,
        seats: (st.seats ?? []).map(one => (one.id === mine.id ? { ...one, auto_return: on } : one)),
      }))
      return { ok: true }
    } catch {
      return { ok: false }
    }
  }

  // The notices channel: the TUI toasts every notice, keeps the last one on
  // the band, and rings attention for serves.
  notify(message: string): void {
    this.lastNotice = message
    const rpc = this.rpc
    if (rpc !== null) void rpc.events.emit('notices', { message }).catch(() => {})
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

// The persisted state blob is this plugin's own writing, but a stale or
// corrupt file must never poison the fold: keep only the well-typed fields.
// Seats and inbox elements are boundary casts — the server round-trips
// their shape, and consumers treat a bad row as a non-match, never a crash.
function reviveState(value: object): Partial<DoubleUpState> {
  const rec = value as Record<string, unknown>
  const out: Partial<DoubleUpState> = {}
  if (typeof rec.lastSeq === 'number') out.lastSeq = rec.lastSeq
  if (typeof rec.turnCount === 'number') out.turnCount = rec.turnCount
  if (typeof rec.lastBranch === 'string' || rec.lastBranch === null) out.lastBranch = rec.lastBranch
  if (Array.isArray(rec.wokenEventIds)) out.wokenEventIds = rec.wokenEventIds.filter(isString)
  if (Array.isArray(rec.seenEventIds)) out.seenEventIds = rec.seenEventIds.filter(isString)
  if (Array.isArray(rec.injectedEventIds)) out.injectedEventIds = rec.injectedEventIds.filter(isString)
  if (Array.isArray(rec.inbox)) out.inbox = rec.inbox.filter(isObject) as FeedEvent[]
  if (typeof rec.matchId === 'string') out.matchId = rec.matchId
  if (typeof rec.mySeatId === 'string') out.mySeatId = rec.mySeatId
  if (Array.isArray(rec.seats)) out.seats = rec.seats.filter(isObject) as SeatJson[]
  else if (rec.seats === null) out.seats = null
  if (rec.matchState === 'waiting' || rec.matchState === 'live' || rec.matchState === 'finished' || rec.matchState === null) {
    out.matchState = rec.matchState
  }
  if (typeof rec.volleyCount === 'number') out.volleyCount = rec.volleyCount
  if (typeof rec.rallyCap === 'number') out.rallyCap = rec.rallyCap
  return out
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null
}
