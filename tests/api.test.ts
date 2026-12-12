import { test, expect } from 'bun:test'
import {
  applyFeed,
  authorizeRequest,
  baseUrl,
  deriveMatchState,
  feedRequest,
  noteEnv,
  parseAuthorizeResponse,
  parseFeedResponse,
  parseTokenResponse,
  tokenRequest,
} from '../src/core/api'
import type { DoubleUpState, FeedEvent, SeatJson } from '../src/core/state'

// An id as the server mints it: a uuid, opaque to the mod.
const COURT = '4ccf3c2a-72f3-44fa-aa7b-a7fc1cd0d134'

const res = (status: number, body: unknown) => ({ status, json: async () => body })

test('the base url defaults to production', () => {
  expect(baseUrl()).toBe('https://www.doubleup.tech')
})

// The mod's runtime has no `process`: the override arrives through noteEnv.
test('the base url is the one the hook noted, until the hook notes another', () => {
  noteEnv({ DOUBLEDUP_URL: 'http://localhost:3000' })
  expect(baseUrl()).toBe('http://localhost:3000')
  noteEnv({ DOUBLEDUP_URL: undefined })
  expect(baseUrl()).toBe('https://www.doubleup.tech')
})

test('authorize builds a POST and parses the code, defaulting the verify url', () => {
  const req = authorizeRequest('https://x')
  expect(req.url).toBe('https://x/api/v1/device/authorize')
  expect(req.init.method).toBe('POST')

  const az = parseAuthorizeResponse(201, { user_code: 'WTX5', device_code: 'dc' }, 'https://x')
  expect(az.user_code).toBe('WTX5')
  expect(az.verification_url).toBe('https://x/device')
  expect(az.interval).toBe(5)
})

test('authorize rejects a bad body', () => {
  let threw = ''
  try {
    parseAuthorizeResponse(201, { nope: true }, 'https://x')
  } catch (e) {
    threw = String(e).slice(0, 40)
  }
  expect(threw.length > 0).toBe(true)
})

test('the token poll reads pending, granted, and expired', () => {
  const req = tokenRequest('https://x', 'dc', 'claude-code')
  expect(req.url).toBe('https://x/api/v1/device/token')
  expect(req.init.body).toContain('"device_code":"dc"')

  expect(parseTokenResponse(400, { error: 'authorization_pending' }).kind).toBe('pending')
  const granted = parseTokenResponse(200, { token: 'tok-1' })
  expect(granted.kind).toBe('token')
  if (granted.kind === 'token') expect(granted.token).toBe('tok-1')
  expect(parseTokenResponse(400, { error: 'expired_token' }).kind).toBe('expired')
})

test('the feed sends the bearer token and the cursor, and parses statuses', () => {
  const req = feedRequest('https://x', 'tok-9', COURT, 34)
  expect(req.url).toBe(`https://x/api/v1/matches/${COURT}/events?after=34`)
  expect(req.init.headers?.Authorization).toBe('Bearer tok-9')

  expect(parseFeedResponse(304, null).kind).toBe('not_modified')
  expect(parseFeedResponse(401, { error: 'not_found' }).kind).toBe('unauthorized')
  expect(parseFeedResponse(404, { error: 'not_found' }).kind).toBe('gone')
  expect(parseFeedResponse(500, null).kind).toBe('error')

  const out = parseFeedResponse(200, {
    events: [], seats: [], volley_count: 3, rally_cap: 10, wake: false,
  })
  expect(out.kind).toBe('feed')
  if (out.kind === 'feed') {
    expect(out.feed.volley_count).toBe(3)
    expect(out.feed.rally_cap).toBe(10)
    expect(out.feed.wake).toBe(false)
  }
})

const seat = (side: 'us' | 'them', role: 'human' | 'agent', name: string): SeatJson => ({
  id: 'seat-1', side, role, display_name: name, status: null, status_at: null,
  last_seen_at: null, presence: 'online', auto_return: false, harness: null, repo_remote: null,
})

