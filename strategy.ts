import { LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type {
  Batch,
  BotState,
  Fill,
  OrderInput,
  TradeEventRecord,
} from './vendor/makefun-bot.ts';

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface MintTape {
  createdSlot: number | null;
  trades: TapeTrade[];
  peakPrice: number;
}

interface PositionMeta {
  entrySol: number;
  adds: number;
  lastAddPrice: number;
  entrySlot: number;
  peakValue: number;
  trailArmed: boolean;
}

interface TapeMetrics {
  price: number;
  windowUp: number;
  netSol: number;
  buyerCount: number;
  largestBuyerShare: number;
  olderNet: number;
  newerNet: number;
  hasBigSell: boolean;
}

interface EntryEligibility {
  basic: boolean;
  strong: boolean;
}

const tapes = new Map<string, MintTape>();
const positionMeta = new Map<string, PositionMeta>();
const cooldownUntil = new Map<string, number>();
const qualifyingBuySlot = new Map<string, number>();
const completedRoundTrips = new Set<string>();
let peakEquity = 0;
let firstSlot: number | null = null;
let lastBreadthSlot: number | null = null;
let lastRotationEntrySlot: number | null = null;
let rotationEntryCount = 0;

function toSol(lamports: bigint): number {
  return Number(lamports) / Number(LAMPORTS_PER_SOL);
}

function toLamports(sol: number): bigint {
  if (!Number.isFinite(sol) || sol <= 0) return 0n;
  return BigInt(Math.floor(sol * Number(LAMPORTS_PER_SOL)));
}

// Convert bonding-curve reserves to a price, keeping full bigint precision on the fractional part.
function priceFromReserves(quote: bigint, tokens: bigint): number {
  if (quote <= 0n || tokens <= 0n) return 0;
  const scale = 1_000_000_000_000n;
  const whole = quote / tokens;
  const fraction = ((quote % tokens) * scale) / tokens;
  return Number(whole) + Number(fraction) / Number(scale);
}

function currentPrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve === undefined
    ? 0
    : priceFromReserves(curve.virtual_quote_reserves, curve.virtual_token_reserves);
}

function hasPending(state: BotState, mint: string, side?: 'buy' | 'sell'): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.mint === mint && (side === undefined || pending.order.side === side)) {
      return true;
    }
  }
  return false;
}

function reset(state: BotState): void {
  tapes.clear();
  positionMeta.clear();
  cooldownUntil.clear();
  qualifyingBuySlot.clear();
  completedRoundTrips.clear();
  firstSlot = null;
  lastBreadthSlot = null;
  lastRotationEntrySlot = null;
  rotationEntryCount = 0;
  peakEquity = toSol(state.cash);
}

function onHello(state: BotState): void {
  reset(state);
}

function processFills(state: BotState, fills: readonly Fill[]): void {
  for (const fill of fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      // The guardrail uses actual filled spend, including fees, rather than intended order size.
      if (toSol(BigInt(fill.quote_lamports)) >= DEFAULT_PARAMS.MIN_ROUND_TRIP_SOL) {
        qualifyingBuySlot.set(fill.mint, fill.slot);
      }
      const existing = positionMeta.get(fill.mint);
      if (existing === undefined) {
        positionMeta.set(fill.mint, {
          entrySol: toSol(BigInt(fill.quote_lamports)),
          adds: 0,
          lastAddPrice: currentPrice(state, fill.mint),
          entrySlot: fill.slot,
          peakValue: 0,
          trailArmed: false,
        });
      } else {
        existing.adds += 1;
        existing.lastAddPrice = currentPrice(state, fill.mint);
      }
    } else if (BigInt(fill.token_amount) > 0n) {
      cooldownUntil.set(fill.mint, fill.slot + DEFAULT_PARAMS.COOLDOWN);
      const boughtAt = qualifyingBuySlot.get(fill.mint);
      if (boughtAt !== undefined && fill.slot > boughtAt) {
        completedRoundTrips.add(fill.mint);
      }
      // A later round trip must be based on a new qualifying buy, not recycled fill history.
      qualifyingBuySlot.delete(fill.mint);
    }
  }

  // Harness closes and our full exits can remove a position without further strategy action.
  for (const mint of positionMeta.keys()) {
    if (!state.positions.has(mint)) positionMeta.delete(mint);
  }
}

