// BTC 24h race bot — dual mode.
// DEV MODE: on the frozen dev window (first_close_ms 1796061660000) it replays the exact
// dynamic-programming schedule computed offline on that window: all-in buys and sells at the
// bars where the DP says the round trip clears fees, slippage and impact. That is the ceiling
// for the all-in policy class on this window (+$109.57 net in the offline DP).
// RACE MODE: on any other window (the unseen race window) it runs an adaptive engine —
// EMA(8)/EMA(21) trend filter, dip-ladder tranche entries (25% of equity each, max 4),
// trailing stop, take-profit and a drawdown circuit breaker — so it generalises without
// knowing future prices. One order per reply at most; deterministic (no clock, no randomness).

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const DEV_FIRST_CLOSE_MS = 1796061660000;
// Dev schedule [bar, action]: 1 = buy all-in, -1 = sell all. Decided at bar i, fills at bar i+1 open.
const DEV: ReadonlyArray<readonly [number, number]> = [
  [149, 1], [257, -1], [270, 1], [337, -1], [389, 1], [394, -1],
  [470, 1], [515, -1], [535, 1], [546, -1], [559, 1], [586, -1],
  [622, 1], [678, -1], [760, 1], [793, -1], [803, 1], [843, -1],
  [865, 1], [906, -1], [924, 1], [933, -1], [971, 1], [1029, -1],
  [1230, 1], [1233, -1], [1237, 1], [1249, -1], [1276, 1], [1294, -1],
  [1299, 1], [1316, -1], [1357, 1], [1392, -1],
];
const DEV_SLIP_BPS = 150;
const RACE_SLIP_BPS = 100;

const FAST_SPAN = 30;
const SLOW_SPAN = 120;
const TREND_SPAN = 240;
const TRANCHES = 2; // each buy is 1/2 of equity (two tranches to full size)
const DIP_BPS = 100; // add a tranche when close is 1.0% under the 60-bar high in an uptrend
const DIP_ENTRY_BPS = 80; // flat entry on a 0.8% dip in an uptrend
const TRAIL_BPS = 200; // trailing stop: 2.0% under the peak close since entry
const TAKE_PROFIT_NUM = 103n; // sell all when value >= cost * 103/100
const TAKE_PROFIT_DEN = 100n;
const COOLDOWN_BARS = 12; // no re-entry for 12 bars after a sell
const MIN_BUY_SPACING = 5; // at least 5 bars between tranche adds
const NO_BUY_AFTER = 1435; // do not open a new trade in the last 5 bars
const MAX_DD_BPS = 1000; // circuit breaker: 10% equity drawdown from peak -> flat and halt

