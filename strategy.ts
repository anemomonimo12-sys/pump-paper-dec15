// Strong-coin momentum paper bot for the pump.fun 6h replay (agent-fun/replay/v2).
//
// Idea, in one paragraph: most fresh bonding curves die quietly, and the first
// slots of a launch are a sniper bundle dumping on whoever chases it, so this
// bot never buys a launch blind and never buys young. It watches every curve's
// trade stream and only spends paper SOL on a coin that has already proven
// itself: at least ~100 slots old, 25+ distinct buyers, 10+ SOL of real reserve,
// buy flow still ahead of sell flow over the last 300 slots, and a price that
// has lifted off its launch level without already going vertical (under 5x).
// The order size is the harness cap itself (1% of the real SOL reserve, max
// 0.3 SOL), so stakes grow only on curves that already attracted real money.
// The buy carries a tight 5% slippage limit: if the price runs away during the
// 2-slot fill latency, the harness refuses the fill instead of letting the bot
// chase the top — that anti-chase filter is where much of the edge lives.
// Exits are mechanical: +20% take-profit, a trailing stop armed at +12%, a
// -20% stop-loss, and a 1500-slot time stop; a refused sell is retried on the
// next batch. One entry per mint, at most the harness's open-position cap,
// everything deterministic: no clock, no randomness, no environment — only
// the hello, the batch events, marks and fills.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest a curve may be (slots since its CreateEvent) before we may buy. */
  minAgeSlots: number;
  /** Oldest a curve may be and still be a fresh entry. */
  maxAgeSlots: number;
  /** Minimum distinct buyers seen on the curve. */
  minBuyers: number;
  /** Minimum buy trades seen on the curve. */
  minBuys: number;
  /** Recent-flow window, in slots. */
  flowWindowSlots: number;
  /** Recent buy SOL must be at least this multiple of recent sell SOL. */
  minFlowRatio: number;
  /** Price must be at least this multiple of the launch price. */
  minLift: number;
  /** Price must be at most this multiple of the launch price (not already vertical). */
  maxLift: number;
  /** Real SOL reserve band (SOL) a curve must sit in to be bought. */
  minRealSol: number;
  maxRealSol: number;
  /** No single buy may exceed this share of all buy SOL (one-whale filter). */
  maxSingleBuyShare: number;
  /** Largest stake, SOL; the harness cap usually binds first. */
  maxStakeSol: number;
  /** Smallest stake worth sending, SOL (guardrail round trips start at 0.01). */
  minStakeSol: number;
  /** Sell everything at this multiple of entry cost. */
  takeProfit: number;
  /** Trailing stop arms once value reaches this multiple of cost... */
  trailArm: number;
  /** ...and fires after giving back this fraction from the peak value. */
  trailGiveBack: number;
  /** Sell everything at or below this multiple of entry cost. */
  stopLoss: number;
  /** Sell after holding this many slots, whatever the price. */
  maxHoldSlots: number;
  /** Buy slippage tolerance, bps. Tight on purpose: if the price runs away
   *  during the 2-slot latency, the fill is refused instead of chasing the top. */
  buySlippageBps: number;
  /** Sell slippage tolerance, bps. Wide: an exit that must happen should fill. */
  sellSlippageBps: number;
  /** Re-arm a mint whose buy was refused (slippage/failed tx) for a later try. */
  retryRefusedBuy: boolean;
  /** Retry a refused sell on the next batch (false: hold the position instead). */
  retryRefusedSell: boolean;
}

export const DEFAULT_PARAMS: Params = {
  minAgeSlots: 100,
  maxAgeSlots: 30000,
  minBuyers: 25,
  minBuys: 25,
  flowWindowSlots: 300,
  minFlowRatio: 1.5,
  minLift: 1,
  maxLift: 5,
  minRealSol: 10,
  maxRealSol: 85,
  maxSingleBuyShare: 1,
  maxStakeSol: 0.3,
  minStakeSol: 0.012,
  takeProfit: 1.2,
  trailArm: 1.12,
  trailGiveBack: 0.1,
  stopLoss: 0.8,
  maxHoldSlots: 1500,
  buySlippageBps: 500,
  sellSlippageBps: 2500,
  retryRefusedBuy: false,
  retryRefusedSell: true,
};

const LAMPORTS = 1_000_000_000;

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
}

interface CoinWatch {
  createdSlot: number | null;
  launchPrice: number | null;
  buyers: Set<string>;
  buys: number;
  sells: number;
  grossBuySol: number;
  biggestBuySol: number;
  flow: FlowTick[];
  entered: boolean;
}

