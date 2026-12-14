// Live Kalshi tennis board + paper-bet dashboard, running on a Worker with D1.
//
// The browser cannot call Kalshi directly (Kalshi answers 403 when a browser
// Origin header is present), so this Worker makes every read-only call.
//
// Two Kalshi/Cloudflare limits shape the design:
//   * one Worker call may make only about 20 outbound requests, and
//   * Kalshi rate-limits bursts with HTTP 429.
// So each series snapshot is stored in D1, only the stalest few series are
// refreshed per call, and the newest snapshot is always served.
import { ensureSchema, nowIso } from "./db.js";
import { runCycle } from "./engine.js";
import { attachModel, playerName, quote } from "./pricing.js";
import { buildState, exportCsv, health, setPaused } from "./state.js";

const BASE = "https://external-api.kalshi.com/trade-api/v2";

const TENNIS_WORDS = ["tennis", "atp", "wta", "itf", "challenger", "davis cup", "united cup", "laver cup", "six kings"];
const PROP_WORDS = [
  "set winner", "game winner", "total", "spread", "aces", "exact", "tiebreak", "retirement",
  "rank", "#1", "advance", "compete", "qualify", "nationality", "matchup", "tournament winner",
  "grand slam", "round of elimination", "to return", "return by", "win tournament", "winner without",
  "any set", "stage",
];
const CORE_SERIES = ["KXATPMATCH", "KXWTAMATCH"];

const SERIES_TTL = 120; // seconds a series snapshot stays fresh
const FUTURES_TTL = 120;
const SERIES_LIST_TTL = 6 * 3600;
const MAX_REFRESH_PER_CALL = 12;
const MAX_CALLS = 19; // Kalshi fails a Worker call at 21 outbound requests
const PACE_MS = 300;
const FEED_CACHE_MS = 20 * 1000;

let callsMade = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(path, params) {
  if (callsMade >= MAX_CALLS) throw new Error(`Too many subrequests: ${path} skipped`);
  const url = new URL(BASE + path);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (callsMade > 0) await sleep(PACE_MS);
    callsMade += 1;
    const res = await fetch(url.toString(), {
      headers: { Accept: "application/json", "User-Agent": "kalshi-tennis-board/1.1" },
    });
    if (res.status === 429 && attempt === 0) {
      await res.body?.cancel();
      await sleep(900);
      continue;
    }
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      throw new Error(`${path} -> HTTP ${res.status}: ${body}`);
    }
    return res.json();
  }
  throw new Error(`${path} -> HTTP 429 after retries`);
}

async function storeReady(env) {
  if (!env || !env.DB) return;
  await ensureSchema(env);
}

// Load every snapshot once per call: 25 small rows is cheaper than one query per series.
async function loadStore(env) {
  const snapshots = new Map();
  if (!env || !env.DB) return snapshots;
  await storeReady(env);
  const { results } = await env.DB.prepare("SELECT key, ts, body FROM series_cache")
    .all()
    .catch(() => ({ results: [] }));
  for (const row of results || []) {
    try {
      snapshots.set(row.key, { ts: Number(row.ts), value: JSON.parse(row.body) });
    } catch {
      // A corrupt row is simply refetched.
    }
  }
  return snapshots;
}

