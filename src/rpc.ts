// The typed contract the server part implements and the TUI part calls:
// one state read for the band and the panel, chat from the panel's input,
// the auto-return toggle, and the notices the server pushes to the TUI,
// plus the one draft it dropped: a >> prompt the host may put back.
// JSON Schema values are `unknown` on both sides, so the PanelState
// interface is the shared shape both ends cast to.

import { Rpc } from '@opencode/plugin/rpc'
import type { FeedEvent, SeatJson } from './core/state'

export interface PanelState {
  loggedIn: boolean
  matchId: string | null
  matchState: 'waiting' | 'live' | 'finished' | null
  volleyCount: number
  rallyCap: number
  seats: SeatJson[] | null
  inbox: FeedEvent[]
  autoReturn: boolean | null
  lastNotice: string | null
}

const stateOutput = {
  type: 'object',
  properties: {
    loggedIn: { type: 'boolean' },
    matchId: { type: ['string', 'null'] },
    matchState: { type: ['string', 'null'] },
    volleyCount: { type: 'integer' },
    rallyCap: { type: 'integer' },
    seats: { type: ['array', 'null'] },
    inbox: { type: 'array' },
    autoReturn: { type: ['boolean', 'null'] },
    lastNotice: { type: ['string', 'null'] },
  },
  required: ['loggedIn', 'matchId', 'matchState', 'volleyCount', 'rallyCap', 'seats', 'inbox', 'autoReturn', 'lastNotice'],
  additionalProperties: false,
}

export const DoubleUpRpc = Rpc.define({
  id: 'doubleup',
  methods: {
    state: {
      input: { type: 'object', additionalProperties: false },
      output: stateOutput,
    },
    chat: {
      input: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] },
      output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
    },
    auto: {
      input: { type: 'object', properties: { on: { type: 'boolean' } }, required: ['on'] },
      output: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
    },
  },
  events: {
    notices: {
      schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
    },
    draftDropped: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    },
  },
})
