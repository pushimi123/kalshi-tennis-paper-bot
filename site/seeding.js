// Build Elo from settled Kalshi results. There is no long-running process, so
// the seed grows in small steps: a few series per step, each with a few pages of
// settled markets, in whatever call budget the price refresh left free.
// Each series keeps its page cursor, so every step walks older history instead
// of reading the newest page again.
import {
  CONTEXT_HISTORY_DAYS,
  ELO_K,
  ELO_START,
  SEED_MIN_BUDGET,
  SEED_PAGES,
  SEED_SERIES_PER_STEP,
  SEED_TTL,
} from "./config.js";
import { all, logStatement, many, run, settingStatement } from "./db.js";
import { playerKey, playerName } from "./pricing.js";

const SEED_RETRY = 120; // deepen a series that still has unrated open matches every 2 min

export async function seedElo(env, kalshi, data, stamp, prefetched = null) {
  if (!env.DB) return { players: 0, series: 0, done: 0, total: 0, pending: 0 };
  // runCycle already read the backfill flag and the seed cursors in its opening
  // round trip; when called on its own, read them here.
  let backfillRows;
  let seriesRows;
  if (prefetched) {
    ({ backfillRows, seriesRows } = prefetched);
  } else {
    [backfillRows, seriesRows] = await many(env, [
      ["SELECT value FROM settings WHERE key = 'recent_backfill'", []],
      ["SELECT ticker, ts, since, cursor FROM seed_series", []],
    ]);
  }
  // One-time backfill: the dated results that feed fatigue and form were added
  // after the first seed, so read the newest pages again once.
  if (!backfillRows.length || !backfillRows[0].value) {
    await env.DB.batch([
      env.DB.prepare("UPDATE seed_series SET ts = 0, cursor = NULL"),
      settingStatement(env, "recent_backfill", "1"),
    ]);
  }
  const seeded = new Map(seriesRows.map((row) => [row.ticker, row]));
  const written = new Set(seeded.keys());
  const now = Math.floor(Date.now() / 1000);

  const unrated = new Map();
  for (const row of data.matches || []) {
    if (!row.series || /doubles/i.test(row.series)) continue;
    if (row.model_prob === null || row.model_prob === undefined) {
      unrated.set(row.series, (unrated.get(row.series) || 0) + 1);
    }
  }

  // Series with unrated open matches first, then series never seeded, then stale.
  const candidates = (data.series || [])
    .filter((series) => {
      const text = `${series.ticker} ${series.title || ""}`.toLowerCase();
      if (text.includes("doubles")) return false; // pairs are not single players
      const row = seeded.get(series.ticker);
      const ago = row ? now - Number(row.ts) : Infinity;
      // An empty cursor means the whole settled history of this series is read.
      const exhausted = Boolean(row && row.cursor === "");
      if (unrated.get(series.ticker)) return !exhausted && ago > SEED_RETRY;
      return !row || ago > SEED_TTL;
    })
    .map((series) => ({ series, weight: (unrated.get(series.ticker) || 0) * 10 }))
    .sort((a, b) => b.weight - a.weight)
    .map((entry) => entry.series);

  let players = 0;
  let done = 0;
  for (const series of candidates.slice(0, SEED_SERIES_PER_STEP)) {
    if (kalshi.budgetLeft() < SEED_MIN_BUDGET) break;
    const added = await seedSeries(env, kalshi, series, seeded.get(series.ticker), unrated, stamp, now);
    if (added >= 0) done += 1;
    written.add(series.ticker);
    players += added;
  }

  const singles = (data.series || []).filter((series) => !/doubles/i.test(`${series.ticker} ${series.title || ""}`));
  return {
    players,
    pending: candidates.length,
    budget: kalshi.budgetLeft(),
    series: done,
    done: written.size,
    total: singles.length,
  };
}

