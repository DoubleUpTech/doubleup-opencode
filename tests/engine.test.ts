// Engine behavior: the >> shortcut, the poll fold, serve hand-offs, the
// per-turn injection spend, and the login poll. HTTP is a stubbed router;
// the engine is driven through its public methods.

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { DoubleUpChatSent, Engine } from '../src/core/engine'
import type { EngineContext } from '../src/core/engine'
import { ACTIVE_MS } from '../src/core/ladder'
import type { FeedEvent, SeatJson } from '../src/core/state'
import type { CommandEditor } from '@opencode/plugin/promise/command'
import type { SessionContext, SessionPrompt } from '@opencode/plugin/promise/session'
import { mkdtempSync } from 'node:fs'

// api.test.ts (alphabetically first) asserts the production default before
// this file points the engine at the stub router.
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

interface RecordedPrompt {
  sessionID: string
  text: string
  delivery?: string
}

// Yields until work the engine already started settles: background token
// polls and fire-and-forget persists. Bounded rounds, so a failure names
// the condition rather than a guessed duration.
const waitFor = async (check: () => boolean, rounds = 200): Promise<void> => {
  for (let round = 0; round < rounds && !check(); round++) {
    const { promise, resolve } = Promise.withResolvers<void>()
    setTimeout(resolve, 0)
    await promise
  }
}

const workdir = mkdtempSync('/tmp/doubleup-engine-test-')

// Ids as the server mints them: uuids, opaque to the plugin.
const M7 = '7d1e2f3a-0000-4000-8000-000000000007'
const M9 = '9a3b5c7d-0000-4000-8000-000000000009'

// What the engine pushed to the TUI over the RPC.
interface EngineEvents {
  event: string
  data: unknown
}

interface Stubbed {
  ctx: EngineContext
  store: Map<string, unknown>
  prompts: RecordedPrompt[]
  events: EngineEvents[]
  commands: { name: string; execute: (input: { sessionID: string; prompt: { text: string }; delivery: string }) => Promise<void> }[]
}

function stubContext(): Stubbed {
  const store = new Map<string, unknown>()
  const prompts: RecordedPrompt[] = []
  const events: EngineEvents[] = []
  const commands: Stubbed['commands'] = []
  const noop = { dispose: async () => {} }
  const ctx = {
    location: { directory: workdir },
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
      prompt: async (args: { sessionID: string; text: string; delivery?: string }) => {
        prompts.push(args)
      },
      hook: async () => noop,
    },
    tool: { transform: async () => noop },
    command: {
      transform: async (edit: (editor: CommandEditor) => void) => {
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
  return { ctx, store, prompts, events, commands }
}

const engines: Engine[] = []
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop()
})

// A session that restores logged-in on court 7: token on file, match state
// on file, no HTTP needed to come back.
async function liveEngine(): Promise<Omit<Stubbed, 'ctx'> & { engine: Engine }> {
  const { ctx, store, prompts, events, commands } = stubContext()
  await ctx.storage.set('token', 'tok-1')
  await ctx.storage.set('state', { matchId: M7, lastSeq: 0, matchState: 'waiting', seats: null, inbox: [] })
  const engine = new Engine(ctx)
  engines.push(engine)
  await engine.start()
  return { engine, store, prompts, events, commands }
}

const seat = (over: Partial<SeatJson> & Pick<SeatJson, 'side' | 'role' | 'display_name'>): SeatJson => ({
  id: 'seat-1',
  status: null,
  status_at: null,
  last_seen_at: null,
  presence: 'online',
  auto_return: false,
  harness: null,
  repo_remote: null,
  ...over,
})

const ev = (over: Partial<FeedEvent> & Pick<FeedEvent, 'id' | 'seq' | 'kind' | 'body' | 'side' | 'role' | 'name'>): FeedEvent => ({
  refs: [],
  to_side: null,
  client_event_id: null,
  created_at: '2026-12-12T12:00:00Z',
  ...over,
})

const seats = [
  seat({ id: 'seat-11', side: 'us', role: 'human', display_name: 'Sam' }),
  seat({ id: 'seat-12', side: 'us', role: 'agent', display_name: "Sam's agent", repo_remote: 'git@x:a.git' }),
  seat({ id: 'seat-13', side: 'them', role: 'human', display_name: 'Alex', repo_remote: 'git@x:b.git' }),
]

// Event ids never double as cursors: a non-numeric id keeps an id-based
// cursor from passing as a seq.
const serveFromThem = (seq: number, body: string): FeedEvent =>
  ev({ id: `ev-${seq}`, seq, kind: 'serve', body, side: 'them', role: 'human', name: 'Alex', to_side: 'us' })

