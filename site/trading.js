// Paper trading: mark open bets, sell them on a stop or a take profit, store
// predictions, pick bets, snapshot equity.
import {
  BETA_DEFAULT,
  HOLD_EDGE,
  MAX_OPEN_BETS,
  STARTING_BANKROLL,
  STOP_LOSS_RETURN,
  TAKE_PROFIT_RETURN,
} from "./config.js";
import { all, logStatement, many, round, run } from "./db.js";
import { evaluate, sigmoid } from "./model.js";
import { feeCents } from "./pricing.js";

function marksAndStored(data, storedRows) {
  const marks = new Map((data.matches || []).map((row) => [row.ticker, row.mid]));
  const stored = new Map(storedRows.map((row) => [row.market_ticker, row.market_price]));
  return { marks, stored };
}

export async function openBetValue(env, data) {
  const [bets, storedRows] = await many(env, [
    ["SELECT * FROM bets WHERE status = 'open'", []],
    ["SELECT market_ticker, market_price FROM predictions", []],
  ]);
  const { marks, stored } = marksAndStored(data, storedRows);
  let value = 0;
  let exposure = 0;
  for (const bet of bets) {
    const price = marks.get(bet.market_ticker) ?? stored.get(bet.market_ticker) ?? bet.price * 100;
    const share = bet.side === "yes" ? price / 100 : 1 - price / 100;
    value += Number(bet.contracts) * share;
    exposure += Number(bet.cost) + Number(bet.fee);
  }
  return { value: round(value, 4), exposure: round(exposure, 4), count: bets.length };
}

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

// Sell open paper bets that hit a stop or lost their edge. No order is sent.
export async function manageOpen(env, data, stamp) {
  const [bets, storedRows, balanceRows] = await many(env, [
    ["SELECT * FROM bets WHERE status = 'open'", []],
    ["SELECT market_ticker, model_prob FROM predictions", []],
    ["SELECT balance FROM ledger ORDER BY id DESC LIMIT 1", []],
  ]);
  if (!bets.length) return { sold: 0, held: 0 };
  const rows = new Map((data.matches || []).map((row) => [row.ticker, row]));
  const stored = new Map(storedRows.map((row) => [row.market_ticker, row.model_prob]));
  let balance = balanceRows.length ? Number(balanceRows[0].balance) : STARTING_BANKROLL;
  let sold = 0;
  let held = 0;
  for (const bet of bets) {
    const row = rows.get(bet.market_ticker);
    if (!row) continue;
    const modelProb = row.model_prob === undefined ? stored.get(bet.market_ticker) : row.model_prob;
    const decision = exitDecision(bet, row, modelProb);
    if (!decision.sell) {
      held += 1;
      continue;
    }
    const fee = round(feeCents(decision.cents, Number(bet.contracts)) / 100, 4);
    const proceeds = round(decision.value - fee, 4);
    const pnl = round(proceeds - bet.cost - bet.fee, 4);
    balance = round(balance + proceeds, 4);
    // The bet, the ledger row and the log line in one round trip.
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE bets SET status = 'sold', payout = ?, pnl = ?, settled_at = ? WHERE id = ? AND status = 'open'"
      ).bind(proceeds, pnl, stamp, bet.id),
      env.DB.prepare("INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'sell', ?, ?, ?)").bind(
        stamp,
        proceeds,
        balance,
        `Sold #${bet.id} ${bet.side.toUpperCase()} ${bet.player} at ${Math.round(decision.cents)}c (${decision.reason})`
      ),
      logStatement(
        env,
        "settle",
        `${decision.reason.toUpperCase()} ${bet.event_title} | sold ${bet.side.toUpperCase()} ${bet.player} @ ${Math.round(
          decision.cents
        )}c (${(decision.ret * 100).toFixed(0)}%) | P&L ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} | balance $${balance.toFixed(
          2
        )}`,
        stamp
      ),
    ]);
    sold += 1;
  }
  return { sold, held };
}

const near = (a, b, tolerance) => {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return Math.abs(Number(a) - Number(b)) <= tolerance;
};

