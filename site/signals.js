// Turn the stored extra data into a small skill adjustment for one player,
// read the store for the players in play, and build the per-match comparison
// that the dashboard shows.
import {
  CONTEXT_FATIGUE_CAP,
  CONTEXT_FATIGUE_DAYS,
  CONTEXT_FATIGUE_FREE,
  CONTEXT_FATIGUE_PER_MATCH,
  CONTEXT_FORM_LIMIT,
  CONTEXT_FORM_SIGNAL_CAP,
  CONTEXT_FORM_SIGNAL_MIN,
  CONTEXT_FORM_SIGNAL_WEIGHT,
  CONTEXT_H2H_CAP,
  CONTEXT_H2H_MIN,
  CONTEXT_H2H_WEIGHT,
  CONTEXT_INJURY_DAYS,
  CONTEXT_INJURY_PENALTY,
  CONTEXT_SERVE_CAP,
  CONTEXT_SERVE_MIN_MATCHES,
  CONTEXT_SERVE_MIN_POINTS,
  CONTEXT_SERVE_WEIGHT,
  CONTEXT_SURFACE_CAP,
  CONTEXT_SURFACE_MIN_MATCHES,
  CONTEXT_SURFACE_WEIGHT,
} from "./config.js";
import { round } from "./db.js";
import { key } from "./context.js";

const clamp = (value, limit) => Math.max(-limit, Math.min(limit, value));
const logit = (p) => Math.log(p / (1 - p));
const pct = (num, den) => (den > 0 ? round((100 * num) / den, 1) : null);

const STAT_FIELDS = [
  "matches", "wins", "aces", "df", "svpt", "first_in", "first_won", "second_won", "sv_games",
  "bp_saved", "bp_faced", "minutes", "timed", "sets_played", "games", "straight", "deciders",
];

function emptyStats() {
  const stats = {};
  for (const field of STAT_FIELDS) stats[field] = 0;
  return stats;
}

function addStats(target, row) {
  for (const field of STAT_FIELDS) target[field] += Number(row[field]) || 0;
  return target;
}

// Serve, set and match numbers for a stats bucket, as percentages for display.
export function serveSummary(stats) {
  if (!stats || !stats.matches) return null;
  const servePoints = stats.svpt;
  const secondServes = Math.max(0, stats.svpt - stats.first_in);
  return {
    matches: stats.matches,
    first_in_pct: pct(stats.first_in, servePoints),
    first_won_pct: pct(stats.first_won, stats.first_in),
    second_won_pct: pct(stats.second_won, secondServes),
    serve_points_pct: pct(stats.first_won + stats.second_won, servePoints),
    ace_pct: pct(stats.aces, servePoints),
    df_pct: pct(stats.df, servePoints),
    aces_per_match: stats.matches ? round(stats.aces / stats.matches, 1) : null,
    df_per_match: stats.matches ? round(stats.df / stats.matches, 1) : null,
    bp_saved_pct: pct(stats.bp_saved, stats.bp_faced),
    games_per_match: stats.matches ? round(stats.games / stats.matches, 1) : null,
    minutes_per_match: stats.timed ? round(stats.minutes / stats.timed, 0) : null,
    straight_set_win_pct: pct(stats.straight, stats.wins),
    decider_pct: pct(stats.deciders, stats.matches),
  };
}

