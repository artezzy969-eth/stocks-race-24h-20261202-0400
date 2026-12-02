// Drift Shock Rider — stocks-race-24h-20261202-0400
//
// A bot for four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) on one-minute bars.
// The dev window taught three facts that shape every rule here:
//
//   1. One-minute moves are mostly noise. A typical bar moves ~5 bps and more
//      than half the bars of the quiet assets are flat (open == close), while a
//      full-size round trip costs ~42 bps in fees, slippage and price impact.
//      Any rule that trades every wiggle pays the 42 bps over and over and loses
//      (every house baseline that trades often ends the dev window deep in the
//      red). So this bot trades rarely and only on large, unmistakable moves.
//   2. The window's money sits in a few big repricing bursts. NVDAX jumped
//      +79 bps in a single minute and then climbed ~+300 bps over the next two
//      hours; TSLAX climbed ~+270 bps across one morning. A one-bar move over
//      40 bps is about eight times the usual noise: it marks a real repricing,
//      and the trend that follows it is the only thing worth riding.
//   3. The day drifts up on average (+55 bps across the four assets) but gives
//      it back overnight (NVDAX fell ~-150 bps after the close). So the bot
//      holds a diversified core through the session for the drift, and carries
//      a trailing guard (300 bps below the peak, tightening to 150 bps once the
//      position is 150 bps over its cost) so a rally that has already paid is
//      not handed back to the overnight fade.
//
// The three sleeves, in order of conviction:
//
//   CORE — at the first tradable batch it buys all four assets equal-weight
//     with 80% of the capital (20% each), and holds them. Cash earns nothing
//     and the core is the drift-catcher.
//   SHOCK — when a symbol's close jumps more than 40 bps in one bar, the bot
//     adds a further 10% of capital to that symbol (never past the 50% weight
//     cap, never without cash). The add is ridden with a trailing stop 120 bps
//     below its own peak, and dumped at once on a -40 bps down-shock. The
//     trailing peak is tracked from the add's own fill price, not the core's.
//   REBALANCE — the bot watches every bar and nudges each quiet position (no
//     open shock add) back toward equal weight whenever it has drifted more
//     than 5 bps of equity away, at most once per symbol per 15 bars. These
//     are small, cheap trades: they harvest the dispersion between the assets,
//     keep the book balanced, and keep the bot trading often enough to clear
//     the race's 20-trade bar without churning on noise. The check runs on
//     every bar rather than on a fixed grid, so no drift episode is missed
//     just because it fell between grid lines.
//
// Exits: a symbol whose close falls below its peak since its position
// opened is sold whole — 300 bps below the peak while the position is near
// its cost, 150 bps once it is 150 bps over its cost (the profit lock); it
// can only come back on a fresh shock. Everything is exact bigint arithmetic on the
// raw integer prices the harness sends: no floats, no clock, no randomness,
// no network, no files — the same bars always produce the same orders, so
// two runs give byte-identical action logs.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

/** A one-bar jump bigger than this (bps) is a repricing shock, not noise. */
const SHOCK_BPS = 40n;
/** A shock add is sold when its close falls this far (bps) below its own peak. */
const TRAIL_BPS = 120n;
/** A position is sold whole when its close falls this far (bps) below its peak. */
const GUARD_BPS = 300n;
/** Once a position is this far (bps) over its cost, the guard tightens: a
 *  rally that has already paid must not be given back to the overnight fade. */
const LOCK_ARM_BPS = 150n;
/** The tightened guard trail (bps below the peak) once the lock is armed. */
const LOCK_TRAIL_BPS = 150n;
/** A symbol is rebalanced at most once per this many bars. */
const REBALANCE_COOLDOWN_BARS = 15;
/** Rebalance only a weight off target by more than this (bps of equity). */
const REBALANCE_THRESH_BPS = 5n;
/** Bars to wait after a shock add before the same symbol may add again. */
const SHOCK_COOLDOWN_BARS = 10;
/** Slippage cap on ordinary orders (bps past the close they were decided on). */
const SLIP_BPS = 200;
/** Slippage cap on guard sells: the guard must execute when it fires. */
const SLIP_GUARD_BPS = 1000;

