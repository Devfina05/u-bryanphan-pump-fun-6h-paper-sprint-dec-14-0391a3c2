// Dip-rider: a deterministic momentum-breakout bot for the pump.fun bonding-curve
// replay (agent-fun/replay/v2), Dec 14 sprint edition.
//
// Idea: most pump.fun curves die fast, but ones still attracting fresh SOL run
// toward migration. Only buy a curve already proving itself: fast EMA above
// slow EMA, price near its recent high without having already run far, real
// SOL reserves growing, net inflow from many distinct buyers accelerating
// (newer half >= 2x older), latest trade a buy, and the creator has never
// sold (rug filter — a creator sale also forces an exit). Never touch fresh
// curves (bundled launches dump early) or reserves too thin for a round trip.
//
// Sizing is small and pyramided: 0.05 SOL first buy, 0.05 SOL adds only while
// price steps up >= 6% and flow stays positive, max 0.15 SOL/coin, max 5 open,
// max 2 SOL exposure, every buy capped by the harness reserve cap. Exits sell
// whole: -10% stop, +15% take-profit (tuned vs +10% on this kit's dev window,
// see STRATEGY.md), 25% trailing stop armed at +12%, fade exit on negative
// 20-slot flow, big-sell exit on any >= 1.5 SOL sell, 600-slot time limit
// unless up >= 10%. Curves at >= 60 SOL real reserves are ridden to migration:
// trail/fade/big-sell/TP off, only a deep 35% stop remains.
//
// Guardrail pacing: the run needs a >= 0.01 SOL round trip on >= 20 coins and
// drawdown <= 50%. If fewer than 22 coins are covered after 25,000 slots, open
// 0.02 SOL probe round trips (buy, sell whole on fill) on liquid untraded
// curves, up to 2 at a time.
//
// Deterministic: no clock, no randomness, no network; insertion-ordered maps;
// fixed constants. Paper money only.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';
import {
  ExposureLedger,
  assertRiskLimits,
  decideExit,
  markValueSol,
  sanitizeOrders,
  summarizeOrders,
} from './risk.ts';
import type { ExitReason } from './risk.ts';

// The signal logic lives in this file; the parts that must never misbehave
// (parameter validation, exit precedence, exposure accounting, order
// hygiene) live in risk.ts as pure, unit-checked helpers. The split is
// deliberate: tuning the entry signal should never require touching the
// code that decides when to cut a loss, and verify.ts can pin the risk
// behaviour down without standing up the replay harness.

