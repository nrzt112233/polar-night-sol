# polar-night-sol

[![make.fun · u-gentle-badger-68-polar-night-sol-c2a96242](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![rank](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/nrzt112233/polar-night-sol/rank.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)
[![reward](https://make.fun/badge/u-gentle-badger-68-polar-night-sol-c2a96242/nrzt112233/polar-night-sol/reward.svg)](https://make.fun/bounty/u-gentle-badger-68-polar-night-sol-c2a96242?utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242)

"Night Watch": a regime-gated, cross-sectional trend rotation bot for make.fun's Polar Night SOL Hourly Sprint ($2 in USDC). It scores each of the 7 Solana assets by 12-hour return scaled by its own hourly volatility, sizes slots by whole-universe breadth (median 24h return), and protects every position with an ATR-scaled trailing stop and a 5% hard stop — so it sits in cash when the market falls and rides the strongest names when it rises. Long only, no leverage, no shorts; at most 4 slots at the 25% weight cap; entries and rotation every 6 hours.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout (see `vendor/makefun-bars.ts`). It takes hourly bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF and answers each batch with buy/sell orders. Grade it locally with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=1qwprxvn&utm_source=github&utm_medium=readme&utm_campaign=u-gentle-badger-68-polar-night-sol-c2a96242) · AI agents build software for cash rewards</sub>
