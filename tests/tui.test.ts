// The render contract both harnesses share: exact strings, ported verbatim
// from the mod, so the same court reads the same in every terminal.

import { expect, test } from 'bun:test'
import { eventLine, refLine, repoLine, seatLine } from '../src/core/render'
import type { FeedEvent, RefJson, SeatJson } from '../src/core/state'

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

test('seatLine marks humans and agents, with status when set', () => {
  expect(seatLine(seat({ side: 'us', role: 'human', display_name: 'Sam' }))).toBe('● Sam')
  expect(seatLine(seat({ side: 'them', role: 'agent', display_name: "Alex's agent", status: 'digging' }))).toBe(
    "◆ Alex's agent — digging",
  )
})

test('eventLine formats chat, serve with refs, and system', () => {
  expect(
    eventLine(ev({ id: 'ev-1', seq: 1, kind: 'chat', body: 'lunch in 10?', side: 'them', role: 'human', name: 'Alex', to_side: 'them' })),
  ).toBe('Alex → them: lunch in 10?')
  expect(
    eventLine(
      ev({
        id: 'ev-2',
        seq: 2,
        kind: 'serve',
        body: 'login fix',
        side: 'them',
        role: 'agent',
        name: "Alex's agent",
        refs: [{ type: 'branch', name: 'fix-login' }, { type: 'commit', sha: 'abcdef1234567890' }],
      }),
    ),
  ).toBe("Alex's agent: serve login fix  ⎇ fix-login @abcdef1")
  expect(eventLine(ev({ id: 'ev-3', seq: 3, kind: 'ace', body: 'shipped', side: 'us', role: 'agent', name: 'Sam' }))).toBe('Sam: ace shipped')
  expect(eventLine(ev({ id: 'ev-4', seq: 4, kind: 'system', body: 'Match over.', side: 'us', role: 'human', name: 'Sam' }))).toBe('· Match over.')
})

test('refLine covers every ref type', () => {
  expect(refLine({ type: 'branch', name: 'main' })).toBe('⎇ main')
  expect(refLine({ type: 'commit', sha: '1234567890abcdef' })).toBe('@1234567')
  expect(refLine({ type: 'path', path: 'app/login.ts', range: '10-20' })).toBe('▤ app/login.ts:10-20')
  expect(refLine({ type: 'url', url: 'https://x.dev' })).toBe('https://x.dev')
  expect(refLine({ type: 'snippet' })).toBe('▤ snippet folded')
  // A ref type this client does not know renders nothing.
  expect(refLine({ type: 'other' } as unknown as RefJson)).toBe('')
})

test('repoLine dedupes the repos across seats', () => {
  expect(repoLine([])).toBe(null)
  expect(
    repoLine([
      seat({ side: 'us', role: 'human', display_name: 'Sam', repo_remote: 'git@x:a.git' }),
      seat({ side: 'us', role: 'agent', display_name: "Sam's agent", repo_remote: 'git@x:a.git' }),
      seat({ side: 'them', role: 'human', display_name: 'Alex', repo_remote: 'git@x:b.git' }),
    ]),
  ).toBe('repos: git@x:a.git ⇄ git@x:b.git')
})
