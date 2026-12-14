// verify.ts — local checks for the dip-rider paper bot. Run: node verify.ts
//
// What this covers, and why: the graded behaviour (net PnL on a fresh
// 6-hour window) cannot be checked locally, but every deterministic
// building block under it can. This file pins down, with hand-computed
// cases:
//
//   - risk-limit validation (the defaults pass; each broken relationship
//     is reported, by name);
//   - exit precedence and threshold strictness in decideExit, including
//     the riding-to-migration exceptions;
//   - the constant-product mark formula against arithmetic done by hand;
//   - exposure-ledger cap/headroom/concentration accounting;
//   - order hygiene: sanitizeOrders is a no-op on well-formed strategy
//     output and drops/clamps malformed orders instead of passing them
//     to the harness as protocol violations;
//   - the pure signal helpers (EMA step, window flow boundary, flow
//     acceleration, price-run range, near-high, reserve growth);
//   - entrypoint assembly (buildParams is a defensive copy, the config
//     summary renders the real fractions, the paper-only guard trips on
//     real-account-sized parameters);
//   - a fresh strategy's diagnostics start at zero and an empty batch
//     produces no orders.
//
// It deliberately does NOT re-grade the dev window: that is the kit's
// grade-local command (see README.md), and its result is recorded in
// STRATEGY.md exactly as measured. Paper money only; no network, no
// clock, no randomness — the same determinism rules as the bot itself,
// so a failure here is a real failure, never a flake.

import {
  ExposureLedger,
  buyNotionalSol,
  clamp,
  decideExit,
  fractionChange,
  isFiniteNumber,
  isNonNegative,
  isPositive,
  markValueSol,
  sanitizeOrders,
  summarizeOrders,
  validateRiskLimits,
} from './risk.ts';
import type { ExitInputs } from './risk.ts';
import {
  DEFAULT_PARAMS,
  createStrategy,
  emaStep,
  flowAccelerating,
  nearWindowHigh,
  priceRunInRange,
  reservesGrew,
  signedSol,
  windowFlow,
} from './strategy.ts';
import { assertPaperOnly, buildParams, describeConfig } from './main.ts';
import type { OrderInput } from './vendor/makefun-bot.ts';

let checks = 0;
let failures = 0;

function check(name: string, condition: boolean, detail = ''): void {
  checks++;
  if (condition) {
    console.log(`ok ${checks} - ${name}`);
  } else {
    failures++;
    console.log(`FAIL ${checks} - ${name}${detail ? ` (${detail})` : ''}`);
  }
}

function approx(actual: number, expected: number, epsilon = 1e-12): boolean {
  return Math.abs(actual - expected) <= epsilon;
}

// ---------------------------------------------------------------------------
// Numeric helpers
// ---------------------------------------------------------------------------

check('isFiniteNumber rejects NaN', !isFiniteNumber(Number.NaN));
check('isFiniteNumber rejects Infinity', !isFiniteNumber(Number.POSITIVE_INFINITY));
check('isFiniteNumber accepts 0', isFiniteNumber(0));
check('isPositive rejects 0', !isPositive(0));
check('isPositive accepts a lamport in SOL', isPositive(1e-9));
check('isNonNegative accepts 0', isNonNegative(0));
check('isNonNegative rejects negatives', !isNonNegative(-0.01));
check('clamp bounds above', clamp(15_000, 0, 10_000) === 10_000);
check('clamp bounds below', clamp(-5, 0, 10_000) === 0);
check('clamp passes through in-range', clamp(1500, 0, 10_000) === 1500);
check('clamp maps NaN to the low bound', clamp(Number.NaN, 0, 10_000) === 0);
check('fractionChange +15%', approx(fractionChange(0.2, 0.23), 0.15));
check('fractionChange -10%', approx(fractionChange(0.2, 0.18), -0.1));
check('fractionChange off zero cost is 0, not Infinity', fractionChange(0, 1) === 0);

// ---------------------------------------------------------------------------
// Risk-limit validation
// ---------------------------------------------------------------------------

