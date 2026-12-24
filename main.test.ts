// Run: node --test main.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bot } from './main.ts';

const MINT = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
const hello = {
  type: 'hello', protocol: 'agent-fun/replay/v2', seed: '1',
  capital: { lamports: '10000000000' },
  caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
  latency_slots: 2,
  fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
};

function trade(slot: number, user: string, priceMul = 1) {
  return {
    event: 'TradeEvent', mint: MINT, slot, is_buy: true, user,
    sol_amount: '200000000', token_amount: '1000000',
    virtual_quote_reserves: String(Math.floor(30_000_000_000 * priceMul)),
    virtual_token_reserves: '1000000000000000',
    real_quote_reserves: '5000000000', real_token_reserves: '700000000000000',
  };
}

function batch(seq: number, slot: number, events: any[], fills: any[] = [], positions: any[] = []) {
  return {
    type: 'batch', seq, slot, events, marks: [], fills,
    account: { cash_lamports: '10000000000', positions },
  };
}

function driveToBuy(bot: Bot): any[] {
  bot.onBatch(batch(0, 1000, [{ event: 'CreateEvent', mint: MINT, slot: 1000, virtual_quote_reserves: '30000000000', virtual_token_reserves: '1000000000000000', real_token_reserves: '800000000000000' }]));
  let orders: any[] = [];
  // Buys from 8 users over ~400 slots, price rising steadily.
  for (let i = 0; i < 16 && !orders.length; i++) {
    orders = bot.onBatch(batch(i + 1, 1025 + i * 25, [trade(1025 + i * 25, `user${i % 8}`, 1 + i * 0.03)]));
  }
  return orders;
}

test('buys a coin with reserve, broad buyers, buy flow and momentum', () => {
  const bot = new Bot();
  bot.onHello(hello);
  const orders = driveToBuy(bot);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  assert.equal(orders[0].mint, MINT);
  const stake = Number(orders[0].quote_lamports);
  assert.ok(stake >= 11_000_000 && stake <= 25_000_000, `stake ${stake}`);
  // 1% of 5 SOL real reserve = 0.05 SOL cap; stake must respect it.
  assert.ok(stake <= 50_000_000);
});

test('never rebuys the same mint and sells on take-profit', () => {
  const bot = new Bot();
  bot.onHello(hello);
  const buy = driveToBuy(bot);
  assert.equal(buy.length, 1);
  const tokens = '920000000';
  const pos = [{ mint: MINT, token_amount: tokens, cost_lamports: '25000000' }];
  const fill = [{ client_id: buy[0].client_id, mint: MINT, side: 'buy', status: 'filled', reason: null, decided_slot: 1400, slot: 1402, quote_lamports: '25000000', token_amount: tokens, fee_lamports: '0', tx_fee_lamports: '105000', fee_fallback: false }];
  // Price well above entry value -> take-profit sell, and no second buy.
  const orders = bot.onBatch(batch(20, 1450, [trade(1450, 'userX', 1.92)], fill, pos));
  assert.equal(orders.filter((o) => o.side === 'buy').length, 0);
  const sells = orders.filter((o) => o.side === 'sell');
  assert.equal(sells.length, 1);
  assert.equal(sells[0].token_amount, tokens);
});

test('ignores thin coins with no real reserve', () => {
  const bot = new Bot();
  bot.onHello(hello);
  const thin = { ...trade(1100, 'user1'), real_quote_reserves: '100000000' }; // 0.1 SOL
  const orders = bot.onBatch(batch(0, 1100, [thin]));
  assert.equal(orders.length, 0);
});

test('deterministic: same stream, same orders', () => {
  const run = () => {
    const bot = new Bot();
    bot.onHello(hello);
    return JSON.stringify(driveToBuy(bot));
  };
  assert.equal(run(), run());
});
