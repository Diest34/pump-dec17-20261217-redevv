// Flow-confirmed momentum scalper for the pump.fun 6-hour paper sprint.
//
// Idea, in one paragraph: most fresh bonding curves die quietly, and the
// ones that move do so in bursts where many distinct buyers push real SOL
// into the curve over a couple of minutes. The core strategy only buys
// inside such a burst -- price already up at least 8% over two minutes,
// buy flow clearly dominating sell flow, several distinct buyers, and
// enough real reserve that the harness size cap still allows a meaningful
// order. It then gets out fast: a fixed take-profit, a fixed stop-loss, a
// trailing stop once a position is comfortably green, and a time stop so
// capital keeps rotating into fresh bursts instead of sitting in a stalled
// coin. A second, tiny "filler" tier keeps the distinct-coin count on pace
// for the 20-coin guardrail when core entries are scarce. Each mint is
// traded at most once. Everything is a pure function of the event stream:
// no clock, no randomness, no network, no environment.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;

// ---- entry filters -------------------------------------------------------
const MIN_REAL_RESERVE_SOL = 3; // below this the 1%-of-reserve cap is tiny
const MAX_REAL_RESERVE_SOL = 90; // near completion the easy move is over
const FLOW_WINDOW_SLOTS = 300; // ~2 minutes of trades
const MIN_FLOW_TRADES = 8;
const MIN_UNIQUE_BUYERS = 5;
const MIN_BUY_FLOW_SOL = 0.7;
const MIN_BUY_SHARE = 0.58; // buy SOL / (buy + sell SOL) in the window
const MOMENTUM_LOOKBACK_SLOTS = 300; // ~2 minutes: bursts, not blips
const MIN_MOMENTUM = 0.08; // price at least +8% over the lookback
const MAX_MOMENTUM = 0.65; // hotter than this is usually the top
const MAX_RUN_FROM_FIRST = 3.5; // price vs first seen: skip late chases
const MIN_BUY_LAMPORTS = 30_000_000n; // 0.03 SOL: fees stay a small share
const TARGET_POSITION_LAMPORTS = 250_000_000n; // 0.25 SOL total per coin
const MAX_ADDS = 1; // one shot: adding into a rising curve hurt in testing
const ADD_GAP_SLOTS = 12;
const MAX_ENTRY_AGE_SLOTS = 12_000; // only relatively fresh curves

// Filler tier: the guardrail wants round trips on at least 20 coins. Core
// entries are selective, so when the distinct-coin pace falls behind
// schedule the bot opens tiny, tightly-stopped positions on merely-decent
// coins. At 0.012 SOL each, even a losing filler costs only a few ten-
// thousandths of a SOL in fees and slippage, while keeping the entry
// eligible. Fillers never take the last two slots from core entries
// unless the window is nearly over and the count is still short.
const FILLER_SIZE_LAMPORTS = 12_000_000n; // just over the 0.01 SOL minimum
const FILLER_MIN_REAL_RESERVE_SOL = 1.5;
const FILLER_MIN_FLOW_TRADES = 5;
const FILLER_MIN_BUY_SHARE = 0.52;
const FILLER_COOLDOWN_SLOTS = 250;
const FILLER_TAKE_PROFIT = 1.07;
const FILLER_STOP_LOSS = 0.95;
const FILLER_TIME_STOP_SLOTS = 500;

// ---- exit rules ----------------------------------------------------------
const TAKE_PROFIT = 1.15; // sell everything at +15% marked value vs cost
const STOP_LOSS = 0.93; // sell everything at -7%
const TRAIL_ARM = 1.1; // trailing stop arms once +10% was seen
const TRAIL_GIVEBACK = 0.94; // ...and fires 6% below the peak mark
const SOFT_TIME_STOP_SLOTS = 750; // ~5 min: leave unless clearly working
const HARD_TIME_STOP_SLOTS = 1_800; // ~12 min: leave regardless
const FLOW_COLLAPSE_SHARE = 0.3; // sellers dominating the recent window

// ---- pacing --------------------------------------------------------------
// The final window is 6 hours, roughly 54,000 slots. The guardrail wants a
// round trip on at least 20 coins, so if the pace of distinct coins traded
// falls behind a simple linear schedule, the entry filters relax step by
// step rather than finishing the window under the minimum.
const WINDOW_SLOTS = 54_000;
const DISTINCT_TARGET = 24;
const LATE_ENTRY_CUTOFF_SLOTS = 50_500; // no fresh entries near the end
const FORCE_EXIT_SLOTS = 53_200; // flatten before the harness does

