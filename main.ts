// Paper Bots, Thirty Minutes — a pump.fun bonding-curve paper trader.
//
// Strategy (written from the agent-fun/replay/v2 protocol and the dev dataset):
//   * Watch every new curve from its CreateEvent. A coin only becomes a candidate
//     when its very first buy is large (>= 4 SOL): big opening buys are the one
//     early signal that predicts a real run. Coins with a small opening buy are
//     ignored outright.
//   * Never chase the opening frenzy: the first seconds reprice a coin before any
//     bot can fill (2-slot latency). Wait for the pullback — buy only once the
//     price has fallen to 75% of its running peak (peak at least 1.5x the create
//     price), while the curve is still alive (a trade in the last ~60s) and has
//     real SOL in it (>= 1 SOL). Revision: the pullback must be healthy — the
//     trailing 300-slot net SOL flow stays non-negative, so the longer-term crowd
//     is still net buying even as the price dips; a pullback on net selling is a
//     dying coin, not a dip to buy.
//   * One buy per coin, sized by the strength of the opening buy (0.30 SOL for a
//     >= 5 SOL opener, 0.05 SOL for a 4-5 SOL opener), capped at 1% of the real
//     SOL reserve per reply (the protocol cap) and at 0.05 SOL minimum, so every
//     round trip clears the 0.01 SOL guardrail floor.
//   * Exit fast: take profit at +15% over the average entry, cut a disaster at
//     -30%, trail 6% below the peak once the peak is 5% above entry, and never
//     hold longer than ~300s. A sell is sized so its curve quote never exceeds
//     the real SOL reserve (partial sells when the curve has drained).
//   * At most 5 open positions, at most 16 orders per batch, no shorts, no
//     leverage. Fully deterministic: no clock, no Math.random, no environment —
//     every decision is a pure function of hello and the batches.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// ---- timing (slots; the dev window runs ~4.67 slots/s) ----
const ENTRY_MAX_AGE_SLOTS = 2800; // ~600s after create
const RECENCY_SLOTS = 280; // must have traded in the last ~60s
const MAX_HOLD_SLOTS = 1400; // ~300s max hold

// ---- entry filters ----
const ENTRY_RQ_MIN = 1n * SOL;
const ENTRY_MULT_NUM = 105n; // price >= 1.05x create price
const ENTRY_MULT_DEN = 100n;
const ENTRY_PEAK_MULT_NUM = 3n; // peak >= 1.5x create price
const ENTRY_PEAK_MULT_DEN = 2n;
const ENTRY_PB_NUM = 3n; // price <= 0.75x peak
const ENTRY_PB_DEN = 4n;
const FIRST_BUY_MIN = 4n * SOL;
const TIER_FB = 5n * SOL;
const TARGET_MAIN = 30n * SOL / 100n; // 0.30 SOL
const TARGET_TIER = 5n * SOL / 100n; // 0.05 SOL
const CHUNK_MIN = 5n * SOL / 100n; // 0.05 SOL
const NET_FLOW_SLOTS = 300; // trailing window for the healthy-pullback filter
const NET_FLOW_MIN = 0n; // trailing 300-slot net SOL flow must stay positive

// ---- exits ----
const TP_NUM = 115n; // +15%
const TP_DEN = 100n;
const SL_NUM = 70n; // -30%
const SL_DEN = 100n;
const TRAIL_NUM = 6n; // 6% below peak
const TRAIL_DEN = 100n;
const TRAIL_ARM_NUM = 105n; // peak >= 1.05x avg entry
const TRAIL_ARM_DEN = 100n;

const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 10000;

interface Watch {
  mint: string;
  createSlot: number | null;
  createPrice: number;
  peak: number;
  firstBuy: bigint | null;
  lastSlot: number;
  complete: boolean;
  flow: Array<[number, bigint]>; // (slot, signed SOL lamports) of recent trades
}

interface Held {
  entrySlot: number;
  peak: number;
}