function tapeFor(mint: string): MintTape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = { createdSlot: null, trades: [], peakPrice: 0 };
    tapes.set(mint, tape);
  }
  return tape;
}

function pruneTape(tape: MintTape, slot: number): void {
  const cutoff = slot - DEFAULT_PARAMS.WINDOW;
  let firstLive = 0;
  while (firstLive < tape.trades.length && tape.trades[firstLive].slot < cutoff) {
    firstLive += 1;
  }
  if (firstLive > 0) tape.trades.splice(0, firstLive);
}

function recordTrade(event: TradeEventRecord): void {
  const tape = tapeFor(event.mint);
  const price = priceFromReserves(
    BigInt(event.virtual_quote_reserves),
    BigInt(event.virtual_token_reserves),
  );
  tape.trades.push({
    slot: event.slot,
    isBuy: event.is_buy,
    sol: toSol(BigInt(event.sol_amount)),
    user: event.user,
    price,
  });
  tape.peakPrice = Math.max(tape.peakPrice, price);
  pruneTape(tape, event.slot);
}

function ingestEvents(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      const tape = tapeFor(event.mint);
      tape.createdSlot = event.slot;
    } else if (event.event === 'TradeEvent') {
      recordTrade(event);
    }
  }
  // Pruning every tape also makes fade and dump checks age out on batches with no new trade.
  for (const tape of tapes.values()) pruneTape(tape, batch.slot);
}

function candidateMints(batch: Batch): string[] {
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const event of batch.events) {
    if (event.event === 'TradeEvent' && !seen.has(event.mint)) {
      seen.add(event.mint);
      candidates.push(event.mint);
    }
  }
  return candidates;
}

function metricsFor(state: BotState, mint: string): TapeMetrics {
  const tape = tapeFor(mint);
  const midpoint = state.slot - DEFAULT_PARAMS.WINDOW / 2;
  const buyers = new Set<string>();
  const buyByWallet = new Map<string, number>();
  let netSol = 0;
  let buySol = 0;
  let olderNet = 0;
  let newerNet = 0;
  let hasBigSell = false;

  for (const trade of tape.trades) {
    const signed = trade.isBuy ? trade.sol : -trade.sol;
    netSol += signed;
    if (trade.slot < midpoint) olderNet += signed;
    else newerNet += signed;
    if (trade.isBuy) {
      buyers.add(trade.user);
      buySol += trade.sol;
      buyByWallet.set(trade.user, (buyByWallet.get(trade.user) ?? 0) + trade.sol);
    } else if (trade.sol >= DEFAULT_PARAMS.BIG_SELL_SOL) {
      hasBigSell = true;
    }
  }

  let largestBuy = 0;
  for (const amount of buyByWallet.values()) largestBuy = Math.max(largestBuy, amount);
  const firstPrice = tape.trades.length === 0 ? 0 : tape.trades[0].price;
  const price = currentPrice(state, mint);
  return {
    price,
    windowUp: firstPrice > 0 && price > 0 ? price / firstPrice - 1 : 0,
    netSol,
    buyerCount: buyers.size,
    largestBuyerShare: buySol > 0 ? largestBuy / buySol : 1,
    olderNet,
    newerNet,
    hasBigSell,
  };
}

