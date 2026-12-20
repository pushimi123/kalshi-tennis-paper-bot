// Live tennis moneyline rule, triggered by the scenario from a FanDuel post by
// DigNew6526. The scenario only decides WHEN to buy. The bet itself is a real
// main-ledger YES buy on the favourite to win the match (Kalshi moneyline).
//
// Step 1: freeze the pre-match moneyline favourite before the match starts.
//         Every eligible singles match gets a watcher. The trigger only
//         trades a strong favourite (Kalshi mid 85c or more): the October
//         2026 point-by-point backtest shows 75-85c favourites win only
//         77-91% here (a loss at a 91-95c price), while 85c+ favourites win
//         96.3%.
// Step 2: the favourite must be serving.
// Step 3: buy YES on the favourite to win the match ONLY when they are down
//         one point in the current game (0-15, 15-30, 30-40). An eligible
//         favourite may also be taken at 0-30.
//
// Extra filters from the same post: the favourite should be up 3-4 games early
// and should be winning games fairly easily. We require a +3 game difference
// in the match, and when serve stats exist we require 60%+ service points won.
// The bet uses the live YES ask, 50-94c, a spread of 5c or less, and the
// smallest whole number of contracts whose price plus fee is at least $1. One
// live bet per match; hold to settlement.
import {
  ROLLOVER_HEAVY_PRE_MID,
  ROLLOVER_MAX_ENTRY_CENTS,
  ROLLOVER_MAX_SPREAD,
  ROLLOVER_MIN_COST_CENTS,
  ROLLOVER_MIN_ENTRY_CENTS,
  ROLLOVER_MIN_GAME_DIFF,
  ROLLOVER_MIN_PRE_MID,
  ROLLOVER_MIN_SERVE_PCT,
  ROLLOVER_MIN_SERVE_POINTS,
  ROLLOVER_RULE,
  ROLLOVER_SERIES,
} from "./config.js";
import { round } from "./db.js";
import { nameSig } from "./livefeed.js";
import { prematchFavorite } from "./paper_addons.js";
import { feeCents, playerKey } from "./pricing.js";
import { swingContracts } from "./swing.js";

export function samePlayer(a, b) {
  if (!a || !b) return false;
  const pa = playerKey(a);
  const pb = playerKey(b);
  if (pa && pb && pa === pb) return true;
  const sa = nameSig(a);
  const sb = nameSig(b);
  return Boolean(sa && sb && sa === sb);
}

// One pre-match match group -> the frozen heavy favourite reference, or null.
export function gameRolloverPreMatchRef(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const series = String(rows[0].series || "").toUpperCase();
  if (!ROLLOVER_SERIES.includes(series)) return null;
  const ref = prematchFavorite(rows);
  if (!ref) return null;
  const preMid = Number(ref.pre_mid);
  if (!Number.isFinite(preMid) || preMid < ROLLOVER_MIN_PRE_MID) return null;
  return { ...ref, series };
}

// Kalshi point values are 0, 15, 30, 40 and 50 for advantage. Some feeds use
// 0,1,2,3 counts. Map both to 0..4 where 4 is advantage.
export function pointLevel(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n === 0) return 0;
  if (n === 15 || n === 1) return 1;
  if (n === 30 || n === 2) return 2;
  if (n === 40 || n === 3) return 3;
  if (n >= 50 || n === 4) return 4;
  return null;
}

// Favourite is down by exactly one point (0-15, 15-30, 30-40). A very heavy
// favourite may also be down 0-30.
export function isDownOnePoint(favLevel, oppLevel, heavy = false) {
  if (!Number.isFinite(favLevel) || !Number.isFinite(oppLevel)) return false;
  if (favLevel <= 2 && oppLevel === favLevel + 1) return true;
  return Boolean(heavy && favLevel === 0 && oppLevel === 2);
}

// Read the match state from the Kalshi live data orientation. Returns null when
// the favourite cannot be mapped to p1/p2.
export function readGameState(rows, player) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const state = rows.map((row) => row.live_state).find(Boolean) || null;
  if (!state || !state.score) return null;
  const favSide = samePlayer(state.p1, player) ? 1 : samePlayer(state.p2, player) ? 2 : null;
  if (!favSide) return null;
  const oppSide = 3 - favSide;
  const score = state.score;
  // Kalshi score.games is [p1GamesBySet, p2GamesBySet].
  const raw = Array.isArray(score.games) ? score.games : null;
  if (!raw || raw.length < 2) return null;
  const g1 = Array.isArray(raw[0]) ? raw[0].map((v) => Number(v) || 0) : [];
  const g2 = Array.isArray(raw[1]) ? raw[1].map((v) => Number(v) || 0) : [];
  const setCount = Math.max(g1.length, g2.length);
  if (!setCount) return null;
  const setIndex = setCount - 1;
  const favGames = g1.length > setIndex || g2.length > setIndex ? Number((favSide === 1 ? g1 : g2)[setIndex] || 0) : 0;
  const oppGames = g1.length > setIndex || g2.length > setIndex ? Number((oppSide === 1 ? g1 : g2)[setIndex] || 0) : 0;
  const totalFav = (favSide === 1 ? g1 : g2).reduce((sum, v) => sum + v, 0);
  const totalOpp = (oppSide === 1 ? g1 : g2).reduce((sum, v) => sum + v, 0);
  return { state, favSide, oppSide, setIndex, favGames, oppGames, totalFav, totalOpp, g1, g2 };
}