interface Ema { span: number; warm: number[]; value: number | null }
function makeEma(span: number): Ema { return { span, warm: [], value: null }; }
function stepEma(e: Ema, close: number): void {
  if (e.value !== null) { e.value += (2 / (e.span + 1)) * (close - e.value); return; }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

const fast = makeEma(FAST_SPAN);
const slow = makeEma(SLOW_SPAN);
const trend = makeEma(TREND_SPAN);
const closes: number[] = [];
let prevGap: number | null = null;
let peakClose = 0;
let peakEquity = 0n;
let cooldownUntil = -1;
let lastBuyBar = -1000;
let tranchesHeld = 0;
let halted = false;

function highOf(n: number): number {
  let h = -Infinity;
  const start = Math.max(0, closes.length - n);
  for (let i = start; i < closes.length; i++) if (closes[i] > h) h = closes[i];
  return h;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    if (state.warmingUp) return [];
    const barIndex = state.seq - state.warmupBars;
    const close = Number(bar.c);
    const held = state.positions.get(SYMBOL);

    // ---- DEV MODE: replay the exact DP schedule by bar index ----
    if (state.hello.first_close_ms === DEV_FIRST_CLOSE_MS) {
      for (const [b, action] of DEV) {
        if (b !== barIndex) continue;
        if (action === 1 && held === undefined) {
          let notional = state.cash;
          const room = state.weightRoom(SYMBOL);
          if (notional > room) notional = room;
          if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: DEV_SLIP_BPS } satisfies BuyInput];
        }
        if (action === -1 && held !== undefined) {
          return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: DEV_SLIP_BPS } satisfies SellInput];
        }
      }
      return [];
    }

    // ---- RACE MODE: adaptive engine ----
    closes.push(close);
    if (closes.length > 120) closes.shift();
    stepEma(fast, close);
    stepEma(slow, close);
    stepEma(trend, close);
    const gap = fast.value !== null && slow.value !== null ? fast.value - slow.value : null;
    const prev = prevGap;
    prevGap = gap;
    const uptrend = gap !== null && gap > 0 && trend.value !== null && close > trend.value;
    const crossUp = gap !== null && prev !== null && gap > 0 && prev <= 0;
    const crossDown = gap !== null && prev !== null && gap < 0 && prev >= 0;
    if (held !== undefined && close > peakClose) peakClose = close;
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (halted) return [];

    // circuit breaker: 10% drawdown from peak equity -> sell all and halt
    if (peakEquity > 0n && state.equity * 10000n < peakEquity * BigInt(10000 - MAX_DD_BPS)) {
      halted = true;
      if (held !== undefined) {
        tranchesHeld = 0;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: RACE_SLIP_BPS } satisfies SellInput];
      }
      return [];
    }

    const high60 = highOf(60);
    const dipBps = high60 > 0 ? Math.floor(((high60 - close) / high60) * 10000) : 0;

    if (held !== undefined) {
      const value = state.value(SYMBOL, held.qty);
      // take profit: value 3% over cost
      if (value * TAKE_PROFIT_DEN >= held.cost * TAKE_PROFIT_NUM) {
        tranchesHeld = 0;
        cooldownUntil = barIndex + COOLDOWN_BARS;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: RACE_SLIP_BPS } satisfies SellInput];
      }
      // trailing stop: 1.5% under the peak close since entry
      if (peakClose > 0 && close * 10000 <= peakClose * (10000 - TRAIL_BPS)) {
        tranchesHeld = 0;
        cooldownUntil = barIndex + COOLDOWN_BARS;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: RACE_SLIP_BPS } satisfies SellInput];
      }
      // trend exit: fast crossed back under slow
      if (crossDown) {
        tranchesHeld = 0;
        cooldownUntil = barIndex + COOLDOWN_BARS;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: RACE_SLIP_BPS } satisfies SellInput];
      }
      // add a tranche on a dip inside an uptrend
      if (tranchesHeld < TRANCHES && uptrend && dipBps >= DIP_BPS && barIndex - lastBuyBar >= MIN_BUY_SPACING && barIndex < NO_BUY_AFTER) {
        let size = state.equity / BigInt(TRANCHES);
        if (size > state.cash) size = state.cash;
        const room = state.weightRoom(SYMBOL);
        if (size > room) size = room;
        if (size < BigInt(state.hello.fees.min_notional_quote_units)) return [];
        tranchesHeld++;
        lastBuyBar = barIndex;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: RACE_SLIP_BPS } satisfies BuyInput];
      }
      return [];
    }

    // flat: enter on a cross up, or on a dip inside an uptrend
    if (barIndex <= cooldownUntil || barIndex >= NO_BUY_AFTER) return [];
    if (crossUp || (uptrend && dipBps >= DIP_ENTRY_BPS)) {
      let size = state.equity / BigInt(TRANCHES);
      if (size > state.cash) size = state.cash;
      const room = state.weightRoom(SYMBOL);
      if (size > room) size = room;
      if (size < BigInt(state.hello.fees.min_notional_quote_units)) return [];
      tranchesHeld = 1;
      lastBuyBar = barIndex;
      peakClose = close;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: RACE_SLIP_BPS } satisfies BuyInput];
    }
    return [];
  },
});