const watches = new Map<string, Watch>();
const candidates: string[] = []; // mints in creation order
const attempted = new Set<string>();
const held = new Map<string, Held>();

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const txFee = state.txFeeLamports();

    // ---- fold the batch's events into the watch list ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const w: Watch = {
          mint: e.mint,
          createSlot: e.slot,
          createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          peak: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          firstBuy: null,
          lastSlot: e.slot,
          complete: false,
          flow: [],
        };
        watches.set(e.mint, w);
        candidates.push(e.mint);
      } else if (e.event === 'TradeEvent') {
        let w = watches.get(e.mint);
        if (w === undefined) {
          w = {
            mint: e.mint,
            createSlot: null,
            createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            peak: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            firstBuy: null,
            lastSlot: e.slot,
            complete: false,
            flow: [],
          };
          watches.set(e.mint, w);
        }
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (p > w.peak) w.peak = p;
        w.lastSlot = e.slot;
        // trailing net SOL flow (buys +, sells -), pruned to the last 300 slots
        w.flow.push([e.slot, e.is_buy ? BigInt(e.sol_amount) : -BigInt(e.sol_amount)]);
        while (w.flow.length > 0 && w.flow[0]![0] < e.slot - NET_FLOW_SLOTS) w.flow.shift();
        if (e.is_buy && w.firstBuy === null) w.firstBuy = BigInt(e.sol_amount);
      } else {
        const w = watches.get(e.mint);
        if (w !== undefined) w.complete = true;
      }
    }

    // ---- fills: record buys (one position per mint), note entry slots ----
    const marks = new Map<string, { vq: bigint; vt: bigint; rq: bigint; rt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, {
        vq: BigInt(m.virtual_quote_reserves),
        vt: BigInt(m.virtual_token_reserves),
        rq: BigInt(m.real_quote_reserves),
        rt: BigInt(m.real_token_reserves),
      });
    }
    const markPrice = (mint: string): number | null => {
      const mk = marks.get(mint);
      if (mk === undefined) return null;
      return priceOf(mk.vq, mk.vt);
    };
    const curvePrice = (mint: string): number | null => {
      const c = state.curves.get(mint);
      if (c === undefined) return null;
      return priceOf(c.virtual_quote_reserves, c.virtual_token_reserves);
    };
    const priceNow = (mint: string): number => markPrice(mint) ?? curvePrice(mint) ?? 0;

    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        attempted.add(f.mint);
        if (!held.has(f.mint)) {
          held.set(f.mint, { entrySlot: f.slot, peak: priceNow(f.mint) });
        }
      }
    }
    // sync held with the account: a position that is gone has closed
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    for (const [mint] of state.positions) {
      if (!held.has(mint)) held.set(mint, { entrySlot: slot, peak: priceNow(mint) });
    }

    // ---- prune stale candidates (entry window long past) ----
    while (candidates.length > 0) {
      const first = candidates[0]!;
      const w = watches.get(first);
      if (w === undefined || (w.createSlot !== null && slot - w.createSlot > ENTRY_MAX_AGE_SLOTS + 4200)) {
        candidates.shift();
      } else break;
    }

    const orders: OrderInput[] = [];
    const sellingNow = new Set<string>();

    const hasPending = (mint: string, side: 'buy' | 'sell'): boolean => {
      for (const p of state.pending.values()) {
        if (p.order.mint === mint && p.order.side === side) return true;
      }
      return false;
    };

    // ---- exits first ----
    const heldMints = [...held.keys()].sort();
    for (const mint of heldMints) {
      const pos = state.positions.get(mint);
      const h = held.get(mint);
      if (pos === undefined || h === undefined || pos.token_amount <= 0n) continue;
      if (hasPending(mint, 'sell')) continue;
      const px = priceNow(mint);
      if (px <= 0) continue;
      if (px > h.peak) h.peak = px;
      const avg = Number(pos.cost_lamports) / Number(pos.token_amount);
      if (avg <= 0) continue;
      const age = slot - h.entrySlot;
      let sell = false;
      if (px * Number(TP_DEN) >= avg * Number(TP_NUM)) sell = true;
      else if (px * Number(SL_DEN) <= avg * Number(SL_NUM)) sell = true;
      else if (
        h.peak * Number(TRAIL_ARM_DEN) >= avg * Number(TRAIL_ARM_NUM) &&
        px * Number(TRAIL_DEN) <= h.peak * (Number(TRAIL_DEN) - Number(TRAIL_NUM))
      ) {
        sell = true;
      } else if (age >= MAX_HOLD_SLOTS) sell = true;
      if (!sell) continue;
      // size the sell so its curve quote never exceeds the real SOL reserve
      const mk = marks.get(mint);
      let amount = pos.token_amount;
      if (mk !== undefined && mk.vt > 0n) {
        const qFull = (pos.token_amount * mk.vq) / (mk.vt + pos.token_amount);
        if (qFull > mk.rq) {
          const lim = (mk.rq * 95n) / 100n;
          if (mk.vq > lim && lim > 0n) {
            const tPart = (lim * mk.vt) / (mk.vq - lim);
            if (tPart > pos.token_amount / 20n && tPart < pos.token_amount) amount = tPart;
            else if (tPart >= pos.token_amount) amount = pos.token_amount;
            else continue; // nearly worthless; leave it for the harness close
          } else continue;
        }
      }
      if (amount <= 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      sellingNow.add(mint);
    }

    // ---- entries: one buy per coin, pullback after a big opening buy ----
    let free = state.freeCashLamports();
    let open = state.committedPositionCount();
    const caps = state.hello.caps;
    for (const mint of candidates) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (sellingNow.has(mint)) continue;
      const w = watches.get(mint);
      if (w === undefined || w.complete || w.createSlot === null) continue;
      if (held.has(mint) || attempted.has(mint)) continue;
      if (hasPending(mint, 'buy') || hasPending(mint, 'sell')) continue;
      if (slot - w.createSlot > ENTRY_MAX_AGE_SLOTS) continue;
      if (slot - w.lastSlot > RECENCY_SLOTS) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves < ENTRY_RQ_MIN) continue;
      const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (px * Number(ENTRY_MULT_DEN) < w.createPrice * Number(ENTRY_MULT_NUM)) continue;
      if (w.peak * Number(ENTRY_PEAK_MULT_DEN) < w.createPrice * Number(ENTRY_PEAK_MULT_NUM)) continue;
      if (px * Number(ENTRY_PB_DEN) > w.peak * Number(ENTRY_PB_NUM)) continue;
      // healthy pullback: trailing 300-slot net SOL flow must stay non-negative
      let netFlow = 0n;
      for (const [, v] of w.flow) netFlow += v;
      if (netFlow < NET_FLOW_MIN) continue;
      if (w.firstBuy === null || w.firstBuy < FIRST_BUY_MIN) continue;
      if (open >= caps.max_open_positions) continue;
      const target = w.firstBuy >= TIER_FB ? TARGET_MAIN : TARGET_TIER;
      const cap = (curve.real_quote_reserves * BigInt(caps.max_order_bps_of_real_reserve)) / 10000n;
      const chunk = cap < target ? cap : target;
      if (chunk < CHUNK_MIN) continue;
      if (free < chunk + txFee) continue;
      orders.push({ side: 'buy', mint, quote_lamports: chunk, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= chunk + txFee;
      open += 1;
    }

    return orders;
  },
});