/** The first batch the bot may trade on (the warm-up's end, 0 without one). */
let firstTradable = 0;
/** Each symbol's close on its previous fresh bar (null before its first bar). */
const prevClose = new Map<string, bigint>();
/** Each symbol's highest close since its current position opened (its latest close while flat). */
const peak = new Map<string, bigint>();
/** The filled quantity of each symbol's open shock add, in raw units (0 when none). */
const tacticalQty = new Map<string, bigint>();
/** The highest close since the open shock add filled (its fill price at first). */
const tacticalPeak = new Map<string, bigint>();
/** The batch seq of each symbol's latest shock add. */
const lastShockSeq = new Map<string, number>();
/** The batch seq of each symbol's latest rebalance trade. */
const lastRebSeq = new Map<string, number>();

/** Raw units of `symbol` worth `quoteUnits` at `price` (the inverse of state.value). */
function qtyForValue(state: BarsState, symbol: string, quoteUnits: bigint, price: bigint): bigint {
  const s = state.symbols.get(symbol)!;
  const num = quoteUnits * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  return num / den;
}

/** True when the close moved up more than `bps` in one bar (exact, cross-multiplied). */
function roseMoreThan(prev: bigint, now: bigint, bps: bigint): boolean {
  return (now - prev) * 10_000n > bps * prev;
}

/** True when the close fell at least `bps` from the peak (exact, cross-multiplied). */
function fellFromPeak(peakPrice: bigint, now: bigint, bps: bigint): boolean {
  return (peakPrice - now) * 10_000n >= bps * peakPrice;
}

