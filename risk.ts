// Risk guards for the dip-rider paper bot.
//
// Why this module exists, separately from strategy.ts: the entry signal is
// the interesting, tunable part of the bot, but the parts that must never
// misbehave are boring and deserve to be isolated, named, and unit-checked
// (see verify.ts):
//
//   1. Parameter sanity. A typo'd constant (a negative stop, an initial
//      stake larger than the per-coin cap, an exposure cap below one
//      position) should fail loudly at startup, before the first batch,
//      instead of silently trading a different strategy than the one that
//      was graded. validateRiskLimits() collects every problem it can find
//      rather than throwing on the first, so one run shows the whole list.
//
//   2. Exit decisions. decideExit() is a pure function of (value, cost,
//      peak, flow, flags). Keeping the precedence order in one place —
//      stop first, then take-profit, trailing, fade, big-sell, creator
//      sale, time limit — means the order in which competing exits win is
//      reviewable at a glance and testable without a harness. The
//      thresholds themselves are passed in; this module owns no tuning.
//
//   3. Exposure accounting. ExposureLedger mirrors what the strategy
//      believes it has at risk, per coin and in total, and answers the two
//      questions sizing asks every batch: how much headroom is left, and
//      would this add breach the cap? It also reports concentration (the
//      largest single-coin share and a Herfindahl index) so a future
//      tuning pass can see whether "max 5 open" is actually diversified
//      or secretly one big bet plus dust.
//
//   4. Order hygiene. sanitizeOrders() is the last gate before orders go
//      to the harness. The strategy should never emit a duplicate, a
//      non-positive amount, or an out-of-range slippage, but if a future
//      edit introduces one, dropping/clamping it here turns a protocol
//      violation (which fails the whole run) into a merely missed trade.
//
// Everything here is deterministic and paper-only: no clock, no randomness,
// no network, no wallet. Amounts are plain SOL numbers (the harness speaks
// lamports; conversion stays in strategy.ts where the caps are known).

import type { OrderInput, Pubkey } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------------------
// Small numeric helpers. These look trivial, and that is the point: every
// guard below funnels through them so "finite and positive" means exactly
// one thing everywhere in the bot.
// ---------------------------------------------------------------------------

/** True only for a real, finite number (rejects NaN and both infinities). */
export function isFiniteNumber(value: number): boolean {
  return typeof value === 'number' && Number.isFinite(value);
}

/** True for a finite number strictly greater than zero. */
export function isPositive(value: number): boolean {
  return isFiniteNumber(value) && value > 0;
}

/** True for a finite number greater than or equal to zero. */
export function isNonNegative(value: number): boolean {
  return isFiniteNumber(value) && value >= 0;
}

/**
 * Clamp `value` into [lo, hi]. A non-finite value clamps to `lo`: when a
 * reserve ratio or a price comes back NaN, the safe reading is "worth
 * nothing / do not trade", never "unbounded".
 */
export function clamp(value: number, lo: number, hi: number): number {
  if (!isFiniteNumber(value)) return lo;
  if (value < lo) return lo;
  if (value > hi) return hi;
  return value;
}

/**
 * Fraction change from `from` to `to` (0.15 means +15%). Returns 0 when the
 * base is not positive, because a return computed off a zero or negative
 * cost basis is meaningless and must not trigger an exit by accident.
 */
export function fractionChange(from: number, to: number): number {
  if (!isPositive(from) || !isFiniteNumber(to)) return 0;
  return to / from - 1;
}

// ---------------------------------------------------------------------------
// Parameter validation
// ---------------------------------------------------------------------------

/**
 * The subset of strategy parameters that are pure risk limits. strategy.ts
 * passes its full Params object; structural typing means the extra signal
 * fields ride along harmlessly.
 */
