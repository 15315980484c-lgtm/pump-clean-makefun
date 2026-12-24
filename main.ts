// Deterministic Pump.fun 6H paper-trading bot (agent-fun/replay/v2).
//
// Protocol: hello / batch / done NDJSON on stdin, one reply per batch on stdout,
// echoing the batch seq. No network, no clock, no randomness: every decision is
// a pure function of the hello/batch stream, so two executions agree byte for
// byte.
//
// Strategy, in one paragraph: most fresh bonding curves die, and the size cap
// (1% of real SOL reserve) means a >=0.01 SOL round trip needs a coin that has
// already attracted >=1 SOL of real reserve. So this bot only buys coins that
// have real reserve, a broad set of recent buyers, buy flow dominating sell
// flow, and moderate (not parabolic) upward momentum. Stakes are small
// (<=0.025 SOL, capped by the reserve rule), at most 4 positions run at once,
// a mint is never bought twice, and exits are tight: stop-loss, take-profit,
// trailing stop off the peak mark, a flow-flip exit, and a hard time exit.
// As the 6h window runs down the entry bar relaxes in steps so the bot still
// completes >=20 round trips of >=0.01 SOL, and near the end everything is
// sold by the bot itself rather than left to the harness flatten.

const LAMPORTS = 1_000_000_000;
const TOTAL_SLOTS = 54_000; // ~6h at ~0.4s/slot; only used for pacing
const MAX_CONCURRENT = 4;
const TARGET_ROUND_TRIPS = 26;
const MIN_BUY = 11_000_000; // 0.011 SOL, safely over the 0.01 round-trip bar
const MAX_STAKE = 25_000_000; // 0.025 SOL