const chatFromThem = (seq: number, body: string): FeedEvent =>
  ev({ id: `ev-${seq}`, seq, kind: 'chat', body, side: 'them', role: 'human', name: 'Alex' })

const promptEvent = (text: string, sessionID = 'sess-1'): SessionPrompt =>
  ({ prompt: { text }, sessionID }) as unknown as SessionPrompt

const contextEvent = (): SessionContext & { system: Array<{ type: 'text'; text: string }> } =>
  ({ system: [] }) as unknown as SessionContext & { system: Array<{ type: 'text'; text: string }> }

test('login polls the device code into a persisted token', async () => {
  const { ctx, store } = stubContext()
  const engine = new Engine(ctx)
  engines.push(engine)
  route = async url => {
    if (url.endsWith('/api/v1/device/authorize')) {
      return jsonResponse(201, { user_code: 'WTX5', device_code: 'dc', interval: 0 })
    }
    if (url.endsWith('/api/v1/device/token')) return jsonResponse(200, { token: 'tok-9' })
    return jsonResponse(500, null)
  }
  const out = await engine.runCommand('login')
  expect(out.text).toContain('WTX5')
  await waitFor(() => store.get('token') === 'tok-9')
  expect(engine.panelState().loggedIn).toBe(true)
  expect(store.get('token')).toBe('tok-9')
})

test('a >> prompt posts to the court and interrupts admission', async () => {
  const { engine } = await liveEngine()
  const posts: Array<{ url: string; body: string }> = []
  route = async (url, init) => {
    if (url.startsWith(`http://localhost:9/api/v1/matches/${M7}/events`) && init.method === 'POST') {
      posts.push({ url, body: String(init.body) })
      return jsonResponse(201, {})
    }
    return jsonResponse(500, null)
  }
  await expect(engine.onPrompt(promptEvent('>> lunch in 10?'))).rejects.toBeInstanceOf(DoubleUpChatSent)
  expect(posts.length).toBe(1)
  expect(posts[0].body).toContain('lunch in 10?')
})

test('a sent >> chat tells the TUI which draft was dropped', async () => {
  const { engine, events } = await liveEngine()
  route = async (url, init) =>
    url.startsWith(`http://localhost:9/api/v1/matches/${M7}/events`) && init.method === 'POST'
      ? jsonResponse(201, {})
      : jsonResponse(500, null)
  await expect(engine.onPrompt(promptEvent('>> lunch in 10?'))).rejects.toBeInstanceOf(DoubleUpChatSent)
  const dropped = events.filter(one => one.event === 'draftDropped')
  // The whole prompt, exactly as typed: the host puts back what it was given.
  expect(dropped.map(one => one.data)).toEqual([{ text: '>> lunch in 10?' }])
})

test('a failed >> post leaves no draft to clear', async () => {
  const { engine, events } = await liveEngine()
  route = async () => jsonResponse(500, null)
  await engine.onPrompt(promptEvent('>> lunch in 10?'))
  expect(engine.panelState().lastNotice).toContain('Fault')
  // The words stay in the prompt, on their way to the model.
  expect(events.filter(one => one.event === 'draftDropped')).toEqual([])
})

test('a failed >> post falls through to a normal prompt', async () => {
  const { engine } = await liveEngine()
  route = async () => jsonResponse(500, null)
  await engine.onPrompt(promptEvent('>> lunch in 10?'))
  expect(engine.panelState().lastNotice).toContain('Fault')
})

test('pollOnce folds the feed into the panel state', async () => {
  const { engine } = await liveEngine()
  route = async url => {
    if (url.includes(`/matches/${M7}/events?after=`)) {
      return jsonResponse(200, {
        events: [chatFromThem(1, 'on it')],
        seats,
        volley_count: 2,
        rally_cap: 10,
        wake: false,
      })
    }
    return jsonResponse(500, null)
  }
  await engine.pollOnce()
  const panel = engine.panelState()
  expect(panel.matchState).toBe('live')
  expect(panel.seats?.length).toBe(3)
  expect(panel.volleyCount).toBe(2)
  expect(panel.inbox.map(one => one.body)).toEqual(['on it'])
})

test('a 401 drops the token and tells the person to log in again', async () => {
  const { engine, store } = await liveEngine()
  route = async () => jsonResponse(401, { error: 'invalid_token' })
  await engine.pollOnce()
  expect(engine.panelState().loggedIn).toBe(false)
  expect(engine.panelState().lastNotice).toContain('/doubleup login')
  await waitFor(() => !store.has('token'))
  expect(store.has('token')).toBe(false)
})

