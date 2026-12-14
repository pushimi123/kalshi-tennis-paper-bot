// The trading loop as one step: settle, seed history, price, trade, snapshot.
// This is the port of app/engine.py. A Site has no process, so one Worker
// request runs one step, at most once a minute.
import {
  BETA_DEFAULT,
  CYCLE_SECONDS,
  ELO_K,
  ELO_START,
  MAX_OPEN_BETS,
  MAX_SETTLE_EVENTS,
  SEED_PAGES,
  SEED_TTL,
  SNAPSHOT_SECONDS,
  PREDICT_SECONDS,
} from "./config.js";
import {
  all,
  cashBalance,
  ensureSchema,
  getSetting,
  log,
  nowIso,
  one,
  realizedPnl,
  round,
  run,
  setSetting,
} from "./db.js";
import { attachModel, evaluate, playerKey, playerName, sigmoid } from "./pricing.js";

async function settle(env, kalshi, data, stamp) {
  const openBets = await all(env, "SELECT * FROM bets WHERE status = 'open'");
  const due = await all(
    env,
    "SELECT DISTINCT event_ticker FROM predictions WHERE outcome IS NULL AND close_time IS NOT NULL AND close_time < ? LIMIT 12",
    [stamp]
  );
  const events = [...new Set([...openBets.map((bet) => bet.event_ticker), ...due.map((row) => row.event_ticker)])]
    .filter(Boolean)
    .slice(0, MAX_SETTLE_EVENTS);

  let settled = 0;
  for (const eventTicker of events) {
    if (kalshi.budgetLeft() < 3) break;
    let markets;
    try {
      const page = await kalshi.getJson("/markets", { event_ticker: eventTicker, limit: 200 });
      markets = page.markets || [];
    } catch (err) {
      data.errors.push(`settle ${eventTicker}: ${err.message}`);
      continue;
    }
    const results = new Map(markets.map((market) => [market.ticker, (market.result || "").toLowerCase()]));
    for (const bet of openBets) {
      if (bet.event_ticker !== eventTicker) continue;
      const result = results.get(bet.market_ticker);
      if (result !== "yes" && result !== "no") continue;
      const payout = result === bet.side ? Number(bet.contracts) : 0;
      const pnl = round(payout - bet.cost - bet.fee, 4);
      await run(env, "UPDATE bets SET status = 'settled', payout = ?, pnl = ?, settled_at = ? WHERE id = ?", [
        payout,
        pnl,
        stamp,
        bet.id,
      ]);
      const balance = round((await cashBalance(env)) + payout, 4);
      await run(env, "INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'settle', ?, ?, ?)", [
        stamp,
        payout,
        balance,
        `Bet #${bet.id} ${result.toUpperCase()} ${payout ? "won" : "lost"} ${bet.player}`,
      ]);
      await log(
        env,
        "settle",
        `SETTLED ${bet.event_title} | ${bet.side.toUpperCase()} ${bet.player} -> ${result.toUpperCase()} | P&L ${
          pnl >= 0 ? "+" : ""
        }${pnl.toFixed(2)} | balance $${balance.toFixed(2)}`,
        stamp
      );
      settled += 1;
    }
    for (const market of markets) {
      const result = results.get(market.ticker);
      if (result !== "yes" && result !== "no") continue;
      await run(
        env,
        "UPDATE predictions SET outcome = ?, resolved_at = ? WHERE market_ticker = ? AND outcome IS NULL",
        [result === "yes" ? 1 : 0, stamp, market.ticker]
      );
    }
    await updateElo(env, eventTicker, markets, stamp);
  }
  return settled;
}

