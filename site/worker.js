// Routes for the live board and the paper-bet dashboard.
//
// The browser cannot call Kalshi directly (Kalshi answers 403 when a browser
// Origin header is present), so this Worker makes every read-only call and
// serves the result from the database: Neon Postgres when the site has a
// DATABASE_URL secret, otherwise the D1 binding.
import { kalshiCalls, kalshiTrace, outboundLeft } from "./kalshi.js";
import { pgSendCount, pgSendTrace, resetPgSends, withDatabase } from "./db.js";
import { enrichStep } from "./external.js";
import { buildLive } from "./live.js";
import { buildState, exportCsv, health, setPaused } from "./state.js";

const FEED_CACHE_MS = 20 * 1000;

// One feed for both routes: a dashboard load calls /api/state and /api/live together.
let feedCache = { ts: 0, result: null };

async function getFeed(env, options = {}) {
  const ttl = Number(env.FEED_CACHE_MS ?? FEED_CACHE_MS);
  const useCache = options.cache !== false;
  if (useCache && feedCache.result && Date.now() - feedCache.ts < ttl) return feedCache.result;
  const result = await buildLive(env, options);
  if (useCache) feedCache = { ts: Date.now(), result };
  return result;
}

const json = (body, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

async function route(url, request, ctx, env) {
  if (url.pathname === "/api/live") {
    const { data } = await getFeed(ctx);
    return json(data);
  }
  // External pinger: one engine step, so the bot trades with no visitor.
  if (url.pathname === "/api/tick") {
    const { data, health: report } = await getFeed(ctx);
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
  if (url.pathname === "/api/health") return json(await health(ctx));
  if (url.pathname === "/api/pause") {
    if (request.method !== "POST") return json({ error: "POST only" }, 405);
    const paused = url.searchParams.get("paused") !== "0";
    await setPaused(ctx, paused);
    return json({ paused });
  }
  if (url.pathname === "/api/export/bets.csv" || url.pathname === "/api/export/predictions.csv") {
    const table = url.pathname.includes("bets") ? "bets" : "predictions";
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
