// Synthetic protocol tests for the sprint bot. Run with:
//   node --test strategy.test.ts
// They drive BotState exactly the way runBot does, with hand-built batches.

import assert from 'node:assert/strict';
import test from 'node:test';

import { BotState, type Batch, type Hello } from './vendor/makefun-bot.ts';
import { SprintBot } from './strategy.ts';

const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USER = (i: number) => `Buyer${i}111111111111111111111111111111111`.slice(0, 40);

function hello(): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '42',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: {
      max_open_positions: 5,
      max_order_bps_of_real_reserve: 100,
      max_orders_per_batch: 16,
      shorts: false,
      leverage: false,
    },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  };
}

// A curve whose price is `price` lamports per 1e6 raw tokens, with the
// given real SOL reserve. Virtual reserves are derived from the price.
function reserves(price: number, realSol: number) {
  const virtualToken = 700_000_000_000_000n;
  const virtualQuote = BigInt(Math.round((price / 1e6) * Number(virtualToken)));
  return {
    virtual_quote_reserves: virtualQuote.toString(),
    virtual_token_reserves: virtualToken.toString(),
    real_quote_reserves: BigInt(Math.round(realSol * 1e9)).toString(),
    real_token_reserves: '400000000000000',
  };
}

function trade(slot: number, price: number, realSol: number, isBuy: boolean, user: string, sol = 0.2) {
  return {
    event: 'TradeEvent' as const,
    mint: MINT,
    slot,
    signature: `sig${slot}${user}`,
    block_time: 1_700_000_000 + slot,
    chain_seq: slot,
    sol_amount: BigInt(Math.round(sol * 1e9)).toString(),
    token_amount: '1000000000',
    is_buy: isBuy,
    user,
    timestamp: '1700000000',
    virtual_sol_reserves: '0',
    virtual_token_reserves: '0',
    real_sol_reserves: '0',
    real_token_reserves: '0',
    fee_recipient: USER(99),
    fee_basis_points: '95',
    fee: '0',
    creator: USER(98),
    creator_fee_basis_points: '30',
    creator_fee: '0',
    track_volume: false,
    total_unclaimed_tokens: '0',
    total_claimed_tokens: '0',
    current_sol_volume: '0',
    last_update_timestamp: '1700000000',
    ix_name: 'buy',
    mayhem_mode: false,
    cashback_fee_basis_points: '0',
    cashback: '0',
    buyback_fee_basis_points: '0',
    buyback_fee: '0',
    shareholders: [],
    quote_mint: 'So11111111111111111111111111111111111111112',
    quote_amount: BigInt(Math.round(sol * 1e9)).toString(),
    ...reserves(price, realSol),
    holder_rewards_bps: '0',
    holder_rewards: '0',
    creator_fee_unclaimed: '0',
  };
}

function create(slot: number, price: number) {
  return {
    event: 'CreateEvent' as const,
    name: 'Test Coin',
    symbol: 'TEST',
    uri: 'https://example.invalid/meta.json',
    mint: MINT,
    bonding_curve: USER(97),
    user: USER(96),
    creator: USER(96),
    slot,
    signature: `create${slot}`,
    block_time: 1_700_000_000 + slot,
    chain_seq: 0,
    timestamp: '1700000000',
    virtual_token_reserves: reserves(price, 0).virtual_token_reserves,
    virtual_sol_reserves: reserves(price, 0).virtual_quote_reserves,
    real_token_reserves: '793100000000000',
    token_total_supply: '1000000000000000',
    token_program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    is_mayhem_mode: false,
    is_cashback_enabled: false,
    quote_mint: 'So11111111111111111111111111111111111111112',
    virtual_quote_reserves: reserves(price, 0).virtual_quote_reserves,
    creator_fee_bps: '30',
    is_holder_reward: false,
    depth: 0,
  };
}

function batch(seq: number, slot: number, events: Batch['events'], account?: Batch['account']): Batch {
  return {
    type: 'batch',
    seq,
    slot,
    events,
    marks: [],
    fills: [],
    account: account ?? { cash_lamports: '10000000000', positions: [] },
  };
}

// Feed a rising, buy-dominated burst and return every order it produced.
// Price climbs steadily over ~360 slots with many distinct buyers, which
// is the two-minute burst shape the core strategy looks for.
function feedBurst(bot: SprintBot, state: BotState) {
  let seq = 0;
  const run = (b: Batch) => {
    state.applyBatch(b);
    const orders = bot.onBatch(state, b);
    state.recordOrders(state.toOrders(orders));
    return orders;
  };
  run(batch(seq++, 1000, [create(1000, 100)]));
  const all: ReturnType<typeof run> = [];
  for (let i = 0; i < 14; i++) {
    const slot = 1030 + i * 30;
    const price = 100 + i * 1.2; // steady climb
    all.push(
      ...run(
        batch(seq++, slot, [
          trade(slot, price, 12 + i * 0.4, true, USER(i), 0.25),
          trade(slot, price, 12 + i * 0.4, true, USER(i + 20), 0.15),
        ]),
      ),
    );
  }
  return all;
}

