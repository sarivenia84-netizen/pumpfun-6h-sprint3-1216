import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type Fill,
  type OrderInput,
} from './vendor/makefun-bot.ts';

export const DEFAULT_PARAMS = {
  WINDOW: 40,
  MIN_AGE: 90,
  MIN_RESERVE_SOL: 20,
  MAX_RESERVE_SOL: 60,
  BREADTH_MIN_BUYERS: 6,
  PACE_SLOTS: 600,
  COOLDOWN: 90,
  BREADTH_STAKE: 0.015,
  CASH_FLOOR: 0.10,
  STOP_LOSS: 0.07,
  TRAIL_ARM: 0.08,
  TRAIL: 0.08,
  WINDOW_UP: 0.02,
  FADE_NET_SOL: 0.6,
  BIG_SELL_SOL: 2.0,
  MAX_HOLD: 150,
  BUY_SLIPPAGE_BPS: 1500,
  EXIT_SLIPPAGE_BPS: 10000,
  MAX_ORDERS_PER_BATCH: 6,
  MAX_ROTATION_ENTRIES: 0,
  DRAWDOWN_GUARD: 0.25,
  MIN_ROUND_TRIP_SOL: 0.01,
} as const;

const BPS = 10_000n;

// Configuration is decimal, but all market arithmetic below uses exact bigint fixed point.
function decimalToFixed(value: number, decimals: number): bigint {
  const text = String(value);
  const [whole, fraction = ''] = text.split('.');
  if (!/^\d+$/.test(whole) || !/^\d*$/.test(fraction) || fraction.length > decimals) {
    throw new Error(`Unsupported fixed-point value: ${text}`);
  }
  const scale = 10n ** BigInt(decimals);
  const digits = (fraction + '0'.repeat(decimals)).slice(0, decimals);
  return BigInt(whole) * scale + BigInt(digits || '0');
}

function solToLamports(value: number): bigint {
  return decimalToFixed(value, 9);
}

function ratioToBps(value: number): bigint {
  return decimalToFixed(value, 4);
}

const STAKE_LAMPORTS = solToLamports(DEFAULT_PARAMS.BREADTH_STAKE);
const CASH_FLOOR_BPS = ratioToBps(DEFAULT_PARAMS.CASH_FLOOR);
const STOP_LOSS_BPS = ratioToBps(DEFAULT_PARAMS.STOP_LOSS);
const TRAIL_ARM_BPS = ratioToBps(DEFAULT_PARAMS.TRAIL_ARM);
const TRAIL_BPS = ratioToBps(DEFAULT_PARAMS.TRAIL);
const WINDOW_UP_BPS = ratioToBps(DEFAULT_PARAMS.WINDOW_UP);
const DRAWDOWN_GUARD_BPS = ratioToBps(DEFAULT_PARAMS.DRAWDOWN_GUARD);
const MIN_RESERVE_LAMPORTS = solToLamports(DEFAULT_PARAMS.MIN_RESERVE_SOL);
const MAX_RESERVE_LAMPORTS = solToLamports(DEFAULT_PARAMS.MAX_RESERVE_SOL);
const FADE_NET_LAMPORTS = solToLamports(DEFAULT_PARAMS.FADE_NET_SOL);
const BIG_SELL_LAMPORTS = solToLamports(DEFAULT_PARAMS.BIG_SELL_SOL);
const MIN_ROUND_TRIP_LAMPORTS = solToLamports(DEFAULT_PARAMS.MIN_ROUND_TRIP_SOL);

// A price is whole + fraction / denominator quote-lamports per token unit.
// Keeping the remainder avoids both Number conversion and premature rounding.
interface Price {
  whole: bigint;
  fraction: bigint;
  denominator: bigint;
}

interface TapeTrade {
  slot: number;
  is_buy: boolean;
  solLamports: bigint;
  user: string;
  price: Price | null;
}

interface PositionTrack {
  entrySol: bigint;
  lastAddPrice: Price | null;
  entrySlot: number;
  peakValue: bigint;
}

interface FlowMetrics {
  buyerCount: number;
  netSol: bigint;
  largestSell: bigint;
}

function makePrice(quoteReserves: bigint, tokenReserves: bigint): Price | null {
  if (quoteReserves <= 0n || tokenReserves <= 0n) return null;
  return {
    whole: quoteReserves / tokenReserves,
    fraction: quoteReserves % tokenReserves,
    denominator: tokenReserves,
  };
}

function priceNumerator(price: Price): bigint {
  return price.whole * price.denominator + price.fraction;
}