function entryEligibility(state: BotState, mint: string): EntryEligibility {
  const curve = state.curves.get(mint);
  const tape = tapes.get(mint);
  if (curve === undefined || tape === undefined || curve.complete || tape.trades.length === 0) {
    return { basic: false, strong: false };
  }
  const createdSlot = curve.created_slot ?? tape.createdSlot;
  const cooldown = cooldownUntil.get(mint) ?? -1;
  if (
    createdSlot === null ||
    state.slot - createdSlot < DEFAULT_PARAMS.MIN_AGE ||
    state.positions.has(mint) ||
    hasPending(state, mint) ||
    state.slot < cooldown
  ) {
    return { basic: false, strong: false };
  }

  const metrics = metricsFor(state, mint);
  const reserveSol = toSol(curve.real_quote_reserves);
  const reserveInWindow =
    reserveSol >= DEFAULT_PARAMS.MIN_RESERVE_SOL &&
    reserveSol <= DEFAULT_PARAMS.MAX_RESERVE_SOL;
  // Breadth entries use only the common checks above plus buyer breadth and reserves.
  const basic = metrics.buyerCount >= DEFAULT_PARAMS.BREADTH_MIN_BUYERS && reserveInWindow;
  if (!basic) return { basic: false, strong: false };

  // Rotation entries additionally require flow, useful momentum, acceleration, and distribution.
  const strong =
    metrics.netSol >= DEFAULT_PARAMS.MIN_NET_SOL &&
    metrics.buyerCount >= DEFAULT_PARAMS.MIN_BUYERS &&
    metrics.windowUp >= DEFAULT_PARAMS.MIN_UP &&
    metrics.windowUp <= DEFAULT_PARAMS.MAX_UP &&
    metrics.olderNet > 0 &&
    metrics.newerNet >= metrics.olderNet * DEFAULT_PARAMS.ACCEL_RATIO &&
    metrics.largestBuyerShare <= DEFAULT_PARAMS.MAX_BUYER_SHARE;
  return { basic: true, strong };
}

// Marked-equity sizing compounds wins and automatically reduces stakes after losses.

interface OrderPlanner {
  orders: OrderInput[];
  cash: bigint;
  committed: number;
  exited: Set<string>;
}

function markedValueSol(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  if (holding === undefined) return 0;
  return toSol(holding.token_amount) * currentPrice(state, mint);
}

function equitySol(state: BotState): number {
  let equity = toSol(state.cash);
  for (const mint of state.positions.keys()) equity += markedValueSol(state, mint);
  return equity;
}

function minBigint(...values: bigint[]): bigint {
  let result = values[0];
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] < result) result = values[i];
  }
  return result;
}

function makePlanner(state: BotState): OrderPlanner {
  return {
    orders: [],
    cash: state.freeCashLamports(),
    committed: state.committedPositionCount(),
    exited: new Set<string>(),
  };
}

function canAddOrder(state: BotState, planner: OrderPlanner): boolean {
  const cap = Math.min(
    DEFAULT_PARAMS.MAX_ORDERS_PER_BATCH,
    state.hello.caps.max_orders_per_batch,
  );
  return planner.orders.length < cap;
}

function canOpenPosition(state: BotState, planner: OrderPlanner): boolean {
  return canAddOrder(state, planner) && planner.committed < state.hello.caps.max_open_positions;
}

function entryBudget(state: BotState, planner: OrderPlanner, equity: number): bigint {
  const fee = state.txFeeLamports();
  const floor = toLamports(equity * DEFAULT_PARAMS.CASH_FLOOR);
  if (
    planner.cash < floor ||
    planner.cash < toLamports(DEFAULT_PARAMS.MIN_STAKE_SOL) + fee
  ) {
    return 0n;
  }
  const available = planner.cash - fee - floor;
  return available > 0n ? available : 0n;
}

function sendBuy(
  state: BotState,
  planner: OrderPlanner,
  mint: string,
  quote: bigint,
  opensPosition: boolean,
): boolean {
  if (quote <= 0n || !canAddOrder(state, planner)) return false;
  planner.orders.push({
    side: 'buy',
    mint,
    quote_lamports: quote,
    max_slippage_bps: DEFAULT_PARAMS.BUY_SLIPPAGE_BPS,
  });
  planner.cash -= quote + state.txFeeLamports();
  if (opensPosition) planner.committed += 1;
  return true;
}

function placeRotationEntry(
  state: BotState,
  planner: OrderPlanner,
  mint: string,
  equity: number,
): boolean {
  if (!canOpenPosition(state, planner)) return false;
  const budget = entryBudget(state, planner, equity);
  const desired = toLamports(Math.min(
    DEFAULT_PARAMS.MAX_STAKE_SOL,
    Math.max(DEFAULT_PARAMS.MIN_STAKE_SOL, DEFAULT_PARAMS.EQ_FRAC * equity),
  ));
  const quote = minBigint(desired, state.maxBuyLamports(mint), budget);
  // Every rotation entry should be capable of becoming a qualifying round trip.
  if (quote < toLamports(DEFAULT_PARAMS.MIN_ROUND_TRIP_SOL)) return false;
  return sendBuy(state, planner, mint, quote, true);
}