async function save(env, snapshots, key, value) {
  const ts = nowSeconds();
  snapshots.set(key, { ts, value });
  if (!env || !env.DB) return;
  try {
    await env.DB.prepare(
      "INSERT INTO series_cache(key, ts, body) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET ts = excluded.ts, body = excluded.body"
    )
      .bind(key, ts, JSON.stringify(value))
      .run();
  } catch {
    // A failed write only means the next call fetches this series again.
  }
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function isMatchSeries(series) {
  const ticker = (series.ticker || "").toLowerCase();
  const title = (series.title || "").toLowerCase();
  const text = `${ticker} ${title}`;
  if (text.includes("table tennis") || title.includes("matchup")) return false;
  if (!title.includes("match")) return false;
  if (!TENNIS_WORDS.some((word) => text.includes(word))) return false;
  return !PROP_WORDS.some((word) => title.includes(word));
}

function tourFor(series) {
  const text = `${series.ticker || ""} ${series.title || ""}`.toLowerCase();
  return text.includes("women") || text.includes("wta") ? "WTA" : "ATP";
}

function groupEvents(markets) {
  const byEvent = new Map();
  for (const market of markets) {
    const key = market.event_ticker || market.ticker;
    if (!byEvent.has(key)) byEvent.set(key, []);
    byEvent.get(key).push(market);
  }
  const events = [];
  const seen = new Map();
  for (const [, group] of byEvent) {
    const names = [...new Set(group.map(playerName).filter(Boolean))].sort();
    if (names.length < 2) continue;
    const key = `${names.join("|")}|${group[0].close_time || ""}`;
    const rows = group.map((market) => {
      const priced = quote(market);
      return {
        ...priced,
        tour: market._tour,
        series: market._series,
        series_age: market._age,
        event_title: names.slice(0, 2).join(" vs "),
      };
    });
    const entry = {
      title: names.slice(0, 2).join(" vs "),
      tour: group[0]._tour,
      series: group[0]._series,
      close_time: group[0].close_time || null,
      rows,
      volume: rows.reduce((sum, row) => sum + row.volume, 0),
    };
    if (seen.has(key)) {
      const kept = seen.get(key);
      if (entry.volume > kept.volume) {
        events.splice(events.indexOf(kept), 1);
        seen.set(key, entry);
        events.push(entry);
      }
      continue;
    }
    seen.set(key, entry);
    events.push(entry);
  }
  events.sort((a, b) => String(a.close_time || "").localeCompare(String(b.close_time || "")));
  return events;
}

async function getSeriesList(env, snapshots, errors) {
  const stamp = nowSeconds();
  const hit = snapshots.get("series-list");
  if (hit && stamp - hit.ts < SERIES_LIST_TTL) return hit.value;
  try {
    const list = (await getJson("/series", { category: "Sports", limit: 1000 })).series || [];
    const series = list.filter(isMatchSeries);
    for (const ticker of CORE_SERIES) {
      if (!series.some((item) => item.ticker === ticker)) series.push({ ticker, title: ticker });
    }
    await save(env, snapshots, "series-list", series);
    return series;
  } catch (err) {
    errors.push(`series list: ${err.message}`);
    return hit ? hit.value : CORE_SERIES.map((ticker) => ({ ticker, title: ticker }));
  }
}

async function getFutures(env, snapshots, errors) {
  const stamp = nowSeconds();
  const hit = snapshots.get("futures");
  if (hit && stamp - hit.ts < FUTURES_TTL) return { rows: hit.value, age: stamp - hit.ts };

  const rows = [];
  for (const [seriesTicker, tour] of [["KXATP", "ATP"], ["KXWTA", "WTA"]]) {
    try {
      const eventsPage = await getJson("/events", { series_ticker: seriesTicker, status: "open", limit: 200 });
      const titles = new Map(
        (eventsPage.events || []).map((event) => [event.event_ticker, event.title || event.event_ticker])
      );
      const page = await getJson("/markets", { series_ticker: seriesTicker, status: "open", limit: 200 });
      for (const market of page.markets || []) {
        rows.push({
          ...quote(market),
          tour,
          event_title: titles.get(market.event_ticker) || market.event_ticker,
        });
      }
    } catch (err) {
      errors.push(`${seriesTicker}: ${err.message}`);
    }
  }
  if (rows.length) {
    rows.sort((a, b) => (b.mid || 0) - (a.mid || 0));
    await save(env, snapshots, "futures", rows);
    return { rows, age: 0 };
  }
  return { rows: hit ? hit.value : [], age: hit ? stamp - hit.ts : null };
}

async function buildFeed(env) {
  const stamp = nowSeconds();
  const errors = [];
  const data = {
    fetched_at: nowIso(),
    source: "Kalshi Trade API v2",
    errors,
    counts: {},
    matches: [],
    futures: [],
  };
  const snapshots = await loadStore(env);

  // Futures first: only four calls, and they must not be starved by the match scan.
  const futures = await getFutures(env, snapshots, errors);
  data.futures = futures.rows;
  data.counts.futures_markets = futures.rows.length;
  data.counts.futures_age_seconds = futures.age;
  data.counts.KXATP = futures.rows.filter((row) => row.tour === "ATP").length;
  data.counts.KXWTA = futures.rows.filter((row) => row.tour === "WTA").length;

  const series = await getSeriesList(env, snapshots, errors);
  data.counts.series_total = series.length;
  data.counts.match_series = series.length;
  data.series = series.map((item) => ({ ticker: item.ticker, title: item.title || item.ticker }));

  const stale = series
    .map((item) => {
      const hit = snapshots.get(`series/${item.ticker}`);
      return { item, hit, age: hit ? stamp - hit.ts : null };
    })
    .filter((entry) => entry.age === null || entry.age >= SERIES_TTL)
    .sort((a, b) => (b.age ?? 1e9) - (a.age ?? 1e9))
    .slice(0, MAX_REFRESH_PER_CALL);

  let refreshed = 0;
  for (const entry of stale) {
    if (callsMade >= MAX_CALLS - 6) break; // keep room for settlement and history seed
    const ticker = entry.item.ticker;
    try {
      const page = await getJson("/markets", { series_ticker: ticker, status: "open", limit: 200 });
      const markets = (page.markets || []).filter((market) => market.status === "active");
      await save(env, snapshots, `series/${ticker}`, markets);
      refreshed += 1;
    } catch (err) {
      errors.push(`${ticker}: ${err.message}`);
      if (err.message.includes("Too many subrequests")) break;
    }
  }

  const markets = [];
  let fresh = 0;
  const missing = [];
  for (const item of series) {
    const hit = snapshots.get(`series/${item.ticker}`);
    if (!hit) {
      missing.push(item.ticker);
      continue;
    }
    const age = Math.max(0, stamp - hit.ts);
    if (age < SERIES_TTL) fresh += 1;
    for (const market of hit.value) {
      markets.push({ ...market, _tour: tourFor(item), _series: item.ticker, _age: age });
    }
  }

  const events = groupEvents(markets);
  data.matches = events.flatMap((event) => event.rows);
  data.counts.match_markets = markets.length;
  data.counts.match_events = events.length;
  data.counts.series_fresh = fresh;
  data.counts.series_refreshed = refreshed;
  data.counts.refresh_pending = Math.max(0, stale.length - refreshed);
  data.counts.series_pending = missing.length;
  data.counts.oldest_series_seconds = series.reduce((max, item) => {
    const hit = snapshots.get(`series/${item.ticker}`);
    return Math.max(max, hit ? Math.max(0, stamp - hit.ts) : 0);
  }, 0);
  return data;
}

// One feed for both routes. A dashboard load calls /api/state and /api/live together.
let feedCache = { ts: 0, data: null };

async function getFeed(env) {
  const ttl = Number(env.FEED_CACHE_MS ?? FEED_CACHE_MS);
  if (feedCache.data && Date.now() - feedCache.ts < ttl) return feedCache.data;
  callsMade = 0;
  const data = await buildFeed(env);
  await attachModel(env, data);
  try {
    await runCycle(env, data, { getJson, budgetLeft: () => MAX_CALLS - callsMade });
  } catch (err) {
    data.errors.push(`engine: ${err.message}`);
  }
  feedCache = { ts: Date.now(), data };
  return data;
}

const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/api/live") {
        return json(await getFeed(env));
      }
      if (url.pathname === "/api/state") {
        return json(await buildState(env, await getFeed(env)));
      }
      if (url.pathname === "/api/health") {
        return json(await health(env));
      }
      if (url.pathname === "/api/pause") {
        if (request.method !== "POST") return json({ error: "POST only" }, 405);
        const paused = url.searchParams.get("paused") !== "0";
        await setPaused(env, paused);
        return json({ paused });
      }
      if (url.pathname === "/api/export/bets.csv" || url.pathname === "/api/export/predictions.csv") {
        const table = url.pathname.includes("bets") ? "bets" : "predictions";
        return new Response(await exportCsv(env, table), {
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename=${table}.csv`,
            "cache-control": "no-store",
          },
        });
      }
      return env.ASSETS.fetch(request);
    } catch (err) {
      return json({ error: `${err.name}: ${err.message}` }, 502);
    }
  },
};