// D1 counts every upserted row against the daily write limit, even when the
// values did not change. So write only new rows and rows whose price, model
// probability or match details moved. The same check keeps the Postgres tables
// small and the number of HTTP calls low.
export async function recordPredictions(env, data, stamp) {
  const rows = (data.matches || []).filter((row) => row.event_ticker && row.player);
  if (!rows.length) return 0;
  const existing = new Map(
    (
      await all(
        env,
        "SELECT market_ticker, event_title, player, side_skill_diff, model_prob, market_price, close_time FROM predictions"
      )
    ).map((row) => [row.market_ticker, row])
  );
  const statements = [];
  for (const row of rows) {
    const old = existing.get(row.ticker);
    const title = row.event_title || `${row.player} match`;
    if (
      old &&
      old.event_title === title &&
      old.player === row.player &&
      old.close_time === (row.close_time ?? null) &&
      near(old.side_skill_diff, row.skill_diff, 0.005) &&
      near(old.model_prob, row.model_prob, 0.002) &&
      near(old.market_price, row.mid, 0.5)
    ) {
      continue;
    }
    statements.push(
      env.DB.prepare(
        `INSERT INTO predictions(market_ticker, event_ticker, tour, event_title, player, opponent,
            side_skill_diff, model_prob, market_price, close_time, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(market_ticker) DO UPDATE SET
            event_title = excluded.event_title, player = excluded.player, opponent = excluded.opponent,
            side_skill_diff = excluded.side_skill_diff, model_prob = excluded.model_prob,
            market_price = excluded.market_price, close_time = excluded.close_time, updated_at = excluded.updated_at`
      ).bind(
        row.ticker,
        row.event_ticker,
        row.tour,
        title,
        row.player,
        null,
        row.skill_diff,
        row.model_prob,
        row.mid,
        row.close_time,
        stamp
      )
    );
  }
  // D1 takes small batches; the Postgres shim sends each batch as one HTTP
  // transaction, so larger chunks keep the request count low.
  const chunk = env.DB.kind === "postgres" ? 400 : 40;
  for (let start = 0; start < statements.length; start += chunk) {
    await env.DB.batch(statements.slice(start, start + chunk));
  }
  return statements.length;
}

export async function fitBeta(env) {
  const samples = await all(
    env,
    "SELECT side_skill_diff AS x, outcome AS y FROM predictions WHERE outcome IS NOT NULL AND side_skill_diff IS NOT NULL AND ABS(side_skill_diff) > 0.000000001 LIMIT 2000"
  );
  if (samples.length < 40) return null;
  let beta = BETA_DEFAULT;
  for (let step = 0; step < 60; step += 1) {
    let gradient = 0;
    let hessian = 0;
    for (const sample of samples) {
      const x = Number(sample.x);
      const p = sigmoid(beta * x);
      gradient += (Number(sample.y) - p) * x;
      hessian += p * (1 - p) * x * x;
    }
    if (hessian < 1e-9) break;
    const delta = gradient / hessian;
    beta = Math.min(Math.max(beta + delta, 0.2), 3.0);
    if (Math.abs(delta) < 1e-6) break;
  }
  return beta;
}

