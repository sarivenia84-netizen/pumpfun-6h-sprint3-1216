import { runBot } from './vendor/makefun-bot.ts';
import { strategy } from './strategy.ts';

// The shim owns all protocol I/O; strategy.ts owns every trading decision.
await runBot(strategy);