check('default params pass risk validation', validateRiskLimits(DEFAULT_PARAMS).length === 0,
  validateRiskLimits(DEFAULT_PARAMS).join('; '));

const broken = (patch: Partial<typeof DEFAULT_PARAMS>): string[] =>
  validateRiskLimits({ ...DEFAULT_PARAMS, ...patch });

check('negative stop is reported', broken({ stopLoss: -0.1 }).some((s) => s.includes('stopLoss')));
check('stop of 100% is reported', broken({ stopLoss: 1 }).some((s) => s.includes('stopLoss')));
check('ride stop shallower than stop is reported',
  broken({ rideStopLoss: 0.05 }).some((s) => s.includes('rideStopLoss')));
check('initial stake above per-coin cap is reported',
  broken({ initialSol: 0.2 }).some((s) => s.includes('initialSol')));
check('per-coin cap above exposure cap is reported',
  broken({ stakeSol: 3 }).some((s) => s.includes('stakeSol')));
check('chunk above per-coin cap is reported',
  broken({ maxChunkSol: 0.5 }).some((s) => s.includes('maxChunkSol')));
check('probe below minimum buy is reported',
  broken({ probeSol: 0.001 }).some((s) => s.includes('probeSol')));
check('slippage above 10000 bps is reported',
  broken({ buySlipBps: 10_001 }).some((s) => s.includes('buySlipBps')));
check('fractional position count is reported',
  broken({ maxMain: 2.5 }).some((s) => s.includes('maxMain')));
check('zero take-profit (disabled) is allowed', broken({ takeProfit: 0 }).length === 0);
check('multiple problems are all reported at once',
  broken({ stopLoss: -1, maxMain: 0, buySlipBps: -1 }).length >= 3);

// ---------------------------------------------------------------------------
// Exit decisions: precedence and strictness. Cost basis 0.15 SOL throughout
// (a full pyramided position), thresholds are the shipped defaults.
// ---------------------------------------------------------------------------

const baseExit: ExitInputs = {
  valueSol: 0.15,
  costSol: 0.15,
  peakValueSol: 0.15,
  riding: false,
  alreadyExiting: false,
  fadeFlowSol: 0,
  bigSellSeen: false,
  creatorSold: false,
  heldSlots: 10,
};
const exit = (patch: Partial<ExitInputs>) => decideExit({ ...baseExit, ...patch }, DEFAULT_PARAMS);

check('flat position holds', exit({}).reason === 'none' && !exit({}).exit);
check('already-exiting stays exiting', exit({ alreadyExiting: true }).reason === 'already-exiting');
check('-11% hits the stop', exit({ valueSol: 0.15 * 0.89 }).reason === 'stop-loss');
check('exactly -10% does not hit the strict stop',
  exit({ valueSol: 0.15 * 0.9 }).reason === 'none');
check('+15% banks take-profit', exit({ valueSol: 0.15 * 1.15 }).reason === 'take-profit');
check('+14% holds (below take-profit, trail not armed by peak)',
  exit({ valueSol: 0.15 * 1.14, peakValueSol: 0.15 * 1.14 }).reason === 'none');
// Peak +40% then below peak*0.75: value is still above cost, so neither
// the stop nor take-profit can fire — only the armed trail can. (At a
// +20% peak the same fall would breach the -10% stop first, and the stop
// correctly outranks the trail.)
check('trailing stop: peak +40%, now below peak*0.75',
  exit({ valueSol: 0.15 * 1.4 * 0.74, peakValueSol: 0.15 * 1.4 }).reason === 'trailing-stop');
check('trailing stop not armed below +12% peak',
  exit({ valueSol: 0.15 * 1.1 * 0.7, peakValueSol: 0.15 * 1.1 }).reason !== 'trailing-stop');
check('fade exit on -0.6 SOL window flow', exit({ fadeFlowSol: -0.6 }).reason === 'fade');
check('fade boundary -0.5 exactly holds', exit({ fadeFlowSol: -0.5 }).reason === 'none');
check('big-sell exit', exit({ bigSellSeen: true }).reason === 'big-sell');
check('creator-sale exit', exit({ creatorSold: true }).reason === 'creator-sold');
check('time limit: old and flat', exit({ heldSlots: 601 }).reason === 'time-limit');
check('time limit spared when up >= 10% (but TP not reached)',
  exit({ heldSlots: 601, valueSol: 0.15 * 1.11, peakValueSol: 0.15 * 1.11 }).reason === 'none');
