// Exit policy tests for paper analysis. No live bet changes.
//
// Every policy starts from the same entry (price cents, 1 contract) and walks
// the same live quotes. Sell fills use the bid for the traded side; both the
// entry fee and the exit fee are charged. The point is to compare "hold to
// settlement" with early exits on the same data.
import {
  EXIT_CONVICTION_PROB,
  EXIT_MAX_SPREAD,
  EXIT_MODEL_DROP,
  EXIT_TAKE_PROFIT_CENTS,
} from "./config.js";
import { round } from "./db.js";
import { feeCents } from "./pricing.js";

// P&L in cents for one contract.
function holdPnl(entryCents, settleWin) {
  const entryFee = feeCents(entryCents, 1);
  return round((settleWin ? 100 : 0) - entryCents - entryFee, 2);
}

function sellPnl(entryCents, exitCents) {
  const entryFee = feeCents(entryCents, 1);
  const exitFee = feeCents(exitCents, 1);
  return round(exitCents - entryCents - entryFee - exitFee, 2);
}

function validQuote(quote) {
  if (!quote) return false;
  const bid = Number(quote.bid);
  const ask = Number(quote.ask);
  if (!(bid > 0 && ask > 0 && ask >= bid)) return false;
  if (!Number.isFinite(Number(quote.spread))) return true;
  return Number(quote.spread) <= EXIT_MAX_SPREAD;
}

// Compare four policies on one paper position:
//  - hold: wait for settlement.
//  - take_profit: sell at the bid once it reaches entry + 15c.
//  - model_exit: sell when the live model falls 12 points below entry.
//  - hold_conviction: hold only while the model gives 80%+; otherwise take
//    profit at +15c, or leave if the model drops 12 points below entry.
export function compareExitPolicies({
  entryCents,
  entryProb = 0.5,
  quotes = [],
  settleWin = false,
} = {}) {
  const entry = Number(entryCents);
  if (!(entry > 0)) return null;
  const ordered = (quotes || [])
    .filter((q) => q && Number.isFinite(Number(q.ts)))
    .slice()
    .sort((a, b) => Number(a.ts) - Number(b.ts));
  const base = { entryCents: round(entry, 2), entryProb: round(Number(entryProb), 4) };

  // Hold.
  const hold = { ...base, policy: "hold", exit: "settle", exitCents: null, pnl: holdPnl(entry, settleWin) };

  // Take profit.
  let tpExit = null;
  for (const q of ordered) {
    if (!validQuote(q)) continue;
    const bid = Number(q.bid);
    if (bid >= entry + EXIT_TAKE_PROFIT_CENTS) {
      tpExit = { exit: "take_profit", exitCents: bid, ts: q.ts };
      break;
    }
  }
  const takeProfit = tpExit
    ? { ...base, policy: "take_profit", ...tpExit, pnl: sellPnl(entry, tpExit.exitCents) }
    : { ...base, policy: "take_profit", exit: "settle", exitCents: null, pnl: holdPnl(entry, settleWin) };

  // Model exit.
  let modelExit = null;
  for (const q of ordered) {
    if (!validQuote(q)) continue;
    const prob = Number(q.modelProb);
    if (!Number.isFinite(prob)) continue;
    if (prob <= entryProb - EXIT_MODEL_DROP) {
      modelExit = { exit: "model_drop", exitCents: Number(q.bid), ts: q.ts };
      break;
    }
  }
  const modelExitPolicy = modelExit
    ? { ...base, policy: "model_exit", ...modelExit, pnl: sellPnl(entry, modelExit.exitCents) }
    : { ...base, policy: "model_exit", exit: "settle", exitCents: null, pnl: holdPnl(entry, settleWin) };

  // Hold only when convinced.
  let convictionExit = null;
  for (const q of ordered) {
    if (!validQuote(q)) continue;
    const bid = Number(q.bid);
    const prob = Number(q.modelProb);
    const confident = Number.isFinite(prob) && prob >= EXIT_CONVICTION_PROB;
    if (confident) continue;
    if (Number.isFinite(prob) && prob <= entryProb - EXIT_MODEL_DROP) {
      convictionExit = { exit: "model_drop", exitCents: bid, ts: q.ts };
      break;
    }
    if (bid >= entry + EXIT_TAKE_PROFIT_CENTS) {
      convictionExit = { exit: "take_profit", exitCents: bid, ts: q.ts };
      break;
    }
  }
  const holdConviction = convictionExit
    ? { ...base, policy: "hold_conviction", ...convictionExit, pnl: sellPnl(entry, convictionExit.exitCents) }
    : { ...base, policy: "hold_conviction", exit: "settle", exitCents: null, pnl: holdPnl(entry, settleWin) };

  return [hold, takeProfit, modelExitPolicy, holdConviction];
}

// Sum one policy across a list of paper positions.
export function summarizeExitPolicies(positions = []) {
  const totals = {};
  let count = 0;
  for (const position of positions) {
    const rows = compareExitPolicies(position);
    if (!rows) continue;
    count += 1;
    for (const row of rows) {
      if (!totals[row.policy]) totals[row.policy] = { policy: row.policy, n: 0, pnl: 0, wins: 0, sold: 0 };
      totals[row.policy].n += 1;
      totals[row.policy].pnl = round(totals[row.policy].pnl + row.pnl, 2);
      if (row.pnl > 0) totals[row.policy].wins += 1;
      if (row.exit !== "settle") totals[row.policy].sold += 1;
    }
  }
  return Object.values(totals).map((row) => ({
    ...row,
    pnl: round(row.pnl, 2),
    avg_pnl: row.n ? round(row.pnl / row.n, 2) : 0,
    win_rate: row.n ? round(row.wins / row.n, 4) : 0,
  }));
}