// One player's context row, ready for the model.
export function contextFor(store, name, tour, surface) {
  const id = key(name);
  const ctx = {
    name,
    surface: surface || null,
    surface_wins: 0,
    surface_matches: 0,
    matches: 0,
    wins: 0,
    surface_stats: null,
    total_stats: null,
    form: "",
    form_n: 0,
    form_wins: 0,
    form_pct: null,
    streak: null,
    fatigue: 0,
    rest_days: null,
    rank: null,
    rank_points: null,
    country: null,
    hand: null,
    height: null,
    age: null,
    injury: false,
    news: null,
    news_items: [],
  };
  if (!store || !id) return ctx;
  const all = store.stats.get(`${id}|${tour}`);
  if (all) {
    ctx.total_stats = all.total;
    ctx.matches = all.total.matches;
    ctx.wins = all.total.wins;
    if (surface && all.surfaces.has(surface)) {
      const record = all.surfaces.get(surface);
      ctx.surface_stats = record;
      ctx.surface_matches = record.matches;
      ctx.surface_wins = record.wins;
    }
  } else {
    // Older stores: surface record only, with no serve statistics.
    const record = store.surface.get(`${id}|${tour}`);
    if (record) {
      let matches = 0;
      let wins = 0;
      for (const value of record.values()) {
        matches += value.n;
        wins += value.w;
        if (surface && value.surface === surface) {
          ctx.surface_matches = value.n;
          ctx.surface_wins = value.w;
        }
      }
      ctx.matches = matches;
      ctx.wins = wins;
    }
  }
  const meta = store.meta.get(`${id}|${tour}`);
  if (meta) {
    ctx.rank = meta.rank === null || meta.rank === undefined ? null : Number(meta.rank);
    ctx.rank_points = meta.rank_points === null || meta.rank_points === undefined ? null : Number(meta.rank_points);
    ctx.country = meta.country || null;
    ctx.hand = meta.hand || null;
    ctx.height = meta.height === null || meta.height === undefined ? null : Number(meta.height);
    ctx.age = meta.age === null || meta.age === undefined ? null : Number(meta.age);
  }
  const recent = store.recent.get(`${id}|${tour}`);
  if (recent && recent.length) {
    const days = recent.map((row) => row.day).sort();
    const last = days[days.length - 1];
    ctx.rest_days = Math.max(0, Math.round((Date.now() - Date.parse(last + "T00:00:00Z")) / 86400000));
    ctx.fatigue = days.filter(
      (day) => Date.now() - Date.parse(day + "T00:00:00Z") <= CONTEXT_FATIGUE_DAYS * 86400000
    ).length;
    const ordered = recent
      .slice()
      .sort((a, b) => String(b.day).localeCompare(String(a.day)))
      .slice(0, CONTEXT_FORM_LIMIT);
    ctx.form = ordered.map((row) => row.result).join("");
    ctx.form_n = ordered.length;
    ctx.form_wins = ordered.filter((row) => row.result === "W").length;
    ctx.form_pct = pct(ctx.form_wins, ctx.form_n);
    let streak = 0;
    for (const row of ordered) {
      if (row.result === ordered[0].result) streak += 1;
      else break;
    }
    ctx.streak = streak ? `${streak}${ordered[0].result}` : null;
  }
  const newsRows = store.news.get(`${id}|${tour}`);
  if (newsRows && newsRows.length) {
    const fresh = newsRows
      .filter((item) => Date.now() - Date.parse(item.ts) <= CONTEXT_INJURY_DAYS * 86400000)
      .sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
    ctx.news_items = fresh.slice(0, 5).map((item) => ({
      kind: item.kind || "news",
      headline: item.headline,
      link: item.link || null,
      ts: item.ts,
    }));
    ctx.injury = fresh.some((item) => item.kind === "injury");
    if (fresh.length) ctx.news = fresh[0].headline;
  }
  return ctx;
}

