# stocks-race-24h

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Mitselwixel/stocks-race-24h/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Mitselwixel/stocks-race-24h/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Volatility-scaled mean-reversion bot for make.fun's "Race a tokenized stock trading bot live for 24 hours" ($100, 50 paid places). It trades NVDAx, QQQx, SPYx and TSLAx on 1-minute on-chain bars from their Raydium CLMM pools, with $1,000 of paper money: it buys a dip only when the close has fallen several recent-volatilities below its EMA(30), sells once the close has swung the same distance above it, and runs a faster EMA(10) layer beside it for the quicker oscillations. A position that never reverts within 6 hours is closed, and no new position opens in the last 4 hours.

Local grade (kit's dev window, 1,440 bars): net PnL **+$20.89**, 86 trades, max drawdown 0.83%, 0 rejected orders, guardrails met. See BUILD_LOG.md for the full tuning story.

## Run it

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/stocks-race-24h --driver process
```

The bot itself speaks agent-fun/bars-replay/v1 on stdin/stdout (`node main.ts`); the kit's CLI drives it against the dev window.

---

<sub>Entered on [make.fun](https://make.fun/?ref=9M3CZ5J9&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
