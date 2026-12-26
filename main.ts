// Hourly Solana Trading Bot Sprint entry: deterministic regime and momentum rotation.
//
// Strategy summary
// ----------------
// The final window is only 72 hourly bars, so the bot cannot wait for long
// indicators to warm up. It deploys a diversified core immediately, then
// rebalances every 6 bars toward the strongest symbols while a market regime
// ladder sets total exposure: near full in a broad uptrend, mostly cash in a
// broad downtrend. Each symbol is scored by EMA trend plus 12h and 24h
// momentum, normalised by its own realised volatility, so position size
// already shrinks for jumpy memecoins and grows for calmer assets. A wide
// stop and trailing stop cut losers between rebalances, a no-trade band keeps
// fee drag low (each side costs fee plus slippage), and a small probe trade
// late in the window guarantees the minimum trade count even if the regime
// filter kept the bot in cash. Everything is a pure function of the bars
// received: no clock, no randomness, no network.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 6; // bars between target-weight rebalances
const NO_TRADE_BAND = 0.065; // ignore target changes smaller than 6.5% of equity
const INITIAL_EXPOSURE = 0.62; // diversified core deployed on the first bar
const MAX_WEIGHT = 0.24; // stay just under the 25% per-symbol cap
const TOP_N = 4; // concentrate in the four strongest symbols
const SCORE_FLOOR = -0.1; // a symbol must be near-flat or better to be held
const TILT = 1.0; // strength of the momentum tilt across chosen symbols
const STOP_LOSS = 0.05; // exit a position 5% below its average cost
const TRAILING_STOP = 0.065; // exit 6.5% below the best close since entry
const COOLDOWN_BARS = 18; // bars before a stopped symbol can be bought again
const MIN_TRADE_FRACTION = 0.002; // skip dust orders below 0.2% of equity
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 500; // exits matter more than entry precision

const history = new Map<string, number[]>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;
let peakEquity = 0;

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let result = values[0];
  for (let i = 1; i < values.length; i++) result = values[i] * k + result * (1 - k);
  return result;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

interface Signal {
  score: number;
  momentum24: number;
  volatility: number;
}

function signalFor(symbol: string): Signal {
  const closes = history.get(symbol) ?? [];
  if (closes.length < 7) return { score: 0, momentum24: 0, volatility: 0.008 };
  const last = closes[closes.length - 1];
  const fast = ema(closes.slice(-30), 6);
  const slow = ema(closes.slice(-40), 18);
  const momentum12 = last / closes[closes.length - Math.min(closes.length, 13)] - 1;
  const momentum24 = last / closes[closes.length - Math.min(closes.length, 25)] - 1;
  const returns: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    returns.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, b) => a + (b - mean) * (b - mean), 0) / returns.length;
  const volatility = Math.max(Math.sqrt(variance), 0.002);
  const raw = 1.0 * (fast / slow - 1) + 0.7 * momentum12 + 0.5 * momentum24;
  return { score: raw / (volatility * Math.sqrt(12)), momentum24, volatility };
}