export interface RiskLimits {
  /** Fraction loss that forces an exit (0.10 = -10%). */
  stopLoss: number;
  /** Fraction gain that banks the position (0 = disabled). */
  takeProfit: number;
  /** Trailing-stop distance from peak value, as a fraction. */
  trail: number;
  /** Gain at which the trailing stop arms. */
  trailArm: number;
  /** Deeper stop used while riding a near-migration curve. */
  rideStopLoss: number;
  /** First buy size, SOL. */
  initialSol: number;
  /** Pyramided add size, SOL. */
  addSol: number;
  /** Per-coin stake cap, SOL. */
  stakeSol: number;
  /** Largest single order chunk, SOL. */
  maxChunkSol: number;
  /** Total exposure cap across all open coins, SOL. */
  maxExposureSol: number;
  /** Smallest buy worth placing, SOL. */
  minBuySol: number;
  /** Guardrail probe size, SOL. */
  probeSol: number;
  /** Buy slippage tolerance, basis points. */
  buySlipBps: number;
  /** Maximum simultaneous main positions. */
  maxMain: number;
  /** Maximum simultaneous guardrail probes. */
  maxProbes: number;
}

/**
 * Collect every way `limits` is internally inconsistent. An empty result
 * means the limits are safe to trade with. The checks encode relationships
 * the strategy silently relies on:
 *
 *   - stops/trails are fractions in (0, 1): a stop >= 1 can never trigger
 *     before the position is worthless, a stop <= 0 exits instantly;
 *   - the ride stop is at least as deep as the normal stop (riding means
 *     tolerating more drawdown, never less);
 *   - sizes nest: minBuy <= initial/add/probe <= stake <= exposure, and no
 *     single chunk exceeds the per-coin cap;
 *   - the exposure cap can hold at least one full position, otherwise the
 *     sizing code would shave every first buy below its intended size;
 *   - slippage is a real bps value the harness will accept;
 *   - position counts are positive integers.
 */
export function validateRiskLimits(limits: RiskLimits): string[] {
  const problems: string[] = [];
  const fraction = (name: string, value: number, allowZero: boolean): void => {
    const ok = allowZero
      ? isNonNegative(value) && value < 1
      : isPositive(value) && value < 1;
    if (!ok) problems.push(`${name} must be a fraction in ${allowZero ? '[0,1)' : '(0,1)'}, got ${value}`);
  };
  fraction('stopLoss', limits.stopLoss, false);
  fraction('takeProfit', limits.takeProfit, true);
  fraction('trail', limits.trail, false);
  fraction('trailArm', limits.trailArm, true);
  fraction('rideStopLoss', limits.rideStopLoss, false);
  if (isFiniteNumber(limits.rideStopLoss) && isFiniteNumber(limits.stopLoss)
      && limits.rideStopLoss < limits.stopLoss) {
    problems.push(`rideStopLoss (${limits.rideStopLoss}) must be >= stopLoss (${limits.stopLoss})`);
  }
  const sol = (name: string, value: number): void => {
    if (!isPositive(value)) problems.push(`${name} must be a positive SOL amount, got ${value}`);
  };
  sol('initialSol', limits.initialSol);
  sol('addSol', limits.addSol);
  sol('stakeSol', limits.stakeSol);
  sol('maxChunkSol', limits.maxChunkSol);
  sol('maxExposureSol', limits.maxExposureSol);
  sol('minBuySol', limits.minBuySol);
  sol('probeSol', limits.probeSol);
  if (limits.initialSol > limits.stakeSol) {
    problems.push(`initialSol (${limits.initialSol}) exceeds stakeSol (${limits.stakeSol})`);
  }
  if (limits.addSol > limits.stakeSol) {
    problems.push(`addSol (${limits.addSol}) exceeds stakeSol (${limits.stakeSol})`);
  }
  if (limits.maxChunkSol > limits.stakeSol) {
    problems.push(`maxChunkSol (${limits.maxChunkSol}) exceeds stakeSol (${limits.stakeSol})`);
  }
  if (limits.stakeSol > limits.maxExposureSol) {
    problems.push(`stakeSol (${limits.stakeSol}) exceeds maxExposureSol (${limits.maxExposureSol})`);
  }
  if (limits.minBuySol > limits.initialSol) {
    problems.push(`minBuySol (${limits.minBuySol}) exceeds initialSol (${limits.initialSol})`);
  }
  if (limits.probeSol < limits.minBuySol) {
    problems.push(`probeSol (${limits.probeSol}) is below minBuySol (${limits.minBuySol})`);
  }
  if (!Number.isInteger(limits.buySlipBps) || limits.buySlipBps < 0 || limits.buySlipBps > 10_000) {
    problems.push(`buySlipBps must be an integer in [0,10000], got ${limits.buySlipBps}`);
  }
  if (!Number.isInteger(limits.maxMain) || limits.maxMain < 1) {
    problems.push(`maxMain must be a positive integer, got ${limits.maxMain}`);
  }
  if (!Number.isInteger(limits.maxProbes) || limits.maxProbes < 0) {
    problems.push(`maxProbes must be a non-negative integer, got ${limits.maxProbes}`);
  }
  return problems;
}