check('stop outranks take-profit inputs (precedence)',
  exit({ valueSol: 0.15 * 0.8, bigSellSeen: true, creatorSold: true }).reason === 'stop-loss');
check('take-profit outranks fade (precedence)',
  exit({ valueSol: 0.15 * 1.2, fadeFlowSol: -5 }).reason === 'take-profit');

// Riding to migration: only the deep 35% stop (and time limit) stay armed.
check('riding ignores take-profit', exit({ riding: true, valueSol: 0.15 * 1.5 }).reason === 'none');
check('riding ignores fade/big-sell/creator',
  exit({ riding: true, fadeFlowSol: -5, bigSellSeen: true, creatorSold: true }).reason === 'none');
check('riding tolerates -20% (inside deep stop)',
  exit({ riding: true, valueSol: 0.15 * 0.8 }).reason === 'none');
check('riding deep stop at -36%', exit({ riding: true, valueSol: 0.15 * 0.64 }).reason === 'stop-loss');
check('riding still obeys the time limit when flat',
  exit({ riding: true, heldSlots: 601 }).reason === 'time-limit');
check('return fraction is reported', approx(exit({ valueSol: 0.18 }).returnFraction, 0.2));

// ---------------------------------------------------------------------------
// Mark value: sell 1e6 tokens into vq=30 SOL, vt=1e9 tokens.
// gross = 1e6 * 30e9 / (1e9 + 1e6) lamports = 29,970,029.97... lamports
//       = 0.02997003 SOL; after 1.25% fee = 0.02959540; minus 0.000005 tx.
// ---------------------------------------------------------------------------

const mark = markValueSol(1_000_000, 30e9, 1e9, 0.0125, 0.000005, 1e9);
check('mark value matches hand arithmetic', approx(mark, 0.0295904, 1e-7), `got ${mark}`);
check('mark of zero tokens is -tx only via formula guard', markValueSol(0, 30e9, 1e9, 0.0125, 0, 1e9) === 0);
check('mark with degenerate reserves is 0, not NaN',
  markValueSol(1000, 0, 1e9, 0.0125, 0.000005, 1e9) === 0);
check('bigger sell, worse per-token mark (price impact)',
  markValueSol(10_000_000, 30e9, 1e9, 0, 0, 1e9) / 10
    < markValueSol(1_000_000, 30e9, 1e9, 0, 0, 1e9));

// ---------------------------------------------------------------------------
// Exposure ledger
// ---------------------------------------------------------------------------

const ledger = new ExposureLedger(2);
ledger.add('mintA', 0.15);
ledger.add('mintB', 0.1);
ledger.add('mintA', 0.05);
check('ledger total sums per-coin adds', approx(ledger.totalSol(), 0.3));
check('ledger per-coin exposure', approx(ledger.exposureOf('mintA'), 0.2));
check('ledger headroom', approx(ledger.headroomSol(), 1.7));
check('ledger canAdd within cap', ledger.canAdd(1.7));
check('ledger canAdd rejects over cap', !ledger.canAdd(1.71));
check('ledger canAdd rejects negative', !ledger.canAdd(-0.1));
check('maxAdd respects per-coin cap', approx(ledger.maxAddSol('mintA', 0.15, 0.3), 0.1));
check('maxAdd respects headroom', approx(ledger.maxAddSol('mintC', 5, 5), 1.7));
const snap = ledger.snapshot();
check('snapshot coin count', snap.coins === 2);
check('snapshot largest share', approx(snap.largestShare, 0.2 / 0.3));
check('snapshot herfindahl', approx(snap.herfindahl, (2 / 3) ** 2 + (1 / 3) ** 2));
ledger.remove('mintA');
check('remove forgets a coin', approx(ledger.totalSol(), 0.1) && ledger.exposureOf('mintA') === 0);
ledger.reset([['mintX', 0.15], ['mintY', 0], ['mintZ', -1]]);
check('reset drops non-positive entries', ledger.snapshot().coins === 1);
let ledgerThrew = false;
try { new ExposureLedger(0); } catch { ledgerThrew = true; }
check('non-positive cap throws', ledgerThrew);

