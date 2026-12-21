// Live match state for in-play betting.
//
// Kalshi gives live tennis status and scores through milestones and live data:
//   GET /events?with_milestones=true returns one milestone per match.
//   GET /live_data/batch returns the score, serve, advantage and match status.
// The clock window (expected end) remains the fallback when live data is not
// there, and the optional Live Tennis API key is a last fallback.
import {
  LIVE_GRACE_MINUTES,
  LIVE_MAX_MINUTES_AFTER,
  LIVE_MAX_PRICE_AGE_SECONDS,
  LIVE_STARTED_MIN_MINUTES,
  LIVE_WINDOW_MINUTES,
} from "./config.js";
import { round } from "./db.js";
import { noteOutbound, outboundLeft } from "./kalshi.js";
import { playerKey } from "./pricing.js";

export const LIVE_API_BASE = "https://api.livetennisapi.com/api/public/v1";

// Kalshi tennis milestones use short codes: SCH = scheduled, P = in progress,
// CO = completed. Live data entries use details.status "started" and
// widget_status "live". Accept all of these spellings.
const LIVE_STATUSES = new Set(["live", "in_progress", "inprogress", "p", "started"]);
const DONE_STATUSES = new Set(["finished", "closed", "ended", "completed", "final", "co", "cancelled", "canceled"]);
const NOT_STARTED_STATUSES = new Set(["not_started", "scheduled", "sch", "upcoming", "pre_match"]);

// True for any status spelling that means the match is in play.
export function isLiveStatus(value) {
  return LIVE_STATUSES.has(String(value || "").toLowerCase());
}

// Is the match in its live window? A live score source can keep a long match
// live up to LIVE_MAX_MINUTES_AFTER past its expected end. A known start time
// keeps a match that has not started out of the live window.
export function liveWindow(closeTime, nowSeconds, feedLive = false, startTime = null) {
  const end = Date.parse(closeTime || "");
  if (!Number.isFinite(end)) return { live: false, minutes: null, source: null, starts_in: null };
  const minutes = (end - nowSeconds * 1000) / 60000;
  const start = Date.parse(startTime || "");
  const startsIn = Number.isFinite(start) ? (start - nowSeconds * 1000) / 60000 : null;
  const started = startsIn === null || startsIn <= 5;
  const startedEnough = startsIn !== null && startsIn <= -Number(LIVE_STARTED_MIN_MINUTES || 5);
  const clock = minutes <= LIVE_WINDOW_MINUTES && minutes >= -LIVE_GRACE_MINUTES && started;
  const score = Boolean(feedLive) && minutes >= -LIVE_MAX_MINUTES_AFTER;
  return {
    live: clock || score,
    minutes: round(minutes, 1),
    starts_in: startsIn === null ? null : round(startsIn, 1),
    // A known start time that passed at least 5 min ago plus an active match
    // market is the fallback live proof when no score feed is available.
    source: score ? "score" : clock ? (startedEnough ? "started" : "window") : null,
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
          tiebreak: score.tiebreak ?? null,
          server: score.server ?? null,
        }
      : null,
    live_at: row.live_at || null,
  };
}

