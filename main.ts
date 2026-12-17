// Polar Night SOL Hourly Sprint — "Night Watch"
//
// A regime-gated, cross-sectional trend rotation bot for the house
// solana-bars-1h template (7 Solana assets, hourly bars, long only,
// no leverage, no shorts, 25% max weight per asset, 10 bps fee +
// 5 bps slippage, at least 8 trades, max drawdown 25%).
//
// Idea, in one paragraph: the final window is three unseen days, so the
// bot must not assume the market goes up. Every hour it scores each
// asset by its 12-hour return scaled by its own recent hourly
// volatility (a Sharpe-style trend score), measures the breadth of the
// whole universe (the median 24-hour return) to decide how many slots
// to run, and only holds assets whose trend is actually positive. When
// breadth turns negative it shrinks to one slot or to cash, so in a
// falling market it loses far less than buy-and-hold; when breadth is
// positive it runs up to four slots at the 25% cap, so in a rising
// market it rides the strongest names. Every position carries an
// ATR-scaled trailing stop and a hard 5% stop, and rotation only
// happens every 6 hours with a hysteresis gap, so fees do not eat the
// edge. All decisions are pure functions of the bars seen so far:
// no randomness, no clock, no network — the two grading runs agree
// byte for byte.
//
//   - History: 48 bars of closes/highs/lows before the first trade.
//   - Score: r12 / (hourly vol over 24 bars + 0.2%), needs r12 > 0,
//     r6 > -1%, r48 > -2%.
//   - Regime (median r24 across the universe): >= +0.5% -> 4 slots,
//     >= -1% -> 2 slots, >= -3% -> 1 slot that also needs score > 1.0,
//     below -3% -> 0 slots, flat to cash until breadth recovers.
//   - Exits (checked every hour): trailing stop at max(3%, 2.5x the
//     12-bar mean hourly range) below the peak since entry, hard stop
//     at 5% below entry cost, or 6-hour return below -2%.
//   - Entries/rotation: every 6th batch only; a held asset is only
//     rotated out when a challenger beats its score by 0.4 or more.
//   - Sizing: equal weight across the slots, each capped at 25% of
//     equity; sells settle first, buys go out on the next batch.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK_BARS = 48;
const REBALANCE_EVERY = 6;
const MAX_SLIPPAGE_BPS = 10_000;
const HARD_STOP = 0.05;
const TRAIL_FLOOR = 0.035;
const TRAIL_ATR_MULT = 2.5;
const MOMENTUM_COLLAPSE = -0.02;
const ROTATION_GAP = 0.4;
const MIN_SCORE = 0.6;
const BEAR_SINGLE_SLOT_SCORE = 1.0;

interface Candle {
  c: number;
  h: number;
  l: number;
}

/** One candle per batch, per symbol, oldest first. */
const history = new Map<string, Candle[]>();
/** Entry cost (quote units per unit qty, proxied by close at decision) and peak close since entry. */
const openMeta = new Map<string, { entry: number; peak: number }>();
/** Targets chosen on a sell batch, bought on the next batch once proceeds land. */
let pendingBuys: string[] | null = null;

function candles(state: BarsState, symbol: string): Candle[] {
  return history.get(symbol) ?? [];
}

function logReturns(closes: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i++) out.push(Math.log(closes[i] / closes[i - 1]));
  return out;
}

function std(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/** Mean hourly (high-low)/close range over the last `n` candles. */
function meanRange(cs: Candle[], n: number): number {
  const slice = cs.slice(-n);
  if (slice.length === 0) return 0;
  return slice.reduce((a, b) => a + (b.h - b.l) / b.c, 0) / slice.length;
}

/** Trend score for a symbol: 12h return scaled by its own hourly volatility. */
function score(state: BarsState, symbol: string): number | null {
  const cs = candles(state, symbol);
  if (cs.length < LOOKBACK_BARS + 1) return null;
  const closes = cs.map((x) => x.c);
  const r12 = closes[closes.length - 1] / closes[closes.length - 13] - 1;
  const r6 = closes[closes.length - 1] / closes[closes.length - 7] - 1;
  const r48 = closes[closes.length - 1] / closes[closes.length - 49] - 1;
  if (r12 <= 0 || r6 < -0.01 || r48 < -0.02) return null;
  const vol = std(logReturns(closes.slice(-25)));
  return r12 / (vol + 0.002);
}

/** Median 24h return across the universe: the regime gauge. */
function breadth(state: BarsState): number {
  const rs: number[] = [];
  for (const { symbol } of state.hello.symbols) {
    const cs = candles(state, symbol);
    if (cs.length < 25) continue;
    rs.push(cs[cs.length - 1].c / cs[cs.length - 25].c - 1);
  }
  if (rs.length === 0) return 0;
  rs.sort((a, b) => a - b);
  const mid = Math.floor(rs.length / 2);
  return rs.length % 2 === 1 ? rs[mid]! : (rs[mid - 1]! + rs[mid]!) / 2;
}

function slotsFor(breadth24: number): number {
  if (breadth24 >= 0.005) return 4;
  if (breadth24 >= -0.01) return 2;
  if (breadth24 >= -0.03) return 1;
  return 0;
}

/** Ranked entry candidates, best score first; ties go to code-unit order. */
function rankedCandidates(state: BarsState): { symbol: string; score: number }[] {
  const out: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(state, symbol);
    if (s !== null && s > MIN_SCORE) out.push({ symbol, score: s });
  }
  out.sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  return out;
}

