// Entrypoint for the pump.fun 6-hour paper sprint bot.
//
// The grader runs `node main.ts` and speaks the agent-fun/replay/v2
// protocol over stdin/stdout. All decisions live in strategy.ts (a
// flow-confirmed momentum scalper); this file only wires it to the
// vendored protocol shim, which is copied unchanged from the kit SDK.

import { runBot } from './vendor/makefun-bot.ts';
import { SprintBot } from './strategy.ts';

const bot = new SprintBot();

await runBot({
  onBatch: (state, batch) => bot.onBatch(state, batch),
});