async function updateElo(env, eventTicker, markets, stamp) {
  const seen = await one(env, "SELECT 1 AS hit FROM settled_events WHERE event_ticker = ?", [eventTicker]);
  if (seen) return;
  const winners = markets.filter((market) => (market.result || "").toLowerCase() === "yes").map(playerName).filter(Boolean);
  const losers = markets.filter((market) => (market.result || "").toLowerCase() === "no").map(playerName).filter(Boolean);
  if (winners.length !== 1 || losers.length !== 1) return;
  const tour = eventTicker.startsWith("KXWTA") ? "WTA" : "ATP";
  const rows = await all(env, "SELECT player_key, rating, matches FROM elo WHERE tour = ? AND player_key IN (?, ?)", [
    tour,
    playerKey(winners[0]),
    playerKey(losers[0]),
  ]);
  const byKey = new Map(rows.map((row) => [row.player_key, row]));
  const winnerRow = byKey.get(playerKey(winners[0]));
  const loserRow = byKey.get(playerKey(losers[0]));
  const winnerRating = winnerRow ? Number(winnerRow.rating) : ELO_START;
  const loserRating = loserRow ? Number(loserRow.rating) : ELO_START;
  const expected = 1 / (1 + 10 ** ((loserRating - winnerRating) / 400));
  const write = (name, rating, matches) =>
    run(
      env,
      "INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(player_key, tour) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at",
      [playerKey(name), name, tour, rating, matches, stamp]
    );
  await write(winners[0], winnerRating + ELO_K * (1 - expected), (winnerRow ? Number(winnerRow.matches) : 0) + 1);
  await write(losers[0], loserRating - ELO_K * (1 - expected), (loserRow ? Number(loserRow.matches) : 0) + 1);
  await run(env, "INSERT OR REPLACE INTO settled_events(event_ticker, winner, loser, settled_at) VALUES (?, ?, ?, ?)", [
    eventTicker,
    winners[0],
    losers[0],
    stamp,
  ]);
  await log(env, "info", `Elo updated: ${winners[0]} beat ${losers[0]} (${tour})`, stamp);
}

