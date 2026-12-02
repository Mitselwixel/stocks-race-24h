// Stocks race bot: volatility-scaled mean reversion on xStocks 1-minute bars.
//
// Idea: the four xStocks pools (NVDAX, QQQX, SPYX, TSLAX) are thin and noisy at
// the 1-minute scale, but their prices keep snapping back to a slow moving
// average after large dislocations. The bot buys a dip only when the close has
// fallen far below its EMA(30) — far meaning several times the recent 1-minute
// volatility — and sells once the close has swung the same distance above it.
// A round trip therefore spans roughly twice the band, which clears the ~32 bps
// round-trip friction (10 bps fee + 5 bps slippage each way, plus a little
// impact) with room to spare. A faster second layer does the same against
// EMA(10) with a smaller band and size, so it trades the quicker oscillations
// and keeps the trade count comfortably above the 20-trade guardrail.
//
// Two safety rails keep a bad day from eating the gains:
//   - a layer-1 position that has not reverted within 360 bars (6 hours) is
//     closed at the market instead of being carried to the flatten;
//   - no new layer-1 position is opened in the last 240 bars, when a dip has
//     no time left to revert before the window ends.
//
// Sizing is deliberately small: $50 slices, at most $400 + $100 per symbol,
// so a dip that keeps dipping (a real trend break, not noise) costs little,
// and the maximum drawdown stays far under the 25% guardrail.
//
// Everything is deterministic: plain float64 EMA / log-return arithmetic on
// the closes the harness sends; no clock, no randomness, no network, no files.
// The same bars always produce the same orders.
//
// Tuning (see BUILD_LOG.md): a Python simulator replicating the harness fill
// model was run over the kit's 1,440-bar dev window and its 6-hour blocks.
// This configuration scored about +$21.50 net PnL, 83 trades, max drawdown
// about 0.8% on the full dev window. Nearby parameter choices score
// +$15 to +$21, so the result is a plateau, not a knife-edge fit.

import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

// --- strategy parameters (see BUILD_LOG.md) -------------------------------
const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
const REF_SPAN = 30; // slow reference EMA, in bars
const FAST_REF_SPAN = 10; // fast reference EMA, in bars
const VOL_WINDOW = 120; // 1-minute log returns kept for the volatility estimate
const VOL_MIN_RETURNS = 30; // need this many returns before the sd is trusted
const BAND_MULT = 7; // layer-1 band, in recent 1-minute return sds
const BAND_FLOOR_BPS = 40; // layer-1 band never narrower than this (bps)
const BAND_CAP_BPS = 120; // layer-1 band never wider than this (bps)
const LAYER1_SIZE_USD = 400; // layer-1 position, in USD
const FAST_BAND_MULT = 4; // layer-2 band, in recent 1-minute return sds
const FAST_BAND_FLOOR_BPS = 25; // layer-2 band floor (bps)
const FAST_BAND_CAP_BPS = 80; // layer-2 band cap (bps)
const LAYER2_SIZE_USD = 100; // layer-2 position, in USD
const MAX_POSITION_USD = 500; // both layers together, per symbol, in USD
const SLICE_USD = 50; // every order moves at most this many USD per bar
const DEADBAND_USD = 10; // ignore position errors smaller than this (USD)
const MAX_HOLD_BARS = 360; // layer-1: close a position that never reverts
const ENTRY_CUTOFF_BAR = 1200; // layer-1: no new entries after this bar
const WARMUP_BARS = 60; // bars of history before the first order
const MAX_SLIPPAGE_BPS = 200; // 2% from the latest close

// --- per-symbol state -------------------------------------------------------
interface SymbolState {
  seen: number;
  prevClose: number | null;
  refEma: number; // EMA(REF_SPAN) of closes
  fastEma: number; // EMA(FAST_REF_SPAN) of closes
  returns: number[]; // last VOL_WINDOW 1-minute log returns, in bps
  holding1: number; // layer-1 target position, USD
  holding2: number; // layer-2 target position, USD
  holdSince: number | null; // bar the layer-1 position was first wanted
}

const state = new Map<string, SymbolState>();

function symbolState(sym: string): SymbolState {
  let s = state.get(sym);
  if (s === undefined) {
    s = {
      seen: 0,
      prevClose: null,
      refEma: 0,
      fastEma: 0,
      returns: [],
      holding1: 0,
      holding2: 0,
      holdSince: null,
    };
    state.set(sym, s);
  }
  return s;
}

function emaStep(prev: number, close: number, span: number): number {
  return prev + (2 / (span + 1)) * (close - prev);
}