/** Throw with the full problem list if the limits are inconsistent. */
export function assertRiskLimits(limits: RiskLimits): void {
  const problems = validateRiskLimits(limits);
  if (problems.length > 0) {
    throw new Error(`invalid risk limits:\n  - ${problems.join('\n  - ')}`);
  }
}

// ---------------------------------------------------------------------------
// Exit decisions
// ---------------------------------------------------------------------------

/** Why a position is being sold; 'none' means hold. */
export type ExitReason =
  | 'none'
  | 'already-exiting'
  | 'stop-loss'
  | 'take-profit'
  | 'trailing-stop'
  | 'fade'
  | 'big-sell'
  | 'creator-sold'
  | 'time-limit';

/** Everything decideExit needs, and nothing it does not. */
export interface ExitInputs {
  /** Current whole-position value in SOL, net of curve fee and tx fee. */
  valueSol: number;
  /** Cost basis in SOL. */
  costSol: number;
  /** Highest valueSol seen since entry. */
  peakValueSol: number;
  /** True when real reserves are high enough to ride to migration. */
  riding: boolean;
  /** True once an exit order has already been decided for this position. */
  alreadyExiting: boolean;
  /** Net SOL flow over the fade window (negative = money leaving). */
  fadeFlowSol: number;
  /** A single sell at/above the big-sell threshold hit this batch. */
  bigSellSeen: boolean;
  /** The curve creator has sold at some point. */
  creatorSold: boolean;
  /** Slots since the position was opened. */
  heldSlots: number;
}

export interface ExitThresholds {
  stopLoss: number;
  rideStopLoss: number;
  takeProfit: number;
  trail: number;
  trailArm: number;
  fadeNetSol: number;
  maxHold: number;
  holdIfUp: number;
}

export interface ExitDecision {
  exit: boolean;
  reason: ExitReason;
  /** value/cost - 1 at decision time (0 when cost is not positive). */
  returnFraction: number;
}

/**
 * Decide whether to sell the whole position, and why.
 *
 * Precedence is deliberate. The stop-loss is checked first and applies
 * even while riding (with the deeper ride stop): capital preservation
 * outranks every other signal. Take-profit and the trailing stop come
 * next — banking a win beats reacting to flow. Fade / big-sell /
 * creator-sale are "the story broke" exits. The time limit is last: a
 * position that is merely old and flat is the least urgent reason to sell.
 *
 * While riding (reserves near migration) only the deep stop and the time
 * limit remain armed; the whole point of riding is to not be shaken out
 * by ordinary flow noise on the way to migration.
 *
 * Comparisons preserve the strategy's original strictness exactly: the
 * stop triggers strictly below the stop level, take-profit at or above
 * its level, the trail strictly below peak*(1-trail) once the peak has
 * reached the arming gain, fade strictly below -fadeNetSol, and the time
 * limit strictly past maxHold while up less than holdIfUp.
 */
export function decideExit(inputs: ExitInputs, t: ExitThresholds): ExitDecision {
  const ret = fractionChange(inputs.costSol, inputs.valueSol);
  const decide = (reason: ExitReason): ExitDecision => ({
    exit: reason !== 'none',
    reason,
    returnFraction: ret,
  });
  if (inputs.alreadyExiting) return decide('already-exiting');
  const stop = inputs.riding ? t.rideStopLoss : t.stopLoss;
  if (inputs.valueSol < inputs.costSol * (1 - stop)) return decide('stop-loss');
  if (!inputs.riding && t.takeProfit > 0
      && inputs.valueSol >= inputs.costSol * (1 + t.takeProfit)) {
    return decide('take-profit');
  }
  if (!inputs.riding
      && inputs.peakValueSol >= inputs.costSol * (1 + t.trailArm)
      && inputs.valueSol < inputs.peakValueSol * (1 - t.trail)) {
    return decide('trailing-stop');
  }
  if (!inputs.riding && inputs.fadeFlowSol < -t.fadeNetSol) return decide('fade');
  if (!inputs.riding && inputs.bigSellSeen) return decide('big-sell');
  if (!inputs.riding && inputs.creatorSold) return decide('creator-sold');
  if (inputs.heldSlots > t.maxHold
      && inputs.valueSol < inputs.costSol * (1 + t.holdIfUp)) {
    return decide('time-limit');
  }
  return decide('none');
}