// ---------------------------------------------------------------------------
// Order hygiene
// ---------------------------------------------------------------------------

const goodOrders: OrderInput[] = [
  { side: 'sell', mint: 'mintA', token_amount: 12345n, max_slippage_bps: 10_000 },
  { side: 'buy', mint: 'mintB', quote_lamports: 50_000_000n, max_slippage_bps: 1500 },
  { side: 'buy', mint: 'mintC', quote_lamports: 20_000_000n, max_slippage_bps: 1500 },
];
const cleaned = sanitizeOrders(goodOrders, 10);
check('sanitize is a no-op on well-formed orders',
  cleaned.length === 3 && cleaned.every((o, i) => o === goodOrders[i]));

const messy: OrderInput[] = [
  { side: 'buy', mint: 'mintB', quote_lamports: 50_000_000n, max_slippage_bps: 1500 },
  { side: 'buy', mint: 'mintB', quote_lamports: 50_000_000n, max_slippage_bps: 1500 },
  { side: 'buy', mint: 'mintD', quote_lamports: 0n, max_slippage_bps: 1500 },
  { side: 'sell', mint: 'mintE', token_amount: 0n, max_slippage_bps: 10_000 },
  { side: 'buy', mint: '', quote_lamports: 10_000_000n, max_slippage_bps: 1500 },
  { side: 'buy', mint: 'mintF', quote_lamports: 10_000_000n, max_slippage_bps: 99_999 },
];
const sanitized = sanitizeOrders(messy, 10);
check('sanitize drops duplicate side+mint', sanitized.filter((o) => o.mint === 'mintB').length === 1);
check('sanitize drops zero-amount buy and sell',
  !sanitized.some((o) => o.mint === 'mintD' || o.mint === 'mintE'));
check('sanitize drops empty mint', sanitized.every((o) => o.mint.length > 0));
check('sanitize clamps slippage into range',
  sanitized.find((o) => o.mint === 'mintF')?.max_slippage_bps === 10_000);
check('sanitize truncates to the batch cap', sanitizeOrders(goodOrders, 2).length === 2);
check('sanitize with zero cap emits nothing', sanitizeOrders(goodOrders, 0).length === 0);

check('buy notional in SOL', approx(buyNotionalSol(goodOrders[1]!, 1e9), 0.05));
check('sell notional reads as 0', buyNotionalSol(goodOrders[0]!, 1e9) === 0);
const summary = summarizeOrders(goodOrders, 1e9);
check('order summary counts', summary.buys === 2 && summary.sells === 1 && summary.mints === 3);
check('order summary buy SOL', approx(summary.buySol, 0.07));

// ---------------------------------------------------------------------------
// Pure signal helpers
// ---------------------------------------------------------------------------

check('emaStep blends by alpha', approx(emaStep(100, 110, 0.2), 102));
check('emaStep alpha 1 tracks price', emaStep(100, 110, 1) === 110);
check('emaStep alpha 0 freezes', emaStep(100, 110, 0) === 100);
check('signedSol buy positive', signedSol({ buy: true, sol: 0.5 }) === 0.5);
check('signedSol sell negative', signedSol({ buy: false, sol: 0.5 }) === -0.5);

const ticks = [
  { slot: 100, buy: true, sol: 1, user: 'a', price: 1, rqSol: 10 },
  { slot: 110, buy: false, sol: 0.4, user: 'b', price: 1, rqSol: 10 },
  { slot: 120, buy: true, sol: 2, user: 'c', price: 1, rqSol: 10 },
];
check('windowFlow sums signed flow in window', approx(windowFlow(ticks, 120, 45), 2.6));
check('windowFlow boundary is exclusive (slot == now-window excluded)',
  approx(windowFlow(ticks, 145, 45), 1.6));
check('windowFlow empty window is 0', windowFlow(ticks, 1000, 45) === 0);