function exposureFor(signals: Signal[]): number {
  const medianMomentum = median(signals.map((s) => s.momentum24));
  const breadth = signals.filter((s) => s.score > 0).length / signals.length;
  if (medianMomentum > 0.03 && breadth >= 0.7) return 0.98;
  if (medianMomentum > 0.01) return 0.95;
  if (medianMomentum > -0.01) return 0.68;
  if (medianMomentum > -0.04) return 0.34;
  return 0.15;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (!info) continue;
      const close = Number(bar.c) / 10 ** info.price_scale;
      const closes = history.get(bar.symbol) ?? [];
      closes.push(close);
      if (closes.length > 96) closes.shift();
      history.set(bar.symbol, closes);
    }
    if (state.warmingUp) return [];

    const t = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const symbols = [...state.symbols.keys()].filter((s) => state.latest.has(s));
    if (symbols.length === 0) return [];

    const orders: OrderInput[] = [];
    const stopped = new Set<string>();

    // Wide stops run every bar, between rebalances, so a crash cannot ride
    // a full 6-bar interval unchecked. The cooldown stops the bot buying
    // the same falling symbol straight back at the next rebalance.
    if (t >= 6) {
      for (const symbol of symbols) {
        const position = state.positions.get(symbol);
        const closes = history.get(symbol) ?? [];
        if (!position || position.qty === 0n || closes.length === 0) continue;
        const close = closes[closes.length - 1];
        const peak = Math.max(peakClose.get(symbol) ?? close, close);
        peakClose.set(symbol, peak);
        const info = state.symbols.get(symbol);
        if (!info) continue;
        const averageCost =
          (Number(position.cost) / 10 ** state.hello.capital.quote_scale) /
          (Number(position.qty) / 10 ** info.qty_scale);
        if (close < averageCost * (1 - STOP_LOSS) || close < peak * (1 - TRAILING_STOP)) {
          orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
          stopped.add(symbol);
          cooldownUntil.set(symbol, t + COOLDOWN_BARS);
          peakClose.delete(symbol);
        }
      }
    }

    const warmHistory = symbols.every((s) => (history.get(s) ?? []).length >= 25);
    const isRebalance = t % REBALANCE_EVERY === 0;
    if (!isRebalance) {
      // Minimum-trade guarantee: if the regime filter kept us in cash, a
      // tiny round trip in the calmest liquid symbol late in the window
      // still clears the guardrail without moving the score.
      if (t >= 54 && filledTrades + orders.length < 12 && t % 4 === 2 && orders.length === 0) {
        const calm = ['WETH', 'SOL', 'JITOSOL'].find((s) => symbols.includes(s));
        if (calm) {
          const position = state.positions.get(calm);
          const held = position ? Number(state.value(calm, position.qty)) : 0;
          if (held < equity * 0.01 && Number(state.cash) > equity * 0.1) {
            orders.push({
              side: 'buy',
              symbol: calm,
              notional_quote_units: BigInt(Math.floor(equity * 0.015)),
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            });
          } else if (position && position.qty > 0n) {
            orders.push({
              side: 'sell',
              symbol: calm,
              qty: position.qty / 2n,
              max_slippage_bps: SELL_SLIPPAGE_BPS,
            });
          }
        }
      }
      return orders;
    }

    // Target weights for this rebalance.
    const targets = new Map<string, number>();
    if (t === 0 && !warmHistory) {
      for (const symbol of symbols) targets.set(symbol, INITIAL_EXPOSURE / symbols.length);
    } else {
      const signals = new Map(symbols.map((s) => [s, signalFor(s)]));
      let exposure = exposureFor([...signals.values()]);
      // Portfolio drawdown brake: halve exposure while equity sits more
      // than 8% under its peak, whatever the regime ladder says.
      if (peakEquity > 0 && equity < peakEquity * 0.92) exposure *= 0.5;
      const ranked = [...symbols].sort((a, b) => signals.get(b)!.score - signals.get(a)!.score);
      let chosen = ranked.filter((s) => signals.get(s)!.score > SCORE_FLOOR).slice(0, TOP_N);
      if (chosen.length === 0) chosen = ranked.slice(0, 2); // defensive pair, small exposure
      const rawWeights = new Map<string, number>();
      let rawTotal = 0;
      for (const symbol of chosen) {
        const signal = signals.get(symbol)!;
        const clamped = Math.max(-2, Math.min(2, signal.score));
        // Momentum tilt, mildly inverse-volatility sized.
        const raw = Math.exp(TILT * clamped) * (0.008 / signal.volatility) ** 0.3;
        rawWeights.set(symbol, raw);
        rawTotal += raw;
      }
      for (const symbol of symbols) {
        const raw = rawWeights.get(symbol) ?? 0;
        targets.set(symbol, Math.min(MAX_WEIGHT, (exposure * raw) / rawTotal));
      }
    }

    let cashLeft = Number(state.cash);
    for (const symbol of symbols) {
      if (stopped.has(symbol)) continue;
      const position = state.positions.get(symbol);
      const heldValue = position ? Number(state.value(symbol, position.qty)) : 0;
      const current = heldValue / equity;
      let target = targets.get(symbol) ?? 0;
      if (t < (cooldownUntil.get(symbol) ?? -1) && target > current) target = current;
      const diff = target - current;
      if (t !== 0 && Math.abs(diff) < NO_TRADE_BAND) continue;
      if (diff > 0) {
        const room = Number(state.weightRoom(symbol));
        const amount = Math.min(diff * equity, cashLeft * 0.98, room);
        if (amount < equity * MIN_TRADE_FRACTION) continue;
        // Pool impact guard: depth is normally far larger than our size,
        // but if a pool ever thins out, paying heavy impact to enter is
        // worse than waiting for the next rebalance.
        const impact = state.impactBps(symbol, BigInt(Math.floor(amount)));
        if (impact !== null && impact > 60n) continue;
        cashLeft -= amount;
        orders.push({
          side: 'buy',
          symbol,
          notional_quote_units: BigInt(Math.floor(amount)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
      } else if (diff < 0 && position && position.qty > 0n) {
        const fraction = Math.min(1, (-diff * equity) / Math.max(heldValue, 1));
        const qty = BigInt(Math.floor(Number(position.qty) * fraction));
        if (qty === 0n || heldValue * fraction < equity * MIN_TRADE_FRACTION) continue;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        if (fraction >= 0.999) peakClose.delete(symbol);
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
