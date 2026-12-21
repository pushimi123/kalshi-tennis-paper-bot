// Routes for the live board and the paper-bet dashboard.
//
// The browser cannot call Kalshi directly (Kalshi answers 403 when a browser
// Origin header is present), so this Worker makes every read-only call and
// serves the result from the database: Neon Postgres when the site has a
// DATABASE_URL secret, otherwise the D1 binding.
import { kalshiCalls, kalshiTrace, outboundLeft, resetCalls } from "./kalshi.js";
import { pgSendCount, pgSendTrace, resetPgSends, withDatabase } from "./db.js";
import { enrichStep } from "./external.js";
import { buildLive } from "./live.js";
import { buildState, exportCsv, health, setPaused } from "./state.js";
import { all } from "./db.js";
import { analyzeLiveMatch } from "./analyst.js";
import { buildPayload } from "./ai_analyst.js";
import { liveBetReady } from "./livefeed.js";
import { CHAT_PICK_TTL_MIN, PAPER_SWING_RULE, PAPER_SWING_SERIES, ROLLOVER_RULE } from "./config.js";

const FEED_CACHE_MS = 45 * 1000;

// One feed for both routes: a dashboard load calls /api/state and /api/live together.
let feedCache = { ts: 0, result: null };
let feedInFlight = null;

async function getFeed(env, options = {}) {
  const ttl = Number(env.FEED_CACHE_MS ?? FEED_CACHE_MS);
  const useCache = options.cache !== false;
  if (useCache && feedCache.result && Date.now() - feedCache.ts < ttl) return feedCache.result;
  if (useCache && feedInFlight) return feedInFlight;
  const pending = buildLive(env, options);
  if (useCache) feedInFlight = pending;
  try {
    const result = await pending;
    if (useCache) feedCache = { ts: Date.now(), result };
    return result;
  } finally {
    if (useCache && feedInFlight === pending) feedInFlight = null;
  }
}