// Build Elo from settled Kalshi results, one series per step. There is no
// long-running process, so the seed grows in small steps inside the same
// call budget as the rest of the Worker. Real results only.
async function seedElo(env, kalshi, data, stamp) {
  if (!env.DB || kalshi.budgetLeft() < 2) return 0;
  // The board comes first: history only uses calls the price refresh did not need.
  if ((data.counts && data.counts.refresh_pending) > 0) return 0;
  const seeded = new Map((await all(env, "SELECT ticker, ts, since FROM seed_series")).map((row) => [row.ticker, row]));
  const now = Math.floor(Date.now() / 1000);
  const openSeries = new Set((data.matches || []).map((row) => row.series).filter(Boolean));
  const candidates = (data.series || [])
    .filter((series) => {
      const text = `${series.ticker} ${series.title || ""}`.toLowerCase();
      if (text.includes("doubles")) return false; // pairs are not single players
      const row = seeded.get(series.ticker);
      return !row || now - Number(row.ts) > SEED_TTL;
    })
    .sort((a, b) => Number(openSeries.has(b.ticker)) - Number(openSeries.has(a.ticker)));
  if (!candidates.length) return 0;

  const series = candidates[0];
  const ticker = series.ticker;
  const tour = /wta|women/i.test(`${ticker} ${series.title || ""}`) ? "WTA" : "ATP";
  const row = seeded.get(ticker);
  const since = row && row.since ? row.since : "";

  const markets = [];
  let cursor = null;
  const pages = Math.min(SEED_PAGES, Math.max(1, kalshi.budgetLeft() - 1));
  for (let page = 0; page < pages; page += 1) {
    if (kalshi.budgetLeft() < 1) break;
    const answer = await kalshi.getJson("/markets", {
      series_ticker: ticker,
      status: "settled",
      limit: 1000,
      cursor,
    });
    markets.push(...(answer.markets || []));
    cursor = answer.cursor;
    if (!cursor) break;
  }
  if (!markets.length) {
    await run(
      env,
      "INSERT INTO seed_series(ticker, ts, since) VALUES (?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts",
      [ticker, now, since]
    );
    return 0;
  }

  const alreadyLearned = new Set(
    (await all(env, "SELECT event_ticker FROM settled_events WHERE event_ticker LIKE ?", [`${ticker}%`])).map(
      (entry) => entry.event_ticker
    )
  );
  const events = new Map();
  for (const market of markets) {
    const result = (market.result || "").toLowerCase();
    if (result !== "yes" && result !== "no") continue;
    const key = market.event_ticker || market.ticker;
    const close = market.close_time || "";
    if (alreadyLearned.has(key) || (since && close <= since)) continue;
    if (!events.has(key)) events.set(key, { close, rows: [] });
    const entry = events.get(key);
    if (close > entry.close) entry.close = close;
    entry.rows.push({ name: playerName(market), result });
  }

  const played = [...events.values()]
    .filter((entry) => entry.rows.length === 2 && entry.rows[0].result !== entry.rows[1].result)
    .sort((a, b) => String(a.close).localeCompare(String(b.close)));
  if (!played.length) {
    await run(
      env,
      "INSERT INTO seed_series(ticker, ts, since) VALUES (?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts, since = excluded.since",
      [ticker, now, since]
    );
    return 0;
  }

  const names = new Map();
  for (const event of played) {
    for (const entry of event.rows) {
      if (entry.name) names.set(playerKey(entry.name), entry.name);
    }
  }
  const ratings = new Map();
  const keys = [...names.keys()];
  // D1 allows about 100 bound values per statement, so keep the IN list short.
  for (let start = 0; start < keys.length; start += 50) {
    const chunk = keys.slice(start, start + 50);
    const found = await all(
      env,
      `SELECT player_key, rating, matches FROM elo WHERE tour = ? AND player_key IN (${chunk.map(() => "?").join(",")})`,
      [tour, ...chunk]
    );
    for (const entry of found) {
      ratings.set(entry.player_key, { rating: Number(entry.rating), matches: Number(entry.matches) });
    }
  }

  for (const event of played) {
    const [a, b] = event.rows;
    if (!a.name || !b.name) continue;
    const winner = a.result === "yes" ? a : b;
    const loser = a.result === "yes" ? b : a;
    const winnerKey = playerKey(winner.name);
    const loserKey = playerKey(loser.name);
    const winnerRow = ratings.get(winnerKey) || { rating: ELO_START, matches: 0 };
    const loserRow = ratings.get(loserKey) || { rating: ELO_START, matches: 0 };
    const expected = 1 / (1 + 10 ** ((loserRow.rating - winnerRow.rating) / 400));
    winnerRow.rating += ELO_K * (1 - expected);
    winnerRow.matches += 1;
    loserRow.rating -= ELO_K * (1 - expected);
    loserRow.matches += 1;
    ratings.set(winnerKey, winnerRow);
    ratings.set(loserKey, loserRow);
  }

  const writes = [...ratings.entries()].map(([key, value]) =>
    env.DB.prepare(
      `INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(player_key, tour) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at`
    ).bind(key, names.get(key) || key, tour, value.rating, value.matches, stamp)
  );
  for (let start = 0; start < writes.length; start += 50) {
    await env.DB.batch(writes.slice(start, start + 50));
  }

  const lastClose = played[played.length - 1].close || since;
  await run(
    env,
    "INSERT INTO seed_series(ticker, ts, since) VALUES (?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts, since = excluded.since",
    [ticker, now, lastClose]
  );
  await log(env, "info", `Elo seeded from ${played.length} settled ${ticker} matches: ${ratings.size} ${tour} players`, stamp);
  return ratings.size;
}

