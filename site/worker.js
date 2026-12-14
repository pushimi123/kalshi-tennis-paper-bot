// Live Kalshi tennis board.
// The browser cannot call Kalshi directly (Kalshi answers 403 when a browser Origin
// header is present), so this Worker makes the read-only calls and returns JSON.
//
// Two Kalshi/Cloudflare limits shape the design:
//   * a Worker call may make only a handful of outbound requests, and
//   * Kalshi rate-limits bursts with HTTP 429.
// So the Worker stores one snapshot per tennis series in D1, refreshes only the
// stalest few series per call, and always serves the newest snapshot it has.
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
const PACE_MS = 300;

const SCHEMA = "CREATE TABLE IF NOT EXISTS series_cache (key TEXT PRIMARY KEY, ts INTEGER NOT NULL, body TEXT NOT NULL)";
const memory = new Map();
let schemaReady = false;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let callsMade = 0;

async function getJson(path, params) {
  const url = new URL(BASE + path);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (callsMade > 0) await sleep(PACE_MS);
    callsMade += 1;
    const res = await fetch(url.toString(), {
      headers: { Accept: "application/json", "User-Agent": "kalshi-tennis-board/1.0" },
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
  if (!env || !env.DB || schemaReady) return;
  await env.DB.prepare(SCHEMA).run();
  schemaReady = true;
}

// Load every snapshot once per call: 25 small rows is cheaper than one query per series.
async function loadStore(env) {
  const snapshots = new Map(memory);
  if (!env || !env.DB) return snapshots;
  await storeReady(env);
  const { results } = await env.DB.prepare("SELECT key, ts, body FROM series_cache").all();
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
  const entry = { ts, value };
  snapshots.set(key, entry);
  memory.set(key, entry);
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

function cents(market, field) {
  const raw = market[`${field}_dollars`];
  if (raw === undefined || raw === null || raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.round(value * 10000) / 100 : null;
}

function volume(market) {
  for (const field of ["volume_fp", "volume_24h_fp", "open_interest_fp"]) {
    const value = Number(market[field]);
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

function playerName(market) {
  for (const field of ["yes_sub_title", "no_sub_title", "title"]) {
    let value = (market[field] || "").trim();
    if (!value) continue;
    for (const suffix of [" wins", " win"]) {
      if (value.toLowerCase().endsWith(suffix)) value = value.slice(0, -suffix.length).trim();
    }
    if (["yes", "no", ""].includes(value.toLowerCase())) continue;
    return value;
  }
  return null;
}

function quote(market) {
  const bid = cents(market, "yes_bid");
  const ask = cents(market, "yes_ask");
  const last = cents(market, "last_price");
  let mid = null;
  if (bid !== null && ask !== null && ask > 0) mid = Math.round(((bid + ask) / 2) * 100) / 100;
  else if (last !== null && last > 0) mid = last;
  else if (ask !== null) mid = ask;
  else mid = bid;
  return {
    ticker: market.ticker,
    player: playerName(market),
    status: market.status,
    bid,
    ask,
    last,
    mid,
    volume: Math.round(volume(market)),
    open_interest: Math.round(Number(market.open_interest_fp) || 0),
    close_time: market.close_time || null,
  };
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
    const rows = group.map((market) => ({
      ...quote(market),
      tour: market._tour,
      series: market._series,
      series_age: market._age,
    }));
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
      const titles = new Map((eventsPage.events || []).map((event) => [event.event_ticker, event.title || event.event_ticker]));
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
  const data = { fetched_at: new Date().toISOString(), source: "Kalshi Trade API v2", errors, counts: {}, matches: [], futures: [] };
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
    const ticker = entry.item.ticker;
    try {
      const page = await getJson("/markets", { series_ticker: ticker, status: "open", limit: 200 });
      const markets = (page.markets || []).filter((market) => market.status === "active");
      await save(env, snapshots, `series/${ticker}`, markets);
      entry.hit = snapshots.get(`series/${ticker}`);
      entry.age = 0;
      refreshed += 1;
    } catch (err) {
      errors.push(`${ticker}: ${err.message}`);
      // Once the outbound request budget is gone, every later call fails the same way.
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
  data.counts.series_pending = missing.length;
  data.counts.oldest_series_seconds = series.reduce((max, item) => {
    const hit = snapshots.get(`series/${item.ticker}`);
    return Math.max(max, hit ? Math.max(0, stamp - hit.ts) : 0);
  }, 0);
  return data;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/live") {
      try {
        const data = await buildFeed(env);
        return Response.json(data, { headers: { "cache-control": "no-store" } });
      } catch (err) {
        return Response.json({ error: `${err.name}: ${err.message}` }, { status: 502, headers: { "cache-control": "no-store" } });
      }
    }
    return env.ASSETS.fetch(request);
  },
};