// Dated results feed the fatigue and form signals. Only recent days matter, and
// they are stored for every result read, not only the new ones.
function recentWrites(env, played, tour) {
  const cutoff = new Date(Date.now() - CONTEXT_HISTORY_DAYS * 86400000).toISOString().slice(0, 10);
  const rows = [];
  for (const event of played) {
    const day = String(event.close || "").slice(0, 10);
    if (!day || day < cutoff) continue;
    const [a, b] = event.rows;
    const winner = a.result === "yes" ? a : b;
    const loser = a.result === "yes" ? b : a;
    for (const [entry, result] of [[winner, "W"], [loser, "L"]]) {
      if (!entry.name) continue;
      rows.push([playerKey(entry.name), tour, day, result]);
    }
  }
  if (env.DB.kind !== "postgres") {
    return rows.map((args) =>
      env.DB.prepare("INSERT OR IGNORE INTO player_recent(player_key, tour, day, result) VALUES (?, ?, ?, ?)").bind(...args)
    );
  }
  // Postgres: multi-row inserts keep a page of results to a few statements.
  const statements = [];
  for (let start = 0; start < rows.length; start += 500) {
    const part = rows.slice(start, start + 500);
    const values = part.map(() => "(?, ?, ?, ?)").join(", ");
    statements.push(
      env.DB.prepare(
        `INSERT INTO player_recent(player_key, tour, day, result) VALUES ${values} ON CONFLICT DO NOTHING`
      ).bind(...part.flat())
    );
  }
  return statements;
}

// Elo upserts for the players of this page. Postgres takes 500 rows per
// statement, so a whole series page stays inside one transaction.
function eloWrites(env, ratings, names, tour, stamp) {
  const entries = [...ratings.entries()];
  if (env.DB.kind !== "postgres") {
    return entries.map(([key, value]) =>
      env.DB.prepare(
        `INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(player_key, tour) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at`
      ).bind(key, names.get(key) || key, tour, value.rating, value.matches, stamp)
    );
  }
  const statements = [];
  for (let start = 0; start < entries.length; start += 500) {
    const part = entries.slice(start, start + 500);
    const values = part.map(() => "(?, ?, ?, ?, ?, ?)").join(", ");
    const args = [];
    for (const [key, value] of part) args.push(key, names.get(key) || key, tour, value.rating, value.matches, stamp);
    statements.push(
      env.DB.prepare(
        `INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES ${values}
         ON CONFLICT(player_key, tour) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at`
      ).bind(...args)
    );
  }
  return statements;
}

