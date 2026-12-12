// Engine behavior: the >> shortcut, the poll fold, serve hand-offs, the
// per-turn injection spend, and the login poll. HTTP is a stubbed router;
// the engine is driven through its public methods.

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test'
import { DoubleUpChatSent, Engine } from '../src/core/engine'
import type { EngineContext } from '../src/core/engine'
import { ACTIVE_MS } from '../src/core/ladder'
import type { FeedEvent, SeatJson } from '../src/core/state'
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

function stubContext(): { ctx: EngineContext; store: Map<string, unknown>; prompts: RecordedPrompt[] } {
  const store = new Map<string, unknown>()
  const prompts: RecordedPrompt[] = []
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
    command: { transform: async () => noop },
    rpc: { register: async () => ({ events: { emit: async () => {} }, ...noop }) },
  } as unknown as EngineContext
  return { ctx, store, prompts }
}

const engines: Engine[] = []
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop()
})

// A session that restores logged-in on court 7: token on file, match state
// on file, no HTTP needed to come back.
async function liveEngine(): Promise<{ engine: Engine; store: Map<string, unknown>; prompts: RecordedPrompt[] }> {
  const { ctx, store, prompts } = stubContext()
  await ctx.storage.set('token', 'tok-1')
  await ctx.storage.set('state', { matchId: 7, lastEventId: 0, matchState: 'waiting', seats: null, inbox: [] })
  const engine = new Engine(ctx)
  engines.push(engine)
  await engine.start()
  return { engine, store, prompts }
}

const seat = (over: Partial<SeatJson> & Pick<SeatJson, 'side' | 'role' | 'display_name'>): SeatJson => ({
  id: 1,
  status: null,
  status_at: null,
  last_seen_at: null,
  presence: 'online',
  auto_return: false,
  harness: null,
  repo_remote: null,
  ...over,
})

const ev = (over: Partial<FeedEvent> & Pick<FeedEvent, 'id' | 'kind' | 'body' | 'side' | 'role' | 'name'>): FeedEvent => ({
  refs: [],
  to_side: null,
  client_event_id: null,
  created_at: '2026-12-12T12:00:00Z',
  ...over,
})

const seats = [
  seat({ id: 11, side: 'us', role: 'human', display_name: 'Sam' }),
  seat({ id: 12, side: 'us', role: 'agent', display_name: "Sam's agent", repo_remote: 'git@x:a.git' }),
  seat({ id: 13, side: 'them', role: 'human', display_name: 'Alex', repo_remote: 'git@x:b.git' }),
]

const serveFromThem = (id: number, body: string): FeedEvent =>
  ev({ id, kind: 'serve', body, side: 'them', role: 'human', name: 'Alex', to_side: 'us' })

const chatFromThem = (id: number, body: string): FeedEvent =>
  ev({ id, kind: 'chat', body, side: 'them', role: 'human', name: 'Alex' })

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
    if (url.startsWith('http://localhost:9/api/v1/matches/7/events') && init.method === 'POST') {
      posts.push({ url, body: String(init.body) })
      return jsonResponse(201, {})
    }
    return jsonResponse(500, null)
  }
  await expect(engine.onPrompt(promptEvent('>> lunch in 10?'))).rejects.toBeInstanceOf(DoubleUpChatSent)
  expect(posts.length).toBe(1)
  expect(posts[0].body).toContain('lunch in 10?')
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
    if (url.includes('/matches/7/events?after=')) {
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
    if (url.includes('/matches/7/events?after=')) {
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
    if (url.includes('/matches/7/events?after=')) {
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
    if (url.includes('/matches/7/events?after=')) {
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
  expect(call1.system[0].text).toContain('[1] Alex (other side, person): on it')
  const call2 = contextEvent()
  engine.onContext(call2)
  expect(call2.system.length).toBe(1)
  expect(call2.system[0].text).toContain('[1] Alex (other side, person): on it')

  // Turn 2: the body is spent; only the waiting line remains.
  await engine.onPrompt(promptEvent('go'))
  const call3 = contextEvent()
  engine.onContext(call3)
  expect(call3.system.length).toBe(1)
  expect(call3.system[0].text).not.toContain('[1] Alex (other side, person): on it')
  expect(call3.system[0].text).toContain('balls waiting')
})

test('the status reminder rides every fifth turn', async () => {
  const { engine } = await liveEngine()
  route = async url => {
    if (url.includes('/matches/7/events?after=')) {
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
