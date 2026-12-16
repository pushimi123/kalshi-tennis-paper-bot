// Exit rules for open paper bets. New rules hold every bet to settlement: no
// stop loss, take profit, trailing stop or early sale. exitCents is kept for
// the legacy close path (old bets with no model version).
import { round } from "./db.js";

// The cents a holder gets for selling now: the YES bid, or the NO bid
// (100c minus the YES ask) for a NO position.
export function exitCents(bet, row) {
  if (!row) return null;
  if (bet.side === "yes") return row.bid === null || row.bid === undefined ? null : row.bid;
  if (row.ask === null || row.ask === undefined) return null;
  return round(100 - row.ask, 2);
}

// Every open bet holds to settlement. The function still reports the current
// mark, value, P&L and edge for the dashboard and tests.
export function exitDecision(bet, row, modelProb) {
  const cents = exitCents(bet, row);
  const stake = Number(bet.cost) + Number(bet.fee);
  const contracts = Number(bet.contracts);
  if (cents === null || cents <= 0) {
    return {
      sell: false,
      reason: "holding to settlement",
      cents: null,
      pnl: 0,
      ret: 0,
      lastCents: bet.last_cents ?? null,
      peakCents: bet.peak_cents ?? null,
    };
  }
  const entryCents = Number(bet.price) * 100;
  const peakCents = Math.max(Number(bet.peak_cents) || 0, entryCents, cents);
  const value = round((contracts * cents) / 100, 4);
  const pnl = round(value - stake, 4);
  const ret = stake ? round(pnl / stake, 4) : 0;
  const peakValue = round((contracts * peakCents) / 100, 4);
  const peakRet = stake ? round((peakValue - stake) / stake, 4) : 0;
  const edgeNow =
    modelProb === null || modelProb === undefined
      ? null
      : bet.side === "yes"
        ? round(modelProb - cents / 100, 4)
        : round(1 - modelProb - cents / 100, 4);
  return {
    sell: false,
    reason: "holding to settlement",
    cents,
    value,
    pnl,
    ret,
    edgeNow,
    momentum: 0,
    peakCents,
    peakRet,
    lastCents: cents,
    live: Boolean(Number(bet.is_live || 0)),
  };
}