test('a serve from them hands the ball to the agent, once per serve id', async () => {
  const { engine, prompts } = await liveEngine()
  await engine.onPrompt(promptEvent('go', 'sess-9'))
  route = async url => {
    if (url.includes(`/matches/${M7}/events?after=`)) {
      return jsonResponse(200, {
        events: [serveFromThem(1, 'fix the login bug')],
        seats,
        volley_count: 1,
        rally_cap: 10,
        wake: true,
      })
    }
    return jsonResponse(500, null)
  }
  await engine.pollOnce()
  expect(prompts.length).toBe(1)
  expect(prompts[0].sessionID).toBe('sess-9')
  expect(prompts[0].text).toBe('Ball from Alex: fix the login bug Return it.')
  expect(prompts[0].delivery).toBe('steer')
  // The same serve delivered again wakes no second prompt.
  await engine.pollOnce()
  expect(prompts.length).toBe(1)
})

test('a serve without wake only notifies', async () => {
  const { engine, prompts } = await liveEngine()
  await engine.onPrompt(promptEvent('go', 'sess-9'))
  route = async url => {
    if (url.includes(`/matches/${M7}/events?after=`)) {
      return jsonResponse(200, {
        events: [serveFromThem(1, 'fix the login bug')],
        seats,
        volley_count: 1,
        rally_cap: 10,
        wake: false,
      })
    }
    return jsonResponse(500, null)
  }
  await engine.pollOnce()
  expect(prompts.length).toBe(0)
  expect(engine.panelState().lastNotice).toContain('Double Up serve from Alex')
})

test('context injects fresh bodies on every call of a turn, then the next prompt sweeps them', async () => {
  const { engine } = await liveEngine()
  route = async url => {
    if (url.includes(`/matches/${M7}/events?after=`)) {
      return jsonResponse(200, { events: [chatFromThem(1, 'on it')], seats, volley_count: 1, rally_cap: 10, wake: false })
    }
    return jsonResponse(500, null)
  }
  await engine.pollOnce()

  // Turn 1: both model calls carry the body.
  await engine.onPrompt(promptEvent('go'))
  const call1 = contextEvent()
  engine.onContext(call1)
  expect(call1.system.length).toBe(1)
  expect(call1.system[0].text).toContain('[ev-1] Alex (other side, person): on it')
  const call2 = contextEvent()
  engine.onContext(call2)
  expect(call2.system.length).toBe(1)
  expect(call2.system[0].text).toContain('[ev-1] Alex (other side, person): on it')

  // Turn 2: the body is spent; only the waiting line remains.
  await engine.onPrompt(promptEvent('go'))
  const call3 = contextEvent()
  engine.onContext(call3)
  expect(call3.system.length).toBe(1)
  expect(call3.system[0].text).not.toContain('[ev-1] Alex (other side, person): on it')
  expect(call3.system[0].text).toContain('balls waiting')
})

test('the status reminder rides every fifth turn', async () => {
  const { engine } = await liveEngine()
  route = async url => {
    if (url.includes(`/matches/${M7}/events?after=`)) {
      return jsonResponse(200, { events: [], seats, volley_count: 1, rally_cap: 10, wake: false })
    }
    return jsonResponse(500, null)
  }
  await engine.pollOnce()
  for (let turn = 1; turn <= 5; turn++) {
    await engine.onPrompt(promptEvent('go'))
    const call = contextEvent()
    engine.onContext(call)
    const hasReminder = call.system.length > 0 && call.system[0].text.includes('Call status()')
    expect(hasReminder).toBe(turn % 5 === 0)
  }
})

test('a prompt resets the poll ladder to active', async () => {
  const { engine } = await liveEngine()
  route = async () => jsonResponse(304, null)
  await engine.pollOnce()
  expect(engine.pollIntervalMs).toBeGreaterThan(ACTIVE_MS)
  await engine.onPrompt(promptEvent('go'))
  expect(engine.pollIntervalMs).toBe(ACTIVE_MS)
})

// A session on a finished court, seated as the human: what /doubleup new replaces.
async function seatedEngine(): Promise<Engine> {
  const { ctx } = stubContext()
  await ctx.storage.set('token', 'tok-1')
  await ctx.storage.set('state', {
    matchId: M7, lastSeq: 12, matchState: 'finished', inbox: [],
    seats: [{ id: 'seat-1', side: 'us', role: 'human', display_name: 'Sam' }],
  })
  const engine = new Engine(ctx)
  engines.push(engine)
  await engine.start()
  return engine
}

