// Pump.fun 6H Paper Sprint (Dec 15) entry: strong-coin momentum bot.
// The grader runs this as `node main.ts`; the replay shim is vendored beside it.
// On hello the bot just waits for batches; each batch it answers with the orders
// its strategy decides on that slot (see strategy.ts for the rules).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