interface OpenTrade {
  decidedSlot: number;
  peakRatio: number;
  sellSent: boolean;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number | null {
  if (virtualToken === 0n) return null;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const watch = new Map<string, CoinWatch>();
  const open = new Map<string, OpenTrade>();

  function watchFor(mint: string): CoinWatch {
    let w = watch.get(mint);
    if (w === undefined) {
      w = {
        createdSlot: null,
        launchPrice: null,
        buyers: new Set(),
        buys: 0,
        sells: 0,
        grossBuySol: 0,
        biggestBuySol: 0,
        flow: [],
        entered: false,
      };
      watch.set(mint, w);
    }
    return w;
  }

  function recentFlow(w: CoinWatch, slot: number): { buy: number; sell: number } {
    const floor = slot - params.flowWindowSlots;
    while (w.flow.length > 0 && w.flow[0].slot < floor) w.flow.shift();
    let buy = 0;
    let sell = 0;
    for (const t of w.flow) {
      buy += t.buySol;
      sell += t.sellSol;
    }
    return { buy, sell };
  }

  function entrySignal(state: BotState, mint: string, slot: number): bigint | null {
    const w = watch.get(mint);
    const curve = state.curves.get(mint);
    if (w === undefined || curve === undefined || curve.complete || w.entered) return null;
    if (w.createdSlot === null || w.launchPrice === null) return null;
    const age = slot - w.createdSlot;
    if (age < params.minAgeSlots || age > params.maxAgeSlots) return null;
    if (w.buyers.size < params.minBuyers || w.buys < params.minBuys) return null;
    if (w.grossBuySol <= 0 || w.biggestBuySol / w.grossBuySol > params.maxSingleBuyShare) return null;
    const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
    if (realSol < params.minRealSol || realSol > params.maxRealSol) return null;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price === null) return null;
    const lift = price / w.launchPrice;
    if (lift < params.minLift || lift > params.maxLift) return null;
    const flow = recentFlow(w, slot);
    if (flow.buy < params.minFlowRatio * Math.max(flow.sell, 0.02)) return null;
    if (flow.buy < 0.25) return null;
    const cap = state.maxBuyLamports(mint);
    const wanted = BigInt(Math.round(params.maxStakeSol * LAMPORTS));
    const stake = cap < wanted ? cap : wanted;
    if (stake < BigInt(Math.round(params.minStakeSol * LAMPORTS))) return null;
    return stake;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      const touched = new Set<string>();

      // Refused orders: a sell that did not fill must be retried next batch;
      // a refused buy optionally re-arms the mint for a later attempt.
      for (const f of batch.fills) {
        if (f.status === 'filled') continue;
        if (f.side === 'sell') {
          const trade = open.get(f.mint);
          if (trade !== undefined && params.retryRefusedSell) trade.sellSent = false;
        } else if (params.retryRefusedBuy && !state.positions.has(f.mint)) {
          const w = watch.get(f.mint);
          if (w !== undefined) w.entered = false;
          open.delete(f.mint);
        }
      }

      for (const e of batch.events) {
        touched.add(e.mint);
        const w = watchFor(e.mint);
        if (e.event === 'CreateEvent') {
          w.createdSlot = e.slot;
          w.launchPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        } else if (e.event === 'TradeEvent') {
          const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
          if (w.launchPrice === null) {
            const curve = state.curves.get(e.mint);
            if (curve !== undefined) {
              w.launchPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
            }
          }
          if (e.is_buy) {
            w.buys += 1;
            w.buyers.add(e.user);
            w.grossBuySol += sol;
            if (sol > w.biggestBuySol) w.biggestBuySol = sol;
            w.flow.push({ slot: e.slot, buySol: sol, sellSol: 0 });
          } else {
            w.sells += 1;
            w.flow.push({ slot: e.slot, buySol: 0, sellSol: sol });
          }
        }
      }
      for (const m of batch.marks) touched.add(m.mint);

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      let freeCash = state.freeCashLamports();

      // Exits first: freeing a position slot matters more than a fresh entry.
      for (const [mint, holding] of state.positions) {
        if (orders.length >= orderCap) break;
        const trade = open.get(mint);
        if (trade === undefined || trade.sellSent) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price === null || holding.cost_lamports === 0n) continue;
        // Spot value with a small haircut for the sell-side curve fee (~1.25%)
        // and price impact, so ratio approximates proceeds / cost.
        const valueSol = (Number(holding.token_amount) * price * 0.985) / LAMPORTS;
        const costSol = Number(holding.cost_lamports) / LAMPORTS;
        const ratio = valueSol / costSol;
        if (ratio > trade.peakRatio) trade.peakRatio = ratio;

        const heldSlots = slot - trade.decidedSlot;
        const shouldSell =
          ratio >= params.takeProfit ||
          ratio <= params.stopLoss ||
          heldSlots >= params.maxHoldSlots ||
          (trade.peakRatio >= params.trailArm && ratio <= trade.peakRatio * (1 - params.trailGiveBack));
        if (!shouldSell) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: params.sellSlippageBps,
        });
        trade.sellSent = true;
        freeCash -= txFee;
      }

      // Drop bookkeeping for positions the account no longer holds.
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint)) {
          let pendingBuy = false;
          for (const p of state.pending.values()) {
            if (p.order.mint === mint && p.order.side === 'buy') pendingBuy = true;
          }
          if (!pendingBuy) open.delete(mint);
        }
      }

      // Entries: only coins that moved in this batch, strongest recent flow first.
      let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (slotsFree > 0 && orders.length < orderCap) {
        const candidates: { mint: string; stake: bigint; flowBuy: number }[] = [];
        for (const mint of touched) {
          if (open.has(mint) || state.positions.has(mint)) continue;
          const stake = entrySignal(state, mint, slot);
          if (stake === null) continue;
          const w = watch.get(mint);
          const flowBuy = w === undefined ? 0 : recentFlow(w, slot).buy;
          candidates.push({ mint, stake, flowBuy });
        }
        candidates.sort((a, b) => b.flowBuy - a.flowBuy || (a.mint < b.mint ? -1 : 1));
        for (const c of candidates) {
          if (slotsFree <= 0 || orders.length >= orderCap) break;
          if (freeCash < c.stake + txFee) continue;
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: c.stake,
            max_slippage_bps: params.buySlippageBps,
          });
          const w = watch.get(c.mint);
          if (w !== undefined) w.entered = true;
          open.set(c.mint, { decidedSlot: slot, peakRatio: 1, sellSent: false });
          freeCash -= c.stake + txFee;
          slotsFree -= 1;
        }
      }

      return orders;
    },
  };
}