// The logit shift for one player, plus the signals that produced it.
export function skillAdjustment(ctx, h2h) {
  let adjust = 0;
  const signals = [];
  if (ctx.surface && ctx.surface_matches >= CONTEXT_SURFACE_MIN_MATCHES && ctx.matches > 0) {
    const surfaceRate = (ctx.surface_wins + 2) / (ctx.surface_matches + 4);
    const overallRate = (ctx.wins + 2) / (ctx.matches + 4);
    const delta = Math.log(surfaceRate / (1 - surfaceRate)) - Math.log(overallRate / (1 - overallRate));
    const weighted = clamp(CONTEXT_SURFACE_WEIGHT * delta, CONTEXT_SURFACE_CAP);
    if (Math.abs(weighted) >= 0.01) {
      adjust += weighted;
      signals.push("surface");
    }
  }
  if (ctx.fatigue > CONTEXT_FATIGUE_FREE) {
    adjust -= Math.min(CONTEXT_FATIGUE_CAP, (ctx.fatigue - CONTEXT_FATIGUE_FREE) * CONTEXT_FATIGUE_PER_MATCH);
    signals.push("fatigue");
  }
  if (ctx.injury) {
    adjust -= CONTEXT_INJURY_PENALTY;
    signals.push("injury");
  }
  if (h2h && h2h.a + h2h.b >= CONTEXT_H2H_MIN) {
    const rate = h2h.a / (h2h.a + h2h.b);
    const weighted = clamp(CONTEXT_H2H_WEIGHT * (rate - 0.5) * 2, CONTEXT_H2H_CAP);
    if (Math.abs(weighted) >= 0.01) {
      adjust += weighted;
      signals.push("h2h");
    }
  }
  // Form: recent win rate (last 10 dated results) against the career win rate.
  if (ctx.form_n >= CONTEXT_FORM_SIGNAL_MIN && ctx.matches >= CONTEXT_SURFACE_MIN_MATCHES) {
    const overallRate = (ctx.wins + 2) / (ctx.matches + 4);
    const formRate = (ctx.form_wins + 5 * overallRate) / (ctx.form_n + 5);
    const delta = logit(formRate) - logit(overallRate);
    const weighted = clamp(CONTEXT_FORM_SIGNAL_WEIGHT * delta, CONTEXT_FORM_SIGNAL_CAP);
    if (Math.abs(weighted) >= 0.01) {
      adjust += weighted;
      signals.push("form");
    }
  }
  // Serve on this surface: serve points won here against the career rate.
  if (
    ctx.surface_stats &&
    ctx.total_stats &&
    ctx.surface_matches >= CONTEXT_SERVE_MIN_MATCHES &&
    ctx.surface_stats.svpt >= CONTEXT_SERVE_MIN_POINTS &&
    ctx.total_stats.svpt >= CONTEXT_SERVE_MIN_POINTS
  ) {
    const here = (ctx.surface_stats.first_won + ctx.surface_stats.second_won + 10) / (ctx.surface_stats.svpt + 20);
    const overall = (ctx.total_stats.first_won + ctx.total_stats.second_won + 20) / (ctx.total_stats.svpt + 40);
    const delta = logit(here) - logit(overall);
    const weighted = clamp(CONTEXT_SERVE_WEIGHT * delta, CONTEXT_SERVE_CAP);
    if (Math.abs(weighted) >= 0.01) {
      adjust += weighted;
      signals.push("serve");
    }
  }
  return { adjust: round(adjust, 4), signals };
}

// Head-to-head for this player against the opponent, or null.
export function h2hFor(store, name, opponent, tour) {
  if (!store || !name || !opponent) return null;
  const a = key(name);
  const b = key(opponent);
  if (a === b) return null;
  const direct = store.h2h.get(`${a}|${b}|${tour}`);
  if (direct) return { a: direct.a, b: direct.b };
  const reverse = store.h2h.get(`${b}|${a}|${tour}`);
  if (reverse) return { a: reverse.b, b: reverse.a };
  return null;
}

const winPct = (wins, matches) => (matches > 0 ? round((100 * wins) / matches, 1) : null);

// Everything the dashboard shows for one side of a match.
function sideFor(store, name, opponent, tour, surface) {
  const ctx = contextFor(store, name, tour, surface);
  const h2h = h2hFor(store, name, opponent, tour);
  const adjustment = skillAdjustment(ctx, h2h);
  return {
    name,
    rank: ctx.rank,
    rank_points: ctx.rank_points,
    country: ctx.country,
    age: ctx.age,
    height: ctx.height,
    hand: ctx.hand,
    overall: {
      matches: ctx.matches,
      wins: ctx.wins,
      win_pct: winPct(ctx.wins, ctx.matches),
    },
    surface_record: {
      matches: ctx.surface_matches,
      wins: ctx.surface_wins,
      win_pct: winPct(ctx.surface_wins, ctx.surface_matches),
    },
    serve: {
      overall: serveSummary(ctx.total_stats),
      surface: serveSummary(ctx.surface_stats),
    },
    form: {
      string: ctx.form || null,
      wins: ctx.form_wins,
      n: ctx.form_n,
      win_pct: ctx.form_pct,
      streak: ctx.streak,
    },
    rest_days: ctx.rest_days,
    matches_14d: ctx.fatigue,
    injury: ctx.injury,
    news: ctx.news_items,
    signals: adjustment.signals,
    adjust: adjustment.adjust,
  };
}

