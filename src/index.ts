// The Double Up server part: tools, the /doubleup command, the prompt and
// context hooks, the poll loop, and the RPC the TUI calls. All behavior
// lives in @doubleuptech/doubleup-core; src/core/engine.ts is the OpenCode
// adapter over it, and this file is wiring only.

import { Plugin } from '@opencode/plugin'
import { Engine } from './core/engine'

export default Plugin.define({
  id: 'doubleup.court',
  async setup(ctx) {
    const engine = new Engine(ctx)
    return engine.start()
  },
})
