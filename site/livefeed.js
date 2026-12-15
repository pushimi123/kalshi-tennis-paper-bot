// Live match state for in-play betting.
//
// Kalshi prices move during a match, but the Kalshi API does not say whether a
// match has started. Two sources mark a match live:
//  1. The optional Live Tennis API (LIVETENNIS_API_KEY) gives live status and
//     the score line. The free plan allows 100 calls a day, so the Worker caches
//     the answer for LIVE_FEED_TTL seconds.
//  2. Without a key, the expected end of the market gives a clock window: a
//     match is in the live window from LIVE_WINDOW_MINUTES before its expected
//     end until LIVE_GRACE_MINUTES after it.
import {
  LIVE_GRACE_MINUTES,
  LIVE_MAX_MINUTES_AFTER,
  LIVE_WINDOW_MINUTES,
} from "./config.js";
import { round } from "./db.js";
import { playerKey } from "./pricing.js";

export const LIVE_API_BASE = "https://api.livetennisapi.com/api/public/v1";

// Is the match in its live window? A score feed can keep a long match live up
// to LIVE_MAX_MINUTES_AFTER past its expected end.
export function liveWindow(closeTime, nowSeconds, feedLive = false) {
  const end = Date.parse(closeTime || "");
  if (!Number.isFinite(end)) return { live: false, minutes: null, source: null };
  const minutes = (end - nowSeconds * 1000) / 60000;
  const clock = minutes <= LIVE_WINDOW_MINUTES && minutes >= -LIVE_GRACE_MINUTES;
  const score = Boolean(feedLive) && minutes >= -LIVE_MAX_MINUTES_AFTER;
  return {
    live: clock || score,
    minutes: round(minutes, 1),
    source: score ? "score" : clock ? "window" : null,
  };
}

// A stable signal for one player: surname plus first-name initial. "J. Smith"
// and "John Smith" give the same signal, so the feed can match Kalshi names.
const tokens = (name) =>
  playerKey(name)
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

export function nameSig(name) {
  const parts = tokens(name);
  if (!parts.length) return "";
  const last = parts[parts.length - 1];
  const first = parts[0] && parts[0][0] ? parts[0][0] : "";
  return `${last}|${first}`;
}

export function pairKey(a, b) {
  const x = nameSig(a);
  const y = nameSig(b);
  if (!x || !y) return "";
  return [x, y].sort().join("+");
}

export function livePlayerName(player) {
  if (!player) return null;
  if (typeof player === "string") return player;
  return player.name || player.full_name || player.displayName || player.fullName || null;
}

// Keep only what the engine needs, so the cached row stays small.
export function compactLiveMatch(row) {
  if (!row) return null;
  const p1 = livePlayerName(row.players && row.players.p1) || row.p1 || null;
  const p2 = livePlayerName(row.players && row.players.p2) || row.p2 || null;
  if (!p1 || !p2) return null;
  const score = row.score || null;
  return {
    id: row.id ?? null,
    status: row.status || null,
    p1,
    p2,
    score: score
      ? {
          sets: score.sets ?? null,
          games: score.games ?? null,
          points: score.points ?? null,
          server: score.server ?? null,
        }
      : null,
    live_at: row.live_at || null,
  };
}