/**
 * Whole-position mark value on a constant-product curve, in SOL.
 *
 * Selling `tokens` into reserves (vq, vt) returns tokens*vq/(vt+tokens)
 * lamports of quote before fees — the standard x*y=k sell formula, where
 * the denominator grows by the tokens being sold (price impact). The curve
 * fee and the flat tx fee are then deducted so the mark is what an exit
 * would actually realise, which is the number exit thresholds should be
 * compared against. Degenerate reserves mark to zero rather than NaN.
 */
export function markValueSol(
  tokens: number,
  virtualQuoteLamports: number,
  virtualTokenReserves: number,
  curveFeeFraction: number,
  txFeeSol: number,
  lamportsPerSol: number,
): number {
  if (!isPositive(tokens) || !isPositive(virtualQuoteLamports)
      || !isNonNegative(virtualTokenReserves) || !isPositive(lamportsPerSol)) {
    return 0;
  }
  const grossLamports = (tokens * virtualQuoteLamports) / (virtualTokenReserves + tokens);
  const fee = clamp(curveFeeFraction, 0, 1);
  const tx = isNonNegative(txFeeSol) ? txFeeSol : 0;
  return (grossLamports / lamportsPerSol) * (1 - fee) - tx;
}

// ---------------------------------------------------------------------------
// Exposure ledger
// ---------------------------------------------------------------------------

export interface ExposureSnapshot {
  /** Total SOL at risk across all coins. */
  totalSol: number;
  /** Number of coins with non-zero exposure. */
  coins: number;
  /** Largest single coin's share of total exposure, in [0,1]. */
  largestShare: number;
  /** Herfindahl index of shares, in [0,1]; 1 = everything in one coin. */
  herfindahl: number;
  /** Cap minus total; negative if somehow over the cap. */
  headroomSol: number;
}

/**
 * Per-coin exposure bookkeeping with a hard total cap.
 *
 * The strategy rebuilds/updates this as positions open, pyramid, and
 * close. Amounts are SOL numbers; a tiny epsilon (1e-9 SOL = 1 lamport)
 * is allowed when checking the cap so floating-point dust from summing
 * 0.05-sized chunks cannot block a buy the arithmetic intended to allow —
 * and, symmetrically, cannot let a genuinely over-cap buy through, since
 * one lamport is below the minimum buy size by seven orders of magnitude.
 */
export class ExposureLedger {
  readonly capSol: number;
  private readonly byMint = new Map<Pubkey, number>();

  constructor(capSol: number) {
    if (!isPositive(capSol)) throw new Error(`exposure cap must be positive, got ${capSol}`);
    this.capSol = capSol;
  }

  /** Replace the ledger contents with a fresh per-coin map (batch rebuild). */
  reset(entries: Iterable<readonly [Pubkey, number]>): void {
    this.byMint.clear();
    for (const [mint, sol] of entries) {
      if (isPositive(sol)) this.byMint.set(mint, sol);
    }
  }

  /** Record `sol` of additional exposure on `mint`; returns the new total. */
  add(mint: Pubkey, sol: number): number {
    if (isPositive(sol)) {
      this.byMint.set(mint, (this.byMint.get(mint) ?? 0) + sol);
    }
    return this.totalSol();
  }

  /** Forget a coin entirely (position closed or buy never filled). */
  remove(mint: Pubkey): void {
    this.byMint.delete(mint);
  }

  exposureOf(mint: Pubkey): number {
    return this.byMint.get(mint) ?? 0;
  }

  totalSol(): number {
    let total = 0;
    for (const sol of this.byMint.values()) total += sol;
    return total;
  }

  headroomSol(): number {
    return this.capSol - this.totalSol();
  }

  /** Would adding `sol` stay within the cap (1-lamport epsilon allowed)? */
  canAdd(sol: number): boolean {
    if (!isNonNegative(sol)) return false;
    return this.totalSol() + sol <= this.capSol + 1e-9;
  }

