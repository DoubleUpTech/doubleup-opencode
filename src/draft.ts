// The box after a >> chat. The server part sends the chat and then refuses
// the prompt, which is what keeps it from the model; the host answers a
// refusal by putting the prompt back in the box — the draft the mod clears
// on its side. The host restores only into an empty box, so whatever is in
// the box afterwards is either that draft or the person's own typing, and
// only the exact draft is cleared.

export interface DroppedDraftHost {
  // One round trip to the server part before the box is read. The refusal
  // that puts the prompt back is written before the dropped event is
  // published; every observed run had it land first, and the round trip
  // widens that lead.
  readonly settle: () => Promise<unknown>
  // The focused editor's text: null when no editor has focus.
  readonly boxText: () => string | null
  // The host's own clear, which also resets its prompt model. On an empty
  // box it is a request to exit instead.
  readonly clear: () => void
}

// `dropped` is the prompt the server part sent, non-empty. True when the
// box held it and was cleared.
export async function clearRestoredDraft(dropped: string, host: DroppedDraftHost): Promise<boolean> {
  try {
    await host.settle()
  } catch {
    // The server part may be gone; the draft is still the one to clear.
  }
  const text = host.boxText()
  if (text === null || text === '' || text !== dropped) return false
  host.clear()
  return true
}

export interface DroppedDraft {
  // The server part dropped `text`, a non-empty prompt.
  readonly note: (text: string) => Promise<void>
  // The home screen opened.
  readonly home: () => Promise<void>
}

// One dropped prompt across the places the host puts it back. A refusal in
// a session puts the prompt into that session's box, once. A prompt typed
// on the home screen starts a new session instead, and there the host keeps
// it as the home draft, showing it again every time the home screen opens;
// the sweep repeats on each visit until it has cleared the prompt, so that
// an unsent draft which merely reads the same is left alone afterwards.
export function trackDroppedDraft(host: DroppedDraftHost): DroppedDraft {
  let pending: string | null = null
  const sweep = async (): Promise<void> => {
    if (pending === null) return
    if (await clearRestoredDraft(pending, host)) pending = null
  }
  return {
    note: async text => {
      pending = text
      await sweep()
    },
    home: sweep,
  }
}