export async function trade(env, data, stamp) {
  // One round trip: open bets, stored prices, events already bet on, cash.
  const [openBets, storedRows, usedRows, balanceRows] = await many(env, [
    ["SELECT * FROM bets WHERE status = 'open'", []],
    ["SELECT market_ticker, market_price FROM predictions", []],
    ["SELECT DISTINCT event_ticker FROM bets", []],
    ["SELECT balance FROM ledger ORDER BY id DESC LIMIT 1", []],
  ]);
  if (openBets.length >= MAX_OPEN_BETS) return 0;
  const { marks, stored } = marksAndStored(data, storedRows);
  let openValue = 0;
  for (const bet of openBets) {
    const price = marks.get(bet.market_ticker) ?? stored.get(bet.market_ticker) ?? bet.price * 100;
    const share = bet.side === "yes" ? price / 100 : 1 - price / 100;
    openValue += Number(bet.contracts) * share;
  }
  openValue = round(openValue, 4);
  const usedEvents = new Set(usedRows.map((row) => row.event_ticker));
  const groups = new Map();
  for (const row of data.matches || []) {
    if (!row.event_ticker) continue;
    if (!groups.has(row.event_ticker)) groups.set(row.event_ticker, []);
    groups.get(row.event_ticker).push(row);
  }
  let cash = balanceRows.length ? Number(balanceRows[0].balance) : STARTING_BANKROLL;
  let equity = round(cash + openValue, 4);
  let placed = 0;
  let count = openBets.length;

  for (const [eventTicker, rows] of groups) {
    if (count >= MAX_OPEN_BETS) break;
    if (usedEvents.has(eventTicker)) continue;
    let best = null;
    for (const row of rows) {
      if (row.model_prob === null || row.model_prob === undefined) continue;
      const candidate = evaluate(row, row.model_prob, equity);
      if (candidate && (!best || candidate.edge > best.edge)) best = { ...candidate, row };
    }
    if (!best) continue;
    const debit = round(best.cost + best.fee, 4);
    if (debit > cash) continue;
    const title = rows[0].event_title || `${best.row.player} match`;
    const inserted = await run(
      env,
      `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
          side, price, contracts, cost, fee, model_prob, edge, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
      [
        stamp,
        eventTicker,
        best.row.ticker,
        best.row.tour,
        title,
        best.row.player,
        best.side,
        best.price,
        best.contracts,
        best.cost,
        best.fee,
        best.model_prob,
        best.edge,
      ]
    );
    if (!inserted || !inserted.meta || !inserted.meta.changes) continue;
    cash = round(cash - debit, 4);
    const edgeText = `${best.edge >= 0 ? "+" : ""}${(best.edge * 100).toFixed(1)}%`;
    // The ledger row and the log line in one round trip.
    await env.DB.batch([
      env.DB.prepare("INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'bet', ?, ?, ?)").bind(
        stamp,
        -debit,
        cash,
        `${best.side.toUpperCase()} ${best.contracts}x ${best.row.player} @ ${best.price.toFixed(2)}`
      ),
      logStatement(
        env,
        "bet",
        `BET ${title}: ${best.side.toUpperCase()} ${best.contracts}x ${best.row.player} @ ${Math.round(
          best.price_cents
        )}c | model ${(best.model_prob * 100).toFixed(1)}% vs ${(best.price * 100).toFixed(1)}% (edge ${edgeText}) | balance $${cash.toFixed(
          2
        )}`,
        stamp
      ),
    ]);
    usedEvents.add(eventTicker);
    count += 1;
    // Mark the new bet at the same price openBetValue() would read, without
    // another database round trip: the other open bets keep their value.
    const mark = best.row.mid === null || best.row.mid === undefined ? best.price * 100 : best.row.mid;
    const share = best.side === "yes" ? mark / 100 : 1 - mark / 100;
    openValue = round(openValue + best.contracts * share, 4);
    equity = round(cash + openValue, 4);
    placed += 1;
  }
  return placed;
}

export async function snapshot(env, data, stamp) {
  // One round trip: open bets, stored prices, cash, realized P&L.
  const [bets, storedRows, balanceRows, realizedRows] = await many(env, [
    ["SELECT * FROM bets WHERE status = 'open'", []],
    ["SELECT market_ticker, market_price FROM predictions", []],
    ["SELECT balance FROM ledger ORDER BY id DESC LIMIT 1", []],
    ["SELECT COALESCE(SUM(pnl), 0) AS s FROM bets WHERE status IN ('settled', 'sold')", []],
  ]);
  const { marks, stored } = marksAndStored(data, storedRows);
  let value = 0;
  let exposure = 0;
  for (const bet of bets) {
    const price = marks.get(bet.market_ticker) ?? stored.get(bet.market_ticker) ?? bet.price * 100;
    const share = bet.side === "yes" ? price / 100 : 1 - price / 100;
    value += Number(bet.contracts) * share;
    exposure += Number(bet.cost) + Number(bet.fee);
  }
  const cash = balanceRows.length ? Number(balanceRows[0].balance) : STARTING_BANKROLL;
  const realized = realizedRows.length ? Number(realizedRows[0].s) : 0;
  await run(env, "INSERT INTO snapshots(ts, cash, equity, open_exposure, realized) VALUES (?, ?, ?, ?, ?)", [
    stamp,
    round(cash, 4),
    round(cash + value, 4),
    round(exposure, 4),
    round(realized, 4),
  ]);
}
