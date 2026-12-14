[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Devfina05/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Devfina05/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

# Dip-rider — Pump.fun 6H Paper Sprint (Dec 14) bot

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only — 10 SOL of play
capital, no real funds traded, no network, no clock, no randomness.

**Honest caveat:** on this kit's dev window the bot's local grade is recorded
in [STRATEGY.md](STRATEGY.md) exactly as measured — dev windows for this
template have been hostile and a negative dev score is not prize-eligible;
the final rank is decided on fresh 6-hour data that does not exist yet.

## How it trades

It only buys a bonding curve already proving itself: fast EMA above slow EMA,
price near its 45-slot high without having already run far, real SOL reserves
in [5, 75] and growing, net inflow ≥ 3 SOL from ≥ 10 distinct buyers with the
newer half of the window at least twice the older, latest trade a buy, curve
at least 240 slots old, and the creator has never sold.

- **Sizing:** 0.05 SOL first buy, 0.05 SOL pyramided adds (price stepping up
  ≥ 6%, flow positive) to 0.15 SOL per coin, max 5 open, max 2 SOL exposure.
- **Exits (sell whole):** −10% stop, take-profit (see STRATEGY.md), 25%
  trailing stop armed at +12%, fade exit on negative 20-slot flow, big-sell
  exit on a ≥ 1.5 SOL dump, creator-sale exit, 600-slot time limit unless up
  ≥ 10%. Curves at ≥ 60 SOL real reserves are ridden to migration with only a
  deep 35% stop.
- **Guardrail pacing:** if fewer than 22 distinct coins have a round trip
  after 25,000 slots, tiny 0.02 SOL probe round trips top the count up.

## Layout

- `main.ts` — entrypoint; the grader runs `node /bot/main.ts`. Assembles
  and validates parameters, wraps the strategy for diagnostics, and only
  speaks the harness protocol when run as the entrypoint.
- `strategy.ts` — entry signal, sizing, guardrail pacing, diagnostics
  counters, and the pure signal helpers (EMA step, window flow, flow
  acceleration, price-run / near-high / reserve-growth tests).
- `risk.ts` — the parts that must never misbehave, as pure helpers:
  risk-limit validation, exit precedence (`decideExit`), the
  constant-product mark formula, exposure-ledger cap accounting with
  concentration reporting, and order hygiene (`sanitizeOrders`) as the
  last gate before the harness.
- `verify.ts` — local checks (`node verify.ts`): hand-computed cases for
  every risk guard, exit threshold, and signal helper. Deterministic,
  paper only, no harness needed.
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte
  for byte.

## Grade locally

From the unpacked kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repository> --driver process
```

## Entry

Competition: [Pump.fun 6H Paper Sprint (Dec 14): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2) — free entry, top 10 entries beating hold-cash share $2.00 USDC.
