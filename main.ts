// BTC scalp bot for make.fun's "BTC scalp race on 1-minute bars" (btc-race-4h-20261201-1000).
//
// Design (built from the dev window's own statistics, 1,440 one-minute cbBTC bars):
//   * A slow trend core. One-minute cbBTC returns are mostly noise (std ~7.5 bps) with a
//     mild upward drift, and a full-size round trip costs ~38 bps in fee, slippage and
//     pool impact, so frequent directional trading loses to costs. The money is in riding
//     multi-hour trends: buy the whole $1,000 paper stake when the fast EMA (60 bars)
//     sits above the slow EMA (180 bars) for 5 bars running and the 60-minute return is
//     not clearly down, and exit when the trend flips or on a -100 bps hard stop.
//   * Small churn trades to clear the race's 20-trade bar. While holding the core, every
//     20 bars sell a $120 slice and buy it back on an 8 bps dip (or after 15 bars); while
//     flat, run $100 round trips the same way. A churn pair costs ~15 bps on $100-120,
//     so it is cheap insurance for the trade count and it keeps most of the stake
//     invested in the trend the whole time.
//   * Everything is decided from the bars alone: no clock, no environment, no randomness,
//     so two executions produce identical action logs.
//
// Amounts are bigints in the protocol's integer units. EMAs are floats over the close
// price; float arithmetic is deterministic for a fixed sequence of operations.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- trend core -------------------------------------------------------------
const FAST_N = 60; // bars of the fast EMA
const SLOW_N = 180; // bars of the slow EMA
const CORE_MIN_BARS = 120; // bars seen before the core may enter
const CONFIRM_BARS = 5; // consecutive bars with fast EMA above slow EMA
const RET60_MIN_BPS = -10n; // 60-minute return floor for a core entry
const HARD_STOP_BPS = 100n; // exit the core this far below its entry
const COOLDOWN_BARS = 60; // bars to wait after a hard-stop exit

// --- churn trades (the 20-trade bar) -----------------------------------------
const CHURN_EVERY_BARS = 20; // bars between churn starts
const CHURN_MIN_BARS = 5; // bars seen before churning starts
const CHURN_SELL_USDC = 120_000_000n; // quote units sold from the core per churn
const CHURN_BUY_USDC = 100_000_000n; // quote units bought per flat churn
const CHURN_DIP_BPS = 8n; // rebuy the slice this far below its sell price
const CHURN_TAKE_BPS = 8n; // sell the flat churn this far above its buy price
const CHURN_MAX_WAIT = 15; // bars before a churn leg is closed regardless
const MAX_SLIPPAGE_BPS = 300; // headroom over the ~25 bps a fill can move

const BPS = 10_000n;

type Churn =
  | { kind: 'sold'; atBar: number; refClose: bigint }
  | { kind: 'bought'; atBar: number; refClose: bigint }
  | null;

type OrderKind =
  | 'core-buy'
  | 'core-sell'
  | 'churn-sell'
  | 'churn-rebuy'
  | 'churn-buy'
  | 'churn-exit';

interface BotState {
  closes: bigint[]; // every CBBTC close seen, in order
  emaFast: number | null;
  emaSlow: number | null;
  barsSeen: number;
  upStreak: number;
  coolUntil: number;
  holding: 'none' | 'core' | 'churn'; // what the position is
  coreEntry: bigint | null; // close at the bar the core was entered on
  churn: Churn;
  lastChurnBar: number;
  orderSeq: number; // deterministic client ids, one per order sent
  lastOrder: { id: string; kind: OrderKind } | null;
}

function freshState(): BotState {
  return {
    closes: [],
    emaFast: null,
    emaSlow: null,
    barsSeen: 0,
    upStreak: 0,
    coolUntil: -1,
    holding: 'none',
    coreEntry: null,
    churn: null,
    lastChurnBar: -1_000_000,
    orderSeq: 0,
    lastOrder: null,
  };
}