type Order =
  | { side: 'buy'; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface Coin {
  mint: string;
  createdSlot: number;
  lastSlot: number;
  complete: boolean;
  realReserve: number; // lamports
  price: number; // lamports per token unit (virtual quote / virtual token)
  trades: number;
  buys: number;
  sells: number;
  buyFlow: number; // decayed lamports bought
  sellFlow: number; // decayed lamports sold
  flowSlot: number;
  buyers: Set<string>;
  lastWasBuy: boolean;
  lastBigSellSlot: number;
  snaps: { slot: number; price: number }[];
}

interface Holding {
  tokens: bigint;
  cost: number; // lamports
  entrySlot: number;
  peakRatio: number;
  sellPending: boolean;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

export class Bot {
  private caps = { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16 };
  private txFee = 105_000;
  private cash = 10 * LAMPORTS;
  private firstSlot = -1;
  private seq = 0;
  private orderNo = 0;
  private coins = new Map<string, Coin>();
  private holdings = new Map<string, Holding>();
  private pendingBuy = new Set<string>();
  private everBought = new Set<string>();
  private buyAttempts = new Map<string, number>();
  private roundTrips = 0;
  private soldMints = new Set<string>();

  onHello(hello: any): void {
    if (hello?.caps) this.caps = hello.caps;
    if (hello?.capital?.lamports) this.cash = Number(hello.capital.lamports);
    if (hello?.fees) {
      this.txFee = Number(hello.fees.base_fee_lamports ?? 5000) + Number(hello.fees.priority_fee_lamports ?? 100000);
    }
  }

  private coin(mint: string, slot: number): Coin {
    let c = this.coins.get(mint);
    if (!c) {
      c = {
        mint, createdSlot: slot, lastSlot: slot, complete: false, realReserve: 0,
        price: 0, trades: 0, buys: 0, sells: 0, buyFlow: 0, sellFlow: 0,
        flowSlot: slot, buyers: new Set(), lastWasBuy: false, lastBigSellSlot: -1e9,
        snaps: [],
      };
      this.coins.set(mint, c);
    }
    return c;
  }

  private decay(c: Coin, slot: number): void {
    const dt = Math.max(0, slot - c.flowSlot);
    if (dt > 0) {
      const f = Math.pow(0.5, dt / 150); // ~1 minute half-life
      c.buyFlow *= f;
      c.sellFlow *= f;
      c.flowSlot = slot;
    }
  }

  private applyEvent(e: any): void {
    const slot = Number(e.slot ?? 0);
    if (e.event === 'CreateEvent') {
      const c = this.coin(e.mint, slot);
      c.createdSlot = slot;
      const vt = Number(e.virtual_token_reserves), vq = Number(e.virtual_quote_reserves);
      if (vt > 0) c.price = vq / vt;
      return;
    }
    if (e.event === 'CompleteEvent') {
      this.coin(e.mint, slot).complete = true;
      return;
    }
    if (e.event !== 'TradeEvent') return;
    const c = this.coin(e.mint, slot);
    this.decay(c, slot);
    c.lastSlot = slot;
    c.trades += 1;
    const sol = Number(e.sol_amount ?? e.quote_amount ?? 0);
    if (e.is_buy) {
      c.buys += 1;
      c.buyFlow += sol;
      if (c.buyers.size < 64 && e.user) c.buyers.add(e.user);
      c.lastWasBuy = true;
    } else {
      c.sells += 1;
      c.sellFlow += sol;
      c.lastWasBuy = false;
      if (sol >= 0.3 * LAMPORTS) c.lastBigSellSlot = slot;
    }
    const vt = Number(e.virtual_token_reserves), vq = Number(e.virtual_quote_reserves);
    if (vt > 0 && vq > 0) c.price = vq / vt;
    c.realReserve = Number(e.real_quote_reserves ?? e.real_sol_reserves ?? c.realReserve);
    const last = c.snaps[c.snaps.length - 1];
    if (!last || slot - last.slot >= 25) {
      c.snaps.push({ slot, price: c.price });
      if (c.snaps.length > 48) c.snaps.shift();
    }
  }

  private momentum(c: Coin, lookback: number, slot: number): number | null {
    // Price change vs the snapshot closest to `lookback` slots ago.
    let best: { slot: number; price: number } | null = null;
    for (const s of c.snaps) {
      if (s.slot <= slot - lookback * 0.5) best = s;
      else break;
    }
    if (!best || best.price <= 0 || c.price <= 0) return null;
    return c.price / best.price - 1;
  }

  private applyFills(fills: any[], slot: number): void {
    for (const f of fills ?? []) {
      if (f.side === 'buy') {
        this.pendingBuy.delete(f.mint);
        if (f.status === 'filled') {
          this.everBought.add(f.mint);
          if (!this.holdings.has(f.mint)) {
            this.holdings.set(f.mint, {
              tokens: BigInt(f.token_amount), cost: Number(f.quote_lamports),
              entrySlot: slot, peakRatio: 1, sellPending: false,
            });
          }
        }
      } else if (f.side === 'sell' && f.status === 'filled') {
        if (!this.soldMints.has(f.mint)) {
          this.soldMints.add(f.mint);
          this.roundTrips += 1;
        }
        this.holdings.delete(f.mint);
      } else if (f.side === 'sell') {
        const h = this.holdings.get(f.mint);
        if (h) h.sellPending = false; // rejected/failed: retry next batch
      }
    }
  }

  private syncAccount(account: any, slot: number): void {
    if (!account) return;
    this.cash = Number(account.cash_lamports ?? this.cash);
    const seen = new Set<string>();
    for (const p of account.positions ?? []) {
      const tokens = BigInt(p.token_amount);
      if (tokens <= 0n) continue;
      seen.add(p.mint);
      const h = this.holdings.get(p.mint);
      if (h) {
        h.tokens = tokens;
        h.cost = Number(p.cost_lamports ?? h.cost);
      } else {
        this.holdings.set(p.mint, {
          tokens, cost: Number(p.cost_lamports ?? 0), entrySlot: slot,
          peakRatio: 1, sellPending: false,
        });
        this.everBought.add(p.mint);
      }
    }
    for (const mint of [...this.holdings.keys()]) {
      if (!seen.has(mint) && !this.pendingBuy.has(mint)) this.holdings.delete(mint);
    }
  }

  onBatch(batch: any): Order[] {
    const slot = Number(batch.slot ?? 0);
    this.seq = Number(batch.seq ?? this.seq);
    if (this.firstSlot < 0) this.firstSlot = slot;
    const progress = clamp((slot - this.firstSlot) / TOTAL_SLOTS, 0, 1);

    for (const m of batch.marks ?? []) {
      const c = this.coin(m.mint, slot);
      const vt = Number(m.virtual_token_reserves), vq = Number(m.virtual_quote_reserves);
      if (vt > 0 && vq > 0) c.price = vq / vt;
      c.realReserve = Number(m.real_quote_reserves ?? c.realReserve);
    }
    const touched = new Set<string>();
    for (const e of batch.events ?? []) {
      this.applyEvent(e);
      if (e.mint) touched.add(e.mint);
    }
    this.applyFills(batch.fills ?? [], slot);
    this.syncAccount(batch.account, slot);

    const orders: Order[] = [];
    const maxOrders = Math.min(this.caps.max_orders_per_batch, 16);
    const id = () => `o${++this.orderNo}`;

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, h] of this.holdings) {
      if (orders.length >= maxOrders) break;
      if (h.sellPending || h.tokens <= 0n) continue;
      const c = this.coins.get(mint);
      if (!c || c.complete) continue; // harness closes completed curves itself
      const value = c.price > 0 ? Number(h.tokens) * c.price : h.cost;
      const ratio = h.cost > 0 ? value / h.cost : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const age = slot - h.entrySlot;
      this.decay(c, slot);
      const late = progress > 0.85;
      const stop = late ? 0.94 : 0.92;
      const take = late ? 1.1 : 1.2;
      const maxHold = late ? 250 : 500;
      let sell = false;
      if (progress > 0.965) sell = true; // flatten ourselves before the end
      else if (ratio <= stop) sell = true;
      else if (ratio >= take) sell = true;
      else if (h.peakRatio >= 1.15 && ratio <= h.peakRatio * 0.9) sell = true;
      else if (age >= maxHold) sell = true;
      else if (age >= 120 && ratio < 1.05 && c.sellFlow > 2 * c.buyFlow + 0.2 * LAMPORTS) sell = true;
      else if (slot - c.lastBigSellSlot <= 30 && ratio < 1.1 && age >= 40) sell = true;
      if (sell) {
        h.sellPending = true;
        orders.push({
          side: 'sell', client_id: id(), mint,
          token_amount: h.tokens.toString(), max_slippage_bps: 4000,
        });
      }
    }

    // ---- entries ----
    const openCount = this.holdings.size + this.pendingBuy.size;
    const room = Math.min(MAX_CONCURRENT, this.caps.max_open_positions) - openCount;
    const need = TARGET_ROUND_TRIPS - this.roundTrips - openCount;
    const behind = need > 0 && progress > 0.35 && need / Math.max(0.05, 1 - progress) > 26;
    const relax = progress > 0.8 || behind ? 2 : progress > 0.55 || (need > 12 && progress > 0.3) ? 1 : 0;
    if (room > 0 && progress < (need > 0 ? 0.94 : 0.9) && orders.length < maxOrders) {
      const minReserve = [3.5, 1.8, 1.15][relax] * LAMPORTS;
      const minBuys = [12, 7, 4][relax];
      const minBuyers = [7, 4, 3][relax];
      const scored: { c: Coin; score: number; stake: number }[] = [];
      for (const mint of touched) {
        const c = this.coins.get(mint);
        if (!c || c.complete || c.price <= 0) continue;
        if (this.everBought.has(mint) || this.pendingBuy.has(mint) || this.holdings.has(mint)) continue;
        if ((this.buyAttempts.get(mint) ?? 0) >= 2) continue;
        const age = slot - c.createdSlot;
        if (age < 15 || age > 20_000) continue;
        if (c.realReserve < minReserve) continue;
        if (c.buys < minBuys || c.buyers.size < minBuyers) continue;
        if (!c.lastWasBuy) continue;
        if (slot - c.lastBigSellSlot <= 60 && relax < 2) continue;
        this.decay(c, slot);
        const flowRatio = c.buyFlow / Math.max(1, c.sellFlow);
        if (c.buyFlow < [0.6, 0.35, 0.15][relax] * LAMPORTS) continue;
        if (flowRatio < [3.0, 1.8, 1.0][relax]) continue;
        const mom = this.momentum(c, 200, slot);
        const momLo = [0.08, 0.02, -0.08][relax];
        const momHi = [0.65, 1.0, 2.0][relax];
        if (mom === null || mom < momLo || mom > momHi) continue;
        const cap = Math.floor((c.realReserve * this.caps.max_order_bps_of_real_reserve) / 10_000);
        const stake = Math.min(MAX_STAKE, Math.floor(cap * 0.92));
        if (stake < MIN_BUY) continue;
        const score =
          Math.log1p(c.buyFlow / LAMPORTS) * 2 +
          Math.min(flowRatio, 6) * 0.5 +
          clamp(mom, -0.2, 1) * 1.5 +
          Math.min(c.buyers.size, 20) * 0.05 +
          Math.min(c.realReserve / LAMPORTS, 20) * 0.03;
        scored.push({ c, score, stake });
      }
      scored.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
      let free = this.cash - this.pendingBuy.size * (MAX_STAKE + this.txFee);
      let slotsLeft = room;
      for (const s of scored) {
        if (slotsLeft <= 0 || orders.length >= maxOrders) break;
        if (free < s.stake + this.txFee) continue;
        this.pendingBuy.add(s.c.mint);
        this.buyAttempts.set(s.c.mint, (this.buyAttempts.get(s.c.mint) ?? 0) + 1);
        orders.push({
          side: 'buy', client_id: id(), mint: s.c.mint,
          quote_lamports: String(s.stake), max_slippage_bps: 1800,
        });
        free -= s.stake + this.txFee;
        slotsLeft -= 1;
      }
    }
    return orders;
  }
}

async function main(): Promise<void> {
  const bot = new Bot();
  let buf = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') bot.onHello(msg);
      else if (msg.type === 'batch') {
        const orders = bot.onBatch(msg);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') return;
    }
  }
}

const invoked = process.argv[1] ?? '';
if (invoked.endsWith('main.ts') || invoked.endsWith('main.js')) {
  await main();
}
