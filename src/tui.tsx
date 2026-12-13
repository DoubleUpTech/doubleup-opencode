// The Double Up TUI part: a court status band above the composer, a court
// panel beside the transcript, the /court command, attention when a serve
// lands, and the box cleanup after a >> chat. All state arrives through the
// DoubleUpRpc from the server part; the engine owns the logic.

import { Plugin } from '@opencode/plugin/tui'
import type { Context } from '@opencode/plugin/tui/plugin'
import type { PanelInput } from '@opencode/plugin/tui/context'
import { For, Match, Show, Switch, createEffect, createMemo, createSignal } from 'solid-js'
import { trackDroppedDraft } from './draft'
import { DoubleUpRpc } from './rpc'
import { eventLine, repoLine, seatLine } from '@doubleuptech/doubleup-core'
import type { FeedEvent, PanelState, SeatJson } from '@doubleuptech/doubleup-core'

const REFRESH_MS = 3000
const NOTICE_TOAST_MS = 8000
const PANEL_NAME = 'doubleup.court'
const SERVE_NOTICE = 'Double Up serve from '
// The server answers every read with fresh objects. A list memo with this
// `equals` keeps its old array while every row would still read the same,
// so the rows are not rebuilt by a read that changed nothing.
const sameRows =
  <T,>(read: (item: T) => string) =>
  (a: T[], b: T[]) =>
    a.length === b.length && a.every((item, i) => read(item) === read(b[i]))

