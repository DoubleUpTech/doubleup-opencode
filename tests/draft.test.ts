// The guard on clearing a dropped >> prompt: only the host's own put-back
// of that exact prompt is cleared, and only until it has been cleared once.

import { expect, test } from 'bun:test'
import { clearRestoredDraft, trackDroppedDraft, type DroppedDraftHost } from '../src/draft'

const dropped = '>> lunch in 10?'

function rig(text: string | null, settle: DroppedDraftHost['settle'] = async () => {}) {
  let cleared = 0
  const host: DroppedDraftHost = {
    settle,
    boxText: () => text,
    clear: () => {
      cleared += 1
    },
  }
  return { host, cleared: () => cleared }
}

test('the prompt the host put back is cleared once', async () => {
  const r = rig(dropped)
  expect(await clearRestoredDraft(dropped, r.host)).toBe(true)
  expect(r.cleared()).toBe(1)
})

test('the next prompt, typed while the chat was being sent, stays', async () => {
  const r = rig('now fix the tests')
  expect(await clearRestoredDraft(dropped, r.host)).toBe(false)
  expect(r.cleared()).toBe(0)
})

test('the draft with more typed after it is not the dropped prompt', async () => {
  const r = rig('>> lunch in 10? and the build')
  expect(await clearRestoredDraft(dropped, r.host)).toBe(false)
  expect(r.cleared()).toBe(0)
})

test('an empty box is left alone: prompt.clear there asks the host to exit', async () => {
  const r = rig('')
  expect(await clearRestoredDraft(dropped, r.host)).toBe(false)
  expect(r.cleared()).toBe(0)
})

test('no focused editor means nothing to clear', async () => {
  const r = rig(null)
  expect(await clearRestoredDraft(dropped, r.host)).toBe(false)
  expect(r.cleared()).toBe(0)
})

test('the box is read after the round trip, once the put-back has landed', async () => {
  let box = ''
  let cleared = 0
  const host: DroppedDraftHost = {
    settle: async () => {
      box = dropped
    },
    boxText: () => box,
    clear: () => {
      cleared += 1
    },
  }
  expect(await clearRestoredDraft(dropped, host)).toBe(true)
  expect(cleared).toBe(1)
})

test('the clear still runs when the server part cannot be reached', async () => {
  const r = rig(dropped, async () => {
    throw new Error('rpc.unavailable')
  })
  expect(await clearRestoredDraft(dropped, r.host)).toBe(true)
  expect(r.cleared()).toBe(1)
})

test('equality is exact: a draft that differs by whitespace is left alone', async () => {
  const r = rig('>> lunch in 10? ')
  expect(await clearRestoredDraft(dropped, r.host)).toBe(false)
  expect(r.cleared()).toBe(0)
})

function tracked(box: () => string | null) {
  let cleared = 0
  const draft = trackDroppedDraft({
    settle: async () => {},
    boxText: box,
    clear: () => {
      cleared += 1
    },
  })
  return { draft, cleared: () => cleared }
}

test('a put-back cleared in the session is not swept again', async () => {
  const r = tracked(() => dropped)
  await r.draft.note(dropped)
  expect(r.cleared()).toBe(1)
  await r.draft.home()
  expect(r.cleared()).toBe(1)
})

test('a prompt kept for the home screen is cleared when home opens', async () => {
  let box = ''
  const r = tracked(() => box)
  await r.draft.note(dropped)
  expect(r.cleared()).toBe(0)
  box = '>> lunch in 10? and more'
  await r.draft.home()
  expect(r.cleared()).toBe(0)
  box = dropped
  await r.draft.home()
  expect(r.cleared()).toBe(1)
  // An unsent draft that merely reads the same is the person's own.
  box = dropped
  await r.draft.home()
  expect(r.cleared()).toBe(1)
})