check('acceleration: newer 2x older passes', flowAccelerating(1, 2, 2));
check('acceleration: newer 1.9x older fails', !flowAccelerating(1, 1.9, 2));
check('acceleration: flat newer half fails even if older negative',
  !flowAccelerating(-3, 0, 2));
check('acceleration: recovery from negative older half passes',
  flowAccelerating(-1, 0.5, 2));

check('price run +30% in range', priceRunInRange(100, 130, 0.6));
check('price run +61% is chasing', !priceRunInRange(100, 161, 0.6));
check('price run negative is not a breakout', !priceRunInRange(100, 99, 0.6));
check('price run flat is in range', priceRunInRange(100, 100, 0.6));
check('near high within 1%', nearWindowHigh(99.5, 100, 0.99));
check('near high rolled over 2%', !nearWindowHigh(98, 100, 0.99));
check('reserves grew 10%', reservesGrew(10, 11, 1.1));
check('reserves grew only 5%', !reservesGrew(10, 10.5, 1.1));

// ---------------------------------------------------------------------------
// Entrypoint assembly and paper-only guard
// ---------------------------------------------------------------------------

const assembled = buildParams();
check('buildParams matches defaults', assembled.takeProfit === DEFAULT_PARAMS.takeProfit
  && assembled.maxExposureSol === DEFAULT_PARAMS.maxExposureSol);
assembled.takeProfit = 0.99;
check('buildParams is a defensive copy', DEFAULT_PARAMS.takeProfit === 0.15);

const description = describeConfig(DEFAULT_PARAMS);
check('describeConfig renders real fractions',
  description.includes('stop -10.0%') && description.includes('take-profit +15.0%'));
check('describeConfig states paper only', description.includes('paper only'));

let paperThrew = false;
try { assertPaperOnly({ ...DEFAULT_PARAMS, maxExposureSol: 50 }); } catch { paperThrew = true; }
check('paper-only guard trips on oversized exposure', paperThrew);
let paperOk = true;
try { assertPaperOnly(DEFAULT_PARAMS); } catch { paperOk = false; }
check('paper-only guard accepts shipped params', paperOk);

// ---------------------------------------------------------------------------
// Fresh strategy: diagnostics at zero, empty batch -> no orders. The state
// stub implements only what onBatch touches on an empty batch; if a future
// edit makes onBatch read more state unconditionally, this stub failing
// loudly is the desired signal to update the check, not to weaken it.
// ---------------------------------------------------------------------------

const strategy = createStrategy();
const fresh = strategy.diagnostics();
check('fresh diagnostics start at zero',
  fresh.batches === 0 && fresh.entriesOpened === 0 && fresh.filledCoins === 0
  && fresh.openMain === 0 && fresh.openProbes === 0);
check('fresh exit counters all zero',
  Object.values(fresh.exitsByReason).every((n) => n === 0));

const emptyState = {
  hello: { caps: { max_orders_per_batch: 10, max_open_positions: 10, max_order_bps_of_real_reserve: 500 } },
  positions: new Map(),
  curves: new Map(),
  pending: new Map(),
  txFeeLamports: () => 5000n,
  freeCashLamports: () => 10_000_000_000n,
  committedPositionCount: () => 0,
  maxBuyLamports: () => 1_000_000_000n,
};
const emptyBatch = { slot: 1000, seq: 1, events: [], fills: [], marks: [] };
// The stub is intentionally partial; cast through unknown for the call.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const noOrders = strategy.onBatch(emptyState as never, emptyBatch as never);
check('empty batch produces no orders', Array.isArray(noOrders) && noOrders.length === 0);
check('batch counter advanced', strategy.diagnostics().batches === 1);

let badParamsThrew = false;
try { createStrategy({ ...DEFAULT_PARAMS, stopLoss: 2 }); } catch { badParamsThrew = true; }
check('createStrategy rejects invalid risk limits at startup', badParamsThrew);

// ---------------------------------------------------------------------------

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.log(`${failures} FAILURE(S)`);
  process.exit(1);
}
console.log('verify: all checks passed (paper only, deterministic)');