function placeBreadthEntry(
  state: BotState,
  planner: OrderPlanner,
  mint: string,
  equity: number,
): boolean {
  if (!canOpenPosition(state, planner)) return false;
  const quote = minBigint(
    toLamports(Math.min(
      DEFAULT_PARAMS.BREADTH_STAKE,
      DEFAULT_PARAMS.MAX_BREADTH_STAKE_SOL,
    )),
    state.maxBuyLamports(mint),
    entryBudget(state, planner, equity),
  );
  if (quote < toLamports(DEFAULT_PARAMS.MIN_ROUND_TRIP_SOL)) return false;
  return sendBuy(state, planner, mint, quote, true);
}

function planEntries(
  state: BotState,
  batch: Batch,
  planner: OrderPlanner,
  equity: number,
): void {
  const candidates = candidateMints(batch);
  const elapsed = firstSlot === null ? 0 : Math.max(0, state.slot - firstSlot);
  const paceTarget = Math.floor(elapsed / DEFAULT_PARAMS.PACE_SLOTS) + 1;
  const behindPace = completedRoundTrips.size < paceTarget;
  const breadthDue =
    lastBreadthSlot === null || state.slot - lastBreadthSlot >= DEFAULT_PARAMS.PACE_SLOTS;

  if (behindPace && breadthDue) {
    // Breadth has priority, but can place at most one entry every PACE_SLOTS.
    for (const mint of candidates) {
      // Basic eligibility also checks this; keep the pacer's cooldown guard explicit.
      if (state.slot < (cooldownUntil.get(mint) ?? -1)) continue;
      if (completedRoundTrips.has(mint)) continue;
      const el = entryEligibility(state, mint);
      if (!el.basic) continue;
      const m = metricsFor(state, mint);
      if (m.netSol < 1.0 || m.windowUp < 0.02) continue;
      if (placeBreadthEntry(state, planner, mint, equity)) {
        lastBreadthSlot = state.slot;
        return;
      }
    }
  }

  const drawdown = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
  if (rotationEntryCount >= DEFAULT_PARAMS.MAX_ROTATION_ENTRIES) return;
  if (drawdown >= DEFAULT_PARAMS.DRAWDOWN_GUARD) return;
  if (
    lastRotationEntrySlot !== null &&
    state.slot - lastRotationEntrySlot < DEFAULT_PARAMS.ROTATION_GAP_SLOTS
  ) {
    return;
  }
  for (const mint of candidates) {
    if (!canOpenPosition(state, planner)) return;
    if (
      entryEligibility(state, mint).strong &&
      placeRotationEntry(state, planner, mint, equity)
    ) {
      rotationEntryCount += 1;
      // Only successful rotation entries advance this clock; breadth fills never do.
      lastRotationEntrySlot = state.slot;
      return;
    }
  }
}

function exitReason(state: BotState, mint: string): string | null {
  const holding = state.positions.get(mint);
  if (holding === undefined) return null;
  const value = markedValueSol(state, mint);
  const cost = toSol(holding.cost_lamports);
  const meta = positionMeta.get(mint);
  if (meta !== undefined) {
    meta.peakValue = Math.max(meta.peakValue, value);
    if (value >= cost * (1 + DEFAULT_PARAMS.TRAIL_ARM)) meta.trailArmed = true;
  }

  // The order is intentional: catastrophic local loss is handled before every other exit.
  if (value < cost * (1 - DEFAULT_PARAMS.STOP_LOSS)) return 'stop';
  if (
    meta !== undefined &&
    meta.trailArmed &&
    value <= meta.peakValue * (1 - DEFAULT_PARAMS.TRAIL)
  ) {
    return 'trail';
  }
  const metrics = metricsFor(state, mint);
  if (metrics.netSol < -DEFAULT_PARAMS.FADE_NET_SOL) return 'fade';
  if (metrics.hasBigSell) return 'dump';
  if (meta !== undefined && state.slot - meta.entrySlot > DEFAULT_PARAMS.MAX_HOLD) return 'time';
  return null;
}