// One live match group + its frozen favourite reference -> one moneyline bet
// candidate, or null when the scenario or the live price does not fit.
export function gameRolloverTrigger(rows, watcher, options = {}) {
  if (!watcher || !Array.isArray(rows) || !rows.length) return null;
  const series = String(rows[0].series || watcher.series || "").toUpperCase();
  if (!ROLLOVER_SERIES.includes(series)) return null;
  const favRow =
    rows.find((row) => String(row.ticker || "") === String(watcher.market_ticker || "")) ||
    rows.find((row) => samePlayer(row.player, watcher.player));
  if (!favRow) return null;
  const live = options.liveBetReady || (() => true);
  if (!favRow.live || !live(favRow)) return null;
  const bid = Number(favRow.bid);
  const ask = Number(favRow.ask);
  if (!(bid > 0 && ask > bid && ask < 100)) return null;
  const spread = round(ask - bid, 2);
  if (spread > ROLLOVER_MAX_SPREAD) return null;
  const rawMid = Number(favRow.mid);
  const mid = Number.isFinite(rawMid) && rawMid > 0 ? rawMid : round((bid + ask) / 2, 2);
  const entryCents = round(ask, 2);
  if (entryCents < ROLLOVER_MIN_ENTRY_CENTS || entryCents > ROLLOVER_MAX_ENTRY_CENTS) return null;
  const info = readGameState(rows, watcher.player || favRow.player);
  if (!info) return null;
  const preMid = Number(watcher.pre_mid);
  if (!Number.isFinite(preMid) || preMid < ROLLOVER_MIN_PRE_MID) return null;
  if (info.totalFav - info.totalOpp < ROLLOVER_MIN_GAME_DIFF) return null;
  if (Number(info.state.score.server) !== info.favSide) return null;
  // No tiebreak games: at 6-6 the points are tiebreak points, not 0/15/30/40.
  if (info.favGames === 6 && info.oppGames === 6) return null;
  if (Array.isArray(info.state.score.tiebreak) && info.state.score.tiebreak.length >= 2 && info.favGames === 6 && info.oppGames === 6) {
    return null;
  }
  // Deuce/advantage games do not fit the clean "down a point" trigger.
  if (info.state.advantage !== null && info.state.advantage !== undefined && Number(info.state.advantage) !== 0) {
    return null;
  }
  const points = Array.isArray(info.state.score.points) ? info.state.score.points : null;
  if (!points || points.length < 2) return null;
  const favRaw = points[info.favSide - 1];
  const oppRaw = points[info.oppSide - 1];
  if (Number(favRaw) >= 50 || Number(oppRaw) >= 50) return null;
  const favLevel = pointLevel(favRaw);
  const oppLevel = pointLevel(oppRaw);
  if (favLevel === null || oppLevel === null || favLevel >= 4 || oppLevel >= 4) return null;
  const heavy = preMid >= ROLLOVER_HEAVY_PRE_MID;
  if (!isDownOnePoint(favLevel, oppLevel, heavy)) return null;
  // Easy holds check, when Kalshi gives serve stats.
  const stat = info.favSide === 1 ? (info.state.stats && info.state.stats.p1) : (info.state.stats && info.state.stats.p2);
  let servePct = null;
  if (stat) {
    const won = Number(stat.service_points_won);
    const lost = Number(stat.service_points_lost);
    if (Number.isFinite(won) && Number.isFinite(lost) && won + lost >= ROLLOVER_MIN_SERVE_POINTS) {
      servePct = round(won / (won + lost), 4);
      if (servePct < ROLLOVER_MIN_SERVE_PCT) return null;
    }
  }
  // Minimum $1 stake: smallest whole number of contracts whose price plus fee
  // reaches $1.
  const qty = swingContracts(entryCents, ROLLOVER_MIN_COST_CENTS);
  const price = round(entryCents / 100, 4);
  const fee = round(feeCents(entryCents, qty) / 100, 4);
  const cost = round(qty * price, 4);
  const gameKey = `${info.setIndex}:${info.favGames}:${info.oppGames}`;
  return {
    rule: ROLLOVER_RULE,
    ticker: favRow.ticker || watcher.market_ticker,
    market_ticker: favRow.ticker || watcher.market_ticker,
    event_ticker: favRow.event_ticker || watcher.event_ticker,
    tour: favRow.tour || watcher.tour || null,
    series,
    event_title: favRow.event_title || watcher.event_title || null,
    player: watcher.player || favRow.player,
    side: "yes",
    price,
    price_cents: entryCents,
    contracts: qty,
    cost,
    fee,
    bid: round(bid, 2),
    live_mid: round(mid, 2),
    spread,
    series_age: Number.isFinite(Number(favRow.series_age)) ? Math.round(Number(favRow.series_age)) : null,
    start_time: favRow.start_time || watcher.start_time || null,
    model_prob:
      favRow.model_prob === null || favRow.model_prob === undefined || !Number.isFinite(Number(favRow.model_prob))
        ? null
        : round(Number(favRow.model_prob), 6),
    pre_mid: round(preMid, 2),
    set_index: info.setIndex,
    set_game_no: info.favGames + info.oppGames + 1,
    match_game_no: info.totalFav + info.totalOpp + 1,
    game_key: gameKey,
    fav_games: info.favGames,
    opp_games: info.oppGames,
    points_for: Number(favRaw),
    points_against: Number(oppRaw),
    score_line: favRow.live_score || null,
    serve_pct: servePct,
  };
}
