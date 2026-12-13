// The OpenCode adapter: what it adds around the shared core — the >>
// refusal and the draft it drops, the wake routed into the last session,
// the court section on the context event, what a command tells the agent,
// and all-or-nothing registration. The core's own behavior is tested in
// @doubleuptech/doubleup-core.

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { DoubleUpChatSent, Engine } from '../src/core/engine'
import type { EngineContext } from '../src/core/engine'
import type { SessionContext, SessionPrompt } from '@opencode/plugin/promise/session'

process.env.DOUBLEDUP_URL = 'http://localhost:9'

const jsonResponse = (status: number, body: unknown): Response =>
  new Response(body === null ? null : JSON.stringify(body), { status })

const realFetch = globalThis.fetch
let route: (url: string, init: RequestInit) => Promise<Response> = async () => jsonResponse(500, null)

beforeAll(() => {
  globalThis.fetch = ((input: unknown, init?: RequestInit) =>
    route(String(input), init ?? {})) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = realFetch
  delete process.env.DOUBLEDUP_URL
})

beforeEach(() => {
  route = async () => jsonResponse(500, null)
})

// Ids as the server mints them: uuids, opaque to the plugin.
const M7 = '7d1e2f3a-0000-4000-8000-000000000007'

const AGENT_SEAT = { id: 'seat-12', side: 'us', role: 'agent', display_name: "Sam's agent" }

const feedOf = (event: Record<string, unknown>, wake: boolean): Response =>
  jsonResponse(200, { events: [event], seats: [AGENT_SEAT], volley_count: 1, rally_cap: 10, wake })

interface Prompted {
  sessionID: string
  text: string
  delivery?: string
}

interface Commanded {
  name: string
  execute: (input: { sessionID: string; prompt: { text: string }; delivery: string }) => Promise<void>
}

interface Stubbed {
  ctx: EngineContext
  store: Map<string, unknown>
  prompts: Prompted[]
  events: { event: string; data: unknown }[]
  commands: Commanded[]
  disposed: number
}

function stubContext(): Stubbed {
  const store = new Map<string, unknown>()
  const prompts: Prompted[] = []
  const events: Stubbed['events'] = []
  const commands: Commanded[] = []
  const stubbed: Stubbed = { ctx: undefined as never, store, prompts, events, commands, disposed: 0 }
  const noop = { dispose: async () => { stubbed.disposed++ } }
  stubbed.ctx = {
    location: { directory: '/tmp' },
    storage: {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: unknown) => {
        store.set(key, value)
      },
      remove: async (key: string) => {
        store.delete(key)
      },
    },
    session: {
      prompt: async (args: Prompted) => {
        prompts.push(args)
      },
      hook: async () => noop,
    },
    tool: { transform: async () => noop },
    command: {
      transform: async (edit: (editor: { add: (definition: { name: string; execute: Commanded['execute'] }) => void }) => void) => {
        edit({
          add: definition => {
            commands.push({ name: definition.name, execute: input => definition.execute(input as never) })
          },
        })
        return noop
      },
    },
    rpc: {
      register: async () => ({
        events: { emit: async (event: string, data: unknown) => void events.push({ event, data }) },
        ...noop,
      }),
    },
  } as unknown as EngineContext
  return stubbed
}

const engines: Engine[] = []
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop()
})

// A session that restores logged-in on court M7.
async function liveEngine(): Promise<Stubbed & { engine: Engine }> {
  const stubbed = stubContext()
  await stubbed.ctx.storage.set('token', 'tok-1')
  await stubbed.ctx.storage.set('state', { matchId: M7, lastSeq: 0, matchState: 'waiting', seats: null, inbox: [] })
  const engine = new Engine(stubbed.ctx)
  engines.push(engine)
  await engine.start()
  return { ...stubbed, engine }
}

const promptEvent = (text: string, sessionID = 'sess-1'): SessionPrompt =>
  ({ prompt: { text }, sessionID }) as unknown as SessionPrompt

type ContextEvent = SessionContext & { system: { type: 'text'; text: string }[] }

const contextEvent = (): ContextEvent => ({ system: [] }) as unknown as ContextEvent

const notices = (events: Stubbed['events']): string[] =>
  events.filter(one => one.event === 'notices').map(one => {
    const data: unknown = one.data
    return typeof data === 'object' && data !== null && 'message' in data && typeof data.message === 'string' ? data.message : ''
  })

