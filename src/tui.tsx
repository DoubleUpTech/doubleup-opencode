// The Double Up TUI part: a court status band above the composer, a court
// panel beside the transcript, the /court command, and attention when a
// serve lands. All state arrives through the DoubleUpRpc from the server
// part; the engine owns the logic, this part only renders.

import { Plugin } from '@opencode/plugin/tui'
import type { Context } from '@opencode/plugin/tui/plugin'
import type { PanelInput } from '@opencode/plugin/tui/context'
import { For, Show, createSignal } from 'solid-js'
import { DoubleUpRpc } from './rpc'
import type { PanelState } from './rpc'
import { eventLine, repoLine, seatLine } from './core/render'
import type { FeedEvent, SeatJson } from './core/state'

const REFRESH_MS = 3000
const PANEL_NAME = 'doubleup.court'

export default Plugin.define({
  id: 'doubleup.court',
  setup(context) {
    const theme = context.theme
    const muted = () => theme.text.muted
    const usColor = () => theme.text.action.primary.base
    const themColor = () => theme.text.action.secondary.base

    const [state, setState] = createSignal<PanelState | null>(null)

    // The server validates its output against the RPC's JSON schema; the
    // cast narrows what that boundary already proved.
    const rpc = context.client.rpc(DoubleUpRpc)
    const refresh = async (): Promise<void> => {
      try {
        setState((await rpc.state({})) as PanelState)
      } catch {
        // The server part may not be loaded yet; the next tick retries.
      }
    }
    void refresh()

    // -- status band --------------------------------------------------------

    // The band above the composer: our seats, their seats, the rally count,
    // and the last notice (login URL and code, faults, serve summaries).
    const StatusBand = () => {
      const s = state()
      return (
        <box flexDirection="column">
          <Show when={s !== null && s.matchId !== null && s.matchState !== null && s.matchState !== 'finished'}>
            <For each={s?.seats?.filter(seat => seat.side === 'us') ?? []}>{(seat: SeatJson) => <text fg={usColor()}>{seatLine(seat)}</text>}</For>
            <For each={s?.seats?.filter(seat => seat.side === 'them') ?? []}>{(seat: SeatJson) => <text fg={themColor()}>{seatLine(seat)}</text>}</For>
            <Show when={s?.matchState !== null && s !== null}>
              <text fg={muted()}>{`Rally ${s?.volleyCount ?? 0}/${s?.rallyCap ?? 0} — ${s?.matchState ?? ''}`}</text>
            </Show>
          </Show>
          <Show when={s?.lastNotice != null && s.lastNotice !== ''}>
            <text fg={muted()}>{s?.lastNotice ?? ''}</text>
          </Show>
        </box>
      )
    }

    // -- court panel ---------------------------------------------------------

    const askChat = async (): Promise<void> => {
      const body = await context.ui.dialog.prompt({ title: 'Say something to the court', placeholder: 'message' })
      if (body === undefined || body.trim() === '') return
      // RPC output crosses a validated JSON-schema boundary.
      const out = (await rpc.chat({ body })) as { ok: boolean }
      if (!out.ok) {
        context.ui.toast.show({ title: 'Double Up', message: 'Fault: the court did not take that. Try again.', variant: 'error' })
      }
      await refresh()
    }

    const toggleAuto = async (): Promise<void> => {
      const current = state()?.autoReturn
      await rpc.auto({ on: current !== true })
      await refresh()
    }

    // Ported from the mod's court pane: header, repos, seats, the last
    // rallies, and the key hints. Owns input while open, so its keymap
    // layer lives here and dies with the panel.
    const CourtPanel = (props: { panel: PanelInput }) => {
      context.keymap.layer(() => ({
        commands: [
          { id: 'doubleup.court.chat', title: 'Say something to the court', bind: 'c', run: () => void askChat() },
          { id: 'doubleup.court.auto', title: 'Toggle auto-return', bind: 'a', run: () => void toggleAuto() },
          { id: 'doubleup.court.fullscreen', title: 'Toggle fullscreen', bind: 'f', run: () => props.panel.toggleFullscreen() },
        ],
      }))

      const s = state()
      if (s === null) {
        return (
          <box flexDirection="column" flexGrow={1}>
            <text fg={muted()}>Double Up: connecting to the server part…</text>
          </box>
        )
      }
      if (!s.loggedIn) {
        return (
          <box flexDirection="column" flexGrow={1}>
            <text fg={muted()}>Double Up: not logged in yet. Run /doubleup login.</text>
          </box>
        )
      }
      if (s.matchId === null) {
        return (
          <box flexDirection="column" flexGrow={1}>
            <text fg={muted()}>No court yet. Try /doubleup serve or /doubleup join {'<invite link>'}.</text>
          </box>
        )
      }
      const seats = s.seats ?? []
      const us = seats.filter(seat => seat.side === 'us')
      const them = seats.filter(seat => seat.side === 'them')
      const rally = s.inbox.slice(-20)
      const repos = repoLine(seats)
      return (
        <box flexDirection="column" flexGrow={1}>
          <text>{`court ${s.matchId} · ${s.matchState ?? 'fresh'} · Rally ${s.volleyCount}/${s.rallyCap}`}</text>
          <Show when={repos !== null}>
            <text fg={muted()}>{repos ?? ''}</text>
          </Show>
          <For each={us}>{(seat: SeatJson) => <text fg={usColor()}>{seatLine(seat)}</text>}</For>
          <For each={them}>{(seat: SeatJson) => <text fg={themColor()}>{seatLine(seat)}</text>}</For>
          <For each={rally}>{(ev: FeedEvent) => <text fg={ev.side === 'us' ? usColor() : themColor()}>{eventLine(ev)}</text>}</For>
          <text fg={muted()}>{`c chat · a auto-return ${s.autoReturn === true ? 'on' : 'off'} · f fullscreen`}</text>
        </box>
      )
    }

    // -- wiring ---------------------------------------------------------------

    const disposeBand = context.ui.slot({
      append: 'session.composer.top',
      render: () => <StatusBand />,
    })

    const disposePanel = context.ui.slot({
      append: 'session.panel',
      render: (panel: PanelInput) => (
        <Show when={panel.name === PANEL_NAME}>
          <CourtPanel panel={panel} />
        </Show>
      ),
    })

    context.keymap.layer(() => ({
      mode: 'global',
      commands: [
        {
          id: 'doubleup.court.open',
          title: 'Open the Double Up court panel',
          slash: { name: 'court' },
          run: () => {
            context.ui.panel.open(PANEL_NAME)
          },
        },
      ],
    }))

    // Every notice refreshes the band; serves also ring for attention when
    // the terminal is out of focus.
    const stopNotices = rpc.events.on('notices', event => {
      void refresh()
      const message = event.data['message']
      if (typeof message !== 'string' || message === '') return
      if (/serve/i.test(message)) {
        void context.attention.notify({
          title: 'Double Up',
          message,
          notification: { when: 'blurred' },
          sound: { name: 'default', when: 'blurred' },
        })
      }
    })

    const timer = setInterval(() => void refresh(), REFRESH_MS)

    return () => {
      clearInterval(timer)
      stopNotices()
      disposePanel()
      disposeBand()
    }
  },
})