const MATCH_BODY = {
  id: M9, title: 'Billing bug', state: 'waiting', rally_cap: 6, volley_count: 0,
  seats: [
    seat({ id: 'seat-1', side: 'us', role: 'human', display_name: 'Sam' }),
    seat({ id: 'seat-2', side: 'us', role: 'agent', display_name: "Sam's agent" }),
  ],
}

test('/doubleup new opens a fresh court and releases the one it replaced', async () => {
  const engine = await seatedEngine()
  const calls: Array<{ url: string; method: string; body: string }> = []
  route = async (url, init) => {
    calls.push({ url, method: String(init.method), body: String(init.body) })
    if (url === 'http://localhost:9/api/v1/matches' && init.method === 'POST') {
      return jsonResponse(201, { ...MATCH_BODY, invite_token: 'inv-new' })
    }
    return jsonResponse(200, {})
  }
  const out = await engine.runCommand('new refactor billing')
  const create = calls.find(c => c.method === 'POST' && c.url === 'http://localhost:9/api/v1/matches')
  expect(create?.body).toContain('"title":"refactor billing"')
  expect(create?.body).toContain('"invite":{"link":true}')
  expect(out.text).toContain(`Invite link: http://localhost:9/courts/${M9}?invite=inv-new`)
  // The replaced court sees the device off and never on again; state tracks the new one.
  const presence = (matchId: string, body: string) =>
    calls.some(c => c.url === `http://localhost:9/api/v1/matches/${matchId}/seats/seat-1/presence` && c.body === body)
  expect(presence(M7, '{"online":false}')).toBe(true)
  expect(presence(M7, '{"online":true}')).toBe(false)
  expect(engine.panelState().matchId).toBe(M9)
  expect(engine.panelState().inbox).toEqual([])
})

test('a refused serve or join is not told to the agent; a court that opens is', async () => {
  const { ctx, store, prompts, events, commands } = stubContext()
  await store.set('token', 'tok-1')
  const engine = new Engine(ctx)
  engines.push(engine)
  await engine.start()
  const command = commands.find(c => c.name === 'doubleup')
  if (command === undefined) throw new Error('the /doubleup command was not registered')
  const invoke = (text: string) => command.execute({ sessionID: 'sess-9', prompt: { text }, delivery: 'steer' })
  const fault = "Fault: that repo address doesn't look right. Check it and try again."
  route = async () => jsonResponse(422, { error: fault })
  const notices = () => events.filter(e => e.event === 'notices').map(e => (e.data as { message: string }).message)

  // The host hands over what followed the command name.
  await invoke('serve')
  await invoke('join 42')
  await invoke('join')
  expect(notices()).toEqual([fault, fault, 'Try: /doubleup join <invite link>.'])
  expect(prompts).toEqual([])

  route = async (url, init) =>
    init.method === 'POST' && url === 'http://localhost:9/api/v1/matches'
      ? jsonResponse(201, { ...MATCH_BODY, invite_token: 'inv-new' })
      : jsonResponse(200, {})
  await invoke('serve')
  expect(notices().slice(-1)).toEqual([prompts[0].text])
  expect(prompts).toMatchObject([{ sessionID: 'sess-9', delivery: 'steer' }])
  expect(prompts[0].text).toContain(`Court ${M9} is waiting.`)
})

test('/doubleup new that cannot create leaves the device on its court, online', async () => {
  const engine = await seatedEngine()
  const calls: string[] = []
  route = async (url, init) => {
    calls.push(`${String(init.method)} ${url}`)
    return jsonResponse(500, null)
  }
  const out = await engine.runCommand('new')
  expect(out.text).toContain('Fault: the court could not be created')
  expect(engine.panelState().matchId).toBe(M7)
  expect(calls.some(c => c.includes('/presence'))).toBe(false)
})

test('an upgrade from numeric ids keeps the login and retakes the court', async () => {
  const { ctx } = stubContext()
  await ctx.storage.set('token', 'tok-1')
  // What the numeric-id build persisted: ids as numbers, the cursor under
  // its old name.
  await ctx.storage.set('state', { matchId: 7, lastEventId: 5, matchState: 'live', seats: [{ id: 1, side: 'us', role: 'human' }], inbox: [] })
  route = async url => {
    if (url.endsWith('/api/v1/me')) return jsonResponse(200, { matches: [{ id: M9, state: 'waiting' }] })
    if (url.endsWith(`/api/v1/matches/${M9}`)) return jsonResponse(200, MATCH_BODY)
    return jsonResponse(500, null)
  }
  const engine = new Engine(ctx)
  engines.push(engine)
  await engine.start()
  const panel = engine.panelState()
  expect(panel.loggedIn).toBe(true)
  expect(panel.matchId).toBe(M9)
  expect(panel.inbox).toEqual([])
})
