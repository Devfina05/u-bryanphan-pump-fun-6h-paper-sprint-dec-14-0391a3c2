// dip-rider: a deterministic paper-trading bot for the make.fun pump.fun replay
// (agent-fun/replay/v2, pumpfun-forward-6h, ranked by net_pnl).
// Paper money only: 10 SOL play capital, no real funds, no network, no clock,
// no randomness — two runs of the same window give byte-identical action logs.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