function curvePrice(state: BotState, mint: string): Price | null {
  const curve = state.curves.get(mint);
  return curve === undefined
    ? null
    : makePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
}

function positionValue(state: BotState, mint: string, tokenAmount: bigint): bigint | null {
  const price = curvePrice(state, mint);
  if (price === null) return null;
  return (tokenAmount * priceNumerator(price)) / price.denominator;
}

function summarizeFlow(trades: readonly TapeTrade[]): FlowMetrics {
  if (trades.length === 0) return { buyerCount: 0, netSol: 0n, largestSell: 0n };
  const buyers = new Set<string>();
  let netSol = 0n;
  let largestSell = 0n;
  for (const trade of trades) {
    if (trade.is_buy) {
      buyers.add(trade.user);
      netSol += trade.solLamports;
    } else {
      netSol -= trade.solLamports;
      if (trade.solLamports > largestSell) largestSell = trade.solLamports;
    }
  }
  return { buyerCount: buyers.size, netSol, largestSell };
}

function hasRequiredWindowGain(trades: readonly TapeTrade[], currentPrice: Price | null): boolean {
  const first = trades[0];
  if (first === undefined || first.price === null || currentPrice === null) return false;
  // current / first >= 1 + WINDOW_UP, cross-multiplied without floating point.
  const left = priceNumerator(currentPrice) * first.price.denominator * BPS;
  const right = priceNumerator(first.price) * currentPrice.denominator * (BPS + WINDOW_UP_BPS);
  return left >= right;
}

function hasPendingOrder(state: BotState, mint: string): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.mint === mint) return true;
  }
  return false;
}

function markedEquity(state: BotState): bigint {
  let equity = state.cash;
  for (const [mint, holding] of state.positions) {
    equity += positionValue(state, mint, holding.token_amount) ?? 0n;
  }
  return equity;
}

