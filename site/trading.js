// Paper trading: mark open bets, store predictions, pick bets, snapshot equity.
import {
  BETA_DEFAULT,
  MAX_OPEN_BETS,
  MIN_EDGE,
  MIN_PRICE,
  MAX_PRICE,
} from "./config.js";
import { all, cashBalance, log, realizedPnl, round, run } from "./db.js";
import { evaluate, sigmoid } from "./model.js";

export async function openBetValue(env, data) {
  const bets = await all(env, "SELECT * FROM bets WHERE status = 'open'");
  const marks = new Map((data.matches || []).map((row) => [row.ticker, row.mid]));
  const stored = new Map(
    (await all(env, "SELECT market_ticker, market_price FROM predictions")).map((row) => [
      row.market_ticker,
      row.market_price,
    ])
  );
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

export async function recordPredictions(env, data, stamp) {
  const rows = (data.matches || []).filter((row) => row.event_ticker && row.player);
  if (!rows.length) return 0;
  let written = 0;
  for (let start = 0; start < rows.length; start += 40) {
    const chunk = rows.slice(start, start + 40);
    const statements = chunk.map((row) =>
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
        row.event_title || `${row.player} match`,
        row.player,
        null,
        row.skill_diff,
        row.model_prob,
        row.mid,
        row.close_time,
        stamp
      )
    );
    await env.DB.batch(statements);
    written += chunk.length;
  }
  return written;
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
  const open = await openBetValue(env, data);
  if (open.count >= MAX_OPEN_BETS) return 0;
  const usedEvents = new Set((await all(env, "SELECT DISTINCT event_ticker FROM bets")).map((row) => row.event_ticker));
  const groups = new Map();
  for (const row of data.matches || []) {
    if (!row.event_ticker) continue;
    if (!groups.has(row.event_ticker)) groups.set(row.event_ticker, []);
    groups.get(row.event_ticker).push(row);
  }
  let cash = await cashBalance(env);
  let equity = round(cash + open.value, 4);
  let placed = 0;
  let count = open.count;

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
    await run(env, "INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'bet', ?, ?, ?)", [
      stamp,
      -debit,
      cash,
      `${best.side.toUpperCase()} ${best.contracts}x ${best.row.player} @ ${best.price.toFixed(2)}`,
    ]);
    const edgeText = `${best.edge >= 0 ? "+" : ""}${(best.edge * 100).toFixed(1)}%`;
    await log(
      env,
      "bet",
      `BET ${title}: ${best.side.toUpperCase()} ${best.contracts}x ${best.row.player} @ ${Math.round(
        best.price_cents
      )}c | model ${(best.model_prob * 100).toFixed(1)}% vs ${(best.price * 100).toFixed(1)}% (edge ${edgeText}) | balance $${cash.toFixed(
        2
      )}`,
      stamp
    );
    usedEvents.add(eventTicker);
    count += 1;
    equity = round(cash + (await openBetValue(env, data)).value, 4);
    placed += 1;
  }
  return placed;
}

export async function snapshot(env, data, stamp) {
  const open = await openBetValue(env, data);
  const cash = await cashBalance(env);
  await run(env, "INSERT INTO snapshots(ts, cash, equity, open_exposure, realized) VALUES (?, ?, ?, ?, ?)", [
    stamp,
    round(cash, 4),
    round(cash + open.value, 4),
    open.exposure,
    round(await realizedPnl(env), 4),
  ]);
}

export const TRADING_RULES = { MIN_EDGE, MIN_PRICE, MAX_PRICE, MAX_OPEN_BETS };