async function openBetValue(env, data) {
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

async function recordPredictions(env, data, stamp) {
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

async function fitBeta(env) {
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
  await setSetting(env, "beta", beta.toFixed(5));
  await setSetting(env, "beta_fit_n", String(samples.length));
  return beta;
}

async function trade(env, data, stamp) {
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
    await log(
      env,
      "bet",
      `BET ${title}: ${best.side.toUpperCase()} ${best.contracts}x ${best.row.player} @ ${Math.round(best.price_cents)}c | model ${(
        best.model_prob * 100
      ).toFixed(1)}% vs ${(best.price * 100).toFixed(1)}% (edge ${best.edge >= 0 ? "+" : ""}${(
        best.edge * 100
      ).toFixed(1)}%) | balance $${cash.toFixed(2)}`,
      stamp
    );
    usedEvents.add(eventTicker);
    count += 1;
    equity = round((await cashBalance(env)) + (await openBetValue(env, data)).value, 4);
    placed += 1;
  }
  return placed;
}

async function snapshot(env, data, stamp) {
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

// One trading step. Returns null when it ran too recently or is paused.
export async function runCycle(env, data, kalshi) {
  if (!env || !env.DB) return null;
  await ensureSchema(env);
  const stamp = nowIso();
  const now = Math.floor(Date.now() / 1000);
  const paused = (await getSetting(env, "paused", "0")) === "1";
  const last = Number(await getSetting(env, "last_cycle_ts", "0")) || 0;
  if (paused || now - last < CYCLE_SECONDS) return null;
  await setSetting(env, "last_cycle_ts", String(now));
  await setSetting(env, "last_cycle", stamp);
  await setSetting(env, "cycles", String((Number(await getSetting(env, "cycles", "0")) || 0) + 1));

  // The caller may already have priced the feed; do not price it twice.
  const model = data.counts && data.counts.beta !== undefined ? { beta: Number(data.counts.beta) || BETA_DEFAULT } : await attachModel(env, data);

  const settled = await settle(env, kalshi, data, stamp);
  let seededPlayers = 0;
  try {
    seededPlayers = await seedElo(env, kalshi, data, stamp);
    // New ratings change model probabilities, so price the table again now.
    if (seededPlayers) await setSetting(env, "predicted_at", "0");
  } catch (err) {
    data.errors.push(`elo seed: ${err.message}`);
  }

  const publishedAt = Number(await getSetting(env, "predicted_at", "0")) || 0;
  if (now - publishedAt >= PREDICT_SECONDS) {
    const written = await recordPredictions(env, data, stamp);
    await setSetting(env, "predicted_at", String(now));
    await log(env, "info", `Priced ${written} open tennis market(s)`, stamp);
  }

  const placed = await trade(env, data, stamp);

  const outcomes = await one(
    env,
    "SELECT COUNT(*) AS n FROM predictions WHERE outcome IS NOT NULL AND side_skill_diff IS NOT NULL"
  );
  const samples = outcomes ? Number(outcomes.n) : 0;
  const fittedAt = Number(await getSetting(env, "beta_fit_n", "0")) || 0;
  if (samples >= 40 && samples - fittedAt >= 25) {
    const beta = await fitBeta(env);
    if (beta) {
      await log(env, "info", `Model refit: beta=${beta.toFixed(3)} on ${samples} outcomes`, stamp);
      model.beta = beta;
    }
  }

  const lastSnapshot = Number(await getSetting(env, "snapshot_ts", "0")) || 0;
  if (now - lastSnapshot >= SNAPSHOT_SECONDS) {
    await snapshot(env, data, stamp);
    await setSetting(env, "snapshot_ts", String(now));
  }

  await setSetting(env, "open_markets", String(data.counts.match_markets || 0));
  await setSetting(env, "open_events", String(data.counts.match_events || 0));
  await setSetting(env, "series_checked", String(data.counts.series_total || 0));
  await setSetting(env, "rated_players", String(data.counts.rated_players || 0));
  await setSetting(env, "beta", String(model.beta));
  await setSetting(env, "last_error", data.errors.length ? data.errors.slice(0, 3).join(" · ") : "");
  if (data.errors.length) await setSetting(env, "last_error_ts", stamp);

  return { placed, settled };
}