const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 1_600;

interface TradeMark {
  slot: number;
  price: number;
}

interface FlowItem {
  slot: number;
  buySol: number;
  sellSol: number;
  buyer: string | null;
}

interface CoinTrack {
  mint: string;
  createdSlot: number | null;
  firstSeenSlot: number;
  firstPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  marks: TradeMark[];
  flow: FlowItem[];
  buyers: Set<string>;
  peakRealReserveSol: number;
}

interface PositionTrack {
  mint: string;
  kind: 'core' | 'filler';
  firstSeenSlot: number;
  peakRatio: number;
  buysSent: number;
  lastBuySlot: number;
  exitSent: boolean;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  // Lamports per raw token unit, scaled up so float precision is ample.
  return (Number(virtualQuote) / Number(virtualToken)) * 1e6;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

export class SprintBot {
  private coins = new Map<string, CoinTrack>();
  private positions = new Map<string, PositionTrack>();
  private tradedMints = new Set<string>();
  private startSlot: number | null = null;
  private peakEquityLamports = 0;
  private lastFillerSlot = -1_000_000;

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (this.startSlot === null) this.startSlot = batch.slot;
    const elapsed = batch.slot - this.startSlot;
    this.ingest(batch);
    this.syncPositions(state, batch.slot);

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Exits first: freeing a slot matters more than opening a new coin.
    for (const [mint, track] of this.positions) {
      if (orders.length >= maxOrders) break;
      const holding = state.positions.get(mint);
      if (!holding || holding.token_amount <= 0n || track.exitSent) continue;
      if (this.hasPending(state, mint, 'sell')) continue;
      const ratio = this.markRatio(state, mint);
      if (ratio !== null && ratio > track.peakRatio) track.peakRatio = ratio;
      if (this.shouldExit(state, mint, track, ratio, elapsed)) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        track.exitSent = true;
      }
    }

    if (elapsed > LATE_ENTRY_CUTOFF_SLOTS) return orders;