test('buys into a flow-confirmed rising burst', () => {
  const bot = new SprintBot();
  const state = new BotState(hello());
  const orders = feedBurst(bot, state);
  const buys = orders.filter((o) => o.side === 'buy');
  assert.ok(buys.length >= 1, 'expected at least one buy order');
  assert.equal(buys[0].mint, MINT);
});

test('does not buy a flat, sell-dominated coin', () => {
  const bot = new SprintBot();
  const state = new BotState(hello());
  let seq = 0;
  const run = (b: Batch) => {
    state.applyBatch(b);
    return bot.onBatch(state, b);
  };
  run(batch(seq++, 1000, [create(1000, 100)]));
  let orders: ReturnType<typeof run> = [];
  for (let i = 0; i < 12; i++) {
    const slot = 1010 + i * 8;
    orders = run(
      batch(seq++, slot, [
        trade(slot, 100 - i * 0.5, 12, false, USER(i), 0.3),
        trade(slot, 100 - i * 0.5, 12, true, USER(i + 20), 0.05),
      ]),
    );
  }
  assert.equal(orders.filter((o) => o.side === 'buy').length, 0);
});

test('sells everything at the take-profit mark', () => {
  const bot = new SprintBot();
  const state = new BotState(hello());
  feedBurst(bot, state);
  // Position: 1e12 raw tokens costing 0.1 SOL. At price 130 the mark is
  // 0.13 SOL, a +30% ratio, past the +20% take-profit.
  const account = {
    cash_lamports: '9900000000',
    positions: [{ mint: MINT, token_amount: '1000000000000', cost_lamports: '100000000' }],
  };
  const b = batch(100, 1500, [trade(1500, 130, 16, true, USER(50), 0.1)], account);
  state.applyBatch(b);
  const orders = bot.onBatch(state, b);
  const sells = orders.filter((o) => o.side === 'sell');
  assert.equal(sells.length, 1);
  assert.equal(sells[0].side === 'sell' && sells[0].token_amount, 1_000_000_000_000n);
});

test('sells everything at the stop-loss mark', () => {
  const bot = new SprintBot();
  const state = new BotState(hello());
  feedBurst(bot, state);
  // Same position marked at price 85: 0.085 SOL vs 0.1 cost = -15%.
  const account = {
    cash_lamports: '9900000000',
    positions: [{ mint: MINT, token_amount: '1000000000000', cost_lamports: '100000000' }],
  };
  const b = batch(100, 1500, [trade(1500, 85, 10, false, USER(50), 0.1)], account);
  state.applyBatch(b);
  const orders = bot.onBatch(state, b);
  assert.equal(orders.filter((o) => o.side === 'sell').length, 1);
});

test('never re-enters a mint it already traded', () => {
  const bot = new SprintBot();
  const state = new BotState(hello());
  feedBurst(bot, state);
  // Flat account again (position closed), another identical burst later:
  // the mint is in the traded set, so no second buy may appear.
  let seq = 200;
  let buys = 0;
  for (let i = 0; i < 14; i++) {
    const slot = 3000 + i * 30;
    const b = batch(seq++, slot, [
      trade(slot, 100 + i * 1.2, 14, true, USER(i + 40), 0.25),
      trade(slot, 100 + i * 1.2, 14, true, USER(i + 60), 0.15),
    ]);
    state.applyBatch(b);
    const orders = bot.onBatch(state, b);
    state.recordOrders(state.toOrders(orders));
    buys += orders.filter((o) => o.side === 'buy').length;
  }
  assert.equal(buys, 0);
});

test('opens a tiny filler when the distinct-coin pace is behind', () => {
  const bot = new SprintBot();
  const state = new BotState(hello());
  // First batch fixes the start slot; the second arrives far into the
  // window with no coins traded yet, so the pace schedule wants a filler.
  const first = batch(0, 1000, []);
  state.applyBatch(first);
  bot.onBatch(state, first);
  const events = [];
  for (let i = 0; i < 6; i++) {
    events.push(trade(21_000 + i, 100, 10, true, USER(i + 70), 0.2));
  }
  const b = batch(1, 21_010, events);
  state.applyBatch(b);
  const orders = bot.onBatch(state, b);
  const buys = orders.filter((o) => o.side === 'buy');
  assert.equal(buys.length, 1);
  assert.equal(buys[0].side === 'buy' && buys[0].quote_lamports, 12_000_000n);
});

test('stays quiet with no events at all', () => {
  const bot = new SprintBot();
  const state = new BotState(hello());
  const b = batch(0, 500, []);
  state.applyBatch(b);
  assert.deepEqual(bot.onBatch(state, b), []);
});
