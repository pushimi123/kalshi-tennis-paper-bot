// Exit rules for open paper bets: the cents a holder gets for selling now, and
// whether a stop loss or a take profit sells the bet before the result.
import {
  HOLD_EDGE,
  LIVE_TAKE_PROFIT_RETURN,
  LIVE_TRAILING_GIVEBACK,
  LIVE_TRAILING_START,
  MIN_MODEL_PROB,
  STOP_LOSS_RETURN,
  TAKE_PROFIT_MIN,
  TAKE_PROFIT_RETURN,
  TRAILING_GIVEBACK,
  TRAILING_START,
} from "./config.js";
import { round } from "./db.js";

// The cents a holder gets for selling now: the YES bid, or the NO bid
// (100c minus the YES ask) for a NO position.
export function exitCents(bet, row) {
  if (!row) return null;
  if (bet.side === "yes") return row.bid === null || row.bid === undefined ? null : row.bid;
  if (row.ask === null || row.ask === undefined) return null;
  return round(100 - row.ask, 2);
}

// High-conviction bets (model probability 65% or more when placed) hold to
// settlement and only sell on the stop loss. Cutting these winners early cost
// money in the ledger: the closing payout was higher than the early sale.
// Older low-conviction bets sell on a stop loss, a hard trailing stop after a
// good profit, a take profit when the edge has gone, or a momentum take profit
// when price momentum and the edge have both gone.
//
// The bet remembers its previous exit price (last_cents) and its best exit
// price since entry (peak_cents), so momentum and the trail need no history.
export function exitDecision(bet, row, modelProb) {
  const cents = exitCents(bet, row);
  const stake = Number(bet.cost) + Number(bet.fee);
  const contracts = Number(bet.contracts);
  if (cents === null || cents <= 0) return { sell: false, reason: "no price", cents: null, pnl: 0, ret: 0, lastCents: bet.last_cents ?? null, peakCents: bet.peak_cents ?? null };
  const entryCents = Number(bet.price) * 100;
  const previous = bet.last_cents === null || bet.last_cents === undefined ? cents : Number(bet.last_cents);
  const peakCents = Math.max(Number(bet.peak_cents) || 0, entryCents, cents);
  const momentum = round(cents - previous, 2);
  const value = round((contracts * cents) / 100, 4);
  const pnl = round(value - stake, 4);
  const ret = stake ? round(pnl / stake, 4) : 0;
  const peakValue = round((contracts * peakCents) / 100, 4);
  const peakRet = stake ? round((peakValue - stake) / stake, 4) : 0;
  // A live bet is sold sooner: live prices swing fast on breaks and sets, so
  // the take profit and the trail sit closer to the entry.
  const live = Boolean(Number(bet.is_live || 0));
  const takeProfit = live ? LIVE_TAKE_PROFIT_RETURN : TAKE_PROFIT_RETURN;
  const trailStart = live ? LIVE_TRAILING_START : TRAILING_START;
  const trailGiveback = live ? LIVE_TRAILING_GIVEBACK : TRAILING_GIVEBACK;
  const edgeNow =
    modelProb === null || modelProb === undefined
      ? null
      : bet.side === "yes"
        ? round(modelProb - cents / 100, 4)
        : round(1 - modelProb - cents / 100, 4);
  const base = { cents, value, pnl, ret, edgeNow, momentum, peakCents, peakRet, lastCents: cents, live };
  if (ret <= -STOP_LOSS_RETURN) return { ...base, sell: true, reason: "stop loss" };
  // High-conviction bets hold to settlement: no take profit, momentum sale or
  // trailing stop. The stop loss above still protects a lost position.
  if (Number(bet.model_prob) >= MIN_MODEL_PROB) {
    return { ...base, sell: false, reason: "holding high-conviction bet to settlement" };
  }
  // Hard trailing stop: armed once the position was up trailStart, then sells
  // when the return falls trailGiveback from its peak.
  if (peakRet >= trailStart && ret <= peakRet - trailGiveback) {
    return { ...base, sell: true, reason: "trailing stop" };
  }
  const edgeGone = edgeNow !== null && edgeNow < HOLD_EDGE;
  if (ret >= takeProfit && edgeGone) {
    return { ...base, sell: true, reason: "take profit" };
  }
  // Momentum take profit: in profit, price is falling (momentum < 0) and the
  // model no longer sees an edge.
  if (ret >= TAKE_PROFIT_MIN && edgeGone && momentum < 0) {
    return { ...base, sell: true, reason: "take profit (momentum)" };
  }
  const holding = edgeNow !== null && edgeNow >= HOLD_EDGE ? "holding, model still sees value" : "holding";
  return { ...base, sell: false, reason: holding };
}