/** Population sd of the kept 1-minute log returns (bps), or null if too few. */
function volatility(s: SymbolState): number | null {
  const r = s.returns;
  if (r.length < VOL_MIN_RETURNS) return null;
  let mean = 0;
  for (const x of r) mean += x;
  mean /= r.length;
  let sq = 0;
  for (const x of r) sq += (x - mean) * (x - mean);
  return Math.sqrt(sq / r.length);
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Quantity of a symbol worth `usd` (whole USD) at `closeRaw`. */
function qtyForUsd(st: BarsState, sym: string, usd: number, closeRaw: bigint): bigint {
  const s = st.symbols.get(sym)!;
  const usdUnits = BigInt(Math.trunc(usd * 1_000_000));
  const exp = s.qty_scale + s.price_scale - st.hello.capital.quote_scale;
  return (usdUnits * 10n ** BigInt(exp)) / closeRaw;
}

/** Value in whole USD of `qty` of a symbol at `closeRaw`. */
function usdValue(st: BarsState, sym: string, qty: bigint, closeRaw: bigint): number {
  const v = st.value(sym, qty, closeRaw);
  return Number(v) / 1_000_000;
}

await runBars({
  onBatch(st: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const k = batch.seq;
    let cashLeft = st.cash; // quote units (micro-USDC)
    const cashLeftUsd = (): number => Number(cashLeft) / 1_000_000;

    for (const sym of SYMBOLS) {
      const bar = batch.bars.find((b) => b.symbol === sym);
      if (bar === undefined) continue; // no bar for this symbol this minute
      const closeRaw = BigInt(bar.c);
      if (closeRaw <= 0n) continue;
      const close = Number(closeRaw);
      const s = symbolState(sym);

      // --- update indicators on every fresh close, warm-up bars included ---
      if (s.prevClose !== null) {
        s.returns.push(Math.log(close / s.prevClose) * 10_000);
        if (s.returns.length > VOL_WINDOW) s.returns.shift();
      }
      s.prevClose = close;
      if (s.seen === 0) {
        s.refEma = close;
        s.fastEma = close;
      } else {
        s.refEma = emaStep(s.refEma, close, REF_SPAN);
        s.fastEma = emaStep(s.fastEma, close, FAST_REF_SPAN);
      }
      s.seen += 1;
      if (s.seen < WARMUP_BARS) continue;

      const sd = volatility(s);
      const band = sd === null
        ? BAND_FLOOR_BPS
        : clamp(BAND_MULT * sd, BAND_FLOOR_BPS, BAND_CAP_BPS);
      const fastBand = sd === null
        ? FAST_BAND_FLOOR_BPS
        : clamp(FAST_BAND_MULT * sd, FAST_BAND_FLOOR_BPS, FAST_BAND_CAP_BPS);
      const heldUsd = usdValue(st, sym, st.positions.get(sym)?.qty ?? 0n, closeRaw);

      // --- layer 1: slow mean reversion against EMA(30) ---
      let want1: number;
      if (close < s.refEma * (1 - band / 10_000)) {
        want1 = LAYER1_SIZE_USD;
      } else if (close > s.refEma * (1 + band / 10_000)) {
        want1 = 0;
      } else {
        want1 = s.holding1;
      }
      if (want1 > 0 && s.holdSince === null) s.holdSince = k;
      if (want1 === 0) s.holdSince = null;
      if (MAX_HOLD_BARS > 0 && s.holdSince !== null && k - s.holdSince >= MAX_HOLD_BARS) {
        want1 = 0;
        s.holdSince = null;
      }
      if (k >= ENTRY_CUTOFF_BAR && want1 > s.holding1) want1 = s.holding1;

      // --- layer 2: fast mean reversion against EMA(10) ---
      let want2: number;
      if (close < s.fastEma * (1 - fastBand / 10_000)) {
        want2 = LAYER2_SIZE_USD;
      } else if (close > s.fastEma * (1 + fastBand / 10_000)) {
        want2 = 0;
      } else {
        want2 = s.holding2;
      }

      s.holding1 = want1;
      s.holding2 = want2;
      let desired = want1 + want2;
      if (desired > MAX_POSITION_USD) desired = MAX_POSITION_USD;

      // --- move toward the target in $50 slices, one order per symbol ---
      const diff = desired - heldUsd;
      if (Math.abs(diff) < DEADBAND_USD) continue;
      if (diff > 0) {
        // Buy: capped by the slice, the remaining gap, the cash left and the
        // 50%-of-equity weight cap the harness enforces per position.
        let amt = Math.min(SLICE_USD, diff, cashLeftUsd());
        const room = Number(st.weightRoom(sym)) / 1_000_000;
        if (amt > room) amt = room;
        amt = Math.floor(amt);
        if (amt >= 1) {
          const notional = BigInt(amt * 1_000_000);
          orders.push({
            side: 'buy',
            symbol: sym,
            notional_quote_units: notional,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          } satisfies BuyInput);
          cashLeft -= notional;
        }
      } else {
        const amtUsd = Math.min(SLICE_USD, -diff);
        const held = st.positions.get(sym)?.qty ?? 0n;
        let qty = qtyForUsd(st, sym, amtUsd, closeRaw);
        if (qty > held) qty = held;
        if (qty > 0n) {
          // A sell must be worth at least $1 unless it empties the position.
          const worthUsd = usdValue(st, sym, qty, closeRaw);
          if (worthUsd >= 1 || qty === held) {
            orders.push({
              side: 'sell',
              symbol: sym,
              qty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            } satisfies SellInput);
          }
        }
      }
    }
    return orders;
  },
});