await runBars({
  onHello(state) {
    firstTradable = state.warmupBars;
  },

  onBatch(state, batch) {
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const capital = BigInt(state.hello.capital.quote_units);
    const coreEach = capital / 5n;
    const addEach = capital / 10n;
    const fresh = new Set(batch.bars.map((b) => b.symbol));

    // Fold the fills of the orders sent on the previous batch: a shock add's
    // filled quantity becomes the tactical sleeve; a guard sell clears it.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const qty = BigInt(fill.qty);
      if (fill.client_id.startsWith('shock-')) {
        tacticalQty.set(fill.symbol, (tacticalQty.get(fill.symbol) ?? 0n) + qty);
        const price = BigInt(fill.price);
        const old = tacticalPeak.get(fill.symbol);
        tacticalPeak.set(fill.symbol, old === undefined || price > old ? price : old);
      } else if (fill.client_id.startsWith('exit-')) {
        const left = (tacticalQty.get(fill.symbol) ?? 0n) - qty;
        tacticalQty.set(fill.symbol, left > 0n ? left : 0n);
        if (left <= 0n) tacticalPeak.delete(fill.symbol);
      } else if (fill.client_id.startsWith('guard-')) {
        tacticalQty.set(fill.symbol, 0n);
        tacticalPeak.delete(fill.symbol);
      }
    }

    // The core: equal-weight in every asset on the first tradable batch.
    if (batch.seq === firstTradable) {
      const orders: BuyInput[] = [];
      for (const { symbol } of state.hello.symbols) {
        const close = state.close(symbol);
        if (close === null) continue;
        peak.set(symbol, close);
        orders.push({ side: 'buy', symbol, notional_quote_units: coreEach, max_slippage_bps: SLIP_BPS });
      }
      return orders.slice(0, caps.max_orders_per_bar);
    }

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cashLeft = state.cash;
    const soldOut = new Set<string>();
    const added = new Set<string>();

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const close = state.close(symbol)!;
      const held = state.positions.get(symbol);
      const prev = prevClose.get(symbol);

      // The peak is the highest close since the position opened; flat, it is
      // just the latest close, so a fresh position starts unguarded.
      if (held === undefined) peak.set(symbol, close);
      else {
        const old = peak.get(symbol) ?? close;
        peak.set(symbol, close > old ? close : old);
      }
      const top = peak.get(symbol)!;

      if (held !== undefined) {
        // Guard: the overnight-cliff exit sells the whole position. Its
        // trail is wide (GUARD_BPS) while the position is near its cost, and
        // tightens to LOCK_TRAIL_BPS once the position is LOCK_ARM_BPS over
        // its cost, so a rally that has already paid is not handed back.
        const valueNow = state.value(symbol, held.qty);
        const armed = valueNow * 10_000n >= held.cost * (10_000n + LOCK_ARM_BPS);
        const guardTrail = armed ? LOCK_TRAIL_BPS : GUARD_BPS;
        if (fellFromPeak(top, close, guardTrail)) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP_GUARD_BPS, client_id: `guard-${symbol}-${batch.seq}` });
          tacticalQty.set(symbol, 0n);
          tacticalPeak.delete(symbol);
          peak.set(symbol, close);
          soldOut.add(symbol);
        } else {
          // Tactical exit: the shock add goes on its trailing stop, or at
          // once on a down-shock of the same size that got it in.
          const tac = tacticalQty.get(symbol) ?? 0n;
          if (tac > 0n) {
            const tPeak = tacticalPeak.get(symbol) ?? close;
            tacticalPeak.set(symbol, close > tPeak ? close : tPeak);
            const downShock = prev !== undefined && (prev - close) * 10_000n >= SHOCK_BPS * prev;
            if (fellFromPeak(tacticalPeak.get(symbol)!, close, TRAIL_BPS) || downShock) {
              const sellQty = tac < held.qty ? tac : held.qty;
              const value = state.value(symbol, sellQty);
              if (sellQty === held.qty || value >= minNotional) {
                sells.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SLIP_BPS, client_id: `exit-${symbol}-${batch.seq}` });
              }
            }
          }
        }
      }

      // Shock add: a one-bar jump over the noise band, cooled down, sized
      // from the cash this reply has not spent yet and the weight cap.
      if (prev !== undefined && !soldOut.has(symbol) && roseMoreThan(prev, close, SHOCK_BPS)) {
        const last = lastShockSeq.get(symbol) ?? -1_000_000;
        if (batch.seq - last >= SHOCK_COOLDOWN_BARS) {
          const room = state.weightRoom(symbol);
          let size = addEach < room ? addEach : room;
          if (size > cashLeft) size = cashLeft;
          if (size >= minNotional) {
            buys.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: SLIP_BPS, client_id: `shock-${symbol}-${batch.seq}` });
            cashLeft -= size;
            added.add(symbol);
            lastShockSeq.set(symbol, batch.seq);
          }
        }
      }

      prevClose.set(symbol, close);
    }

    // Rebalance: on every bar, nudge each quiet position (no open shock
    // add, untouched by this batch's guard or shock) back toward an equal
    // share of equity, when it has drifted past the threshold and its
    // cooldown has passed. Small, cheap, dispersion-harvesting trades.
    {
      const target = state.equity / BigInt(state.hello.symbols.length);
      for (const { symbol } of state.hello.symbols) {
        if (!fresh.has(symbol) || soldOut.has(symbol) || added.has(symbol)) continue;
        if ((tacticalQty.get(symbol) ?? 0n) > 0n) continue;
        const held = state.positions.get(symbol);
        if (held === undefined) continue;
        const last = lastRebSeq.get(symbol) ?? -1_000_000;
        if (batch.seq - last < REBALANCE_COOLDOWN_BARS) continue;
        const close = state.close(symbol)!;
        const value = state.value(symbol, held.qty);
        const dev = value - target;
        const devBps = ((dev >= 0n ? dev : -dev) * 10_000n) / state.equity;
        if (devBps <= REBALANCE_THRESH_BPS) continue;
        if (dev > 0n) {
          const qty = qtyForValue(state, symbol, dev, close);
          const sellQty = qty < held.qty ? qty : held.qty;
          if (sellQty > 0n && (sellQty === held.qty || state.value(symbol, sellQty) >= minNotional)) {
            sells.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: SLIP_BPS, client_id: `reb-${symbol}-${batch.seq}` });
            lastRebSeq.set(symbol, batch.seq);
          }
        } else {
          const room = state.weightRoom(symbol);
          let size = -dev < room ? -dev : room;
          if (size > cashLeft) size = cashLeft;
          if (size >= minNotional) {
            buys.push({ side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: SLIP_BPS, client_id: `reb-${symbol}-${batch.seq}` });
            cashLeft -= size;
            lastRebSeq.set(symbol, batch.seq);
          }
        }
      }
    }

    const orders: OrderInput[] = [...sells, ...buys];
    return orders.slice(0, caps.max_orders_per_bar);
  },
});