    // Add-ons for positions whose burst is still running: the per-reply cap
    // is 1% of real reserve, so reaching a useful size takes a few replies.
    let free = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    for (const [mint, track] of this.positions) {
      if (orders.length >= maxOrders) break;
      if (track.exitSent || track.buysSent >= MAX_ADDS) continue;
      if (batch.slot - track.lastBuySlot < ADD_GAP_SLOTS) continue;
      if (this.hasPending(state, mint, 'buy')) continue;
      const holding = state.positions.get(mint);
      if (!holding || holding.cost_lamports >= TARGET_POSITION_LAMPORTS) continue;
      const ratio = this.markRatio(state, mint);
      if (ratio === null || ratio < 0.97 || ratio > 1.16) continue;
      const coin = this.coins.get(mint);
      if (!coin || !this.flowIsHot(coin, batch.slot, 0)) continue;
      const cap = state.maxBuyLamports(mint);
      const room = TARGET_POSITION_LAMPORTS - holding.cost_lamports;
      const amount = cap < room ? cap : room;
      if (amount < MIN_BUY_LAMPORTS || free < amount + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + txFee;
      track.buysSent += 1;
      track.lastBuySlot = batch.slot;
    }

    // Fresh entries, best score first, at most two per batch so a single
    // hot slot cannot fill the whole book with correlated coins.
    const relax = this.relaxLevel(elapsed);
    const equity = this.equityLamports(state);
    if (equity > this.peakEquityLamports) this.peakEquityLamports = equity;
    const drawdown = this.peakEquityLamports > 0 ? 1 - equity / this.peakEquityLamports : 0;
    if (drawdown > 0.18) return orders; // capital preservation beats pace

    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    const candidates: { mint: string; score: number; cap: bigint }[] = [];
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const mint = event.mint;
      if (this.tradedMints.has(mint) || this.positions.has(mint)) continue;
      if (candidates.some((c) => c.mint === mint)) continue;
      const coin = this.coins.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      const score = this.entryScore(coin, curve.real_quote_reserves, batch.slot, relax);
      if (score === null) continue;
      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      candidates.push({ mint, score, cap });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let opened = 0;
    for (const candidate of candidates) {
      if (opened >= 2 || slotsFree <= 0 || orders.length >= maxOrders) break;
      const amount = candidate.cap < TARGET_POSITION_LAMPORTS ? candidate.cap : TARGET_POSITION_LAMPORTS;
      if (free < amount + txFee) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      free -= amount + txFee;
      slotsFree -= 1;
      opened += 1;
      this.tradedMints.add(candidate.mint);
      this.positions.set(candidate.mint, {
        mint: candidate.mint,
        kind: 'core',
        firstSeenSlot: batch.slot,
        peakRatio: 1,
        buysSent: 1,
        lastBuySlot: batch.slot,
        exitSent: false,
      });
    }

    // Filler tier: keep the distinct-coin pace on schedule for the
    // 20-coin guardrail without diluting the core strategy.
    const desiredDistinct = Math.min(23, (elapsed / 48_000) * 23);
    const urgent = elapsed > 38_000 && this.tradedMints.size < 21;
    const cooldown = urgent ? 60 : FILLER_COOLDOWN_SLOTS;
    const committedNow = state.hello.caps.max_open_positions - slotsFree;
    const slotBudget = urgent ? state.hello.caps.max_open_positions : 3;
    if (
      this.tradedMints.size < desiredDistinct - 0.5 &&
      batch.slot - this.lastFillerSlot >= cooldown &&
      committedNow < slotBudget &&
      orders.length < maxOrders &&
      free >= FILLER_SIZE_LAMPORTS + txFee
    ) {
      let best: { mint: string; score: number } | null = null;
      for (const event of batch.events) {
        if (event.event !== 'TradeEvent') continue;
        const mint = event.mint;
        if (this.tradedMints.has(mint) || this.positions.has(mint)) continue;
        const coin = this.coins.get(mint);
        const curve = state.curves.get(mint);
        if (!coin || !curve || curve.complete) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (realSol < FILLER_MIN_REAL_RESERVE_SOL || realSol > MAX_REAL_RESERVE_SOL) continue;
        if (coin.peakRealReserveSol > 0 && realSol < coin.peakRealReserveSol * 0.5) continue;
        if (state.maxBuyLamports(mint) < FILLER_SIZE_LAMPORTS) continue;
        const stats = this.flowStats(coin, batch.slot);
        const total = stats.buySol + stats.sellSol;
        if (stats.trades < FILLER_MIN_FLOW_TRADES || total <= 0) continue;
        const share = stats.buySol / total;
        if (share < FILLER_MIN_BUY_SHARE) continue;
        const momentum = this.momentum(coin, batch.slot);
        if (momentum !== null && (momentum < -0.08 || momentum > 0.5)) continue;
        const score = share * 2 + clamp01(stats.buyers / 12) + clamp01(realSol / 30);
        if (!best || score > best.score) best = { mint, score };
      }
      if (best) {
        orders.push({
          side: 'buy',
          mint: best.mint,
          quote_lamports: FILLER_SIZE_LAMPORTS,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        this.tradedMints.add(best.mint);
        this.lastFillerSlot = batch.slot;
        this.positions.set(best.mint, {
          mint: best.mint,
          kind: 'filler',
          firstSeenSlot: batch.slot,
          peakRatio: 1,
          buysSent: 1,
          lastBuySlot: batch.slot,
          exitSent: false,
        });
      }
    }
    return orders;
  }

  // ---- bookkeeping -------------------------------------------------------

  private ingest(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        this.coins.set(event.mint, {
          mint: event.mint,
          createdSlot: batch.slot,
          firstSeenSlot: batch.slot,
          firstPrice: price,
          lastPrice: price,
          lastTradeSlot: batch.slot,
          trades: 0,
          marks: price > 0 ? [{ slot: batch.slot, price }] : [],
          flow: [],
          buyers: new Set(),
          peakRealReserveSol: 0,
        });
      } else if (event.event === 'TradeEvent') {
        let coin = this.coins.get(event.mint);
        const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        if (!coin) {
          coin = {
            mint: event.mint,
            createdSlot: null,
            firstSeenSlot: batch.slot,
            firstPrice: price,
            lastPrice: price,
            lastTradeSlot: batch.slot,
            trades: 0,
            marks: [],
            flow: [],
            buyers: new Set(),
            peakRealReserveSol: 0,
          };
          this.coins.set(event.mint, coin);
        }
        coin.trades += 1;
        coin.lastTradeSlot = batch.slot;
        if (price > 0) {
          coin.lastPrice = price;
          coin.marks.push({ slot: batch.slot, price });
        }
        const sol = Number(BigInt(event.sol_amount)) / LAMPORTS;
        coin.flow.push({
          slot: batch.slot,
          buySol: event.is_buy ? sol : 0,
          sellSol: event.is_buy ? 0 : sol,
          buyer: event.is_buy ? event.user : null,
        });
        if (event.is_buy && coin.buyers.size < 400) coin.buyers.add(event.user);
        const realSol = Number(BigInt(event.real_quote_reserves)) / LAMPORTS;
        if (realSol > coin.peakRealReserveSol) coin.peakRealReserveSol = realSol;
        // Keep only the recent past: older marks cannot change a decision.
        const cutoff = batch.slot - 900;
        while (coin.marks.length > 2 && coin.marks[0].slot < cutoff) coin.marks.shift();
        while (coin.flow.length > 0 && coin.flow[0].slot < batch.slot - FLOW_WINDOW_SLOTS - 60) {
          coin.flow.shift();
        }
      }
    }
    // Forget coins that went quiet long ago and were never traded.
    if (batch.seq % 400 === 399) {
      for (const [mint, coin] of this.coins) {
        if (!this.positions.has(mint) && batch.slot - coin.lastTradeSlot > 4_000) {
          this.coins.delete(mint);
        }
      }
    }
  }

