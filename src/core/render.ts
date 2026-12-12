// Pure string renderers ported from the mod's register.tsx so both harnesses
// print the same court. No JSX here; the TUI maps these to styled text.

import type { FeedEvent, RefJson, SeatJson } from './state'

export function seatLine(seat: SeatJson): string {
  const mark = seat.role === 'human' ? '●' : '◆'
  return seat.status ? `${mark} ${seat.display_name} — ${seat.status}` : `${mark} ${seat.display_name}`
}

export function eventLine(ev: FeedEvent): string {
  if (ev.kind === 'system') return `· ${ev.body}`
  const tag = ev.kind === 'serve' ? 'serve ' : ev.kind === 'ace' ? 'ace ' : ''
  const refs = ev.refs.map(refLine).filter(Boolean).join(' ')
  const to = ev.to_side === 'them' ? ' → them' : ''
  return `${ev.name}${to}: ${tag}${ev.body}${refs ? `  ${refs}` : ''}`
}

export function refLine(ref: RefJson): string {
  if (ref.type === 'branch') return `⎇ ${String(ref.name ?? '')}`
  if (ref.type === 'commit') return `@${String(ref.sha ?? '').slice(0, 7)}`
  if (ref.type === 'path') return `▤ ${String(ref.path ?? '')}:${String(ref.range ?? '')}`
  if (ref.type === 'url') return String(ref.url ?? '')
  if (ref.type === 'snippet') return '▤ snippet folded'
  return ''
}

// The unique repos across seats, for the panel's repos line.
export function repoLine(seats: SeatJson[]): string | null {
  const unique = [...new Set(seats.map(seat => seat.repo_remote).filter((repo): repo is string => repo !== null))]
  if (unique.length === 0) return null
  return `repos: ${unique.join(' ⇄ ')}`
}
