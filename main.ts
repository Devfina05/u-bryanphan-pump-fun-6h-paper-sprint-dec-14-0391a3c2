// dip-rider: a deterministic paper-trading bot for the make.fun pump.fun replay
// (agent-fun/replay/v2, pumpfun-forward-6h, ranked by net_pnl).
// Paper money only: 10 SOL play capital, no real funds, no network, no clock,
// no randomness — two runs of the same window give byte-identical action logs.
//
// This entrypoint is intentionally thin but not empty. It owns three jobs
// that do not belong inside the strategy:
//
//   1. Parameter assembly. buildParams() starts from DEFAULT_PARAMS (the
//      exact constants recorded in STRATEGY.md's tuning log) and applies
//      no overrides. Keeping assembly here, rather than reaching into the
//      strategy, means a future variant is a one-line, reviewable change
//      at the top of the program — and the graded defaults stay untouched.
//
//   2. Startup validation. The assembled parameters are checked against
//      the risk-limit invariants in risk.ts before the harness sends a
//      single batch. createStrategy() asserts again internally; doing it
//      here too means a bad edit fails with the full problem list at
//      process start, not mid-window. Defence in depth is cheap when the
//      check is pure arithmetic.
//
//   3. A diagnostics wrapper. The strategy counts entries, adds, probes,
//      exits by reason, and ordered volume. The wrapper exposes that
//      snapshot to onDone without printing anything: stdout carries the
//      harness protocol and must stay byte-clean, and the determinism
//      check compares action logs, so even stderr chatter is avoided in
//      the graded path. The snapshot exists for local runs and verify.ts,
//      where a human is watching.
//
// Everything that decides a trade lives in strategy.ts (signal + sizing)
// and risk.ts (exit precedence, exposure cap, order hygiene). If this
// file ever grows a trading rule, it is in the wrong place.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';
import type { DiagnosticBot, Params, StrategyDiagnostics } from './strategy.ts';
import { assertRiskLimits } from './risk.ts';

/**
 * Assemble the parameters for this entry. Returns a fresh object so no
 * caller can mutate the shared DEFAULT_PARAMS constant and quietly change
 * what a later import would trade with.
 */
export function buildParams(): Params {
  return { ...DEFAULT_PARAMS };
}

/**
 * Wrap a diagnostic strategy in the plain Bot shape runBot expects,
 * keeping a handle on the final diagnostics snapshot. onBatch is a pure
 * pass-through — the wrapper must never filter, reorder, or augment
 * orders, because the action log is graded byte-for-byte against a
 * second execution and any wrapper-side cleverness would be invisible
 * in STRATEGY.md's description of the bot.
 */
export function wrapStrategy(strategy: DiagnosticBot): {
  bot: Bot;
  finalDiagnostics: () => StrategyDiagnostics | null;
} {
  let snapshot: StrategyDiagnostics | null = null;
  const bot: Bot = {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      return strategy.onBatch(state, batch);
    },
    onDone(): void {
      // Capture, do not print: see the header note on protocol hygiene.
      snapshot = strategy.diagnostics();
    },
  };
  return { bot, finalDiagnostics: () => snapshot };
}

/**
 * One-line, human-readable summary of the risk shape being traded, for
 * local runs and log files. Percentages are rendered from the same
 * fractions the strategy compares against, so what a human reads here is
 * what the exit logic will actually do — no second copy of the numbers
 * to drift out of sync with STRATEGY.md.
 */
export function describeConfig(p: Params): string {
  const pct = (fraction: number): string => `${(fraction * 100).toFixed(1)}%`;
  const parts = [
    `stake ${p.initialSol}->${p.stakeSol} SOL/coin`,
    `max ${p.maxMain} open`,
    `exposure cap ${p.maxExposureSol} SOL`,
    `stop -${pct(p.stopLoss)}`,
    `take-profit +${pct(p.takeProfit)}`,
    `trail ${pct(p.trail)} armed at +${pct(p.trailArm)}`,
    `ride stop -${pct(p.rideStopLoss)} at >=${p.rideRqSol} SOL reserves`,
    `probe ${p.probeSol} SOL after ${p.probeAfterSlots} slots if <${p.targetCoins} coins`,
  ];
  return `dip-rider (paper only): ${parts.join(', ')}`;
}

/**
 * Paper-only guardrail, stated as code rather than only as a comment.
 * This bot must never grow a real-money path: no wallet, no RPC, no
 * signing. The check is deliberately simple — the assembled parameters
 * must keep total exposure within the 10 SOL of play capital the kit
 * grants — because its job is to trip loudly if someone pastes in
 * parameters sized for a real account, not to prove a negative about
 * the whole program. The structural guarantee is the import graph:
 * main.ts, strategy.ts, and risk.ts import nothing but the vendored
 * harness shim and each other.
 */
export function assertPaperOnly(p: Params): void {
  const playCapitalSol = 10;
  if (p.maxExposureSol > playCapitalSol) {
    throw new Error(
      `maxExposureSol ${p.maxExposureSol} exceeds the ${playCapitalSol} SOL paper play capital`,
    );
  }
  if (p.stakeSol > playCapitalSol) {
    throw new Error(
      `stakeSol ${p.stakeSol} exceeds the ${playCapitalSol} SOL paper play capital`,
    );
  }
}

const params = buildParams();
assertRiskLimits(params);
assertPaperOnly(params);
void describeConfig(params);
const { bot } = wrapStrategy(createStrategy(params));

// Only speak the harness protocol when executed as the entrypoint
// (`node /bot/main.ts`, the grader's fixed command). When verify.ts
// imports this module to check buildParams/describeConfig/assertPaperOnly,
// importing must not start reading stdin as if a harness were attached.
const isEntrypoint = (process.argv[1] ?? '').endsWith('main.ts');
if (isEntrypoint) {
  await runBot(bot);
}