export async function fetchLiveMatches(apiKey) {
  if (outboundLeft() < 1) throw new Error("Too many subrequests: live tennis skipped");
  noteOutbound(1);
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

// Keep only the live match stats the board shows, so cached rows stay small.
const LIVE_STAT_FIELDS = [
  "aces",
  "double_faults",
  "first_serve_successful",
  "first_serve_points_won",
  "second_serve_successful",
  "second_serve_points_won",
  "service_points_won",
  "service_points_lost",
  "points_won",
  "breakpoints_won",
  "total_breakpoints",
  "games_won",
  "service_games_won",
  "max_points_in_a_row",
  "tiebreaks_won",
];

export function compactLiveStats(stats) {
  if (!stats || typeof stats !== "object") return null;
  const out = {};
  let any = false;
  for (const field of LIVE_STAT_FIELDS) {
    const value = Number(stats[field]);
    if (Number.isFinite(value)) {
      out[field] = value;
      any = true;
    }
  }
  return any ? out : null;
}

// One Kalshi live_data entry -> the compact row shape used by the board.
// Competitor IDs come from the market custom strike and the milestone.
export function kalshiLiveRow(entry, namesById = new Map(), milestone = null) {
  if (!entry) return null;
  const details = entry.details || {};
  const msDetails = (milestone && milestone.details) || {};
  const c1 = details.competitor1_id || msDetails.first_competitor_id || null;
  const c2 = details.competitor2_id || msDetails.second_competitor_id || null;
  const parts = String((milestone && milestone.title) || "").split(" vs ");
  const p1 = (c1 && namesById.get(c1)) || (parts[0] && parts[0].trim()) || null;
  const p2 = (c2 && namesById.get(c2)) || (parts[1] && parts[1].trim()) || null;
  if (!p1 || !p2) return null;
  const rounds1 = Array.isArray(details.competitor1_round_scores) ? details.competitor1_round_scores : [];
  const rounds2 = Array.isArray(details.competitor2_round_scores) ? details.competitor2_round_scores : [];
  const games1 = rounds1.map((item) => Number(item.score ?? 0));
  const games2 = rounds2.map((item) => Number(item.score ?? 0));
  const last1 = rounds1[rounds1.length - 1] || {};
  const last2 = rounds2[rounds2.length - 1] || {};
  const hasTiebreak = last1.tiebreak_score !== undefined || last2.tiebreak_score !== undefined;
  const tiebreak = hasTiebreak
    ? [Number(last1.tiebreak_score ?? 0), Number(last2.tiebreak_score ?? 0)]
    : null;
  const server = details.server && details.server === c1 ? 1 : details.server && details.server === c2 ? 2 : null;
  const advantage = details.advantage && details.advantage === c1 ? 1 : details.advantage && details.advantage === c2 ? 2 : null;
  const setsRaw = [details.competitor1_overall_score, details.competitor2_overall_score];
  const sets = setsRaw.every((value) => value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value)))
    ? setsRaw.map((value) => Number(value))
    : null;
  const pointsRaw = [details.competitor1_current_round_score, details.competitor2_current_round_score];
  const pointsValid = pointsRaw.every((value) => value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value)));
  const points = pointsValid ? pointsRaw.map((value) => Number(value)) : null;
  const showPoints = Boolean(points && (points[0] > 0 || points[1] > 0 || advantage));
  const stats1 = compactLiveStats(details.competitor1_statistics);
  const stats2 = compactLiveStats(details.competitor2_statistics);
  const score = games1.length || games2.length || showPoints
    ? {
        sets,
        games: games1.length || games2.length ? [games1, games2] : null,
        points: showPoints ? points : null,
        tiebreak,
        server,
      }
    : null;
  return {
    id: entry.milestone_id || (milestone && milestone.id) || null,
    status: details.status || details.widget_status || msDetails.status || null,
    match_status: details.match_status || null,
    p1,
    p2,
    score,
    advantage,
    stats: stats1 || stats2 ? { p1: stats1, p2: stats2 } : null,
    round: msDetails.round || null,
    tournament: msDetails.tournament_name || null,
    best_of: msDetails.best_of ?? null,
  };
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
  if (Array.isArray(score.tiebreak) && score.tiebreak.length >= 2) {
    const own = p1IsMe ? score.tiebreak[0] : score.tiebreak[1];
    const other = p1IsMe ? score.tiebreak[1] : score.tiebreak[0];
    line += ` (tb ${own}-${other})`;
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
  if (feed.advantage === 1 || feed.advantage === 2) {
    const hasAdvantage = p1IsMe ? feed.advantage === 1 : feed.advantage === 2;
    if (hasAdvantage) line += " · adv";
  }
  return line.trim().slice(0, 48);
}

// The compact live stats for one player, from the Kalshi live data row.
export function liveStatsFor(feed, player) {
  if (!feed || !feed.stats) return null;
  const p1IsMe = nameSig(feed.p1) === nameSig(player);
  return p1IsMe ? feed.stats.p1 || null : feed.stats.p2 || null;
}