function buyOrders(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = Math.min(symbols.length, caps.max_open_positions - state.positions.size);
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(room, 0));
  if (coming.length === 0) return [];
  const perSlot = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const even = state.cash / BigInt(coming.length);
  const slice = even < perSlot ? even : perSlot;
  if (slice <= 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

await runBars({
  onBatch(state, batch) {
    // Record this batch's candles for every symbol.
    for (const { symbol } of state.hello.symbols) {
      const bar = state.latest.get(symbol);
      if (bar === undefined) continue;
      const list = history.get(symbol) ?? [];
      list.push({ c: Number(bar.c), h: Number(bar.h), l: Number(bar.l) });
      history.set(symbol, list);
    }
    if (state.warmingUp) return [];
    const cs0 = candles(state, state.hello.symbols[0]!.symbol);
    if (cs0.length < LOOKBACK_BARS + 1) return [];

    // Track peaks for held positions (trailing stop reference).
    for (const symbol of state.positions.keys()) {
      const close = state.close(symbol);
      if (close === null) continue;
      const closeNum = Number(close);
      const meta = openMeta.get(symbol) ?? { entry: closeNum, peak: closeNum };
      if (closeNum > meta.peak) meta.peak = closeNum;
      openMeta.set(symbol, meta);
    }

    const sells: OrderInput[] = [];
    const held = [...state.positions.keys()];
    // Hourly exit checks: trailing stop, hard stop, momentum collapse.
    for (const symbol of held) {
      const close = state.close(symbol);
      if (close === null) continue;
      const closeNum = Number(close);
      const meta = openMeta.get(symbol);
      const cs = candles(state, symbol);
      const trail = Math.max(TRAIL_FLOOR, TRAIL_ATR_MULT * meanRange(cs, 12));
      const r6 = cs.length >= 7 ? closeNum / cs[cs.length - 7]!.c - 1 : 0;
      let exit = false;
      if (meta !== undefined) {
        if (closeNum < meta.peak * (1 - trail)) exit = true;
        const pos = state.positions.get(symbol)!;
        const value = state.value(symbol, pos.qty);
        if (value < (pos.cost * 95n) / 100n) exit = true; // 5% below entry cost
      }
      if (r6 < MOMENTUM_COLLAPSE) exit = true;
      if (exit) {
        const pos = state.positions.get(symbol)!;
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        openMeta.delete(symbol);
      }
    }

    // Buys deferred from a sell batch go out now, once proceeds landed.
    if (pendingBuys !== null) {
      const targets = pendingBuys;
      pendingBuys = null;
      if (sells.length > 0) {
        pendingBuys = targets;
        return sells;
      }
      const orders = buyOrders(state, targets);
      for (const o of orders) {
        const close = state.close(o.symbol);
        if (close !== null) openMeta.set(o.symbol, { entry: Number(close), peak: Number(close) });
      }
      return orders;
    }

    const isRebalance = batch.seq % REBALANCE_EVERY === 0;
    if (!isRebalance) {
      if (sells.length > 0) return sells;
      return [];
    }

    // Rebalance batch: pick targets from the regime and the ranking.
    const breadth24 = breadth(state);
    const slots = Math.min(slotsFor(breadth24), state.hello.caps.max_open_positions);
    if (slots === 0) {
      // Deep-bear cutoff: the whole universe is falling, go to cash.
      for (const symbol of held) {
        if (sells.some((o) => o.symbol === symbol)) continue;
        const pos = state.positions.get(symbol)!;
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        openMeta.delete(symbol);
      }
      pendingBuys = [];
      return sells;
    }
    const ranked = rankedCandidates(state);
    const minScore = breadth24 < -0.01 ? Math.max(MIN_SCORE, BEAR_SINGLE_SLOT_SCORE) : MIN_SCORE;
    const rankedSymbols = ranked.filter((r) => r.score > minScore).map((r) => r.symbol);

    // Hysteresis: a held symbol keeps its slot unless a challenger
    // beats it by ROTATION_GAP, or it scores below the entry bar.
    // Kept holdings are seated first; candidates fill the rest.
    const scoreBySymbol = new Map(ranked.map((r) => [r.symbol, r.score]));
    const kept: string[] = [];
    for (const symbol of held) {
      if (sells.some((o) => o.symbol === symbol)) continue;
      if (rankedSymbols.includes(symbol)) {
        kept.push(symbol);
        continue;
      }
      const heldScore = scoreBySymbol.get(symbol);
      const bestChallenger = ranked.find((r) => !state.positions.has(r.symbol) && !rankedSymbols.includes(r.symbol));
      const beaten = heldScore === undefined || heldScore <= MIN_SCORE;
      const outranked =
        bestChallenger !== undefined &&
        heldScore !== undefined &&
        bestChallenger.score - heldScore > ROTATION_GAP;
      if (beaten || outranked) {
        const pos = state.positions.get(symbol)!;
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        openMeta.delete(symbol);
      } else {
        kept.push(symbol);
      }
    }
    const targets = [...kept, ...rankedSymbols.filter((s) => !kept.includes(s))].slice(0, slots);

    if (sells.length > 0) {
      // Sells settle at the next open; buy the targets on the next batch.
      pendingBuys = targets.filter((s) => !state.positions.has(s) || sells.some((o) => o.symbol === s));
      return sells;
    }
    const orders = buyOrders(state, targets);
    for (const o of orders) {
      const close = state.close(o.symbol);
      if (close !== null) openMeta.set(o.symbol, { entry: Number(close), peak: Number(close) });
    }
    return orders;
  },
});