// Event ids never double as cursors: a non-numeric id keeps an id-based
// cursor from passing as a seq.
const chat = (seq: number, body: string): FeedEvent => ({
  id: `ev-${seq}`, seq, kind: 'chat', body, refs: [], side: 'them', role: 'human', name: 'Alex',
  to_side: null, client_event_id: `c${seq}`, created_at: '2026-11-22T12:00:00Z',
})

test('match state derives from the feed: waiting, live, finished', () => {
  expect(deriveMatchState([], [seat('us', 'human', 'Sam'), seat('us', 'agent', "Sam's agent")])).toBe('waiting')
  expect(deriveMatchState([], [seat('us', 'human', 'Sam'), seat('them', 'human', 'Alex')])).toBe('live')

  const over: FeedEvent[] = [{
    id: 'ev-9', seq: 9, kind: 'system', body: 'Match over.', refs: [], side: 'us', role: 'human',
    name: 'Sam', to_side: null, client_event_id: null, created_at: '2026-11-22T12:00:00Z',
  }]
  expect(deriveMatchState(over, [seat('us', 'human', 'Sam'), seat('them', 'human', 'Alex')])).toBe('finished')
})

test('applyFeed advances the cursor, caps the inbox, and refreshes the snapshot', () => {
  const s: ReturnType<typeof fresh> = fresh()
  function fresh() {
    return {
      wokenEventIds: [],
      lastSeq: 3,
      seenEventIds: ['ev-1', 'ev-2', 'ev-3'],
      turnCount: 0,
      lastBranch: null,
      injectedEventIds: [],
      inbox: [chat(3, 'earlier')],
      seats: null,
      matchState: 'waiting',
      volleyCount: 0,
      rallyCap: 0,
    } satisfies DoubleUpState
  }
  const folded = applyFeed(s, {
    events: [chat(4, 'lunch in 10?'), chat(5, 'on it')],
    seats: [seat('us', 'human', 'Sam'), seat('them', 'human', 'Alex')],
    volley_count: 2,
    rally_cap: 10,
    wake: false,
  })
  expect(folded.lastSeq).toBe(5)
  expect(folded.seenEventIds).toEqual(['ev-1', 'ev-2', 'ev-3', 'ev-4', 'ev-5'])
  expect(folded.inbox.length).toBe(3)
  expect(folded.matchState).toBe('live')
  expect(folded.volleyCount).toBe(2)
  expect(folded.rallyCap).toBe(10)
})

test('a feed from a server that predates seq leaves the cursor alone', () => {
  const s = {
    wokenEventIds: [],
    lastSeq: 3,
    seenEventIds: ['ev-3'],
    turnCount: 0,
    lastBranch: null,
    injectedEventIds: [],
    inbox: [chat(3, 'earlier')],
    seats: null,
    matchState: 'waiting',
    volleyCount: 0,
    rallyCap: 0,
  } satisfies DoubleUpState
  const { seq: _dropped, ...older } = chat(4, 'lunch in 10?')
  const out = parseFeedResponse(200, {
    events: [older], seats: [seat('them', 'human', 'Alex')], volley_count: 1, rally_cap: 10, wake: false,
  })
  expect(out.kind).toBe('feed')
  if (out.kind !== 'feed') return
  // Nothing folded, so the cursor holds at 3 and the seats still refresh.
  const held = applyFeed(s, out.feed)
  expect(held.lastSeq).toBe(3)
  expect(held.inbox.map(one => one.body)).toEqual(['earlier'])
  expect(held.seenEventIds).toEqual(['ev-3'])
  expect(held.seats?.length).toBe(1)
  // Once the server sends seq, the same poll catches up from that cursor.
  expect(applyFeed(held, { ...out.feed, events: [chat(4, 'lunch in 10?')] }).lastSeq).toBe(4)
})
