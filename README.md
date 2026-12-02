# Drift Shock Rider — stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/artezzy969-eth/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/artezzy969-eth/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A trading bot for the [make.fun bounty "Race a tokenized stock trading bot live for 24 hours"](https://make.fun/bounty/stocks-race-24h-20261202-0400): it trades four xStocks (NVDAX, QQQX, SPYX, TSLAX) against USDC, minute by minute, in a replay of on-chain prices.

## Strategy

On one-minute bars the market is mostly noise: a typical bar moves ~5 bps
and more than half the bars of the quiet assets are flat, while a full-size
round trip costs ~42 bps in fees, slippage and price impact. Every house
baseline that trades often ends the dev window deep in the red. So this bot
trades rarely, and only on large, unmistakable moves — in three sleeves:

- **Core (drift):** at the first tradable batch it buys all four assets
  equal-weight with 80% of the capital ($200 each) and holds them. The day
  drifts up on average, and cash earns nothing.
- **Shock (repricing):** when a symbol's close jumps more than 40 bps in one
  bar — about eight times the usual noise, the signature of a real
  repricing — the bot adds a further 10% of capital to that symbol (never
  past the 50% weight cap). The add is ridden with a trailing stop 120 bps
  below its own peak (tracked from the add's fill price, not the core's)
  and dumped at once on a -40 bps down-shock.
- **Rebalance (dispersion):** on every bar the bot nudges each quiet
  position (no open shock add) back toward an equal share of equity whenever
  it has drifted more than 5 bps of equity away, at most once per symbol
  per 15 bars. Small, cheap trades that harvest the dispersion between the
  assets and keep the bot trading often enough to clear the 20-trade bar.

**Exits:** a position whose close falls below its peak since it opened is
sold whole — 300 bps below the peak while the position is near its cost,
150 bps once it is 150 bps over its cost (the profit lock), so a rally that
has already paid is not handed back to the overnight fade. A sold symbol can
only come back on a fresh shock.

All arithmetic is exact bigint math on the raw integer prices the harness
sends. No clock, no randomness, no network: the same bars always produce the
same orders.

## Local dev grade

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev window (1,440 one-minute bars per asset, frozen): **net PnL +$6.86**,
30 trades (NVDAX 12, TSLAX 8, SPYX 7, QQQX 3), win rate 60%, max drawdown
1.11%, fees $2.63. It also clears the 2x-fees stress check at +$4.23.
Action log `ae78c4836fe38478b4e4f9cc9623d9e8802747ddf3d2200ffbaac17a15a15b3d`,
reproduced byte for byte across repeat runs.

Per-symbol net PnL: NVDAX +$5.27, TSLAX +$1.49, QQQX +$0.42, SPYX -$0.32.
Per-4h net PnL: -$3.50, +$14.40, +$1.64, +$1.91, -$0.68, -$6.92 — the
morning rally pays, the overnight fade gives some back.

## Files

- `main.ts` — the bot (entrypoint; run with `node main.ts` under the grader)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit SDK shim
- `LICENSE` — MIT

## License

MIT — see [LICENSE](LICENSE).
