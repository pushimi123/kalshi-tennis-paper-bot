// Build Elo from settled Kalshi results, one series per step. There is no
// long-running process, so the seed grows in small steps inside the same call
// budget as the price refresh. Real results only.
import { ELO_K, ELO_START, SEED_PAGES, SEED_TTL } from "./config.js";
import { all, log, run } from "./db.js";
import { playerKey, playerName } from "./pricing.js";

export async function seedElo(env, kalshi, data, stamp) {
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