// Side-by-side comparison for one match: both players' record, surface and
// serve numbers, form, rest, news and the head-to-head.
export function matchupFor(store, player, opponent, tour, surface) {
  if (!store || !player || !opponent) return null;
  const me = sideFor(store, player, opponent, tour, surface);
  const opp = sideFor(store, opponent, player, tour, surface);
  const h2h = h2hFor(store, player, opponent, tour);
  return {
    surface: surface || null,
    me,
    opp,
    h2h: h2h ? { me: h2h.a, opp: h2h.b, total: h2h.a + h2h.b } : { me: 0, opp: 0, total: 0 },
  };
}

// Recent headlines for players in the store, newest first.
export function recentNews(store, limit = 30) {
  if (!store || !store.news) return [];
  const items = [];
  for (const rows of store.news.values()) {
    for (const row of rows) {
      items.push({
        player: row.player || null,
        tour: row.tour || null,
        kind: row.kind || "news",
        headline: row.headline,
        link: row.link || null,
        ts: row.ts,
      });
    }
  }
  items.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return items.slice(0, limit);
}

// The six reads behind the context store. The engine step runs them in the
// same round trip as the rating and settings reads.
export const CONTEXT_QUERIES = [
  [
    "SELECT player_key, tour, season, surface, matches, wins, aces, df, svpt, first_in, first_won, second_won, sv_games, bp_saved, bp_faced, minutes, timed, sets_played, games, straight, deciders FROM player_stats",
    [],
  ],
  ["SELECT player_key, tour, player, rank, hand, height, age, country, rank_points FROM player_meta", []],
  ["SELECT player_key, tour, day, result FROM player_recent", []],
  ["SELECT player_key, tour, player, kind, headline, link, ts FROM player_news", []],
  ["SELECT a_key, b_key, tour, a_wins, b_wins FROM h2h_season", []],
  ["SELECT name, surface FROM surface_names", []],
];

function emptyContextStore() {
  return {
    stats: new Map(),
    surface: new Map(),
    meta: new Map(),
    recent: new Map(),
    news: new Map(),
    h2h: new Map(),
    names: new Map(),
  };
}

export function contextStoreFromRows([stats = [], meta = [], recent = [], news = [], h2h = [], names = []]) {
  const store = emptyContextStore();
  for (const row of stats) {
    const id = `${row.player_key}|${row.tour}`;
    if (!store.stats.has(id)) store.stats.set(id, { surfaces: new Map(), total: emptyStats() });
    const entry = store.stats.get(id);
    if (!entry.surfaces.has(row.surface)) entry.surfaces.set(row.surface, emptyStats());
    addStats(entry.surfaces.get(row.surface), row);
    addStats(entry.total, row);
    // Keep the older surface map too, for callers that only need the record.
    if (!store.surface.has(id)) store.surface.set(id, new Map());
    const record = store.surface.get(id).get(row.surface) || { surface: row.surface, n: 0, w: 0 };
    record.n += Number(row.matches) || 0;
    record.w += Number(row.wins) || 0;
    store.surface.get(id).set(row.surface, record);
  }
  for (const row of meta) store.meta.set(`${row.player_key}|${row.tour}`, row);
  for (const row of recent) {
    const id = `${row.player_key}|${row.tour}`;
    if (!store.recent.has(id)) store.recent.set(id, []);
    store.recent.get(id).push({ day: row.day, result: row.result });
  }
  for (const row of news) {
    const id = `${row.player_key}|${row.tour}`;
    if (!store.news.has(id)) store.news.set(id, []);
    store.news.get(id).push({
      player: row.player || null,
      tour: row.tour || null,
      kind: row.kind || "news",
      headline: row.headline,
      link: row.link || null,
      ts: row.ts,
    });
  }
  for (const row of h2h) {
    const id = `${row.a_key}|${row.b_key}|${row.tour}`;
    const entry = store.h2h.get(id) || { a: 0, b: 0 };
    entry.a += Number(row.a_wins) || 0;
    entry.b += Number(row.b_wins) || 0;
    store.h2h.set(id, entry);
  }
  for (const row of names) store.names.set(row.name, row.surface);
  return store;
}