// Small live feed for the dashboard and board. The full feed also carries the
// two-player matchup object and extra fields; keep those on /api/live?full=1.
const LIVE_MATCH_FIELDS = [
  "ticker", "event_ticker", "event_title", "tour", "series", "player", "country",
  "status", "bid", "ask", "mid", "last", "volume", "open_interest", "live",
  "live_score", "live_source", "live_stats", "match_status", "start_time", "close_time",
  "bid_depth", "ask_depth", "swing_5m", "swing_10m", "surface",
];
const LIVE_FUTURES_FIELDS = [
  "ticker", "event_ticker", "event_title", "tour", "player", "bid", "ask",
  "mid", "last", "volume", "open_interest", "close_time", "event_total",
];
const pick = (row, fields) => {
  const out = {};
  for (const field of fields) {
    if (row[field] !== undefined && row[field] !== null) out[field] = row[field];
  }
  return out;
};
export function slimLive(data) {
  const matches = (data.matches || []).map((row) => {
    const out = pick(row, LIVE_MATCH_FIELDS);
    // Keep the key even when unrated: clients filter on model_prob === null.
    out.model_prob = row.model_prob === undefined ? null : row.model_prob;
    if (!out.surface) {
      const surface = row.surface || (row.matchup && row.matchup.surface) || null;
      if (surface) out.surface = surface;
    }
    return out;
  });
  // The dashboard shows the top 5 markets per tournament. Send only those and
  // keep the full event total for the group header.
  const groups = new Map();
  for (const row of data.futures || []) {
    const key = row.event_title || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const futures = [];
  for (const list of groups.values()) {
    const total = list[0].event_total || list.length;
    for (const row of list.slice(0, 5)) futures.push({ ...pick(row, LIVE_FUTURES_FIELDS), event_total: total });
  }
  return {
    fetched_at: data.fetched_at,
    source: data.source,
    errors: (data.errors || []).slice(0, 3),
    counts: data.counts || {},
    matches,
    futures,
  };
}

const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

async function route(url, request, ctx, env) {
  if (url.pathname === "/api/live") {
    // Same reserve as /api/state, so an in-flight feed is safe to share.
    const { data } = await getFeed(ctx, { reserveAfter: 1 });
    return json(url.searchParams.get("full") === "1" ? data : slimLive(data));
  }
  // External pinger: one engine step, so the bot trades with no visitor.
  // Skip the 45 s feed cache: the ticker may arrive just after a dashboard
  // read, and its minute check must always run.
  if (url.pathname === "/api/tick") {
    const { data, health: report } = await getFeed(ctx, { cache: false });
    return json({
      ...report,
      match_markets: data.counts.match_markets || 0,
      priced_markets: data.counts.priced_markets || report.priced_markets || 0,
      unrated_markets: data.counts.unrated_markets ?? report.unrated_markets ?? 0,
      cycle: data.counts.cycle || null,
      errors: (data.errors || []).slice(0, 3),
    });
  }
  // Extra data only: run the news read and one archive file when due. The
  // feed comes from the cache when it is warm, futures are skipped and the
  // shared outbound reserve keeps room for the extra-data reads and writes.
  if (url.pathname === "/api/enrich") {
    // reserveAfter covers the extra-data settings read, news fetch and write,
    // one archive fetch and its chunked writes, and the final summary write.
    const result = await getFeed(ctx, {
      cycle: false,
      cache: false,
      model: false,
      futures: false,
      refreshLimit: 3,
      reserveAfter: 9,
    });
    const summary = await enrichStep(ctx, result.data, { budgetLeft: outboundLeft });
    return json({ ...result.health, enrich: summary });
  }
  if (url.pathname === "/api/state") {
    // reserveAfter keeps room for the dashboard read that follows the feed.
    const { data } = await getFeed(ctx, { reserveAfter: 1 });
    return json(await buildState(ctx, data));
  }
  // Chat analyst queue: live matches that still need a pick, with the same
  // data the AI analyst gets. The owner's coding chat reads this list and posts
  // picks into the chat_picks table.
  if (url.pathname === "/api/analyst/queue") {
    const { data } = await getFeed(ctx, { reserveAfter: 3 });
    const nowMs = Date.now();
    const [openRows, watcherRows, pickRows] = await Promise.all([
      all(ctx, "SELECT event_ticker FROM bets WHERE status = 'open'"),
      all(ctx, "SELECT * FROM paper_addons WHERE status = 'watching'"),
      all(ctx, "SELECT event_ticker, player, strategy, exit_policy, confidence, reason, created_at FROM chat_picks"),
    ]);
    const openEvents = new Set(openRows.map((row) => row.event_ticker));
    const watcherByEvent = new Map(watcherRows.map((row) => [`${row.rule}|${row.event_ticker}`, row]));
    const pickByEvent = new Map(pickRows.map((row) => [row.event_ticker, row]));
    const groups = new Map();
    for (const row of data.matches || []) {
      if (!row.live || !row.event_ticker) continue;
      if (!groups.has(row.event_ticker)) groups.set(row.event_ticker, []);
      groups.get(row.event_ticker).push(row);
    }
    const pending = [];
    for (const [eventTicker, rows] of groups) {
      const series = String(rows[0].series || "").toUpperCase();
      if (!PAPER_SWING_SERIES.includes(series)) continue;
      if (openEvents.has(eventTicker)) continue;
      const favRef =
        watcherByEvent.get(`${PAPER_SWING_RULE}|${eventTicker}`) ||
        watcherByEvent.get(`${ROLLOVER_RULE}|${eventTicker}`) ||
        null;
      const quant = analyzeLiveMatch(rows, { liveBetReady, nowMs, favRef });
      if (!quant) continue;
      const payload = buildPayload(rows, quant, { favRef });
      pending.push({
        event_ticker: eventTicker,
        payload,
        quant: quant.analysis,
        chat_pick: pickByEvent.get(eventTicker) || null,
      });
    }
    return json({
      generated_at: new Date(nowMs).toISOString(),
      chat_pick_ttl_min: CHAT_PICK_TTL_MIN,
      pending,
    });
  }
  if (url.pathname === "/api/health") return json(await health(ctx));
  if (url.pathname === "/api/pause") {
    if (request.method !== "POST") return json({ error: "POST only" }, 405);
    const paused = url.searchParams.get("paused") !== "0";
    await setPaused(ctx, paused);
    return json({ paused });
  }
  if (
    url.pathname === "/api/export/bets.csv" ||
    url.pathname === "/api/export/predictions.csv" ||
    url.pathname === "/api/export/paper_addons.csv" ||
    url.pathname === "/api/export/paper_live_snapshots.csv"
  ) {
    const table = url.pathname.includes("paper_live_snapshots")
      ? "paper_live_snapshots"
      : url.pathname.includes("paper_addons")
        ? "paper_addons"
        : url.pathname.includes("bets")
          ? "bets"
          : "predictions";
    return new Response(await exportCsv(ctx, table), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename=${table}.csv`,
        "cache-control": "no-store",
      },
    });
  }
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request, env) {
    // Every request gets a fresh outbound budget. Counters are module-level,
    // so a route without buildLive (health, exports) must reset them too.
    resetCalls();
    resetPgSends();
    const url = new URL(request.url);
    const ctx = withDatabase(env);
    try {
      const response = await route(url, request, ctx, env);
      // Diagnostics: outbound requests used by this invocation.
      try {
        response.headers.set("x-db-sends", String(pgSendCount()));
        response.headers.set("x-kalshi-calls", String(kalshiCalls()));
      } catch {
        // Some asset responses have fixed headers.
      }
      return response;
    } catch (err) {
      return json(
        {
          error: `${err.name}: ${err.message}`,
          db_sends: pgSendCount(),
          kalshi_calls: kalshiCalls(),
          db_trace: pgSendTrace().slice(-10),
          kalshi_trace: kalshiTrace().slice(-10),
        },
        502
      );
    }
  },
};