export async function fetchLiveMatches(apiKey) {
  const res = await fetch(`${LIVE_API_BASE}/matches?status=live&limit=200`, {
    headers: {
      Accept: "application/json",
      "X-API-Key": apiKey,
      "User-Agent": "kalshi-tennis-board/1.2",
    },
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    await res.text().catch(() => "");
    throw new Error(`live tennis -> HTTP ${res.status}`);
  }
  const body = await res.json();
  return (Array.isArray(body.data) ? body.data : []).map(compactLiveMatch).filter(Boolean);
}

// Map a normalized player pair to one live match. A duplicate pair is
// ambiguous and is dropped, so the bot never attaches the wrong score.
export function indexLiveFeed(rows) {
  const map = new Map();
  const duplicates = new Set();
  for (const row of rows || []) {
    const p1 = row.p1 || livePlayerName(row.players && row.players.p1);
    const p2 = row.p2 || livePlayerName(row.players && row.players.p2);
    const key = pairKey(p1, p2);
    if (!key) continue;
    if (map.has(key)) duplicates.add(key);
    else map.set(key, row);
  }
  for (const key of duplicates) map.delete(key);
  return map;
}

function setLine(own, other) {
  if (!Array.isArray(own) || !Array.isArray(other)) return "";
  const length = Math.max(own.length, other.length);
  const parts = [];
  for (let i = 0; i < length; i += 1) parts.push(`${own[i] ?? 0}-${other[i] ?? 0}`);
  return parts.join(" ");
}

// The score line from one player's side: sets and games, current points, server.
export function liveScoreText(feed, player) {
  if (!feed) return "";
  const score = feed.score || {};
  const p1IsMe = nameSig(feed.p1) === nameSig(player);
  const games =
    Array.isArray(score.games) &&
    score.games.length >= 2 &&
    Array.isArray(score.games[0]) &&
    Array.isArray(score.games[1])
      ? score.games
      : null;
  let line = "";
  if (games) line = p1IsMe ? setLine(games[0], games[1]) : setLine(games[1], games[0]);
  else if (Array.isArray(score.sets) && score.sets.length >= 2) {
    const own = p1IsMe ? score.sets[0] : score.sets[1];
    const other = p1IsMe ? score.sets[1] : score.sets[0];
    line = `sets ${own}-${other}`;
  }
  if (Array.isArray(score.points) && score.points.length >= 2) {
    const own = p1IsMe ? score.points[0] : score.points[1];
    const other = p1IsMe ? score.points[1] : score.points[0];
    line += ` (${own}-${other})`;
  }
  if (score.server === 1 || score.server === 2) {
    const serving = p1IsMe ? score.server === 1 : score.server === 2;
    if (serving) line += " · serve";
  }
  return line.trim().slice(0, 40);
}

// Mark every match row live or not, and attach the score line when available.
export function annotateLive(rows, feedRows, nowSeconds) {
  const index = indexLiveFeed(feedRows || []);
  const byEvent = new Map();
  for (const row of rows || []) {
    row.live = false;
    row.live_source = null;
    row.live_score = null;
    const key = row.event_ticker || `${row.player}|${row.close_time}`;
    if (!byEvent.has(key)) byEvent.set(key, []);
    byEvent.get(key).push(row);
  }
  let liveEvents = 0;
  let scoreEvents = 0;
  for (const [, group] of byEvent) {
    const names = [...new Set(group.map((row) => row.player).filter(Boolean))];
    const feed = names.length >= 2 ? index.get(pairKey(names[0], names[1])) || null : null;
    const feedLive = Boolean(feed && (!feed.status || feed.status === "live"));
    if (feedLive) scoreEvents += 1;
    let anyLive = false;
    for (const row of group) {
      const state = liveWindow(row.close_time, nowSeconds, feedLive);
      row.live = state.live;
      row.live_source = state.live ? state.source : null;
      row.live_score = state.live && state.source === "score" && feed ? liveScoreText(feed, row.player) || null : null;
      row.minutes_to_end = state.minutes;
      if (row.live) anyLive = true;
    }
    if (anyLive) liveEvents += 1;
  }
  const liveRows = (rows || []).filter((row) => row.live);
  return {
    live_markets: liveRows.length,
    live_events: liveEvents,
    score_events: scoreEvents,
    live_series: new Set(liveRows.map((row) => row.series).filter(Boolean)).size,
  };
}

// True when a cached series has a match in the live window, so it should be
// refreshed every minute instead of every three minutes.
export function seriesHasLiveWindow(markets, nowSeconds) {
  for (const market of markets || []) {
    const end = Date.parse(market.expected_expiration_time || market.close_time || "");
    if (!Number.isFinite(end)) continue;
    const minutes = (end - nowSeconds * 1000) / 60000;
    if (minutes <= LIVE_WINDOW_MINUTES && minutes >= -LIVE_GRACE_MINUTES) return true;
  }
  return false;
}
