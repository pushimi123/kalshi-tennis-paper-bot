// Exit rules for open paper bets. New rules hold every bet to settlement: no
// stop loss, take profit, trailing stop or early sale. The one exception is
// the paper live swing rules (current v4 and legacy v1-v3): they take profit
// at +40c, else sell at the bid after the hold time for that rule version
// (90 minutes for v4, 60 minutes for v1-v3). exitCents is kept for the legacy
// close path (old bets with no model version).
import {
  PAPER_SWING_MAX_SPREAD,
  PAPER_SWING_TAKE_PROFIT_CENTS,
  isPaperSwingRule,
  paperSwingHoldMinutes,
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

// Every open bet holds to settlement. The function still reports the current
// mark, value, P&L and edge for the dashboard and tests.
export function exitDecision(bet, row, modelProb, nowSeconds = Date.now() / 1000) {
  if (isPaperSwingRule(bet.model_version)) {
    return swingExitDecision(bet, row, nowSeconds);
  }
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

// Paper live swing exit: take profit when the exit bid is entry + 40c, else
// sell at the bid once the rule's hold time is done (90 minutes for v4). Both need a valid quote
// (two-sided, spread 5c or less). No stop loss: the backtest shows a stop loss
// cuts the edge. If the quote is missing, wide or the match has not settled,
// the trade stays open and tries again.
export function swingExitDecision(bet, row, nowSeconds = Date.now() / 1000) {
  const cents = exitCents(bet, row);
  const stake = Number(bet.cost) + Number(bet.fee);
  const contracts = Number(bet.contracts);
  if (cents === null || cents <= 0) {
    return {
      sell: false,
      reason: "waiting for swing exit quote",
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
  const opened = Date.parse(bet.created_at || "");
  const heldMinutes = Number.isFinite(opened) ? (nowSeconds * 1000 - opened) / 60000 : NaN;
  const bid = Number(row && row.bid);
  const ask = Number(row && row.ask);
  const spread = ask - bid;
  const holdMinutes = paperSwingHoldMinutes(bet.model_version);
  const heldReady = Number.isFinite(heldMinutes) && heldMinutes >= holdMinutes;
  const quoteReady = bid > 0 && ask > 0 && Number.isFinite(spread) && spread <= PAPER_SWING_MAX_SPREAD;
  const takeProfit = quoteReady && cents >= entryCents + PAPER_SWING_TAKE_PROFIT_CENTS;
  const sell = takeProfit || (heldReady && quoteReady);
  const reason = takeProfit
    ? `swing take profit +${PAPER_SWING_TAKE_PROFIT_CENTS}c`
    : !heldReady
      ? `swing hold ${holdMinutes}m`
      : quoteReady
        ? `swing ${holdMinutes}m exit`
        : "swing waiting for spread";
  return {
    sell,
    reason,
    cents,
    value,
    pnl,
    ret,
    edgeNow: null,
    momentum: 0,
    peakCents,
    peakRet: stake ? round(((contracts * peakCents) / 100 - stake) / stake, 4) : 0,
    lastCents: cents,
    live: Boolean(Number(bet.is_live || 0)),
    heldMinutes: Number.isFinite(heldMinutes) ? round(heldMinutes, 1) : null,
  };
}