  /**
   * Largest add that respects both the total cap and a per-coin cap:
   * min(requested, headroom, perCoinCap - current exposure on the coin),
   * floored at zero. Sizing code still applies its own reserve/cash caps;
   * this only answers the exposure side.
   */
  maxAddSol(mint: Pubkey, requestedSol: number, perCoinCapSol: number): number {
    const byHeadroom = this.headroomSol();
    const byCoin = perCoinCapSol - this.exposureOf(mint);
    return Math.max(0, Math.min(requestedSol, byHeadroom, byCoin));
  }

  snapshot(): ExposureSnapshot {
    const total = this.totalSol();
    let largest = 0;
    let herfindahl = 0;
    for (const sol of this.byMint.values()) {
      if (sol > largest) largest = sol;
      if (total > 0) {
        const share = sol / total;
        herfindahl += share * share;
      }
    }
    return {
      totalSol: total,
      coins: this.byMint.size,
      largestShare: total > 0 ? largest / total : 0,
      herfindahl,
      headroomSol: this.headroomSol(),
    };
  }
}

// ---------------------------------------------------------------------------
// Order hygiene
// ---------------------------------------------------------------------------

/** SOL notional of a buy order; sells and malformed amounts read as 0. */
export function buyNotionalSol(order: OrderInput, lamportsPerSol: number): number {
  if (order.side !== 'buy' || !isPositive(lamportsPerSol)) return 0;
  const lamports = Number(order.quote_lamports ?? 0n);
  return isPositive(lamports) ? lamports / lamportsPerSol : 0;
}

export interface OrderSummary {
  buys: number;
  sells: number;
  buySol: number;
  /** Distinct mints touched, either side. */
  mints: number;
}

/** Count a batch of orders by side and total buy notional, for diagnostics. */
export function summarizeOrders(orders: readonly OrderInput[], lamportsPerSol: number): OrderSummary {
  const mints = new Set<Pubkey>();
  let buys = 0;
  let sells = 0;
  let buySol = 0;
  for (const order of orders) {
    mints.add(order.mint);
    if (order.side === 'buy') {
      buys++;
      buySol += buyNotionalSol(order, lamportsPerSol);
    } else {
      sells++;
    }
  }
  return { buys, sells, buySol, mints: mints.size };
}

/**
 * Last gate before orders reach the harness:
 *
 *   - drop orders with a missing/empty mint;
 *   - drop buys whose quote amount is not a positive integer lamport count
 *     and sells whose token amount is not positive;
 *   - drop exact side+mint duplicates, keeping the first (the strategy
 *     decides exits before entries, so "first" is the higher-priority
 *     order if a duplicate ever appears);
 *   - clamp slippage into the harness-legal [0, 10000] bps range instead
 *     of letting an out-of-range value fail the whole run;
 *   - truncate to the per-batch order cap, preserving decision order.
 *
 * For the orders the current strategy emits this is a no-op — same orders,
 * same order, same amounts — which verify.ts pins down. It exists so a
 * future strategy edit fails soft (a dropped order) rather than hard
 * (a protocol violation that zeroes the run).
 */
export function sanitizeOrders(orders: readonly OrderInput[], cap: number): OrderInput[] {
  const limit = Number.isInteger(cap) && cap > 0 ? cap : 0;
  const seen = new Set<string>();
  const clean: OrderInput[] = [];
  for (const order of orders) {
    if (clean.length >= limit) break;
    if (typeof order.mint !== 'string' || order.mint.length === 0) continue;
    const key = `${order.side}:${order.mint}`;
    if (seen.has(key)) continue;
    if (order.side === 'buy') {
      const lamports = order.quote_lamports;
      if (lamports === undefined || BigInt(lamports) <= 0n) continue;
    } else {
      const tokens = order.token_amount;
      if (tokens === undefined || BigInt(tokens) <= 0n) continue;
    }
    seen.add(key);
    const bps = order.max_slippage_bps;
    if (bps === undefined || (Number.isInteger(bps) && bps >= 0 && bps <= 10_000)) {
      clean.push(order);
    } else {
      clean.push({ ...order, max_slippage_bps: Math.round(clamp(bps, 0, 10_000)) });
    }
  }
  return clean;
}
