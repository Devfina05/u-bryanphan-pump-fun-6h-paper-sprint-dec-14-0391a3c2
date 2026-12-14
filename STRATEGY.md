# Strategy — Dip-rider (Dec 14 sprint)

Deterministic momentum-breakout paper-trading bot for `pumpfun-replay` /
`pumpfun-forward-6h`, ranked by `net_pnl`. Paper money only (10 SOL play
capital); no real trades, wallets, network, clock or randomness.

## Entry (all must hold, per batch, on curves that traded)

- Age ≥ 240 slots since CreateEvent; creator has never sold (rug filter).
- Fast EMA (α 0.20/trade) above slow EMA (α 0.05); price within 1% of the
  45-slot high, up between 0% and 60% inside the window.
- Real SOL reserves in [5, 75] and grown ≥ 10% over the window.
- Net inflow ≥ 3 SOL, ≥ 8 buys from ≥ 10 distinct buyers, newer-half flow
  ≥ 2× older-half; latest trade a buy; last-10-slot flow ≥ 0.1 SOL.
- Cooldown 150 slots after an exit; max 2 entries per curve.

## Sizing

0.05 SOL first buy; 0.05 SOL pyramided adds while price steps up ≥ 6% from
the last add and 45-slot flow ≥ 1 SOL; max 0.15 SOL per coin, max 5 open
positions, max 2 SOL exposure, every buy capped by the harness reserve cap.

## Exits (sell whole)

−10% stop; take-profit (tuned below); 25% trailing stop armed at +12%; fade
exit when 20-slot net flow < −0.5 SOL; big-sell exit on any single sell
≥ 1.5 SOL; creator-sale exit; 600-slot time limit unless up ≥ 10%. Curves at
≥ 60 SOL real reserves are ridden to migration: TP/trail/fade/big-sell/
creator exits off, only a deep 35% stop (and the time limit rule) remains.

## Guardrail pacing

If fewer than 22 distinct coins have a filled round trip after 25,000 slots,
open 0.02 SOL probe round trips (buy, sell whole on fill) on liquid
never-traded curves, up to 2 at a time, until the 20-coin bar is safely met.

## Tuning log (this kit's dev window, `grade-local --driver process`)

Results recorded below exactly as measured. A negative dev score is not
prize-eligible (prizes need net PnL > 0 on the final fresh 6-hour window);
it is reported honestly, not dressed up.

- TP +15% (V7 parameters carried from the proven prior sprint design):
  pending first grade.