test('a sent >> chat throws and tells the TUI which draft was dropped', async () => {
  const { engine, events } = await liveEngine()
  route = async (url, init) =>
    url.startsWith(`http://localhost:9/api/v1/matches/${M7}/events`) && init.method === 'POST'
      ? jsonResponse(201, {})
      : jsonResponse(500, null)
  await expect(engine.onPrompt(promptEvent('>> lunch in 10?'))).rejects.toBeInstanceOf(DoubleUpChatSent)
  // The whole prompt, exactly as typed: the host puts back what it was given.
  const dropped = events.filter(one => one.event === 'draftDropped').map(one => one.data)
  expect(dropped).toEqual([{ text: '>> lunch in 10?' }])
  expect(notices(events)).toEqual(['Sent to the court.'])
})

test('a failed >> post falls through to a normal prompt and leaves no draft to clear', async () => {
  const { engine, events, prompts } = await liveEngine()
  await engine.onPrompt(promptEvent('>> lunch in 10?'))
  // No refusal: the words stay in the prompt, on their way to the model.
  expect(events.filter(one => one.event === 'draftDropped')).toEqual([])
  expect(notices(events)).toEqual(['Fault: the court did not take that. Try again.'])
})

test('a serve wakes the last session with the ball, as a steer', async () => {
  const { engine, prompts } = await liveEngine()
  await engine.onPrompt(promptEvent('go', 'sess-9'))
  route = async url =>
    url.includes(`/matches/${M7}/events?after=`)
      ? feedOf({ id: 'ev-1', seq: 1, kind: 'serve', body: 'fix the login bug', side: 'them', role: 'human', name: 'Alex' }, true)
      : jsonResponse(500, null)
  await engine.pollOnce()
  expect(prompts).toEqual([{ sessionID: 'sess-9', text: 'Ball from Alex: fix the login bug Return it.', delivery: 'steer' }])
})

test('the context event carries the court section, once a court has seats', async () => {
  const { engine } = await liveEngine()
  route = async url =>
    url.includes(`/matches/${M7}/events?after=`)
      ? feedOf({ id: 'ev-1', seq: 1, kind: 'chat', body: 'on it', side: 'them', role: 'human', name: 'Alex' }, false)
      : jsonResponse(500, null)
  await engine.pollOnce()
  await engine.onPrompt(promptEvent('go'))
  const event = contextEvent()
  engine.onContext(event)
  expect(event.system.length).toBe(1)
  expect(event.system[0]?.text).toContain('Double Up court')
})

test('the context event stays silent without a court', async () => {
  const stubbed = stubContext()
  const engine = new Engine(stubbed.ctx)
  engines.push(engine)
  await engine.start()
  const event = contextEvent()
  engine.onContext(event)
  expect(event.system).toEqual([])
})

test('a command reaches the person as a notice, and the agent only when a court opened', async () => {
  const stubbed = stubContext()
  await stubbed.ctx.storage.set('token', 'tok-1')
  const engine = new Engine(stubbed.ctx)
  engines.push(engine)
  await engine.start()
  const command = stubbed.commands.find(c => c.name === 'doubleup')
  if (command === undefined) throw new Error('the /doubleup command was not registered')
  const invoke = (text: string) => command.execute({ sessionID: 'sess-9', prompt: { text }, delivery: 'steer' })

  // Faults and usage lines are the person's to act on.
  const fault = "Fault: that repo address doesn't look right. Check it and try again."
  route = async () => jsonResponse(422, { error: fault })
  await invoke('serve')
  await invoke('join 42')
  await invoke('join')
  expect(notices(stubbed.events)).toEqual([fault, fault, 'Try: /doubleup join <invite link>.'])
  expect(stubbed.prompts).toEqual([])

  // A court that opens is told to the agent, with the command's delivery.
  route = async (url, init) =>
    init.method === 'POST' && url === 'http://localhost:9/api/v1/matches'
      ? jsonResponse(201, {
          id: M7, title: 'Billing bug', state: 'waiting', rally_cap: 6, volley_count: 0,
          seats: [{ id: 'seat-1', side: 'us', role: 'human', display_name: 'Sam' }, AGENT_SEAT],
        })
      : jsonResponse(200, {})
  await invoke('serve')
  expect(stubbed.prompts).toMatchObject([{ sessionID: 'sess-9', delivery: 'steer' }])
  expect(stubbed.prompts[0]?.text).toContain(`Court ${M7} is waiting.`)
  expect(notices(stubbed.events).at(-1)).toBe(stubbed.prompts[0]?.text)
})

test('registration is all-or-nothing', async () => {
  const stubbed = stubContext()
  // The RPC step is the last; make it the one the host refuses.
  const ctx = { ...stubbed.ctx, rpc: { register: async () => { throw new Error('refused') } } } as unknown as EngineContext
  const engine = new Engine(ctx)
  await expect(engine.start()).rejects.toThrow('refused')
  // Every registration made before the refusal was taken back.
  expect(stubbed.disposed).toBe(4)
})