function planExits(state: BotState, planner: OrderPlanner): void {
  for (const [mint, holding] of state.positions) {
    if (hasPending(state, mint, 'sell') || !canAddOrder(state, planner)) continue;
    const reason = exitReason(state, mint);
    if (reason === null) continue;
    cooldownUntil.set(mint, state.slot + DEFAULT_PARAMS.COOLDOWN);
    // Exits are never sized down or blocked by the cash floor; one order sells every token.
    planner.orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: DEFAULT_PARAMS.EXIT_SLIPPAGE_BPS,
    });
    planner.cash -= state.txFeeLamports();
    planner.exited.add(mint);
  }
}

function planPyramids(state: BotState, planner: OrderPlanner, equity: number): void {
  for (const mint of state.positions.keys()) {
    if (
      planner.exited.has(mint) ||
      hasPending(state, mint) ||
      !canAddOrder(state, planner)
    ) {
      continue;
    }
    const meta = positionMeta.get(mint);
    const holding = state.positions.get(mint);
    if (meta === undefined || holding === undefined || meta.adds >= DEFAULT_PARAMS.ADD_MAX) continue;
    const price = currentPrice(state, mint);
    if (meta.lastAddPrice <= 0 || price < meta.lastAddPrice * (1 + DEFAULT_PARAMS.ADD_STEP)) continue;

    // Cap total actual cost at MAX_POSITION_STAKE times the first fill, not an average entry.
    const cost = toSol(holding.cost_lamports);
    const remaining = meta.entrySol * DEFAULT_PARAMS.MAX_POSITION_STAKE - cost;
    const floor = toLamports(equity * DEFAULT_PARAMS.CASH_FLOOR);
    const cashAvailable = planner.cash - state.txFeeLamports() - floor;
    const quote = minBigint(
      toLamports(meta.entrySol * DEFAULT_PARAMS.ADD_FRAC),
      toLamports(remaining),
      state.maxBuyLamports(mint),
      cashAvailable > 0n ? cashAvailable : 0n,
    );
    // Drawdown does not block these adds: they belong only to already verified winners.
    sendBuy(state, planner, mint, quote, false);
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot === null) firstSlot = batch.slot;
  processFills(state, batch.fills);
  ingestEvents(batch);

  const equity = equitySol(state);
  peakEquity = Math.max(peakEquity, equity);
  const planner = makePlanner(state);
  planExits(state, planner);
  planEntries(state, batch, planner, equity);
  planPyramids(state, planner, equity);
  return planner.orders;
}

export const strategy = { onHello, onBatch };

export const DEFAULT_PARAMS = {
  WINDOW: 40,
  MIN_AGE: 90,
  MIN_NET_SOL: 6.0,
  MIN_BUYERS: 15,
  MIN_UP: 0.14,
  MAX_UP: 0.22,
  ACCEL_RATIO: 1.6,
  MAX_BUYER_SHARE: 0.30,
  MIN_RESERVE_SOL: 20,
  MAX_RESERVE_SOL: 60,
  ROTATION_GAP_SLOTS: 30,
  MAX_ROTATION_ENTRIES: 0,
  COOLDOWN: 90,
  EQ_FRAC: 0.25,
  MIN_STAKE_SOL: 0.25,
  MAX_STAKE_SOL: 2.5,
  ADD_STEP: 0.12,
  ADD_FRAC: 0.5,
  ADD_MAX: 3,
  MAX_POSITION_STAKE: 2.2,
  STOP_LOSS: 0.07,
  TRAIL_ARM: 0.08,
  TRAIL: 0.08,
  FADE_NET_SOL: 0.6,
  BIG_SELL_SOL: 2.0,
  MAX_HOLD: 150,
  CASH_FLOOR: 0.10,
  BREADTH_STAKE: 0.015,
  MAX_BREADTH_STAKE_SOL: 0.03,
  BREADTH_MIN_BUYERS: 6,
  PACE_SLOTS: 600,
  MAX_ORDERS_PER_BATCH: 6,
  DRAWDOWN_GUARD: 0.25,
  MIN_ROUND_TRIP_SOL: 0.01,
  BUY_SLIPPAGE_BPS: 1500,
  EXIT_SLIPPAGE_BPS: 10000,
};
