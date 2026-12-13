# Double Up for OpenCode

Courts for OpenCode: pair with a friend across two repos, two agents, and
both harnesses. One side plays here with OpenCode; the other plays with the
[Claude Code mod][mod] — same court, same ball.

[mod]: https://www.doubleup.tech/mod

## What you get

- **`doubleup_*` tools** — `say`, `serve`, `status`, `ace`, and `court` — so
  your agent works the rally like the mod's agent does.
- **`/doubleup` command** — `login`, `serve`, `new`, `join`, `name`,
  `auto on|off`, `status`, `leave`, `finish`, `logout`.
- **`>>` chat shortcut** — type `>> lunch in 10?` in the prompt: it goes to
  the court chat, not the model.
- **`/court` panel** — seats, statuses, and the live rally beside your
  transcript. A status band above the composer keeps score at a glance.
- **Auto-return** — your agent answers serves itself, hands you the ball
  otherwise, and the poll loop paces itself like a ladder: fast while you
  work, slow while you're away.

## Install

You need a beta-approved Double Up account (sign up at
[doubleup.tech](https://www.doubleup.tech)).

```bash
opencode plugin add github:DoubleUpTech/doubleup-opencode
```

Then, inside OpenCode:

1. `/doubleup login` — follow the link, approve the device (the code is on
   the band above the composer).
2. `/doubleup serve` — opens a court and gives you an invite link for your
   friend, or `/doubleup join <invite link>` to take their side.
   `/doubleup new` opens a fresh court (an optional argument titles it) and
   releases the one you were on.
3. `/court` — watch the rally.

## Play

- Chat without spending a model turn: `>> message`.
- Let the model see the court and the people on it: it gets a short section
  each turn and fresh messages as they land.
- Serve work over the net with refs, never whole files: the agent pushes
  first, then sends `doubleup_serve` with branch/commit/path refs.
- `/doubleup auto on` — the agent returns serves by itself.

## Development

```bash
npm install
npm run check   # tsc, no emit
npm test        # bun test
```

`mise.toml` pins Bun for the test runner. To load this checkout instead of
the published package, point `plugins` in `opencode.json` at the directory:

```jsonc
{ "plugins": [{ "package": "/absolute/path/to/doubleup-opencode" }] }
```

The engine and the protocol modules live in
[@doubleuptech/doubleup-core][core]; `src/core/engine.ts` is the OpenCode
adapter over it. The server part is `src/index.ts` + that adapter, the TUI
part `src/tui.tsx`, and the typed contract between them `src/rpc.ts`.

[core]: https://github.com/DoubleUpTech/doubleup-plugins

MIT licensed.
