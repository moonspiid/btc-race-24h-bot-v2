// cbBTC 24h race: causal dip-reversion, long only, deliberately infrequent.
// Every rule reads only closed 1-minute bars already sent by the harness.
import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 120;     // bars in the rolling high
const DIP_BPS = 140;      // buy only on a >= 140 bps pullback from that high
const TAKE_BPS = 250;     // bank a rebound once value is 250 bps above cost
const STOP_BPS = 300;     // cut a failed rebound at -300 bps
const MAX_HOLD = 420;     // bars before a position is released
const COOLDOWN = 150;     // bars after an exit before another entry
const SIZE_BPS = 5000;    // half of equity: impact grows faster than edge
const SLIPPAGE_CAP = 100; // bps from the close we decided on

interface Track {
  closes: bigint[];
  entrySeq: number;
  exitedSeq: number;
}

const tracks = new Map<string, Track>();

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], entrySeq: -1, exitedSeq: -1000 };
    tracks.set(symbol, t);
  }
  return t;
}

function bps(num: bigint, den: bigint): bigint {
  if (den <= 0n) return 0n;
  return (num * 10000n) / den;
}

await runBars({
  onBatch(state: BarsState, batch) {
    if (state.warmingUp) return [];

    for (const bar of batch.bars) track(bar.symbol).closes.push(BigInt(bar.c));
    // The fills of the orders sent on the previous batch are known now.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.side !== 'sell') continue;
      track(fill.symbol).exitedSeq = state.seq;
    }

    const orders: (BuyInput | SellInput)[] = [];
    for (const symbol of state.symbols.keys()) {
      const t = track(symbol);
      const close = state.close(symbol);
      if (close === null) continue;

      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (t.entrySeq < 0) t.entrySeq = state.seq;
        const value = state.value(symbol, held.qty, close);
        const gain = bps(value - held.cost, held.cost);
        const stale = state.seq - t.entrySeq >= MAX_HOLD;
        if (gain >= BigInt(TAKE_BPS) || gain <= -BigInt(STOP_BPS) || stale || orders.length >= 16) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIPPAGE_CAP });
        }
        continue;
      }

      t.entrySeq = -1;
      if (state.seq - t.exitedSeq < COOLDOWN || orders.length >= 16) continue;
      if (t.closes.length < LOOKBACK + 1) continue;

      let high = 0n;
      const from = t.closes.length - LOOKBACK;
      for (let i = from; i < t.closes.length; i++) if (t.closes[i]! > high) high = t.closes[i]!;
      const dip = bps(high - close, high);
      if (dip < BigInt(DIP_BPS)) continue;

      const byWeight = (BigInt(SIZE_BPS) * state.equity) / 10000n;
      let stake = byWeight < state.cash ? byWeight : state.cash;
      if (stake < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: stake, max_slippage_bps: SLIPPAGE_CAP });
    }
    return orders;
  },
});
