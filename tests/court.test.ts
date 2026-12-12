import { test, expect } from 'bun:test'
import { isDroppedDraftRestore, DROP_RESTORE_WINDOW_MS, parseCourtResult, parseJoinArg } from '../src/core/court'
import { parseMeResponse } from '../src/core/api'

// Ids as the server mints them: uuids, opaque to the mod.
const COURT = '4ccf3c2a-72f3-44fa-aa7b-a7fc1cd0d134'
const OTHER = '7d0e8f1a-3c4b-4d5e-8f90-a1b2c3d4e5f6'

// The engine puts a dropped >> prompt back in the box; the matcher decides
// whether a prompt.change write is that put-back, worth emptying.
test('a put-back matches only the dropped text, only inside the window', () => {
  const dropped = { text: '>> lunch in 10?', at: 1000 }
  expect(isDroppedDraftRestore('>> lunch in 10?', dropped, 1000)).toBe(true)
  expect(isDroppedDraftRestore('>> lunch in 10?', dropped, 1000 + DROP_RESTORE_WINDOW_MS)).toBe(true)
  expect(isDroppedDraftRestore('>> lunch in 10?', dropped, 1000 + DROP_RESTORE_WINDOW_MS + 1)).toBe(false)
  expect(isDroppedDraftRestore('something else', dropped, 1000)).toBe(false)
  expect(isDroppedDraftRestore('>> lunch in 10?', null, 1000)).toBe(false)
})
// A join takes the id from a uuid court link or a bare id, and nothing that
// cannot be one.
test('parseJoinArg reads a court link, a bare id, and refuses the rest', () => {
  const token = '5NJVKSxFmw8zSwPb9uZ8GY5g'
  expect(parseJoinArg(`https://www.doubleup.tech/courts/${COURT}?invite=${token}`)).toEqual({ matchId: COURT, token })
  expect(parseJoinArg(`http://localhost:3000/courts/${COURT}`)).toEqual({ matchId: COURT })
  expect(parseJoinArg(` ${OTHER} `)).toEqual({ matchId: OTHER })
  expect(parseJoinArg('42 43')).toBe(null)
  expect(parseJoinArg('   ')).toBe(null)
})

// A refusal keeps the server's own "Fault:" sentence, the reason a court
// was not served or joined that only the server knows; its codes do not.
test('parseCourtResult keeps the fault the server wrote and drops its bare codes', () => {
  const fault = 'Fault: that repo address doesn\'t look right. Check it and try again.'
  expect(parseCourtResult(422, { error: fault })).toEqual({ kind: 'refused', fault })
  expect(parseCourtResult(422, { error: 'invalid_request' })).toEqual({ kind: 'refused' })
  expect(parseCourtResult(401, 'nope')).toEqual({ kind: 'refused' })
  expect(parseCourtResult(404, { error: 'not_found' })).toEqual({ kind: 'not_found' })
})

// The account's matches, as a restart reads them to retake a court.
test('parseMeResponse reads matches, drops junk rows', () => {
  const me = parseMeResponse(200, { matches: [{ id: COURT, state: 'waiting' }, { id: OTHER, state: 'live' }, { nope: true }, { id: 3, state: 'waiting' }, { id: '', state: 'live' }, { id: COURT, state: 'garbage' }] })
  expect(me.kind).toBe('me')
  if (me.kind === 'me') {
    expect(me.matches).toEqual([{ id: COURT, state: 'waiting' }, { id: OTHER, state: 'live' }])
  }
})

test('parseMeResponse answers unauthorized and error for anything else', () => {
  expect(parseMeResponse(401, { error: 'invalid_token' }).kind).toBe('unauthorized')
  expect(parseMeResponse(500, null).kind).toBe('error')
  expect(parseMeResponse(200, { nope: true }).kind).toBe('error')
})
