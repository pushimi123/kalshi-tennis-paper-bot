// Exit rules for open paper bets: the cents a holder gets for selling now, and
// whether a stop loss or a take profit sells the bet before the result.
import { HOLD_EDGE, STOP_LOSS_RETURN, TAKE_PROFIT_RETURN } from "./config.js";
import { round } from "./db.js";

// The cents a holder gets for selling now: the YES bid, or the NO bid
// (100c minus the YES ask) for a NO position.
export function exitCents(bet, row) {
  if (!row) return null;
  if (bet.side === "yes") return row.bid === null || row.bid === undefined ? null : row.bid;
  if (row.ask === null || row.ask === undefined) return null;
  return round(100 - row.ask, 2);
}

// Hold while the model still sees an edge; sell on a stop, or on a take profit
// once the edge has gone.
export function exitDecision(bet, row, modelProb) {
  const cents = exitCents(bet, row);
  const stake = Number(bet.cost) + Number(bet.fee);
  if (cents === null || cents <= 0) return { sell: false, reason: "no price", cents: null, pnl: 0, ret: 0 };
  const value = round((Number(bet.contracts) * cents) / 100, 4);
  const pnl = round(value - stake, 4);
  const ret = stake ? round(pnl / stake, 4) : 0;
  const edgeNow =
    modelProb === null || modelProb === undefined
      ? null
      : bet.side === "yes"
        ? round(modelProb - cents / 100, 4)
        : round(1 - modelProb - cents / 100, 4);
  if (ret <= -STOP_LOSS_RETURN) return { sell: true, reason: "stop loss", cents, value, pnl, ret, edgeNow };
  if (ret >= TAKE_PROFIT_RETURN && edgeNow !== null && edgeNow < HOLD_EDGE) {
    return { sell: true, reason: "take profit", cents, value, pnl, ret, edgeNow };
  }
  const holding = edgeNow !== null && edgeNow >= HOLD_EDGE ? "holding, model still sees value" : "holding";
  return { sell: false, reason: holding, cents, value, pnl, ret, edgeNow };
}