// Mark every match row live or not, and attach the score line when available.
// Kalshi live data by event ticker is the primary source; the external score
// feed and the clock window are the fallbacks.
export function annotateLive(rows, feedRows, nowSeconds, kalshiByEvent = null) {
  const index = indexLiveFeed(feedRows || []);
  const byEvent = new Map();
  for (const row of rows || []) {
    row.live = false;
    row.live_source = null;
    row.live_score = null;
    row.live_stats = null;
    row.live_state = null;
    row.match_status = null;
    const key = row.event_ticker || `${row.player}|${row.close_time}`;
    if (!byEvent.has(key)) byEvent.set(key, []);
    byEvent.get(key).push(row);
  }
  let liveEvents = 0;
  let scoreEvents = 0;
  let kalshiEvents = 0;
  for (const [eventKey, group] of byEvent) {
    const names = [...new Set(group.map((row) => row.player).filter(Boolean))];
    const external = names.length >= 2 ? index.get(pairKey(names[0], names[1])) || null : null;
    const kalshi = kalshiByEvent ? kalshiByEvent.get(eventKey) || null : null;
    const externalStatus = String((external && external.status) || "").toLowerCase();
    const externalLive = Boolean(external && (!external.status || LIVE_STATUSES.has(externalStatus)));
    const milestoneStatus = String(
      (group.find((row) => row.milestone_status) || {}).milestone_status || ""
    ).toLowerCase();
    const milestoneLive = LIVE_STATUSES.has(milestoneStatus);
    const milestoneDone = DONE_STATUSES.has(milestoneStatus);
    const kalshiStatus = String((kalshi && kalshi.status) || "").toLowerCase();
    const kalshiLive = Boolean(kalshi && LIVE_STATUSES.has(kalshiStatus));
    const kalshiDone = Boolean(kalshi && DONE_STATUSES.has(kalshiStatus));
    const feedLive = kalshiLive || milestoneLive || externalLive;
    // Kalshi live data also carries the score while the status is "started",
    // so use it whenever it has started and is not finished, even if the match
    // is only live through the milestone, the start time or the clock window.
    // "not_started" rows carry empty 0-0 scores and zeroed stats, so skip them.
    const kalshiNotStarted =
      NOT_STARTED_STATUSES.has(kalshiStatus) || String((kalshi && kalshi.match_status) || "").toLowerCase() === "not_started";
    const kalshiScoreRow = kalshi && !kalshiDone && !kalshiNotStarted ? kalshi : null;
    const scoreRow = kalshiScoreRow || (externalLive ? external : null);
    if (kalshiLive) kalshiEvents += 1;
    let groupHasScore = false;
    let anyLive = false;
    for (const row of group) {
      let live = false;
      let source = null;
      if (kalshiDone || (milestoneDone && !kalshiLive && !externalLive)) {
        live = false;
      } else if (kalshiLive || milestoneLive) {
        live = true;
        source = kalshiLive ? "kalshi" : "milestone";
      } else {
        const state = liveWindow(row.close_time, nowSeconds, feedLive, row.start_time || null);
        live = state.live;
        source = state.live ? (externalLive ? "score" : state.source) : null;
        row.minutes_to_end = state.minutes;
        row.starts_in = state.starts_in;
      }
      if (row.minutes_to_end === undefined) {
        const end = Date.parse(row.close_time || "");
        row.minutes_to_end = Number.isFinite(end) ? round((end - nowSeconds * 1000) / 60000, 1) : null;
      }
      row.live = live;
      row.live_source = source;
      row.live_score = live && scoreRow ? liveScoreText(scoreRow, row.player) || null : null;
      row.live_stats = live && kalshiScoreRow ? liveStatsFor(kalshiScoreRow, row.player) : null;
      row.match_status = live && kalshi ? kalshi.match_status || null : null;
      // Full score and serve stats for the paper snapshot logger. The score
      // orientation follows p1 and p2, so the logger can map both prices.
      row.live_state =
        live && scoreRow
          ? {
              p1: scoreRow.p1 || null,
              p2: scoreRow.p2 || null,
              score: scoreRow.score || null,
              advantage: scoreRow.advantage ?? null,
              stats: scoreRow.stats || null,
              match_status: scoreRow.match_status || null,
              best_of: scoreRow.best_of ?? null,
            }
          : null;
      if (row.live_score || row.live_stats) groupHasScore = true;
      if (row.live) anyLive = true;
    }
    if (anyLive) liveEvents += 1;
    if (groupHasScore) scoreEvents += 1;
  }
  const liveRows = (rows || []).filter((row) => row.live);
  return {
    live_markets: liveRows.length,
    live_events: liveEvents,
    score_events: scoreEvents,
    kalshi_events: kalshiEvents,
    live_series: new Set(liveRows.map((row) => row.series).filter(Boolean)).size,
  };
}

// Confirmed live sources come from a real score, Kalshi match status, or a
// start time that passed at least 5 minutes ago while the market is active.
// The clock window alone (no start time) only means the match may be in play.
const LIVE_CONFIRMED_SOURCES = new Set(["kalshi", "score", "milestone", "started"]);

// A live bet needs two things: a confirmed live source (not the clock window)
// and a series price that is fresh. A missing age is never treated as fresh.
export function liveBetReady(row, maxAgeSeconds = LIVE_MAX_PRICE_AGE_SECONDS) {
  if (!row || !row.live) return false;
  const source = String(row.live_source || "").toLowerCase();
  if (!LIVE_CONFIRMED_SOURCES.has(source)) return false;
  const rawAge = row.series_age ?? row._age;
  if (rawAge === null || rawAge === undefined || rawAge === "") return false;
  const age = Number(rawAge);
  if (!Number.isFinite(age) || age < 0) return false;
  return age <= Number(maxAgeSeconds);
}

// True when a cached series has a match in the live window, so it should be
// refreshed every minute instead of every three minutes.
export function seriesHasLiveWindow(markets, nowSeconds) {
  for (const market of markets || []) {
    const status = String(market._milestone_status || "").toLowerCase();
    if (LIVE_STATUSES.has(status)) return true;
    const end = Date.parse(market.expected_expiration_time || market.close_time || "");
    if (!Number.isFinite(end)) continue;
    const minutes = (end - nowSeconds * 1000) / 60000;
    const start = Date.parse(market._start_time || "");
    const started = !Number.isFinite(start) || nowSeconds * 1000 >= start - 5 * 60000;
    if (minutes <= LIVE_WINDOW_MINUTES && minutes >= -LIVE_GRACE_MINUTES && started) return true;
  }
  return false;
}
