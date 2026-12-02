# BUILD_LOG — stocks-race-24h bot

Bounty: `stocks-race-24h-20261202-0400` — "Race a tokenized stock trading bot
live for 24 hours" ($100, 50 paid places, free entry). Four xStocks on
Solana (NVDAx, QQQx, SPYx, TSLAx), 1-minute bars, $1,000 paper, fee 10 bps +
slippage 5 bps + price impact per fill. Dev gate: net PnL > $0 on the frozen
24h dev window. Race guardrails: at least 20 trades, max drawdown ≤ 25%.
Built: 2 Dec 2026, after the bounty opened (04:00 UTC / 11:00 WIB).
Bot: `main.ts` (Node 22, standard library + the kit's `vendor/makefun-bars.ts`
shim copied byte-identical).

## What the bot does

Volatility-scaled mean reversion, long only, $50 slices.

- **Layer 1 (slow):** per symbol, buy a $400 position when the close falls
  more than `band` below EMA(30), sell it all once the close rises more than
  `band` above EMA(30). `band = clamp(7 × sd, 40, 120)` bps, where `sd` is the
  population sd of 1-minute log returns over the last 120 bars. The band
  adapts to each symbol and to the regime: NVDA (1-min sd ~9 bps) gets a
  ~65 bps band, TSLA (~5 bps) ~40 bps, while QQQ/SPY almost never trigger
  (their 40 bps floor is many sigmas of their own noise), so they only trade
  on a genuine dislocation.
- **Layer 2 (fast):** the same against EMA(10) with `band =
  clamp(4 × sd, 25, 80)` bps and a $100 position. It trades the quicker
  oscillations and lifts the trade count.
- **Rails:** a layer-1 position that has not reverted within 360 bars (6h)
  is closed at the market; no new layer-1 position opens after bar 1200
  (last 4h), when a dip has no time left to revert. Max $500 per symbol.
  `max_slippage_bps` 200 on every order.
- **Determinism:** plain float64 EMA / log-return arithmetic on the closes
  the harness sends; no clock, no randomness, no network, no files.

## How it was tuned

A Python simulator replicating the harness fill model exactly (fee 10 bps,
slippage 5 bps, constant-product impact `1 + a/D` against the fill bar's open
depth, fill at the next bar's open, 50% weight cap, $1 min notional) was run
over the kit's 1,440-bar dev window and its 6-hour blocks. The simulator was
calibrated against the kit's grade-local on buy-and-hold: it reproduced
+$1.96 / 4 trades / $2.00 fees / 0.0148 max drawdown exactly, and later
reproduced this bot's grade-local (+$20.89 / 86 trades) to the cent.

Findings that shaped the bot (all numbers are simulator, full dev window
unless noted):

- Every house baseline loses on dev except buy-and-hold (+$1.96, 4 trades,
  fails the guardrail): ema-cross -$64.77 (175 trades), momentum -$36.40,
  rsi-bollinger -$31.87, adx-momentum -$54.51. A full-size round trip costs
  ~42 bps while 1-minute moves are 1–9 bps sd, so fast trend-following
  bleeds fees on every flip.
- Plain EMA trend cores lose too (EMA 16/34 -$39.88, 30/90 -$12.46, 60/180
  -$10.62): the dev day rose in the regular session then gave it back
  overnight, and lagging crosses buy the top and sell the bottom.
- Wide-band mean reversion is the edge: MR vs EMA(30) at a fixed 50 bps band
  scored +$4.18 (27 trades, all NVDA); scaling the band to each symbol's
  recent volatility (7 × sd, floored 40 bps) lifted it to +$7.64 (21 trades)
  and adding the fast layer + size $400 to +$14.28 (75 trades).
- Exiting at the reference EMA instead of at +band destroys the edge
  (-$1.63): the price usually runs through the reference to the far band, so
  a round trip spans ~2× the band against ~32 bps of friction.
- Trend filters (EMA fast/slow) kill the strategy outright (0 trades): when
  the price is a full band below its EMA(30), the fast EMA is nearly always
  below the slow one too, so a filter vetoes exactly the entries that pay.
  Stops and momentum vetos also hurt: the losing dips are slow grinds, not
  waterfalls, and stopped-out positions are the ones that later revert.
- The 6-hour max-hold and the bar-1200 entry cutoff cut the worst loss (the
  last 6h block went from -$9.12 to -$0.86 standalone) and lift the full
  window from +$14.28 to +$19.45 (max-hold 360) / +$21.51 (band ×7).
- Sensitivity is a plateau, not a knife edge: band ×6.5–7.5 scores +$18.46 to
  +$21.51, vol window 120–180 scores +$14.76 to +$21.51, size $300–500 scores
  +$17.09 to +$21.14, slice $50 vs $100 scores +$21.51 vs +$21.37. The
  configuration shipped sits in the middle of that plateau.
- Robustness on sub-windows (fresh state each): first 12h +$19.72 (55
  trades), second 12h -$1.12 (18 trades); 6h blocks +$6.61 / +$6.74 / +$0.44
  / -$0.86. The strategy makes money in 3 of 4 blocks; the overnight block
  is the weak one, and the max-hold/cutoff rails cap its damage.

## Grade-local (kit, `--driver process`; docker is not installed on this VM)

```
net PnL   20.889024 USDC  (return 0.020889024, 90% interval 0.480270 .. 41.457868)
trading   86 trades over 3 symbols, win rate 1.000000000, max drawdown 0.008281704,
          exposure 0.384651686, sharpe 0.041719227, 0 rejected
fees      4.403123 USDC; at 2x fees net PnL 16.511956 USDC
guardrails met (trades ok, symbols ok, drawdown ok)
L1 regrade reproduced byte for byte
```

Per symbol: NVDAX +$15.07 (64 trades), TSLAX +$5.66 (20 trades), QQQX +$0.16
(2 trades), SPYX $0.00 (0 trades). Dev gate passed (PnL > $0); guardrails met
(86 ≥ 20 trades, 0.83% ≤ 25% drawdown). At doubled fees the bot still makes
+$16.51, and the 90% bootstrap interval stays positive (+$0.48 to +$41.46).