export default Plugin.define({
  id: 'doubleup.court',
  setup(context) {
    const theme = context.theme
    const muted = () => theme.text.muted
    const usColor = () => theme.text.action.primary.base
    const themColor = () => theme.text.action.secondary.base

    const [state, setState] = createSignal<PanelState | null>(null)

    // The TUI's client is not tied to a location. Every call names this
    // plugin instance's location, read at call time: it is undefined until
    // the TUI resolves its project, and the server would otherwise answer
    // from its own default directory, where the server part may not be
    // loaded.
    const scope = () => ({ location: context.location })
    // The server validates its output against the RPC's JSON schema; the
    // cast narrows what that boundary already proved.
    const rpc = context.client.rpc(DoubleUpRpc)
    const refresh = async (): Promise<void> => {
      try {
        setState((await rpc.state({}, scope())) as PanelState)
      } catch {
        // The server part may not be loaded yet; the next tick retries.
      }
    }
    void refresh()

    // What the band and the panel draw. The slot renders its content once
    // and leaves the updates to reactivity, so every read of the signal
    // sits in a memo or a JSX getter: a value taken in a component body
    // would pin that view to its first paint.
    const live = createMemo(() => {
      const s = state()
      return s !== null && s.matchId !== null && s.matchState !== null && s.matchState !== 'finished'
    })
    const us = createMemo(() => (state()?.seats ?? []).filter(seat => seat.side === 'us'), undefined, {
      equals: sameRows(seatLine),
    })
    const them = createMemo(() => (state()?.seats ?? []).filter(seat => seat.side === 'them'), undefined, {
      equals: sameRows(seatLine),
    })
    const rally = createMemo(() => (state()?.inbox ?? []).slice(-20), undefined, { equals: sameRows(eventLine) })

    // -- status band --------------------------------------------------------

    // The band above the composer: our seats, their seats, the rally count,
    // and the last notice (login URL and code, faults, serve summaries).
    const StatusBand = () => {
      return (
        <box flexDirection="column">
          <Show when={live()}>
            <For each={us()}>{(seat: SeatJson) => <text fg={usColor()}>{seatLine(seat)}</text>}</For>
            <For each={them()}>{(seat: SeatJson) => <text fg={themColor()}>{seatLine(seat)}</text>}</For>
            <text fg={muted()}>{`Rally ${state()?.volleyCount ?? 0}/${state()?.rallyCap ?? 0} — ${state()?.matchState ?? ''}`}</text>
          </Show>
          <Show when={state()?.lastNotice != null}>
            <text fg={muted()}>{state()?.lastNotice ?? ''}</text>
          </Show>
        </box>
      )
    }

    // -- court panel ---------------------------------------------------------

    const askChat = async (): Promise<void> => {
      const body = await context.ui.dialog.prompt({ title: 'Say something to the court', placeholder: 'message' })
      if (body === undefined || body.trim() === '') return
      // RPC output crosses a validated JSON-schema boundary.
      const out = (await rpc.chat({ body }, scope())) as { ok: boolean }
      if (!out.ok) {
        context.ui.toast.show({ title: 'Double Up', message: 'Fault: the court did not take that. Try again.', variant: 'error' })
      }
      await refresh()
    }

    const toggleAuto = async (): Promise<void> => {
      const current = state()?.autoReturn
      await rpc.auto({ on: current !== true }, scope())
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

      const hint = (message: string) => (
        <box flexDirection="column" flexGrow={1}>
          <text fg={muted()}>{message}</text>
        </box>
      )
      const view = createMemo(() => {
        const s = state()
        if (s === null) return 'connecting'
        if (!s.loggedIn) return 'login'
        if (s.matchId === null) return 'no-court'
        return 'court'
      })
      const repos = createMemo(() => repoLine(state()?.seats ?? []))
      return (
        <box flexDirection="column" flexGrow={1}>
          <Switch>
            <Match when={view() === 'connecting'}>{hint('Double Up: connecting to the server part…')}</Match>
            <Match when={view() === 'login'}>{hint('Double Up: not logged in yet. Run /doubleup login.')}</Match>
            <Match when={view() === 'no-court'}>{hint('No court yet. Try /doubleup serve or /doubleup join <invite link>.')}</Match>
            <Match when={view() === 'court'}>
              <box flexDirection="column" flexGrow={1}>
                <text>{`court ${state()?.matchId} · ${state()?.matchState ?? 'fresh'} · Rally ${state()?.volleyCount ?? 0}/${state()?.rallyCap ?? 0}`}</text>
                <Show when={repos() !== null}>
                  <text fg={muted()}>{repos() ?? ''}</text>
                </Show>
                <For each={us()}>{(seat: SeatJson) => <text fg={usColor()}>{seatLine(seat)}</text>}</For>
                <For each={them()}>{(seat: SeatJson) => <text fg={themColor()}>{seatLine(seat)}</text>}</For>
                <For each={rally()}>{(ev: FeedEvent) => <text fg={ev.side === 'us' ? usColor() : themColor()}>{eventLine(ev)}</text>}</For>
                <text fg={muted()}>{`c chat · a auto-return ${state()?.autoReturn === true ? 'on' : 'off'} · f fullscreen`}</text>
              </box>
            </Match>
          </Switch>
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
            // The panel slot lives inside a session; from the home screen
            // the host refuses and says so with false.
            if (!context.ui.panel.open(PANEL_NAME)) {
              context.ui.toast.show({ title: 'Double Up', message: 'Open or start a session first, then run /court.' })
            }
          },
        },
      ],
    }))

    // Every notice refreshes the band and toasts (the toast reaches screens
    // that have no band, like a fresh session); serves also ring for
    // attention when the terminal is out of focus.
    const stopNotices = rpc.events.on('notices', event => {
      // Events arrive from every location; only this court's matter.
      const here = context.location?.directory
      if (here !== undefined && event.location.directory !== here) return
      void refresh()
      const message = event.data['message']
      if (typeof message !== 'string' || message === '') return
      context.ui.toast.show({ title: 'Double Up', message, duration: NOTICE_TOAST_MS })
      if (message.startsWith(SERVE_NOTICE)) {
        void context.attention.notify({
          title: 'Double Up',
          message,
          notification: { when: 'blurred' },
          sound: { name: 'default', when: 'blurred' },
        })
      }
    })

    // A >> prompt goes to the court as chat and never reaches the model: the
    // server part sends it, then refuses the prompt, and the host answers a
    // refusal by putting the prompt back. Only that put-back is cleared; a
    // prompt typed in the meantime is not.
    const draft = trackDroppedDraft({
      settle: () => rpc.state({}, scope()),
      boxText: () => context.renderer.currentFocusedEditor?.plainText ?? null,
      clear: () => context.keymap.dispatch('prompt.clear'),
    })
    // The home screen keeps a refused new-session prompt as its draft and
    // shows it again each time it opens.
    createEffect(() => {
      if (context.ui.router.current().type === 'home') void draft.home()
    })
    const stopDropped = rpc.events.on('draftDropped', event => {
      const here = context.location?.directory
      if (here !== undefined && event.location.directory !== here) return
      const text = event.data['text']
      if (typeof text !== 'string' || text === '') return
      void draft.note(text)
    })

    const timer = setInterval(() => void refresh(), REFRESH_MS)

    return () => {
      clearInterval(timer)
      stopDropped()
      stopNotices()
      disposePanel()
      disposeBand()
    }
  },
})