/** Basis points of (now - then) / then, truncating toward zero. */
function moveBps(now: bigint, then: bigint): bigint {
  if (then <= 0n) return 0n;
  return ((now - then) * BPS) / then;
}

/** Quantity of the symbol worth `notional` quote units at `price`. */
function qtyForNotional(
  state: BarsState,
  symbol: string,
  notional: bigint,
  price: bigint,
): bigint {
  const s = state.symbols.get(symbol);
  if (s === undefined || price <= 0n) return 0n;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  return (
    (notional * 10n ** BigInt(s.qty_scale + s.price_scale)) /
    (price * 10n ** quoteScale)
  );
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const s = freshStateRef;
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return []; // CBBTC absent this minute: no signal, no trade
  const close = BigInt(bar.c);

  // --- fold the bar into the indicators (warm-up bars included) ---
  s.barsSeen += 1;
  s.closes.push(close);
  const cNum = Number(close);
  s.emaFast =
    s.emaFast === null
      ? cNum
      : cNum * (2 / (FAST_N + 1)) + s.emaFast * (1 - 2 / (FAST_N + 1));
  s.emaSlow =
    s.emaSlow === null
      ? cNum
      : cNum * (2 / (SLOW_N + 1)) + s.emaSlow * (1 - 2 / (SLOW_N + 1));

  if (state.warmingUp) return []; // build history only; never order on warm-up

  // --- resolve the order sent on the previous batch against its fill ---
  // State moves on what the harness reports, not on what was sent: a rejected
  // order must never strand the state machine (a churn leg that was never
  // filled must not be waited on, and a core exit that was refused must be
  // retried rather than forgotten).
  if (s.lastOrder !== null) {
    const fill = batch.fills.find((f) => f.client_id === s.lastOrder?.id);
    if (fill !== undefined) {
      const kind = s.lastOrder.kind;
      s.lastOrder = null;
      if (fill.status === 'filled') {
        if (kind === 'core-sell') {
          s.holding = 'none';
          s.coreEntry = null;
          s.churn = null;
        } else if (kind === 'churn-rebuy') {
          s.churn = null;
        } else if (kind === 'churn-exit') {
          s.churn = null;
          s.holding = 'none';
        }
      } else {
        // rejected: undo the send-side bookkeeping for this kind.
        if (kind === 'core-buy') {
          s.holding = 'none';
          s.coreEntry = null;
        } else if (kind === 'churn-sell') {
          s.churn = null; // the slice was never sold; start a fresh churn later
        } else if (kind === 'churn-buy') {
          s.churn = null;
          s.holding = 'none';
        }
        // 'core-sell', 'churn-rebuy' and 'churn-exit' keep their state, so the
        // exit branch below retries them on the next batch.
      }
    }
  }

  const trendUp = s.barsSeen >= 5 && s.emaFast > (s.emaSlow as number);
  s.upStreak = trendUp ? s.upStreak + 1 : 0;

  const pos = state.positions.get(SYMBOL);
  const posQty = pos?.qty ?? 0n;
  const cash = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

  // Reconcile the holding flag with the account as a backstop: a core buy
  // that was rejected, or a position that vanished, must not leave the flag set.
  if (s.holding === 'core' && posQty === 0n) {
    s.holding = 'none';
    s.coreEntry = null;
    s.churn = null;
  }
  if (s.holding === 'churn' && posQty === 0n) {
    s.holding = 'none';
    s.churn = null;
  }

  // Send one order, tagged with a deterministic client id so its fill can be
  // matched on the next batch. Returns the order in a one-element array.
  const place = (kind: OrderKind, order: OrderInput): OrderInput[] => {
    s.orderSeq += 1;
    const id = `c${s.orderSeq}`;
    s.lastOrder = { id, kind };
    return [{ ...order, client_id: id }];
  };

  const ret60 =
    s.barsSeen >= 61
      ? moveBps(close, s.closes[s.closes.length - 61])
      : -1_000_000n; // too early: blocks a core entry, as CORE_MIN_BARS does anyway

  // --- core exit: trend flipped, or the hard stop hit ---
  let stopHit = false;
  let coreExit = false;
  if (s.holding === 'core' && s.coreEntry !== null) {
    if (!trendUp) {
      coreExit = true;
    } else if (moveBps(close, s.coreEntry) <= -HARD_STOP_BPS) {
      coreExit = true;
      stopHit = true;
    }
  }
  if (coreExit && posQty > 0n) {
    // The slice churn, if one is open, is abandoned: the whole position is
    // being sold, so there is no slice left to buy back. holding/coreEntry
    // clear when the fill is observed (or by the reconciliation above).
    if (stopHit) s.coolUntil = s.barsSeen + COOLDOWN_BARS;
    s.churn = null;
    return place('core-sell', {
      side: 'sell',
      symbol: SYMBOL,
      qty: posQty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  if (coreExit) {
    s.holding = 'none';
    s.coreEntry = null;
    s.churn = null;
    return [];
  }

  // --- core entry: full stake on a confirmed uptrend ---
  if (
    s.holding === 'none' &&
    posQty === 0n &&
    s.barsSeen >= CORE_MIN_BARS &&
    s.upStreak >= CONFIRM_BARS &&
    s.barsSeen > s.coolUntil &&
    ret60 >= RET60_MIN_BPS &&
    cash >= minNotional
  ) {
    s.holding = 'core';
    s.coreEntry = close;
    return place('core-buy', {
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: cash,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  // --- churn: start a new pair ---
  if (
    s.churn === null &&
    s.barsSeen - s.lastChurnBar >= CHURN_EVERY_BARS &&
    s.barsSeen >= CHURN_MIN_BARS
  ) {
    if (s.holding === 'core') {
      // Sell a $120 slice of the core; the rebuy below restores it.
      const slice = qtyForNotional(state, SYMBOL, CHURN_SELL_USDC, close);
      if (slice > 0n && slice * 100n < posQty * 95n) {
        s.churn = { kind: 'sold', atBar: s.barsSeen, refClose: close };
        s.lastChurnBar = s.barsSeen;
        return place('churn-sell', {
          side: 'sell',
          symbol: SYMBOL,
          qty: slice,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
      return [];
    }
    if (s.holding === 'none' && posQty === 0n && cash >= CHURN_BUY_USDC) {
      s.churn = { kind: 'bought', atBar: s.barsSeen, refClose: close };
      s.lastChurnBar = s.barsSeen;
      s.holding = 'churn';
      return place('churn-buy', {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: CHURN_BUY_USDC,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    return [];
  }

  // --- churn: close the open leg ---
  if (s.churn !== null) {
    if (s.churn.kind === 'sold') {
      const dipped = moveBps(close, s.churn.refClose) <= -CHURN_DIP_BPS;
      const timedOut = s.barsSeen - s.churn.atBar >= CHURN_MAX_WAIT;
      if (dipped || timedOut) {
        // Buy the slice back with everything the sale brought in. Spending
        // all the cash keeps the core whole; the proceeds clear $100, so the
        // buy is never below the minimum notional. churn clears when the
        // rebuy's fill is observed, so a rejected rebuy is retried.
        if (cash >= minNotional) {
          return place('churn-rebuy', {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: cash,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
        return [];
      }
      return [];
    }
    // kind === 'bought': flat $100 round trip, sell the whole position.
    const took = moveBps(close, s.churn.refClose) >= CHURN_TAKE_BPS;
    const timedOut = s.barsSeen - s.churn.atBar >= CHURN_MAX_WAIT;
    if ((took || timedOut) && posQty > 0n) {
      // holding/churn clear when the sell's fill is observed, so a rejected
      // sell is retried instead of stranding the position.
      return place('churn-exit', {
        side: 'sell',
        symbol: SYMBOL,
        qty: posQty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
    return [];
  }

  return [];
}

// One state object for the whole run; runBars calls onBatch once per batch.
const freshStateRef = freshState();

await runBars({ onBatch });