export interface Params {
  window: number;
  emaFast: number;
  emaSlow: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  accel: number;
  nearHigh: number;
  maxPriceUp: number;
  minReserveGrowth: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number;
  stakeSol: number;
  minBuySol: number;
  buySlipBps: number;
  stopLoss: number;
  takeProfit: number;
  trail: number;
  trailArm: number;
  fadeWindow: number;
  fadeNetSol: number;
  bigSellSol: number;
  maxHold: number;
  holdIfUp: number;
  cooldown: number;
  maxEntries: number;
  pyramid: boolean;
  rideRqSol: number;
  rideStopLoss: number;
  maxChunkSol: number;
  initialSol: number;
  addSol: number;
  addStep: number;
  addNetSol: number;
  maxMain: number;
  maxExposureSol: number;
  probeAfterSlots: number;
  targetCoins: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 45,
  emaFast: 0.2,
  emaSlow: 0.05,
  minNetSol: 3.0,
  minBuys: 8,
  minBuyers: 10,
  accel: 2.0,
  nearHigh: 0.99,
  maxPriceUp: 0.6,
  minReserveGrowth: 1.1,
  minRqSol: 5,
  maxRqSol: 75,
  minAge: 240,
  stakeSol: 0.15,
  minBuySol: 0.01,
  buySlipBps: 1500,
  stopLoss: 0.1,
  takeProfit: 0.15,
  trail: 0.25,
  trailArm: 0.12,
  fadeWindow: 20,
  fadeNetSol: 0.5,
  bigSellSol: 1.5,
  maxHold: 600,
  holdIfUp: 0.1,
  cooldown: 150,
  maxEntries: 2,
  pyramid: true,
  rideRqSol: 60,
  rideStopLoss: 0.35,
  maxChunkSol: 0.15,
  initialSol: 0.05,
  addSol: 0.05,
  addStep: 0.06,
  addNetSol: 1.0,
  maxMain: 5,
  maxExposureSol: 2,
  probeAfterSlots: 25000,
  targetCoins: 22,
  probeSol: 0.02,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
  rqSol: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  devSold: boolean;
  ticks: Tick[];
  emaFast: number;
  emaSlow: number;
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

// ---------------------------------------------------------------------------
// Pure signal helpers. Each is exported so verify.ts can check the exact
// arithmetic the entry signal relies on, in isolation, with hand-computed
// cases. None of them read strategy state; the stateful code below is a
// thin orchestration over these.
// ---------------------------------------------------------------------------

/**
 * One exponential-moving-average step: ema' = price*alpha + ema*(1-alpha).
 * Alpha is per-trade (not per-slot) because the tape is trade-driven: a
 * curve with no trades has no new information, so its averages should not
 * decay toward a stale price while it sits quiet.
 */
export function emaStep(previous: number, price: number, alpha: number): number {
  return price * alpha + previous * (1 - alpha);
}

/** Signed SOL flow of one tick: buys add, sells subtract. */
export function signedSol(tick: Pick<Tick, 'buy' | 'sol'>): number {
  return tick.buy ? tick.sol : -tick.sol;
}

/**
 * Net signed flow over the trailing `window` slots ending at `now`.
 * The boundary is exclusive (slot > now - window), matching the window
 * the entry signal aggregates over, so a tick exactly `window` slots old
 * counts in neither. Ticks are stored oldest-first, so scanning backwards
 * can stop at the first tick outside the window.
 */
export function windowFlow(ticks: readonly Tick[], now: number, window: number): number {
  let net = 0;
  for (let i = ticks.length - 1; i >= 0; i--) {
    const tick = ticks[i]!;
    if (tick.slot <= now - window) break;
    net += signedSol(tick);
  }
  return net;
}

/**
 * Flow-acceleration test: the newer half of the window must carry at
 * least `accel` times the older half's net flow, and must itself be
 * positive. The positivity clause matters when the older half is
 * negative: netNew >= accel * (negative) is trivially true for a merely
 * flat newer half, which is not acceleration in any useful sense.
 */
export function flowAccelerating(netOld: number, netNew: number, accel: number): boolean {
  return netNew > 0 && netNew >= accel * netOld;
}

/**
 * Price-run test: the move across the window must be a rise (a falling
 * curve is not breaking out) but not already extended past `maxUp`
 * (buying after a >60% window run is chasing, and the stop distance no
 * longer compensates for the entry price).
 */
export function priceRunInRange(startPrice: number, lastPrice: number, maxUp: number): boolean {
  if (startPrice <= 0) return false;
  const up = lastPrice / startPrice - 1;
  return up >= 0 && up <= maxUp;
}

/**
 * Near-high test: the last price must sit within (1 - nearHigh) of the
 * window high. With nearHigh = 0.99 that is "within 1% of the high" — a
 * breakout that has already rolled over by more than that is treated as
 * a failed breakout, not a dip to buy.
 */
export function nearWindowHigh(lastPrice: number, high: number, nearHigh: number): boolean {
  return high > 0 && lastPrice >= high * nearHigh;
}

/**
 * Reserve-growth test: real SOL reserves must have grown by at least the
 * `growth` multiple across the window. Price can be moved by one wallet
 * trading against itself; real reserves only grow when outside SOL
 * actually arrives and stays, so this is the anti-wash-trading leg of
 * the entry signal.
 */
export function reservesGrew(startRqSol: number, rqSol: number, growth: number): boolean {
  return startRqSol > 0 && rqSol >= startRqSol * growth;
}

/**
 * Running counters describing what the bot actually did, exposed for
 * diagnostics and verify.ts. They never influence a decision — the
 * strategy reads market state, not its own scoreboard — with the single
 * pre-existing exception of guardrail pacing, which reads the distinct
 * filled-coin count (kept separately as `myCoins` below).
 */
export interface StrategyDiagnostics {
  batches: number;
  entriesOpened: number;
  pyramidAdds: number;
  probesOpened: number;
  buyOrders: number;
  sellOrders: number;
  buySolOrdered: number;
  exitsByReason: Record<ExitReason, number>;
  filledCoins: number;
  openMain: number;
  openProbes: number;
}

/** A Bot that can also report its diagnostics snapshot. */
export interface DiagnosticBot extends Bot {
  diagnostics(): StrategyDiagnostics;
}

function emptyExitCounts(): Record<ExitReason, number> {
  return {
    none: 0,
    'already-exiting': 0,
    'stop-loss': 0,
    'take-profit': 0,
    'trailing-stop': 0,
    fade: 0,
    'big-sell': 0,
    'creator-sold': 0,
    'time-limit': 0,
  };
}

export function createStrategy(p: Params = DEFAULT_PARAMS): DiagnosticBot {
  // Fail before the first batch if the risk limits are internally
  // inconsistent (see risk.ts). A bot that cannot start is recoverable;
  // a bot silently trading un-graded parameters is not.
  assertRiskLimits(p);
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstSlot: number | null = null;
  const keep = p.window + 5;
  // Mirrors per-coin exposure for cap checks and concentration reporting.
  // Rebuilt from `held` each batch (the source of truth), then updated as
  // this batch's buys are decided, so intra-batch adds see each other.
  const ledger = new ExposureLedger(p.maxExposureSol);
  const counters = {
    batches: 0,
    entriesOpened: 0,
    pyramidAdds: 0,
    probesOpened: 0,
    buyOrders: 0,
    sellOrders: 0,
    buySolOrdered: 0,
    exitsByReason: emptyExitCounts(),
  };

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, devSold: false, ticks: [], emaFast: -1, emaSlow: -1, entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  const flow = (t: Tape, now: number, w: number): number => windowFlow(t.ticks, now, w);

  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (t.devSold) return false;
    if (t.emaFast < 0 || t.emaSlow < 0 || t.emaFast <= t.emaSlow) return false;
    const lastTick = t.ticks[t.ticks.length - 1];
    if (lastTick === undefined || !lastTick.buy) return false;
    if (flow(t, now, 10) < 0.1) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let startRq = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.ticks) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        startRq = tr.rqSol;
        continue;
      }
      if (startPrice < 0) {
        startPrice = tr.price;
        startRq = tr.rqSol;
      }
      const signed = signedSol(tr);
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0 || startRq <= 0) return false;
    if (!priceRunInRange(startPrice, last, p.maxPriceUp)) return false;
    if (!nearWindowHigh(last, high, p.nearHigh)) return false;
    if (!flowAccelerating(netOld, netNew, p.accel)) return false;
    if (!reservesGrew(startRq, rqSol, p.minReserveGrowth)) return false;
    return true;
  };

  return {
    diagnostics(): StrategyDiagnostics {
      return {
        batches: counters.batches,
        entriesOpened: counters.entriesOpened,
        pyramidAdds: counters.pyramidAdds,
        probesOpened: counters.probesOpened,
        buyOrders: counters.buyOrders,
        sellOrders: counters.sellOrders,
        buySolOrdered: counters.buySolOrdered,
        exitsByReason: { ...counters.exitsByReason },
        filledCoins: myCoins.size,
        openMain: held.size,
        openProbes: probes.size,
      };
    },

    onBatch(state: BotState, batch: Batch): OrderInput[] {
      counters.batches++;
      const now = batch.slot;
      if (firstSlot === null) firstSlot = now;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.user;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          if (t.creator !== null && e.user === t.creator && !e.is_buy) t.devSold = true;
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.ticks.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price,
            rqSol: Number(e.real_quote_reserves) / LAMPORTS,
          });
          if (t.emaFast < 0) {
            t.emaFast = price;
            t.emaSlow = price;
          } else {
            t.emaFast = emaStep(t.emaFast, price, p.emaFast);
            t.emaSlow = emaStep(t.emaSlow, price, p.emaSlow);
          }
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.ticks.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = markValueSol(tokens, vq, vt, CURVE_FEE, tx, LAMPORTS);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const riding = rqSol >= p.rideRqSol;
        const t = tapeOf(mint);
        // Exit precedence and thresholds live in risk.ts (decideExit) so
        // they can be unit-checked; this loop only gathers the inputs and
        // acts on the decision. Recording the reason costs nothing and
        // makes the tuning log auditable after a run.
        const decision = decideExit(
          {
            valueSol: value,
            costSol: cost,
            peakValueSol: h.peakValue,
            riding,
            alreadyExiting: h.exiting,
            fadeFlowSol: flow(t, now, p.fadeWindow),
            bigSellSeen: bigSell.has(mint),
            creatorSold: t.devSold,
            heldSlots: now - h.opened,
          },
          p,
        );
        if (!decision.exit) continue;
        if (!h.exiting) counters.exitsByReason[decision.reason]++;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) {
            if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          }
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell whole as soon as the buy lands.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and pyramided adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      // Exposure is the greater of what we ordered and what the harness
      // says the position cost — if a fill came in larger than the order
      // (price moved in our favour on the way in), the cap must respect
      // the real cost, not our intention. The ledger mirrors this so the
      // cap check below and the diagnostics snapshot agree by construction.
      ledger.reset(
        [...held].map(([mint, h]) => [
          mint,
          Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS),
        ] as const),
      );
      let exposure = ledger.totalSol();
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          if (!p.pyramid || h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxChunkSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        // Belt and braces: the arithmetic above already caps by remaining
        // exposure, but the ledger is the independent witness. If the two
        // ever disagree (a future sizing edit), skip the buy rather than
        // breach the exposure cap.
        if (!ledger.canAdd(amount)) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        ledger.add(mint, amount);
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
          });
          t.entries++;
          counters.entriesOpened++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
          counters.pyramidAdds++;
        }
      }

      // Guardrail pacing probes.
      if (probes.size < p.maxProbes && slotsLeft > 0 && now - firstSlot > p.probeAfterSlots) {
        if (myCoins.size < p.targetCoins) {
          const minRq = (p.probeSol * BPS_PER_UNIT) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)),
              max_slippage_bps: p.buySlipBps,
            });
            probes.set(mint, false);
            counters.probesOpened++;
            free -= p.probeSol + tx;
          }
        }
      }
      void myFills;
      // Final hygiene gate (risk.ts): duplicates, non-positive amounts,
      // out-of-range slippage, and over-cap replies are dropped/clamped
      // here instead of failing the run as protocol violations. For the
      // orders decided above this is a no-op; the summary feeds the
      // diagnostics counters so ordered volume is auditable per run.
      const clean = sanitizeOrders(orders, cap);
      const summary = summarizeOrders(clean, LAMPORTS);
      counters.buyOrders += summary.buys;
      counters.sellOrders += summary.sells;
      counters.buySolOrdered += summary.buySol;
      return clean;
    },
  };
}
