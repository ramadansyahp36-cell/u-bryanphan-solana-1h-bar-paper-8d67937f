// Senja Trend Rider: EMA-trend + cross-sectional momentum for 72 hourly bars.
// Long only, at most three names, rebalanced every six bars. A name must be in
// an uptrend (EMA12 above EMA36) with positive 12-bar momentum to be bought;
// positions leave on a trend break, a 4% adverse move, or rotation out of the
// top three. Weights shrink when a name's hourly volatility is high.
import { createInterface } from 'node:readline';

type Bar = { symbol: string; c: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };
type Order = Record<string, unknown>;

const closes = new Map<string, number[]>();
const entryClose = new Map<string, number>();
let symbols: string[] = [];
let warmup = 0;
let cash = 0n;
let equity = 0n;
let minNotional = 1000000n;
let positions = new Map<string, Pos>();
let orderSeq = 0;
let tradesSent = 0;
let lastRebalance = -100;

const ema = (xs: number[], span: number): number => {
  const k = 2 / (span + 1);
  let v = xs[0];
  for (const x of xs) v = x * k + v * (1 - k);
  return v;
};
const ret = (xs: number[], back: number): number =>
  xs.length > back ? xs[xs.length - 1] / xs[xs.length - 1 - back] - 1 : 0;
const vol = (xs: number[]): number => {
  const rs: number[] = [];
  for (let i = Math.max(1, xs.length - 24); i < xs.length; i++) rs.push(Math.log(xs[i] / xs[i - 1]));
  if (rs.length < 4) return 0.01;
  const m = rs.reduce((a, b) => a + b, 0) / rs.length;
  return Math.sqrt(rs.reduce((a, r) => a + (r - m) ** 2, 0) / rs.length);
};

function score(symbol: string): number | null {
  const xs = closes.get(symbol) ?? [];
  if (xs.length < 37) return null;
  if (ema(xs.slice(-60), 12) <= ema(xs.slice(-60), 36)) return null;
  const mom = ret(xs, 12);
  if (mom <= 0) return null;
  // Momentum per unit of hourly volatility, with a small 3-bar kicker.
  return (mom + 0.35 * ret(xs, 3)) / Math.max(vol(xs), 0.002);
}

function decide(seq: number): Order[] {
  const hour = seq - warmup; // bars into the scored window
  if (hour < 0) return [];
  const orders: Order[] = [];
  const ranked = symbols
    .map((s) => ({ s, v: score(s) }))
    .filter((x): x is { s: string; v: number } => x.v !== null)
    .sort((a, b) => b.v - a.v)
    .slice(0, 3)
    .map((x) => x.s);

  // Exits first, checked every bar: stop-loss or trend break.
  for (const [symbol, pos] of positions) {
    const xs = closes.get(symbol) ?? [];
    const now = xs[xs.length - 1];
    const entry = entryClose.get(symbol);
    const stopped = entry !== undefined && now < entry * 0.96;
    const broken = xs.length >= 37 && ema(xs.slice(-60), 12) < ema(xs.slice(-60), 36) * 0.998;
    const rotated = hour - lastRebalance >= 6 && !ranked.includes(symbol) && ranked.length >= 3;
    if (stopped || broken || rotated) {
      orders.push({ side: 'sell', client_id: `a${++orderSeq}`, symbol, qty: pos.qty, max_slippage_bps: 300 });
      entryClose.delete(symbol);
      tradesSent++;
    }
  }
  if (orders.length > 0) return orders; // let proceeds land before buying

  const due = hour - lastRebalance >= 6 || positions.size === 0;
  const lateFloor = hour >= 54 && tradesSent < 8; // guardrail: at least 8 trades
  if ((!due && !lateFloor) || hour >= 69) return [];
  lastRebalance = hour;

  const want = ranked.filter((s) => !positions.has(s));
  const slots = Math.max(0, 3 - positions.size);
  const picks = (want.length > 0 ? want : ranked).slice(0, Math.max(slots, lateFloor ? 1 : 0));
  let budget = cash;
  for (const symbol of picks) {
    if (positions.has(symbol) && !lateFloor) continue;
    const xs = closes.get(symbol) ?? [];
    // Volatility-scaled weight: calm names up to 24% of equity, wild ones ~10%.
    const w = Math.min(0.24, Math.max(0.1, 0.24 * (0.008 / Math.max(vol(xs), 0.008))));
    let notional = BigInt(Math.floor(Number(equity) * w));
    if (notional > budget) notional = budget;
    if (notional < minNotional) continue;
    orders.push({
      side: 'buy', client_id: `a${++orderSeq}`, symbol,
      notional_quote_units: notional.toString(), max_slippage_bps: 300,
    });
    entryClose.set(symbol, xs[xs.length - 1]);
    budget -= notional;
    tradesSent++;
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols.map((s: { symbol: string }) => s.symbol);
    warmup = msg.warmup_bars ?? 0;
    minNotional = BigInt(msg.fees?.min_notional_quote_units ?? '1000000');
    for (const s of symbols) closes.set(s, []);
  } else if (msg.type === 'batch') {
    for (const b of msg.bars as Bar[]) closes.get(b.symbol)?.push(Number(BigInt(b.c)));
    cash = BigInt(msg.account.cash_quote_units);
    equity = BigInt(msg.account.equity_quote_units);
    positions = new Map((msg.account.positions as Pos[]).map((p) => [p.symbol, p]));
    const orders = decide(msg.seq);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    break;
  }
}