// Returns the number of players written, or -1 when the series had no new matches.
async function seedSeries(env, kalshi, series, known, unrated, stamp, now) {
  const ticker = series.ticker;
  const tour = /wta|women/i.test(`${ticker} ${series.title || ""}`) ? "WTA" : "ATP";
  const since = known && known.since ? known.since : "";

  const markets = [];
  let next = known && known.cursor ? known.cursor : null;
  let end = next === null && Boolean(known); // history was already read to the end
  const pages = Math.min(SEED_PAGES, Math.max(1, kalshi.budgetLeft() - 2));
  for (let page = 0; page < pages; page += 1) {
    if (kalshi.budgetLeft() < 2) break;
    const answer = await kalshi.getJson("/markets", {
      series_ticker: ticker,
      status: "settled",
      limit: 1000,
      cursor: next,
    });
    markets.push(...(answer.markets || []));
    next = answer.cursor || null;
    if (!next) {
      end = true;
      break;
    }
  }
  const mark = end ? "" : next;
  if (!markets.length) {
    await run(
      env,
      "INSERT INTO seed_series(ticker, ts, since, cursor) VALUES (?, ?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts, cursor = excluded.cursor",
      [ticker, now, since, mark]
    );
    return 0;
  }

  const events = new Map();
  for (const market of markets) {
    const result = (market.result || "").toLowerCase();
    if (result !== "yes" && result !== "no") continue;
    const key = market.event_ticker || market.ticker;
    const close = market.close_time || "";
    if (!events.has(key)) events.set(key, { key, close, rows: [] });
    const entry = events.get(key);
    if (close > entry.close) entry.close = close;
    entry.rows.push({ name: playerName(market), result });
  }

  const played = [...events.values()]
    .filter((entry) => entry.rows.length === 2 && entry.rows[0].result !== entry.rows[1].result)
    .sort((a, b) => String(a.close).localeCompare(String(b.close)));

  // Elo counts each result once; the dated-result table can take any result it
  // has not stored yet, so a re-read of the newest pages fills fatigue.
  const playedKeys = [
    ...new Set(played.flatMap((entry) => entry.rows.map((row) => row.name).filter(Boolean).map(playerKey))),
  ];
  const ratings = new Map();
  let alreadyLearned = new Set();
  if (env.DB.kind === "postgres") {
    // Both reads in one round trip: learned events and current ratings.
    const [learnedRows, eloRows] = await many(env, [
      ["SELECT event_ticker FROM settled_events WHERE event_ticker LIKE ?", [`${ticker}%`]],
      ["SELECT player_key, rating, matches FROM elo WHERE tour = ? AND player_key = ANY(?::text[])", [tour, playedKeys]],
    ]);
    alreadyLearned = new Set(learnedRows.map((entry) => entry.event_ticker));
    for (const entry of eloRows) {
      ratings.set(entry.player_key, { rating: Number(entry.rating), matches: Number(entry.matches) });
    }
  } else {
    alreadyLearned = new Set(
      (await all(env, "SELECT event_ticker FROM settled_events WHERE event_ticker LIKE ?", [`${ticker}%`])).map(
        (entry) => entry.event_ticker
      )
    );
    for (let start = 0; start < playedKeys.length; start += 50) {
      const part = playedKeys.slice(start, start + 50);
      const found = await all(
        env,
        `SELECT player_key, rating, matches FROM elo WHERE tour = ? AND player_key IN (${part.map(() => "?").join(",")})`,
        [tour, ...part]
      );
      for (const entry of found) {
        ratings.set(entry.player_key, { rating: Number(entry.rating), matches: Number(entry.matches) });
      }
    }
  }
  const fresh = played.filter((entry) => !alreadyLearned.has(entry.key) && !(since && entry.close <= since));
  if (!fresh.length) {
    const recent = recentWrites(env, played, tour);
    const writes = [
      ...recent,
      env.DB.prepare(
        "INSERT INTO seed_series(ticker, ts, since, cursor) VALUES (?, ?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts, cursor = excluded.cursor"
      ).bind(ticker, now, since, mark),
    ];
    if (recent.length) {
      writes.push(logStatement(env, "info", `Dated results: ${played.length} recent ${ticker} matches stored`, stamp));
    }
    await env.DB.batch(writes);
    return -1;
  }

  const names = new Map();
  for (const event of fresh) {
    for (const entry of event.rows) {
      if (entry.name) names.set(playerKey(entry.name), entry.name);
    }
  }

  for (const event of fresh) {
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

  const updated = new Map();
  for (const key of names.keys()) {
    if (ratings.has(key)) updated.set(key, ratings.get(key));
  }
  const writes = [
    ...eloWrites(env, updated, names, tour, stamp),
    ...recentWrites(env, played, tour),
    env.DB.prepare(
      "INSERT INTO seed_series(ticker, ts, since, cursor) VALUES (?, ?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts, since = excluded.since, cursor = excluded.cursor"
    ).bind(ticker, now, since, mark),
    logStatement(
      env,
      "info",
      `Elo seeded from ${fresh.length} settled ${ticker} matches: ${names.size} ${tour} players, ${
        played.length
      } dated results stored (${unrated.get(ticker) || 0} open markets waiting)`,
      stamp
    ),
  ];
  // Postgres sends the whole page as one transaction; D1 takes small batches.
  const chunk = env.DB.kind === "postgres" ? writes.length : 50;
  for (let start = 0; start < writes.length; start += chunk) {
    await env.DB.batch(writes.slice(start, start + chunk));
  }
  return names.size;
}