function createStrategy(): Bot {
  const tapes = new Map<string, TapeTrade[]>();
  const positions = new Map<string, PositionTrack>();
  const cooldownUntil = new Map<string, number>();
  const qualifyingBuys = new Set<string>();
  const completedRoundTrips = new Set<string>();
  let lastBreadthEntrySlot: number | null = null;
  let peakEquity = 0n;

  function processFills(state: BotState, fills: readonly Fill[]): Map<string, number> {
    const buySlots = new Map<string, number>();
    for (const fill of fills) {
      if (fill.status !== 'filled') continue;
      const quoteLamports = BigInt(fill.quote_lamports);
      if (fill.side === 'buy') {
        if (!buySlots.has(fill.mint)) buySlots.set(fill.mint, fill.slot);
        if (quoteLamports >= MIN_ROUND_TRIP_LAMPORTS) qualifyingBuys.add(fill.mint);
        continue;
      }

      cooldownUntil.set(fill.mint, fill.slot + DEFAULT_PARAMS.COOLDOWN);
      if (BigInt(fill.token_amount) > 0n && !state.positions.has(fill.mint)) {
        // Retire this mint after a full exit, even for sub-threshold buys.
        completedRoundTrips.add(fill.mint);
        positions.delete(fill.mint);
      }
    }
    return buySlots;
  }

  function syncPositions(state: BotState, batch: Batch, buySlots: ReadonlyMap<string, number>): void {
    for (const [mint, holding] of state.positions) {
      const price = curvePrice(state, mint);
      const value = positionValue(state, mint, holding.token_amount) ?? 0n;
      const track = positions.get(mint);
      if (track === undefined) {
        positions.set(mint, {
          entrySol: holding.cost_lamports,
          lastAddPrice: price,
          entrySlot: buySlots.get(mint) ?? batch.slot,
          peakValue: value,
        });
      } else if (buySlots.has(mint)) {
        // External fills only; the strategy itself never adds.
        track.entrySol = holding.cost_lamports;
        track.lastAddPrice = price;
      }
    }
    for (const mint of positions.keys()) {
      if (!state.positions.has(mint)) positions.delete(mint);
    }
  }

  return {
    onHello(state) {
      peakEquity = state.cash;
    },

    onBatch(state, batch) {
      const candidates = new Set<string>();
      for (const event of batch.events) {
        if (event.event !== 'TradeEvent') continue;
        candidates.add(event.mint);
        const tape = tapes.get(event.mint) ?? [];
        tape.push({
          slot: event.slot,
          is_buy: event.is_buy,
          solLamports: BigInt(event.sol_amount),
          user: event.user,
          price: makePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
        });
        tapes.set(event.mint, tape);
      }

      const cutoff = batch.slot - DEFAULT_PARAMS.WINDOW;
      for (const [mint, tape] of tapes) {
        const retained = tape.filter((trade) => trade.slot >= cutoff);
        if (retained.length === 0) tapes.delete(mint);
        else tapes.set(mint, retained);
      }

      const buySlots = processFills(state, batch.fills);
      syncPositions(state, batch, buySlots);

      const equity = markedEquity(state);
      if (equity > peakEquity) peakEquity = equity;
      const drawdownStopped =
        peakEquity > 0n &&
        equity < peakEquity &&
        (peakEquity - equity) * BPS >= peakEquity * DRAWDOWN_GUARD_BPS;

      const orderCap = Math.min(DEFAULT_PARAMS.MAX_ORDERS_PER_BATCH, state.hello.caps.max_orders_per_batch);
      const orders: OrderInput[] = [];

      // Exits get first access to the order budget; no replacement rotation is performed.
      for (const [mint, holding] of state.positions) {
        const track = positions.get(mint);
        if (track === undefined) continue;
        const value = positionValue(state, mint, holding.token_amount);
        if (value !== null && value > track.peakValue) track.peakValue = value;
        if (orders.length >= orderCap || hasPendingOrder(state, mint)) continue;

        const flow = summarizeFlow(tapes.get(mint) ?? []);
        const cost = track.entrySol;
        const stopped =
          cost > 0n && value !== null && value * BPS < cost * (BPS - STOP_LOSS_BPS);
        const trailArmed = cost > 0n && track.peakValue * BPS >= cost * (BPS + TRAIL_ARM_BPS);
        const trailed =
          trailArmed && value !== null && value * BPS <= track.peakValue * (BPS - TRAIL_BPS);
        const faded = flow.netSol < -FADE_NET_LAMPORTS;
        const dumped = flow.largestSell >= BIG_SELL_LAMPORTS;
        const timedOut = batch.slot - track.entrySlot > DEFAULT_PARAMS.MAX_HOLD;

        if (stopped || trailed || faded || dumped || timedOut) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: DEFAULT_PARAMS.EXIT_SLIPPAGE_BPS,
          });
        }
      }

      const paceReady =
        lastBreadthEntrySlot === null || batch.slot - lastBreadthEntrySlot >= DEFAULT_PARAMS.PACE_SLOTS;
      if (
        drawdownStopped ||
        !paceReady ||
        orders.length >= orderCap ||
        state.committedPositionCount() >= state.hello.caps.max_open_positions
      ) {
        return orders;
      }

      // Sorted mints make candidate selection independent of incidental Set iteration details.
      for (const mint of [...candidates].sort()) {
        if (
          state.positions.has(mint) ||
          hasPendingOrder(state, mint) ||
          completedRoundTrips.has(mint) ||
          (cooldownUntil.get(mint) ?? -1) > batch.slot
        ) {
          continue;
        }

        const curve = state.curves.get(mint);
        if (
          curve === undefined ||
          curve.complete ||
          curve.created_slot === null ||
          batch.slot - curve.created_slot < DEFAULT_PARAMS.MIN_AGE ||
          curve.real_quote_reserves < MIN_RESERVE_LAMPORTS ||
          curve.real_quote_reserves > MAX_RESERVE_LAMPORTS
        ) {
          continue;
        }

        const tape = tapes.get(mint) ?? [];
        const flow = summarizeFlow(tape);
        if (
          flow.buyerCount < DEFAULT_PARAMS.BREADTH_MIN_BUYERS ||
          flow.netSol < LAMPORTS_PER_SOL ||
          !hasRequiredWindowGain(tape, curvePrice(state, mint))
        ) {
          continue;
        }

        // Reserve fees for exits already in this reply and for this prospective buy.
        const cashFloor = equity > 0n ? (equity * CASH_FLOOR_BPS) / BPS : 0n;
        const replyFees = BigInt(orders.length + 1) * state.txFeeLamports();
        const spendable = state.freeCashLamports() - cashFloor - replyFees;
        const reserveCap = state.maxBuyLamports(mint);
        const quote = [STAKE_LAMPORTS, reserveCap, spendable].reduce(
          (smallest, next) => next < smallest ? next : smallest,
        );
        if (quote <= 0n) continue;

        orders.push({
          side: 'buy',
          mint,
          quote_lamports: quote,
          max_slippage_bps: DEFAULT_PARAMS.BUY_SLIPPAGE_BPS,
        });
        lastBreadthEntrySlot = batch.slot;
        break; // One paced breadth entry; there are no adds or rotation entries.
      }

      return orders;
    },
  };
}

export const strategy = createStrategy();