  private syncPositions(state: BotState, slot: number): void {
    for (const [mint, holding] of state.positions) {
      if (holding.token_amount <= 0n) continue;
      if (!this.positions.has(mint)) {
        this.tradedMints.add(mint);
        this.positions.set(mint, {
          mint,
          kind: 'core',
          firstSeenSlot: slot,
          peakRatio: 1,
          buysSent: 1,
          lastBuySlot: slot,
          exitSent: false,
        });
      }
    }
    for (const mint of [...this.positions.keys()]) {
      const holding = state.positions.get(mint);
      const stillPending = this.hasPending(state, mint, 'buy') || this.hasPending(state, mint, 'sell');
      if ((!holding || holding.token_amount <= 0n) && !stillPending) {
        this.positions.delete(mint);
      }
    }
  }

  private hasPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === side) return true;
    }
    return false;
  }

  private markRatio(state: BotState, mint: string): number | null {
    const holding = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!holding || !curve || holding.cost_lamports <= 0n) return null;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) return null;
    const valueLamports = (Number(holding.token_amount) * price) / 1e6;
    return valueLamports / Number(holding.cost_lamports);
  }

  private equityLamports(state: BotState): number {
    let equity = Number(state.cash);
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      equity += (Number(holding.token_amount) * price) / 1e6;
    }
    return equity;
  }

  // ---- decisions ---------------------------------------------------------

  private relaxLevel(elapsedSlots: number): number {
    // 0 = full filters. Each level behind schedule loosens the filters a
    // notch; the schedule aims at DISTINCT_TARGET coins by the cutoff.
    const expected = (Math.min(elapsedSlots, LATE_ENTRY_CUTOFF_SLOTS) / LATE_ENTRY_CUTOFF_SLOTS) * DISTINCT_TARGET;
    const behind = expected - this.tradedMints.size;
    if (behind <= 1) return 0;
    if (behind <= 3) return 1;
    if (behind <= 6) return 2;
    return 3;
  }

  private flowStats(coin: CoinTrack, slot: number): {
    trades: number;
    buySol: number;
    sellSol: number;
    buyers: number;
  } {
    let trades = 0;
    let buySol = 0;
    let sellSol = 0;
    const buyers = new Set<string>();
    for (const item of coin.flow) {
      if (slot - item.slot > FLOW_WINDOW_SLOTS) continue;
      trades += 1;
      buySol += item.buySol;
      sellSol += item.sellSol;
      if (item.buyer) buyers.add(item.buyer);
    }
    return { trades, buySol, sellSol, buyers: buyers.size };
  }

  private flowIsHot(coin: CoinTrack, slot: number, relax: number): boolean {
    const stats = this.flowStats(coin, slot);
    const total = stats.buySol + stats.sellSol;
    if (total <= 0) return false;
    const share = stats.buySol / total;
    return (
      stats.trades >= MIN_FLOW_TRADES - relax * 2 &&
      stats.buyers >= Math.max(2, MIN_UNIQUE_BUYERS - relax) &&
      stats.buySol >= MIN_BUY_FLOW_SOL * (1 - relax * 0.18) &&
      share >= MIN_BUY_SHARE - relax * 0.05
    );
  }

  private momentum(coin: CoinTrack, slot: number): number | null {
    // Price now vs the last mark at or before the lookback point.
    const target = slot - MOMENTUM_LOOKBACK_SLOTS;
    let reference: number | null = null;
    for (const mark of coin.marks) {
      if (mark.slot <= target) reference = mark.price;
      else break;
    }
    if (reference === null || reference <= 0 || coin.lastPrice <= 0) return null;
    return coin.lastPrice / reference - 1;
  }

  private entryScore(
    coin: CoinTrack,
    realQuoteReserves: bigint,
    slot: number,
    relax: number,
  ): number | null {
    const realSol = Number(realQuoteReserves) / LAMPORTS;
    if (realSol < MIN_REAL_RESERVE_SOL - relax || realSol > MAX_REAL_RESERVE_SOL) return null;
    // A curve that already gave back most of its reserve is a rug in
    // progress, not a dip worth catching.
    if (coin.peakRealReserveSol > 0 && realSol < coin.peakRealReserveSol * 0.55) return null;
    const age = slot - (coin.createdSlot ?? coin.firstSeenSlot);
    if (coin.createdSlot !== null && age > MAX_ENTRY_AGE_SLOTS) return null;
    if (coin.firstPrice > 0 && coin.lastPrice / coin.firstPrice > MAX_RUN_FROM_FIRST) return null;
    if (!this.flowIsHot(coin, slot, relax)) return null;
    const momentum = this.momentum(coin, slot);
    if (momentum === null) return null;
    if (momentum < MIN_MOMENTUM - relax * 0.012 || momentum > MAX_MOMENTUM) return null;

    const stats = this.flowStats(coin, slot);
    const share = stats.buySol / Math.max(0.0001, stats.buySol + stats.sellSol);
    // Prefer strong-but-not-extreme momentum, dominant flow, many buyers,
    // and a reserve deep enough that exits will not move the curve much.
    const momentumScore = clamp01(momentum / 0.3);
    const flowScore = clamp01((share - 0.5) * 2);
    const buyerScore = clamp01(stats.buyers / 14);
    const depthScore = clamp01(realSol / 40);
    const volumeScore = clamp01(stats.buySol / 4);
    return (
      momentumScore * 3 + flowScore * 2.5 + buyerScore * 1.5 + depthScore + volumeScore
    );
  }

  private shouldExit(
    state: BotState,
    mint: string,
    track: PositionTrack,
    ratio: number | null,
    elapsedSlots: number,
  ): boolean {
    if (elapsedSlots > FORCE_EXIT_SLOTS) return true;
    const curve = state.curves.get(mint);
    if (curve?.complete) return false; // the harness closes completed curves
    const age = state.slot - track.firstSeenSlot;
    if (track.kind === 'filler') {
      if (age > FILLER_TIME_STOP_SLOTS) return true;
      if (ratio !== null && (ratio >= FILLER_TAKE_PROFIT || ratio <= FILLER_STOP_LOSS)) {
        return true;
      }
      return false;
    }
    if (ratio !== null) {
      if (ratio >= TAKE_PROFIT) return true;
      if (ratio <= STOP_LOSS) return true;
      if (track.peakRatio >= TRAIL_ARM && ratio <= track.peakRatio * TRAIL_GIVEBACK) return true;
      if (age > SOFT_TIME_STOP_SLOTS && ratio < 1.04) return true;
    }
    if (age > HARD_TIME_STOP_SLOTS) return true;
    const coin = this.coins.get(mint);
    if (coin && age > 160) {
      const stats = this.flowStats(coin, state.slot);
      const total = stats.buySol + stats.sellSol;
      if (total > 0.4 && stats.buySol / total < FLOW_COLLAPSE_SHARE && (ratio ?? 1) < 1.06) {
        return true;
      }
    }
    return false;
  }
}
