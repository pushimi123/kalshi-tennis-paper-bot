// One request's worth of live feed, model and trading step.
//
// The Sites platform allows about 20 outbound fetches per Worker invocation,
// and both Kalshi and Neon over HTTP count against it. So a step reads what it
// needs in one Neon batch, stays inside a small Kalshi budget, and sends every
// write of the step as one transaction.
import {
  ANALYST_BETS_ENABLED,
  ANALYST_RULE,
  ANALYST_AI_MAX_CALLS,
  BETS_ENABLED,
  BTC15M_BETS_ENABLED,
  HEAVY_DIP_ENABLED,
  HEAVY_DIP_LEGACY_RULES,
  HEAVY_DIP_MAX_ENTRIES,
  HEAVY_DIP_MAX_OPEN,
  HEAVY_DIP_RULE,
  MODERATE_DIP_ENABLED,
  MODERATE_DIP_LEGACY_RULES,
  MODERATE_DIP_MAX_ENTRIES,
  MODERATE_DIP_RULE,
  BTC15M_MAX_OPEN,
  BTC15M_RULE,
  BTC15M_SERIES,
  CHAT_PICK_TTL_MIN,
  CONTEXT_HISTORY_DAYS,
  CYCLE_LOCK_SECONDS,
  CYCLE_SECONDS,
  ELO_K,
  ELO_MIN_MATCHES,
  ELO_START,
  KALSHI_BOOK_TTL,
  KALSHI_CANDLE_MINUTES,
  KALSHI_CANDLE_WINDOW_MINUTES,
  KALSHI_CANDLE_TTL,
  KALSHI_DEPTH_CENTS,
  KALSHI_LIVE_TTL,
  KALSHI_TARGETS_TTL,
  KALSHI_TRADES_TTL,
  LIVE_CASH_RESERVE,
  LIVE_FEED_TTL,
  LIVE_MAX_MINUTES_AFTER,
  LIVE_MAX_OPEN,
  LIVE_PREDICT_SECONDS,
  LIVE_SERIES_TTL,
  LIVE_HIGH_FAV_BETS_ENABLED,
  LIVE_WINDOW_MINUTES,
  LOG_KEEP,
  MAX_OPEN_BETS,
  MODEL_VERSION,
  PAPER_ADDON_RULE,
  PAPER_ADDON_PAUSED_RULES,
  PAPER_GULIN_DOUBLES_RULE,
  ROLLOVER_RULE,
  ROLLOVER_SERIES,
  PAPER_GULIN_MIN_PRE_MID,
  PAPER_GULIN_RULE,
  PAPER_LIVE_HIGH_FAV_RULE,
  PAPER_LIVE_SNAPSHOT_KEEP_DAYS,
  PAPER_PREMATCH_DOUBLES_RULE,
  PAPER_PREMATCH_RULE,
  PAPER_SET1_RULE,
  PAPER_SET1_SERIES,
  PAPER_SET1_SERIES_TTL,
  PAPER_SET1_UNDERDOG_RULE,
  PAPER_LIVE_SCORE_RULE,
  PAPER_UNDERDOG_RULE,
  LIVE_SERVE_PRIOR_POINTS,
  PAPER_SWING_LOOKBACK_MINUTES,
  PAPER_SWING_MAX_OPEN,
  PAPER_SWING_MAX_SIGNAL_AGE_SECONDS,
  PAPER_SWING_RULE,
  PAPER_SWING_SERIES,
  PAPER_SWING_TAKE_PROFIT_CENTS,
  PAPER_WATCHERS_ENABLED,
  PREMATCH_BETS_ENABLED,
  isLegacySwingRule,
  isPaperSwingRule,
  PREDICT_SECONDS,
  SEED_PAGES,
  SEED_SERIES_PER_STEP,
  SEED_TTL,
  SNAPSHOT_SECONDS,
  STARTING_BANKROLL,
} from "./config.js";
import {
  acquireCycleLock,
  all,
  betEventKey,
  botSettings,
  ensureSchema,
  ledgerStatement,
  logStatement,
  many,
  nowIso,
  releaseCycleLock,
  releaseCycleLockStatement,
  round,
  settingStatement,
} from "./db.js";
import { surfaceFor, tournamentFromRules } from "./context.js";
import { groupEvents } from "./feed.js";
import { analyzeLiveMatch } from "./analyst.js";
import { btc15mEntry, pickBtcWindow } from "./btc15m.js";
import { aiAnalyzeLiveMatch, aiAnalystConfig, applyChatPick } from "./ai_analyst.js";
import { gameRolloverTrigger } from "./game_rollover.js";
import { budgetLeft, getJson, MAX_CALLS, resetCalls, setOutboundReserve } from "./kalshi.js";
import { annotateLive, fetchLiveMatches, isLiveStatus, kalshiLiveRow, liveBetReady, seriesHasLiveWindow } from "./livefeed.js";
import { calibratedProb, evaluate, fitSkillWeight, isDoublesRow, isItfRow, itfDataReady, liveHighFavPaperEntry, skillFor } from "./model.js";
import { gulinTrigger, inAddonBand, liveSnapshotRows, paperAddonResult, paperAddonTrigger, prematchFavorite, prematchPaperEntry, set1EventInfo, set1PaperEntries } from "./paper_addons.js";
import { feeCents, playerKey, playerName, quote, skillFromFutures } from "./pricing.js";
import { CONTEXT_QUERIES, contextFor, contextStoreFromRows, h2hFor, matchupFor, recentNews, skillAdjustment } from "./signals.js";
import { heavyDipPreMatchRef, heavyDipTrigger, moderateDipPreMatchRef, moderateDipTrigger } from "./heavy_dip.js";
import { collectSwingEntries, swingDiagnostics } from "./swing.js";
import { exitCents, exitDecision } from "./trading.js";
import { prematchUnderdogEntry } from "./underdog.js";
import { liveServeRates, liveScorePaperEntry, liveWinProbability } from "./winprob.js";

const SERIES_TTL = 180;
const EMPTY_SERIES_TTL = 3600; // quiet rotation refreshes empty series about every 20 min
const FUTURES_TTL = 300;
const SERIES_LIST_TTL = 6 * 3600;
const MODEL_CACHE_MS = 5 * 60 * 1000;
const MAX_FEED_REFRESH = 4;
const SEED_RETRY = 120;
const SETTLE_SERIES_PER_STEP = 3;
const LIVE_FEED_KEY = "live-tennis";

const TENNIS_WORDS = ["tennis", "atp", "wta", "itf", "challenger", "davis cup", "united cup", "laver cup", "six kings"];
const PROP_WORDS = [
  "set winner", "game winner", "total", "spread", "aces", "exact", "tiebreak", "retirement",
  "rank", "#1", "advance", "compete", "qualify", "nationality", "matchup", "tournament winner",
  "grand slam", "round of elimination", "to return", "return by", "win tournament", "winner without",
  "any set", "stage",
];
const CORE_SERIES = ["KXATPMATCH", "KXWTAMATCH"];
const SERIES_TAG = "Tennis";

const modIndex = (value, total) => (total > 0 ? ((Number(value) || 0) % total + total) % total : 0);

// Move a rotation cursor only by the number of series actually attempted. A
// step that runs out of Kalshi calls must not skip the next series forever.
export function advanceSettlementCursor(start, tried, total) {
  if (!(total > 0)) return 0;
  const count = Math.max(0, Math.min(Number(tried) || 0, total));
  return (modIndex(start, total) + count) % total;
}

// Pick series to refresh in one step. Every stale live series goes first and
// is not capped by refreshLimit: the call budget stops the refresh loop when
// it runs low. Quiet series fill the remaining slots up to refreshLimit. On a
// non-futures step one quiet slot stays when live series fill the limit, so
// the quiet rotation never stops.
export function planSeriesRefresh(stale = [], refreshLimit = MAX_FEED_REFRESH, includeQuiet = false) {
  const limit = Math.max(0, Math.floor(Number(refreshLimit) || 0));
  const live = stale.filter((entry) => entry.liveSeries);
  const quiet = stale.filter((entry) => !entry.liveSeries);
  const quietSlots = Math.max(limit - live.length, includeQuiet && quiet.length > 0 ? 1 : 0);
  return [...live, ...quiet.slice(0, quietSlots)];
}

// Pick settlement series for one step. Open-bet series and series with a
// triggered paper add-on go first and share a cursor, with open-bet series
// ahead of paper add-ons. The rest rotate separately, so an open bet or a
// triggered paper add-on never falls behind optional series.
export function planSettlementSeries({
  series = [],
  openBetSeries = new Set(),
  triggeredPaperSeries = new Set(),
  stats = new Map(),
  openCursor = 0,
  cursor = 0,
  limit = SETTLE_SERIES_PER_STEP,
} = {}) {
  const openSet = new Set([...openBetSeries].filter(Boolean));
  const paperSet = new Set([...triggeredPaperSeries].filter(Boolean));
  const prioritySet = new Set([...openSet, ...paperSet]);
  const universe = new Set([...series, ...stats.keys(), ...prioritySet].filter(Boolean));
  const openList = [...prioritySet].sort((a, b) => {
    const ao = openSet.has(a) ? 0 : 1;
    const bo = openSet.has(b) ? 0 : 1;
    return ao - bo || a.localeCompare(b);
  });
  const openStart = modIndex(openCursor, openList.length);
  const openPicks = [];
  const openSlots = Math.min(Math.max(0, Number(limit) || 0), openList.length);
  for (let i = 0; i < openSlots; i += 1) openPicks.push(openList[(openStart + i) % openList.length]);
  const rest = [...universe]
    .filter((ticker) => !prioritySet.has(ticker))
    .sort((a, b) => {
      const sa = stats.get(a) || { missing: 0, oldest: "", unresolved: 0 };
      const sb = stats.get(b) || { missing: 0, oldest: "", unresolved: 0 };
      const missingDiff = Number(sb.missing > 0) - Number(sa.missing > 0);
      if (missingDiff) return missingDiff;
      if (sa.oldest && sb.oldest && sa.oldest !== sb.oldest) return sa.oldest < sb.oldest ? -1 : 1;
      if (sb.unresolved !== sa.unresolved) return sb.unresolved - sa.unresolved;
      return a.localeCompare(b);
    });
  const restStart = modIndex(cursor, rest.length);
  const restPicks = [];
  const restSlots = Math.min(Math.max(0, Number(limit) - openPicks.length), rest.length);
  for (let i = 0; i < restSlots; i += 1) restPicks.push(rest[(restStart + i) % rest.length]);
  return {
    openPicks,
    restPicks,
    picks: [...openPicks, ...restPicks],
    openStart,
    restStart,
    openLen: openList.length,
    restLen: rest.length,
  };
}

// Kalshi settles a market as yes, no or scalar. A scalar market pays part of
// a contract: settlement_value_dollars is the Yes payout per contract (for
// example 0.86), and No pays the rest (0.14).
export function settlementOf(market) {
  const result = (market.result || "").toLowerCase();
  if (result === "yes") return { result, yesValue: 1, label: "YES" };
  if (result === "no") return { result, yesValue: 0, label: "NO" };
  if (result !== "scalar") return null;
  const raw = market.settlement_value_dollars;
  if (raw === null || raw === undefined || raw === "") return null;
  const yesValue = Number(raw);
  if (!Number.isFinite(yesValue) || yesValue < 0 || yesValue > 1) return null;
  return { result, yesValue, label: `SCALAR ${yesValue}` };
}

export function settlementPayout(bet, settled) {
  const share = bet.side === "yes" ? settled.yesValue : 1 - settled.yesValue;
  return round(Number(bet.contracts) * share, 4);
}

const near = (a, b, tolerance) => {
  if (a === null || a === undefined) return b === null || b === undefined;
  if (b === null || b === undefined) return false;
  return Math.abs(Number(a) - Number(b)) <= tolerance;
};

let modelCache = { ts: 0, elo: new Map(), store: null };

export function resetLiveCache() {
  modelCache = { ts: 0, elo: new Map(), store: null };
}

function parseElo(rows) {
  const map = new Map();
  for (const row of rows) {
    map.set(`${row.player_key}|${row.tour}`, { rating: Number(row.rating), matches: Number(row.matches) });
  }
  return map;
}

function parseBot(settings) {
  const bot = {};
  if (settings.bot_state) {
    try {
      Object.assign(bot, JSON.parse(settings.bot_state) || {});
    } catch {
      // A corrupt state row starts a fresh one.
    }
  }
  return bot;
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

function tourForSeries(series) {
  const text = `${series.ticker || ""} ${series.title || ""}`.toLowerCase();
  return text.includes("women") || text.includes("wta") ? "WTA" : "ATP";
}

// Tennis filters from GET /search/filters_by_sport: competitions and scopes.
function tennisFilters(page) {
  const all = page && page.filters_by_sports;
  const tennis = all && (all.Tennis || all.tennis);
  if (!tennis) return null;
  return {
    competitions: Object.keys(tennis.competitions || {}),
    scopes: tennis.scopes || [],
  };
}

// GET /events?with_milestones=true returns one milestone per match. Link it to
// the event both ways (primary events and the main game event ticker).
function eventMilestoneMap(milestones, events) {
  const map = new Map();
  for (const milestone of milestones || []) {
    const id = milestone.id;
    if (!id) continue;
    const main = milestone.details && milestone.details.main_game_event_ticker;
    if (main) map.set(main, milestone);
    for (const ticker of milestone.primary_event_tickers || []) if (!map.has(ticker)) map.set(ticker, milestone);
    for (const ticker of milestone.related_event_tickers || []) if (!map.has(ticker)) map.set(ticker, milestone);
  }
  for (let i = 0; i < (milestones || []).length && i < (events || []).length; i += 1) {
    const event = events[i];
    if (event && !map.has(event.event_ticker)) map.set(event.event_ticker, milestones[i]);
  }
  return map;
}

// Keep only what the engine reads, so series_cache stays small. A raw Kalshi
// market carries long rules text on every row; the cache stores only the
// parsed tournament name and the price fields.
export function compactMarket(market) {
  if (!market) return null;
  const row = {
    ticker: market.ticker,
    event_ticker: market.event_ticker,
    status: market.status,
    yes_sub_title: market.yes_sub_title,
    no_sub_title: market.no_sub_title,
    title: market.title,
    yes_bid_dollars: market.yes_bid_dollars,
    yes_ask_dollars: market.yes_ask_dollars,
    no_ask_dollars: market.no_ask_dollars,
    last_price_dollars: market.last_price_dollars,
    volume_fp: market.volume_fp,
    volume_24h_fp: market.volume_24h_fp,
    open_interest_fp: market.open_interest_fp,
    yes_bid_size_fp: market.yes_bid_size_fp,
    yes_ask_size_fp: market.yes_ask_size_fp,
    expected_expiration_time: market.expected_expiration_time,
    close_time: market.close_time,
    occurrence_datetime: market.occurrence_datetime,
    _tournament_name:
      market._tournament_name || tournamentFromRules(market.rules_primary || market.rules || ""),
    _competition: market._competition,
    _milestone_id: market._milestone_id,
    _milestone_title: market._milestone_title,
    _start_time: market._start_time || market.occurrence_datetime,
    _milestone_status: market._milestone_status,
    _round: market._round,
    _tournament: market._tournament,
    _best_of: market._best_of,
    _competitor_id:
      market._competitor_id || (market.custom_strike && market.custom_strike.tennis_competitor) || null,
  };
  for (const key of Object.keys(row)) {
    if (row[key] === null || row[key] === undefined) delete row[key];
  }
  return row;
}

// Flatten nested event markets and attach milestone and event metadata.
function eventMarkets(page) {
  const events = page.events || [];
  const milestones = page.milestones || [];
  const msByEvent = eventMilestoneMap(milestones, events);
  const markets = [];
  for (const event of events) {
    const ms = msByEvent.get(event.event_ticker) || null;
    const msDetails = (ms && ms.details) || {};
    const competition = (event.product_metadata && event.product_metadata.competition) || null;
    for (const market of event.markets || []) {
      if (market.status !== "active") continue;
      markets.push(
        compactMarket({
          ...market,
          _competition: competition,
          _milestone_id: ms ? ms.id : null,
          _milestone_title: ms ? ms.title || "" : "",
          _start_time: ms ? ms.start_date : null,
          _milestone_status: msDetails.status || null,
          _round: msDetails.round || null,
          _tournament: msDetails.tournament_name || null,
          _best_of: msDetails.best_of ?? null,
          _competitor_id: (market.custom_strike && market.custom_strike.tennis_competitor) || null,
        })
      );
    }
  }
  return markets;
}

function healthFrom(bot, settings) {
  const last = bot.last_cycle || settings.last_cycle || null;
  const seconds = last ? (Date.now() - Date.parse(last)) / 1000 : null;
  return {
    ok: seconds !== null && seconds < 300,
    seed_pending: Number(bot.seed_pending || 0),
    priced_markets: Number(bot.priced_markets || 0),
    unrated_markets: Number(bot.unrated_markets || 0),
    last_cycle: last,
    cycles: Number(bot.cycles || settings.cycles || 0),
    seconds_since_cycle: seconds === null ? null : Math.round(seconds),
    last_error: bot.last_error || settings.last_error || null,
    paused: settings.paused === "1",
  };
}

// Price every match row. The market midpoint is the base probability; a
// fitted, shrunk skill difference moves it a little (see model.calibratedProb).
function priceMatches(data, futures, elo, store, skillWeight) {
  const futuresSkills = skillFromFutures(futures);
  const byEvent = new Map();
  for (const row of data.matches) {
    row.model_prob = null;
    row.skill_diff = null;
    row.market_prob = null;
    const eventKey = row.event_ticker || `${row.player}|${row.close_time}`;
    if (!byEvent.has(eventKey)) byEvent.set(eventKey, []);
    byEvent.get(eventKey).push(row);
  }
  for (const [, rows] of byEvent) {
    const names = [...new Set(rows.map((row) => row.player).filter(Boolean))];
    if (names.length < 2) continue;
    // Doubles pairs are not single players; leave them unpriced and unbettable.
    if (rows.some((row) => isDoublesRow(row))) continue;
    const rowOf = new Map(rows.filter((row) => row.player).map((row) => [row.player, row]));
    const tournament = rows.map((row) => row.milestone_tournament || row.tournament).find(Boolean) || null;
    const surface = surfaceFor(tournament, store ? store.names : null);
    for (const row of rows) {
      const opponent = names.find((name) => name !== row.player);
      if (!row.player || !opponent) continue;
      row.surface = surface;
      row.tournament = tournament;
      const skillA = skillFor(futuresSkills.skills, elo, row.player, row.tour);
      const skillB = skillFor(futuresSkills.skills, elo, opponent, row.tour);
      if (skillA === null || skillB === null) continue;
      // Remove the bid-ask spread: the two midpoints become one pair that adds
      // up to 100%.
      const ownMid = Number(row.mid);
      const oppMid = Number((rowOf.get(opponent) || {}).mid);
      let marketProb = null;
      if (ownMid > 0 && ownMid < 100 && oppMid > 0 && oppMid < 100) marketProb = ownMid / (ownMid + oppMid);
      else if (ownMid > 0 && ownMid < 100) marketProb = ownMid / 100;
      if (marketProb === null) continue;
      const ctxA = contextFor(store, row.player, row.tour, surface);
      const ctxB = contextFor(store, opponent, row.tour, surface);
      // ITF matches need archive history for both players before pricing/betting.
      if (isItfRow(row) && (!itfDataReady(ctxA) || !itfDataReady(ctxB))) continue;
      const adjustA = skillAdjustment(ctxA, h2hFor(store, row.player, opponent, row.tour));
      const adjustB = skillAdjustment(ctxB, h2hFor(store, opponent, row.player, row.tour));
      const strengthA = skillA + adjustA.adjust;
      const strengthB = skillB + adjustB.adjust;
      row.skill_diff = round(strengthA - strengthB, 6);
      row.market_prob = round(marketProb, 6);
      row.model_prob = calibratedProb(row.skill_diff, marketProb, skillWeight);
      row.adj = adjustA.adjust;
      row.signals = adjustA.signals.join(",");
      row.form = ctxA.form || null;
      row.fatigue = ctxA.fatigue || 0;
      row.rest_days = ctxA.rest_days;
      row.rank = ctxA.rank;
      row.injury = Boolean(ctxA.injury);
      // Full two-player comparison for the dashboard: stats, form, serve,
      // surface record, news and head-to-head.
      row.matchup = matchupFor(store, row.player, opponent, row.tour, surface);
    }
    // In-play win chance from the live score and the serve rates. The model
    // is attached to both rows for display and for the paper live logger.
    const liveState = rows.map((row) => row.live_state).find((item) => item && item.score);
    if (liveState) {
      const r1 = rows.find((row) => playerKey(row.player) === playerKey(liveState.p1)) || null;
      const r2 = rows.find((row) => playerKey(row.player) === playerKey(liveState.p2)) || null;
      if (r1 && r2) {
        const servePct = (row) => {
          const raw = row.matchup && row.matchup.me && row.matchup.me.serve && row.matchup.me.serve.overall
            ? row.matchup.me.serve.overall.serve_points_pct
            : null;
          if (raw === null || raw === undefined || raw === "") return 0.62;
          const value = Number(raw);
          return Number.isFinite(value) && value > 0 ? value / 100 : 0.62;
        };
        const [serve1, serve2] = liveServeRates(
          servePct(r1),
          servePct(r2),
          liveState.stats,
          LIVE_SERVE_PRIOR_POINTS
        );
        const p1 = liveWinProbability(liveState.score, {
          serveA: serve1,
          serveB: serve2,
          bestOf: Number(liveState.best_of) === 5 ? 5 : 3,
        });
        r1.live_model_prob = p1;
        r2.live_model_prob = round(1 - p1, 6);
      }
    }
  }
  const eloRated = [...elo.values()].filter((entry) => entry.matches >= ELO_MIN_MATCHES).length;
  const provisional = [...elo.values()].filter((entry) => entry.matches > 0 && entry.matches < ELO_MIN_MATCHES).length;
  let priced = 0;
  let unrated = 0;
  let doubles = 0;
  for (const row of data.matches || []) {
    if (/doubles/i.test(row.series || "")) doubles += 1;
    else if (row.model_prob === null || row.model_prob === undefined) unrated += 1;
    else priced += 1;
  }
  data.counts.priced_markets = priced;
  data.counts.unrated_markets = unrated;
  data.counts.doubles_markets = doubles;
  data.counts.singles_markets = priced + unrated;
  const pricedRows = (data.matches || []).filter((row) => row.model_prob !== null && row.model_prob !== undefined);
  data.counts.surface_known = pricedRows.filter((row) => row.surface).length;
  data.counts.signal_markets = pricedRows.filter((row) => row.signals).length;
  data.counts.surface_signals = pricedRows.filter((row) => (row.signals || "").includes("surface")).length;
  data.counts.fatigue_signals = pricedRows.filter((row) => (row.signals || "").includes("fatigue")).length;
  data.counts.injury_signals = pricedRows.filter((row) => (row.signals || "").includes("injury")).length;
  data.counts.h2h_signals = pricedRows.filter((row) => (row.signals || "").includes("h2h")).length;
  data.counts.form_signals = pricedRows.filter((row) => (row.signals || "").includes("form")).length;
  data.counts.serve_signals = pricedRows.filter((row) => (row.signals || "").includes("serve")).length;
  data.counts.matchup_ready = pricedRows.filter((row) => row.matchup).length;
  data.counts.form_known = pricedRows.filter((row) => row.form).length;
  data.counts.rated_players = futuresSkills.players + eloRated;
  data.counts.provisional_players = provisional;
  data.counts.skill_weight = skillWeight;
  data.counts.tournaments = futuresSkills.tournaments;
}

// Elo multi-row upserts: one statement per 500 players on Postgres, one
// statement per player on D1 / SQLite.
function eloStatements(env, changes, stamp) {
  const entries = [...changes.entries()];
  if (env.DB.kind !== "postgres") {
    return entries.map(([, row]) =>
      env.DB.prepare(
        `INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(player_key, tour) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at`
      ).bind(row.player_key, row.player, row.tour, row.rating, row.matches, stamp)
    );
  }
  const statements = [];
  for (let start = 0; start < entries.length; start += 500) {
    const part = entries.slice(start, start + 500).map(([, row]) => row);
    const values = part.map(() => "(?, ?, ?, ?, ?, ?)").join(", ");
    const args = [];
    for (const row of part) args.push(row.player_key, row.player, row.tour, row.rating, row.matches, stamp);
    statements.push(
      env.DB.prepare(
        `INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES ${values}
         ON CONFLICT(player_key, tour) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at`
      ).bind(...args)
    );
  }
  return statements;
}

function settledEventStatements(env, rows) {
  if (!rows.length) return [];
  const single =
    "INSERT INTO settled_events(event_ticker, winner, loser, settled_at) VALUES (?, ?, ?, ?) " +
    "ON CONFLICT(event_ticker) DO UPDATE SET winner = excluded.winner, loser = excluded.loser, settled_at = excluded.settled_at";
  if (env.DB.kind !== "postgres") return rows.map((args) => env.DB.prepare(single).bind(...args));
  const statements = [];
  for (let start = 0; start < rows.length; start += 500) {
    const part = rows.slice(start, start + 500);
    const values = part.map(() => "(?, ?, ?, ?)").join(", ");
    statements.push(
      env.DB.prepare(
        `INSERT INTO settled_events(event_ticker, winner, loser, settled_at) VALUES ${values} ` +
          "ON CONFLICT(event_ticker) DO UPDATE SET winner = excluded.winner, loser = excluded.loser, settled_at = excluded.settled_at"
      ).bind(...part.flat())
    );
  }
  return statements;
}

function recentStatements(env, rows) {
  if (!rows.length) return [];
  if (env.DB.kind !== "postgres") {
    return rows.map((args) =>
      env.DB.prepare("INSERT OR IGNORE INTO player_recent(player_key, tour, day, result) VALUES (?, ?, ?, ?)").bind(...args)
    );
  }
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

// Dated results for the fatigue and form signals (last 120 days).
function datedRows(played, tour) {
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
  return rows;
}

async function runCycleStep(env, { data, settings, bot, elo, store, stamp, now, cacheWrites, errors, btcFeed = null }) {
  if (settings.paused === "1") return { bot, summary: null };
  const last = Number(bot.last_cycle_ts || settings.last_cycle_ts || 0) || 0;
  if (now - last < CYCLE_SECONDS) return { bot, summary: null };

  // Only one request runs the cycle. The lock is an atomic conditional update;
  // the request that loses it returns without touching bets or the ledger.
  const lockToken = await acquireCycleLock(env, now, CYCLE_LOCK_SECONDS);
  if (lockToken === null) return { bot, summary: null };
  let lockReleased = false;
  try {
  // Re-read the minute gate while holding the lock. A request that started
  // just before the last cycle finished must not run a second cycle.
  const freshRows = await all(
    env,
    "SELECT key, value FROM settings WHERE key IN ('paused', 'bot_state', 'last_cycle_ts')"
  );
  const fresh = {};
  for (const row of freshRows) fresh[row.key] = row.value;
  const freshBot = parseBot(fresh);
  if (fresh.paused === "1") return { bot: freshBot, summary: null };
  const freshLast = Number(freshBot.last_cycle_ts || fresh.last_cycle_ts || 0) || 0;
  if (now - freshLast < CYCLE_SECONDS) return { bot: freshBot, summary: null };
  bot = freshBot;

  const next = { ...bot };
  next.last_cycle_ts = now;
  next.last_cycle = stamp;
  next.cycles = (Number(bot.cycles || settings.cycles || 0) || 0) + 1;
  next.predicted_at = Number(bot.predicted_at || settings.predicted_at || 0) || 0;
  next.live_predicted_at = Number(bot.live_predicted_at || settings.live_predicted_at || 0) || 0;
  next.snapshot_ts = Number(bot.snapshot_ts || settings.snapshot_ts || 0) || 0;

  // Claim this minute and persist refreshed price snapshots in one batch.
  await env.DB.batch([...cacheWrites, settingStatement(env, "bot_state", JSON.stringify(next))]);

  // Everything the cycle reads, in one more batch.
  const [seedRows, betRows, predRows, settledRows, balanceRows, paperAddonRows, chatPickRows] = await many(env, [
    ["SELECT ticker, ts, since, cursor FROM seed_series", []],
    ["SELECT * FROM bets ORDER BY id", []],
    [
      "SELECT market_ticker, event_ticker, tour, event_title, player, side_skill_diff, model_prob, market_price, market_prob, is_live, close_time, outcome FROM predictions",
      [],
    ],
    ["SELECT event_ticker FROM settled_events", []],
    ["SELECT balance FROM ledger ORDER BY id DESC LIMIT 1", []],
    ["SELECT * FROM paper_addons ORDER BY id", []],
    ["SELECT event_ticker, player, strategy, exit_policy, confidence, reason, created_at FROM chat_picks", []],
  ]);

  const writes = [];
  const addLog = (level, message) => writes.push(logStatement(env, level, message, stamp));
  const eloChanges = new Map();
  const recentRows = [];
  const settleElo = (name, tour, rating, matches) => {
    const pk = playerKey(name);
    elo.set(`${pk}|${tour}`, { rating, matches });
    eloChanges.set(`${pk}|${tour}`, { player_key: pk, player: name, tour, rating, matches });
  };

  const seedMap = new Map(seedRows.map((row) => [row.ticker, row]));
  const settledSet = new Set(settledRows.map((row) => row.event_ticker));
  const predByTicker = new Map(predRows.map((row) => [row.market_ticker, row]));
  const paperAddonByEvent = new Map(
    (paperAddonRows || []).map((row) => [`${row.rule}|${row.event_ticker}`, row])
  );
  // Paused add-ons stop watching at once. When the master switch is off, all
  // watching rows stop, except the active heavy-dip strategy watchers. Triggered
  // and settled rows stay.
  for (const [key, watcher] of [...paperAddonByEvent.entries()]) {
    const keepDip =
      (HEAVY_DIP_ENABLED && watcher.rule === HEAVY_DIP_RULE) ||
      (MODERATE_DIP_ENABLED && watcher.rule === MODERATE_DIP_RULE);
    if (
      watcher.status === "watching" &&
      !keepDip &&
      (!PAPER_WATCHERS_ENABLED || PAPER_ADDON_PAUSED_RULES.includes(watcher.rule))
    ) {
      paperAddonByEvent.delete(key);
      writes.push(env.DB.prepare("DELETE FROM paper_addons WHERE id = ? AND status = 'watching'").bind(watcher.id));
    }
  }
  const chatPickByEvent = new Map((chatPickRows || []).map((row) => [row.event_ticker, row]));
  // Fit the skill tilt on every resolved prediction. The prior shrinks the
  // weight toward zero, so a noisy sample cannot create a large made-up edge.
  const skillFit = fitSkillWeight(predRows);
  next.skill_weight = skillFit.weight;
  next.skill_raw = skillFit.raw;
  next.skill_t = skillFit.t;
  next.skill_fit_n = skillFit.n;
  const previousWeight = Number(bot.skill_weight ?? 0);
  if (skillFit.n >= 60 && Math.abs(skillFit.weight - previousWeight) >= 0.02) {
    addLog(
      "info",
      `Model skill weight ${skillFit.weight.toFixed(2)} (raw ${skillFit.raw.toFixed(2)}, t ${skillFit.t.toFixed(2)}, n=${skillFit.n})`
    );
  }
  const storedPrice = new Map(predRows.map((row) => [row.market_ticker, row.market_price]));
  const storedProb = new Map(predRows.map((row) => [row.market_ticker, row.model_prob]));
  const marks = new Map((data.matches || []).map((row) => [row.ticker, row.mid]));
  const matchesByTicker = new Map((data.matches || []).map((row) => [row.ticker, row]));
  let balance = balanceRows.length ? Number(balanceRows[0].balance) : STARTING_BANKROLL;

  // --- cancel open bets when betting is off, or from old swing rules ---
  // With BETS_ENABLED false, every open bet is cancelled and its stake is
  // returned, so no position stays live while the bot is paused. Old swing
  // rules are cancelled in the same way when betting is on.
  let swingCancelled = 0;
  let betsCancelled = 0;
  for (const bet of betRows) {
    if (bet.status !== "open") continue;
    const legacy = isLegacySwingRule(bet.model_version);
    if (BETS_ENABLED && !legacy) continue;
    const stake = round(Number(bet.cost) + Number(bet.fee), 4);
    balance = round(balance + stake, 4);
    bet.status = "cancelled";
    bet.payout = stake;
    bet.pnl = 0;
    bet.settled_at = stamp;
    writes.push(
      env.DB.prepare(
        "UPDATE bets SET status = 'cancelled', payout = ?, pnl = 0, settled_at = ? WHERE id = ? AND status = 'open'"
      ).bind(stake, stamp, bet.id)
    );
    writes.push(
      ledgerStatement(env, {
        ts: stamp,
        kind: "cancel",
        amount: stake,
        balance,
        note: BETS_ENABLED
          ? `Cancelled old swing bet #${bet.id} ${bet.player}`
          : `Cancelled bet #${bet.id} ${bet.player} (betting off)`,
        eventKey: `cancel:${bet.id}`,
      })
    );
    addLog(
      "settle",
      `${BETS_ENABLED ? "SWING CANCEL" : "BET CANCEL"} ${bet.event_title} | ` +
        `${bet.side.toUpperCase()} ${bet.player} -> CANCELLED | ` +
        `refunded $${stake.toFixed(2)} | balance $${balance.toFixed(2)}`
    );
    if (legacy) swingCancelled += 1;
    betsCancelled += 1;
  }

  // --- settle finished matches ---
  // Kalshi marks a finished market with a result and moves it out of the open
  // list, while the market close_time of an active market is only the outer
  // deadline. So read the newest settled markets of a few series each step
  // (rotating through the series) and settle every stored prediction and open
  // bet that has a result. A match that ends early or late is caught on the
  // next sweep.
  const openBets = betRows.filter((bet) => bet.status === "open");
  const prefixOf = (eventTicker) => String(eventTicker || "").split("-")[0];
  const seriesTitles = new Map((data.series || []).map((item) => [item.ticker, item.title || item.ticker]));
  const activeEvents = new Set((data.matches || []).map((row) => row.event_ticker).filter(Boolean));
  const eventDay = (eventTicker) => {
    const match = String(eventTicker || "").match(/-(\d{2})([A-Z]{3})(\d{2})/);
    if (!match) return "";
    const month = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"].indexOf(match[2]);
    return month < 0 ? "" : `20${match[3]}-${String(month + 1).padStart(2, "0")}-${match[1]}`;
  };
  const openBetSeries = new Set(openBets.map((bet) => prefixOf(bet.event_ticker)));
  const stats = new Map();
  for (const row of predRows) {
    if (row.outcome !== null && row.outcome !== undefined) continue;
    const ticker = prefixOf(row.event_ticker);
    if (!ticker) continue;
    if (!stats.has(ticker)) stats.set(ticker, { ticker, unresolved: 0, missing: 0, oldest: "" });
    const entry = stats.get(ticker);
    entry.unresolved += 1;
    const day = eventDay(row.event_ticker);
    if (day && (!entry.oldest || day < entry.oldest)) entry.oldest = day;
    if (row.event_ticker && !activeEvents.has(row.event_ticker)) entry.missing += 1;
  }
  const knownSeries = new Set((data.series || []).map((item) => item.ticker));
  // Paper add-on watcher series must be swept too, even when they have no
  // prediction or open bet left to keep them in the rotation. A triggered
  // add-on goes in the first group, so its paper result settles at once.
  const paperSeries = new Set(
    [...paperAddonByEvent.values()]
      .filter((row) => row.status === "watching" || row.status === "triggered")
      .map((row) => prefixOf(row.event_ticker))
      .filter(Boolean)
  );
  const triggeredPaperSeries = new Set(
    [...paperAddonByEvent.values()]
      .filter((row) => row.status === "triggered")
      .map((row) => prefixOf(row.event_ticker))
      .filter(Boolean)
  );
  // Open-bet series and triggered paper add-on series go first and use their
  // own rotation. The rest rotate separately, so an open bet or a triggered
  // paper add-on can never fall behind optional series.
  const plan = planSettlementSeries({
    series: [...knownSeries, ...stats.keys(), ...paperSeries],
    openBetSeries,
    triggeredPaperSeries,
    stats,
    openCursor: next.open_settle_cursor,
    cursor: next.settle_cursor,
    limit: SETTLE_SERIES_PER_STEP,
  });

  let settled = 0;
  let swingClosed = 0;
  let resolvedPredictions = 0;
  let learned = 0;
  let openTried = 0;
  let restTried = 0;
  for (let pickIndex = 0; pickIndex < plan.picks.length; pickIndex += 1) {
    const seriesTicker = plan.picks[pickIndex];
    if (budgetLeft() < 1) break;
    if (pickIndex < plan.openPicks.length) openTried += 1;
    else restTried += 1;
    let markets;
    try {
      const page = await getJson("/markets", { series_ticker: seriesTicker, status: "settled", limit: 1000 });
      markets = page.markets || [];
    } catch (err) {
      errors.push(`settle ${seriesTicker}: ${err.message}`);
      continue;
    }
    const tour = /wta|women/i.test(`${seriesTicker} ${seriesTitles.get(seriesTicker) || ""}`) ? "WTA" : "ATP";
    const byEvent = new Map();
    for (const market of markets) {
      const settledMarket = settlementOf(market);
      if (!settledMarket) continue;
      // Settle the paper-mode add-on log row for this market. No bets or ledger.
      for (const watcher of paperAddonByEvent.values()) {
        if (watcher.market_ticker !== market.ticker) continue;
        if (watcher.status !== "watching" && watcher.status !== "triggered") continue;
        // The swing and rollover watchers are only frozen pre-match
        // references. The main bets book settles the trade, so mark the
        // reference done with no paper P&L.
        if (
          watcher.rule === PAPER_SWING_RULE ||
          watcher.rule === ROLLOVER_RULE ||
          watcher.rule === HEAVY_DIP_RULE ||
          watcher.rule === MODERATE_DIP_RULE ||
          HEAVY_DIP_LEGACY_RULES.includes(watcher.rule) ||
          MODERATE_DIP_LEGACY_RULES.includes(watcher.rule)
        ) {
          const nextStatus = watcher.status === "triggered" ? "settled" : "no_trigger";
          watcher.status = nextStatus;
          watcher.outcome = round(settledMarket.yesValue, 6);
          watcher.settled_at = stamp;
          writes.push(
            env.DB.prepare(
              "UPDATE paper_addons SET status = ?, outcome = ?, settled_at = ? WHERE id = ? AND status IN ('watching', 'triggered')"
            ).bind(nextStatus, watcher.outcome, stamp, watcher.id)
          );
          continue;
        }
        const result = paperAddonResult(watcher, settledMarket.yesValue);
        if (!result) continue;
        watcher.status = result.status;
        watcher.outcome = result.outcome;
        watcher.win = result.win;
        watcher.pnl = result.pnl;
        watcher.settled_at = stamp;
        writes.push(
          env.DB.prepare(
            "UPDATE paper_addons SET status = ?, outcome = ?, win = ?, pnl = ?, settled_at = ? WHERE id = ? AND status IN ('watching', 'triggered')"
          ).bind(result.status, result.outcome, result.win, result.pnl, stamp, watcher.id)
        );
        if (result.status === "settled") {
          const won = result.win >= 1 ? "won" : result.win <= 0 ? "lost" : `partial ${result.win}`;
          const label =
            watcher.rule === PAPER_GULIN_RULE
              ? "PAPER GULIN"
              : watcher.rule === PAPER_GULIN_DOUBLES_RULE
                ? "PAPER GULIN DOUBLES"
                : watcher.rule === PAPER_PREMATCH_RULE
                  ? "PAPER PREMATCH"
                  : watcher.rule === PAPER_PREMATCH_DOUBLES_RULE
                    ? "PAPER PREMATCH DOUBLES"
                    : watcher.rule === PAPER_SET1_RULE
                      ? "PAPER SET 1"
                      : watcher.rule === PAPER_SET1_UNDERDOG_RULE
                        ? "PAPER SET 1 UNDERDOG"
                        : watcher.rule === PAPER_UNDERDOG_RULE
                          ? "PAPER UNDERDOG"
                          : watcher.rule === PAPER_LIVE_SCORE_RULE
                            ? "PAPER LIVE SCORE"
                            : watcher.rule === PAPER_LIVE_HIGH_FAV_RULE
                              ? "PAPER LIVE HIGH-FAV"
                              : "PAPER ADD-ON";
          addLog(
            "info",
            `${label} SETTLED ${watcher.event_title || watcher.event_ticker}: ${String(watcher.side || "yes").toUpperCase()} ${watcher.player} ` +
              `${won} at ${watcher.trigger_ask}c | paper P&L ${result.pnl >= 0 ? "+" : ""}$${Number(result.pnl).toFixed(2)} (no bet placed)`
          );
        }
      }
      const pred = predByTicker.get(market.ticker);
      if (pred && (pred.outcome === null || pred.outcome === undefined)) {
        pred.outcome = round(settledMarket.yesValue, 6);
        resolvedPredictions += 1;
        writes.push(
          env.DB.prepare(
            "UPDATE predictions SET outcome = ?, resolved_at = ? WHERE market_ticker = ? AND outcome IS NULL"
          ).bind(pred.outcome, stamp, market.ticker)
        );
      }
      for (const bet of openBets) {
        if (bet.status !== "open" || bet.market_ticker !== market.ticker) continue;
        const payout = settlementPayout(bet, settledMarket);
        const pnl = round(payout - bet.cost - bet.fee, 4);
        balance = round(balance + payout, 4);
        bet.status = "settled";
        bet.payout = payout;
        bet.pnl = pnl;
        bet.settled_at = stamp;
        const outcomeText = payout <= 0 ? "lost" : payout >= Number(bet.contracts) ? "won" : "partial";
        writes.push(
          env.DB.prepare(
            "UPDATE bets SET status = 'settled', payout = ?, pnl = ?, settled_at = ? WHERE id = ? AND status = 'open'"
          ).bind(payout, pnl, stamp, bet.id)
        );
        writes.push(
          ledgerStatement(env, {
            ts: stamp,
            kind: "settle",
            amount: payout,
            balance,
            note: `Bet #${bet.id} ${settledMarket.label} ${outcomeText} ${bet.player}`,
            eventKey: `close:${bet.id}`,
          })
        );
        addLog(
          "settle",
          `SETTLED ${bet.event_title} | ${bet.side.toUpperCase()} ${bet.player} -> ${settledMarket.label} | P&L ${
            pnl >= 0 ? "+" : ""
          }${pnl.toFixed(2)} | balance $${balance.toFixed(2)}`
        );
        settled += 1;
        if (isPaperSwingRule(bet.model_version)) swingClosed += 1;
      }
      const eventTicker = market.event_ticker || market.ticker;
      if (!byEvent.has(eventTicker)) byEvent.set(eventTicker, []);
      byEvent.get(eventTicker).push(market);
    }
    // Only tennis match series feed match Elo. Set-winner markets and other
    // series (for example the BTC 15-minute windows) are never players.
    if (!/MATCH/i.test(seriesTicker)) continue;
    // Learn one result per finished event (singles only: doubles pairs are not players).
    for (const [eventTicker, eventMarkets] of byEvent) {
      if (settledSet.has(eventTicker)) continue;
      if (/doubles/i.test(`${seriesTicker} ${seriesTitles.get(seriesTicker) || ""} ${eventTicker}`)) continue;
      const winners = eventMarkets
        .filter((market) => (market.result || "").toLowerCase() === "yes")
        .map(playerName)
        .filter(Boolean);
      const losers = eventMarkets
        .filter((market) => (market.result || "").toLowerCase() === "no")
        .map(playerName)
        .filter(Boolean);
      if (winners.length !== 1 || losers.length !== 1) continue;
      // Elo is learned from recent results only (history comes from the seed),
      // and only a few events per step, so one sweep stays small.
      const closedAt = Date.parse(String(eventMarkets[0].close_time || "")) / 1000;
      if (!Number.isFinite(closedAt) || now - closedAt > 2 * 86400) continue;
      if (learned >= 12) break;
      learned += 1;
      settledSet.add(eventTicker);
      const wk = playerKey(winners[0]);
      const lk = playerKey(losers[0]);
      const winnerRow = elo.get(`${wk}|${tour}`) || { rating: ELO_START, matches: 0 };
      const loserRow = elo.get(`${lk}|${tour}`) || { rating: ELO_START, matches: 0 };
      const expected = 1 / (1 + 10 ** ((loserRow.rating - winnerRow.rating) / 400));
      settleElo(winners[0], tour, winnerRow.rating + ELO_K * (1 - expected), winnerRow.matches + 1);
      settleElo(losers[0], tour, loserRow.rating - ELO_K * (1 - expected), loserRow.matches + 1);
      writes.push(
        env.DB.prepare(
          "INSERT INTO settled_events(event_ticker, winner, loser, settled_at) VALUES (?, ?, ?, ?) " +
            "ON CONFLICT(event_ticker) DO UPDATE SET winner = excluded.winner, loser = excluded.loser, settled_at = excluded.settled_at"
        ).bind(eventTicker, winners[0], losers[0], stamp)
      );
      const day = String(eventMarkets[0].close_time || stamp).slice(0, 10);
      recentRows.push([wk, tour, day, "W"], [lk, tour, day, "L"]);
      addLog("info", `Elo updated: ${winners[0]} beat ${losers[0]} (${tour})`);
    }
  }
  next.open_settle_cursor = advanceSettlementCursor(plan.openStart, openTried, plan.openLen);
  next.settle_cursor = advanceSettlementCursor(plan.restStart, restTried, plan.restLen);
  next.settled_total = (Number(next.settled_total) || 0) + settled;

  // --- close legacy fake-edge bets ---
  // Only bets from before the versioned model (no model_version at all) are
  // closed here. Versioned open bets hold to settlement under the new rules.
  let legacyClosed = 0;
  for (const bet of betRows) {
    if (bet.status !== "open") continue;
    if (bet.model_version) continue;
    const row = matchesByTicker.get(bet.market_ticker);
    const cents = row ? exitCents(bet, row) : null;
    const stake = round(Number(bet.cost) + Number(bet.fee), 4);
    let proceeds;
    let pnl;
    let status;
    let note;
    if (cents !== null && cents > 0) {
      const fee = round(feeCents(cents, Number(bet.contracts)) / 100, 4);
      proceeds = round(Math.max(0, (Number(bet.contracts) * cents) / 100 - fee), 4);
      pnl = round(proceeds - stake, 4);
      status = "sold";
      note = `Closed legacy bet #${bet.id} at ${Math.round(cents)}c`;
    } else {
      proceeds = stake;
      pnl = 0;
      status = "void";
      note = `Voided legacy bet #${bet.id}: no live price, stake returned`;
    }
    balance = round(balance + proceeds, 4);
    bet.status = status;
    bet.payout = proceeds;
    bet.pnl = pnl;
    bet.settled_at = stamp;
    writes.push(
      env.DB.prepare("UPDATE bets SET status = ?, payout = ?, pnl = ?, settled_at = ? WHERE id = ? AND status = 'open'").bind(
        status,
        proceeds,
        pnl,
        stamp,
        bet.id
      )
    );
    writes.push(
      ledgerStatement(env, {
        ts: stamp,
        kind: "close",
        amount: proceeds,
        balance,
        note,
        eventKey: `close:${bet.id}`,
      })
    );
    addLog(
      "settle",
      `LEGACY CLOSE ${bet.event_title} | ${bet.side.toUpperCase()} ${bet.player} -> ${status.toUpperCase()} | P&L ${
        pnl >= 0 ? "+" : ""
      }${pnl.toFixed(2)} | balance $${balance.toFixed(2)}`
    );
    legacyClosed += 1;
  }

  // --- grow the Elo history seed ---
  let seededPlayers = 0;
  let seedSeriesCount = 0;
  let seedCandidates = 0;
  try {
    if (!settings.recent_backfill) {
      writes.push(env.DB.prepare("UPDATE seed_series SET ts = 0, cursor = NULL").bind());
      writes.push(settingStatement(env, "recent_backfill", "1"));
      for (const row of seedMap.values()) {
        row.ts = 0;
        row.cursor = null;
      }
    }
    // Series that finished the live settled pages move on to the archived
    // history (GET /historical/markets), which holds matches before the cutoff.
    if (!settings.historical_backfill) {
      writes.push(env.DB.prepare("UPDATE seed_series SET ts = 0, cursor = 'h:' WHERE cursor = ''").bind());
      writes.push(settingStatement(env, "historical_backfill", "1"));
      for (const row of seedMap.values()) {
        if (row.cursor === "") {
          row.cursor = "h:";
          row.ts = 0;
        }
      }
    }
    const unrated = new Map();
    for (const row of data.matches || []) {
      if (!row.series || /doubles/i.test(row.series)) continue;
      if (row.model_prob === null || row.model_prob === undefined) {
        unrated.set(row.series, (unrated.get(row.series) || 0) + 1);
      }
    }
    const candidates = (data.series || [])
      .filter((series) => {
        const text = `${series.ticker} ${series.title || ""}`.toLowerCase();
        if (text.includes("doubles")) return false;
        const row = seedMap.get(series.ticker);
        const ago = row ? now - Number(row.ts) : Infinity;
        const exhausted = Boolean(row && row.cursor === "");
        if (unrated.get(series.ticker)) return !exhausted && ago > SEED_RETRY;
        return !row || ago > SEED_TTL;
      })
      .map((series) => ({ series, weight: (unrated.get(series.ticker) || 0) * 10 }))
      .sort((a, b) => b.weight - a.weight)
      .map((entry) => entry.series);
    seedCandidates = candidates.length;

    for (const series of candidates.slice(0, SEED_SERIES_PER_STEP)) {
      if (budgetLeft() < 1) break;
      const ticker = series.ticker;
      const tour = /wta|women/i.test(`${ticker} ${series.title || ""}`) ? "WTA" : "ATP";
      const known = seedMap.get(ticker);
      const since = known && known.since ? known.since : "";
      const markets = [];
      const knownCursor = known && known.cursor !== null && known.cursor !== undefined ? known.cursor : null;
      let phase = knownCursor === "" ? "done" : knownCursor && knownCursor.startsWith("h:") ? "historical" : "live";
      let nextCursor = phase === "historical" ? knownCursor.slice(2) || null : knownCursor;
      let end = phase === "done";
      const seenTickers = new Set();
      const pages = Math.min(SEED_PAGES, Math.max(1, budgetLeft()));
      for (let page = 0; page < pages && phase !== "done"; page += 1) {
        if (budgetLeft() < 1) break;
        const answer = phase === "live"
          ? await getJson("/markets", {
              series_ticker: ticker,
              status: "settled",
              limit: 1000,
              cursor: nextCursor,
            })
          : await getJson("/historical/markets", {
              series_ticker: ticker,
              limit: 1000,
              cursor: nextCursor,
            });
        for (const market of answer.markets || []) {
          const keyTicker = market.ticker || `${market.event_ticker}|${market.yes_sub_title}`;
          if (seenTickers.has(keyTicker)) continue;
          seenTickers.add(keyTicker);
          markets.push(market);
        }
        nextCursor = answer.cursor || null;
        if (!nextCursor) {
          if (phase === "live") {
            phase = "historical";
            nextCursor = null;
          } else {
            phase = "done";
            end = true;
            break;
          }
        }
      }
      const mark = end || phase === "done" ? "" : phase === "historical" ? `h:${nextCursor || ""}` : nextCursor;
      seedMap.set(ticker, { ticker, ts: now, since, cursor: mark });
      if (!markets.length) {
        writes.push(
          env.DB.prepare(
            "INSERT INTO seed_series(ticker, ts, since, cursor) VALUES (?, ?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts, cursor = excluded.cursor"
          ).bind(ticker, now, since, mark)
        );
        continue;
      }
      const eventMap = new Map();
      for (const market of markets) {
        const result = (market.result || "").toLowerCase();
        if (result !== "yes" && result !== "no") continue;
        const key = market.event_ticker || market.ticker;
        const close = market.close_time || "";
        if (!eventMap.has(key)) eventMap.set(key, { key, close, rows: [] });
        const entry = eventMap.get(key);
        if (close > entry.close) entry.close = close;
        entry.rows.push({ name: playerName(market), result });
      }
      const played = [...eventMap.values()]
        .filter((entry) => entry.rows.length === 2 && entry.rows[0].result !== entry.rows[1].result)
        .sort((a, b) => String(a.close).localeCompare(String(b.close)));
      const fresh = played.filter((entry) => !settledSet.has(entry.key) && !(since && entry.close <= since));
      const recent = datedRows(played, tour);
      if (!fresh.length) {
        writes.push(
          env.DB.prepare(
            "INSERT INTO seed_series(ticker, ts, since, cursor) VALUES (?, ?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts, cursor = excluded.cursor"
          ).bind(ticker, now, since, mark)
        );
        if (recent.length) {
          recentRows.push(...recent);
          addLog("info", `Dated results: ${played.length} recent ${ticker} matches stored`);
        }
        continue;
      }
      const names = new Map();
      for (const event of fresh) {
        for (const entry of event.rows) {
          if (entry.name) names.set(playerKey(entry.name), entry.name);
        }
      }
      const learnedRows = [];
      for (const event of fresh) {
        const [a, b] = event.rows;
        if (!a.name || !b.name) continue;
        const winner = a.result === "yes" ? a : b;
        const loser = a.result === "yes" ? b : a;
        const wk = playerKey(winner.name);
        const lk = playerKey(loser.name);
        const winnerRow = elo.get(`${wk}|${tour}`) || { rating: ELO_START, matches: 0 };
        const loserRow = elo.get(`${lk}|${tour}`) || { rating: ELO_START, matches: 0 };
        const expected = 1 / (1 + 10 ** ((loserRow.rating - winnerRow.rating) / 400));
        winnerRow.rating += ELO_K * (1 - expected);
        winnerRow.matches += 1;
        loserRow.rating -= ELO_K * (1 - expected);
        loserRow.matches += 1;
        elo.set(`${wk}|${tour}`, winnerRow);
        elo.set(`${lk}|${tour}`, loserRow);
        eloChanges.set(`${wk}|${tour}`, { player_key: wk, player: names.get(wk) || winner.name, tour, rating: winnerRow.rating, matches: winnerRow.matches });
        eloChanges.set(`${lk}|${tour}`, { player_key: lk, player: names.get(lk) || loser.name, tour, rating: loserRow.rating, matches: loserRow.matches });
        learnedRows.push([event.key, winner.name, loser.name, stamp]);
        settledSet.add(event.key);
      }
      writes.push(...settledEventStatements(env, learnedRows));
      recentRows.push(...recent);
      writes.push(
        env.DB.prepare(
          "INSERT INTO seed_series(ticker, ts, since, cursor) VALUES (?, ?, ?, ?) ON CONFLICT(ticker) DO UPDATE SET ts = excluded.ts, since = excluded.since, cursor = excluded.cursor"
        ).bind(ticker, now, since, mark)
      );
      addLog(
        "info",
        `Elo seeded from ${fresh.length} settled ${ticker} matches: ${names.size} ${tour} players, ${
          played.length
        } dated results stored (${unrated.get(ticker) || 0} open markets waiting)`
      );
      seededPlayers += names.size;
      seedSeriesCount += 1;
      next.seed_done = seedMap.size;
    }
    next.seed_done = seedMap.size;
    next.seed_total = (data.series || []).filter((series) => !/doubles/i.test(`${series.ticker} ${series.title || ""}`)).length;
    next.seed_pending = seedCandidates;
    if (seededPlayers) next.predicted_at = 0;
  } catch (err) {
    errors.push(`elo seed: ${err.message}`);
  }

  // --- record the closing line for pre-match bets ---
  // The closing line is the de-vigged mid price of the bet's side when the
  // match goes live. Closing line value (CLV) is close_cents minus the entry
  // price in cents. A steady positive CLV shows the model beats the closing
  // market, which maps closely to profit. Use it before any stake raise.
  for (const bet of betRows) {
    if (bet.status !== "open") continue;
    if (Number(bet.is_live || 0) === 1) continue;
    if (!bet.model_version) continue;
    if (bet.close_cents !== null && bet.close_cents !== undefined) continue;
    const row = matchesByTicker.get(bet.market_ticker);
    if (!row || !row.live) continue;
    const mid = row.mid === null || row.mid === undefined ? null : Number(row.mid);
    if (mid === null || !Number.isFinite(mid)) continue;
    const closeCents = bet.side === "yes" ? round(mid, 2) : round(100 - mid, 2);
    bet.close_cents = closeCents;
    writes.push(env.DB.prepare("UPDATE bets SET close_cents = ? WHERE id = ?").bind(closeCents, bet.id));
  }

  // --- record exit marks for all open bets ---
  // Every open bet records its current mark and best mark for the board.
  // Only swing bets may sell early (see swingExitDecision); all other bets
  // hold to settlement. The current KXBTC15M quote is used for BTC bets.
  let sold = 0;
  for (const bet of betRows) {
    if (bet.status !== "open") continue;
    const isSwing = isPaperSwingRule(bet.model_version);
    let row = matchesByTicker.get(bet.market_ticker);
    if (!row && btcFeed && btcFeed.window && btcFeed.window.ticker === bet.market_ticker) {
      row = btcFeed.window;
    }
    if (!row) continue;
    const modelProb = row.model_prob === undefined ? storedProb.get(bet.market_ticker) : row.model_prob;
    const decision = exitDecision(bet, row, modelProb, now);
    if (decision.cents === null) continue;
    // Remember the exit price for momentum and the best price for the trail.
    if (bet.last_cents !== decision.lastCents || bet.peak_cents !== decision.peakCents) {
      bet.last_cents = decision.lastCents;
      bet.peak_cents = decision.peakCents;
      writes.push(
        env.DB.prepare("UPDATE bets SET last_cents = ?, peak_cents = ? WHERE id = ?").bind(
          decision.lastCents,
          decision.peakCents,
          bet.id
        )
      );
    }
    if (!decision.sell) continue;
    const fee = round(feeCents(decision.cents, Number(bet.contracts)) / 100, 4);
    const proceeds = round(decision.value - fee, 4);
    const pnl = round(proceeds - bet.cost - bet.fee, 4);
    balance = round(balance + proceeds, 4);
    bet.status = "sold";
    bet.payout = proceeds;
    bet.pnl = pnl;
    bet.settled_at = stamp;
    writes.push(
      env.DB.prepare(
        "UPDATE bets SET status = 'sold', payout = ?, pnl = ?, settled_at = ? WHERE id = ? AND status = 'open'"
      ).bind(proceeds, pnl, stamp, bet.id)
    );
    writes.push(
      ledgerStatement(env, {
        ts: stamp,
        kind: "sell",
        amount: proceeds,
        balance,
        note: `Sold #${bet.id} ${bet.side.toUpperCase()} ${bet.player} at ${Math.round(decision.cents)}c (${decision.reason})`,
        eventKey: `close:${bet.id}`,
      })
    );
    addLog(
      "settle",
      `${decision.reason.toUpperCase()} ${bet.event_title} | sold ${bet.side.toUpperCase()} ${bet.player} @ ${Math.round(
        decision.cents
      )}c (${(decision.ret * 100).toFixed(0)}%) | P&L ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} | balance $${balance.toFixed(2)}`
    );
    sold += 1;
    if (isSwing) swingClosed += 1;
  }

  // --- store the model price of open matches (changed rows only) ---
  // All rows are checked every hour; live rows every 5 minutes, so the
  // prediction table holds live calls and their price as the match runs.
  const publishedAt = Number(next.predicted_at) || 0;
  const livePublishedAt = Number(next.live_predicted_at) || 0;
  const fullDue = now - publishedAt >= PREDICT_SECONDS;
  const liveDue = now - livePublishedAt >= LIVE_PREDICT_SECONDS;
  if (fullDue || liveDue) {
    let written = 0;
    for (const row of data.matches || []) {
      if (!row.event_ticker || !row.player) continue;
      const isLive = row.live ? 1 : 0;
      if (!fullDue && !isLive) continue;
      const old = predByTicker.get(row.ticker);
      const oldLive = Number(old && old.is_live ? old.is_live : 0);
      const title = row.event_title || `${row.player} match`;
      if (
        old &&
        old.event_title === title &&
        old.player === row.player &&
        (old.close_time ?? null) === (row.close_time ?? null) &&
        near(old.side_skill_diff, row.skill_diff, 0.005) &&
        near(old.model_prob, row.model_prob, 0.002) &&
        near(old.market_price, row.mid, 0.5) &&
        oldLive === isLive
      ) {
        continue;
      }
      writes.push(
        env.DB.prepare(
          `INSERT INTO predictions(market_ticker, event_ticker, tour, event_title, player, opponent,
              side_skill_diff, model_prob, market_price, market_prob, is_live, close_time, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(market_ticker) DO UPDATE SET
              event_title = excluded.event_title, player = excluded.player, opponent = excluded.opponent,
              side_skill_diff = excluded.side_skill_diff, model_prob = excluded.model_prob,
              market_price = excluded.market_price, market_prob = excluded.market_prob,
              is_live = excluded.is_live,
              close_time = excluded.close_time, updated_at = excluded.updated_at`
        ).bind(
          row.ticker,
          row.event_ticker,
          row.tour,
          title,
          row.player,
          null,
          row.skill_diff,
          row.model_prob,
          row.mid,
          row.market_prob,
          isLive,
          row.close_time,
          stamp
        )
      );
      written += 1;
      predByTicker.set(row.ticker, {
        market_ticker: row.ticker,
        event_ticker: row.event_ticker,
        tour: row.tour,
        event_title: title,
        player: row.player,
        side_skill_diff: row.skill_diff,
        model_prob: row.model_prob,
        market_price: row.mid,
        market_prob: row.market_prob,
        is_live: isLive,
        close_time: row.close_time,
      });
      storedPrice.set(row.ticker, row.mid);
      storedProb.set(row.ticker, row.model_prob);
    }
    if (fullDue) next.predicted_at = now;
    if (liveDue) next.live_predicted_at = now;
    if (written) addLog("info", `Priced ${written} open tennis market(s)`);
  }

  // --- recalibrate stored predictions when the skill fit changes ---
  // Old rows held a coin-flip probability. Rewrite model_prob and market_prob
  // with the calibrated model so calibration and Brier stats reflect it.
  const storedWeight =
    bot.calibrated_weight === null || bot.calibrated_weight === undefined ? null : Number(bot.calibrated_weight);
  const needsBackfill =
    storedWeight === null ||
    Math.abs(storedWeight - skillFit.weight) >= 0.002 ||
    predRows.some(
      (row) =>
        row.market_price !== null &&
        row.market_price !== undefined &&
        (row.market_prob === null || row.market_prob === undefined)
    );
  if (needsBackfill) {
    const byEvent = new Map();
    for (const row of predRows) {
      if (!row.event_ticker) continue;
      if (!byEvent.has(row.event_ticker)) byEvent.set(row.event_ticker, []);
      byEvent.get(row.event_ticker).push(row);
    }
    let recalibrated = 0;
    for (const row of predRows) {
      const price = Number(row.market_price);
      if (!(price > 0 && price < 100)) continue;
      const peers = (byEvent.get(row.event_ticker) || []).filter(
        (item) =>
          item !== row &&
          item.market_price !== null &&
          item.market_price !== undefined &&
          Number(item.market_price) > 0 &&
          Number(item.market_price) < 100
      );
      const total = peers.reduce((sum, item) => sum + Number(item.market_price), price);
      const marketProb = round(peers.length ? price / total : price / 100, 6);
      if (row.side_skill_diff === null || row.side_skill_diff === undefined) continue;
      const modelProb = calibratedProb(row.side_skill_diff, marketProb, skillFit.weight);
      if (near(row.model_prob, modelProb, 0.0005) && near(row.market_prob, marketProb, 0.0005)) continue;
      row.model_prob = modelProb;
      row.market_prob = marketProb;
      storedProb.set(row.market_ticker, modelProb);
      writes.push(
        env.DB.prepare("UPDATE predictions SET model_prob = ?, market_prob = ? WHERE market_ticker = ?").bind(
          modelProb,
          marketProb,
          row.market_ticker
        )
      );
      recalibrated += 1;
    }
    next.calibrated_weight = skillFit.weight;
    if (recalibrated) {
      addLog("info", `Recalibrated ${recalibrated} predictions with skill weight ${skillFit.weight.toFixed(2)}`);
    }
  }

  // --- paper-mode loggers (no bets, no stakes, no ledger) ---
  // Rule 1: freeze the pre-match 90c+ favorite before the start, then log
  // the first live quote after minute 30 where the ask is at least 5c below
  // that pre-match mid while the live mid stays at least 50c and spread is
  // 5c or less. The old 70-79c add-on is paused in PAPER_ADDON_PAUSED_RULES.
  // Rule 2 (below): log the first pre-match quote whose real YES ask is 50-74c.
  // Rows settle with the match result.
  let paperTriggered = 0;
  const paperGroups = new Map();
  for (const row of data.matches || []) {
    if (!row.event_ticker) continue;
    if (!paperGroups.has(row.event_ticker)) paperGroups.set(row.event_ticker, []);
    paperGroups.get(row.event_ticker).push(row);
  }
  if (PAPER_WATCHERS_ENABLED) for (const [eventTicker, rows] of paperGroups) {
    const key = `${PAPER_ADDON_RULE}|${eventTicker}`;
    const existing = paperAddonByEvent.get(key);
    const ref = prematchFavorite(rows);
    const isLive = rows.some((row) => row.live);
    const bandOk = Boolean(ref) && inAddonBand(ref.pre_mid);
    if (bandOk && !isLive && ref.start_ms > now * 1000) {
      if (!existing) {
        const watcher = {
          rule: PAPER_ADDON_RULE,
          event_ticker: eventTicker,
          market_ticker: ref.market_ticker,
          tour: ref.tour,
          event_title: ref.event_title,
          player: ref.player,
          pre_mid: ref.pre_mid,
          pre_ask: ref.pre_ask,
          start_time: ref.start_time,
          recorded_at: stamp,
          status: "watching",
        };
        paperAddonByEvent.set(key, watcher);
        writes.push(
          env.DB.prepare(
            `INSERT INTO paper_addons(rule, event_ticker, market_ticker, tour, event_title, player,
                pre_mid, pre_ask, start_time, recorded_at, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'watching')`
          ).bind(
            watcher.rule,
            watcher.event_ticker,
            watcher.market_ticker,
            watcher.tour,
            watcher.event_title,
            watcher.player,
            watcher.pre_mid,
            watcher.pre_ask,
            watcher.start_time,
            watcher.recorded_at
          )
        );
      } else if (existing.status === "watching") {
        if (
          existing.market_ticker === ref.market_ticker &&
          existing.player === ref.player &&
          near(existing.pre_mid, ref.pre_mid, 0.01) &&
          near(existing.pre_ask, ref.pre_ask, 0.01) &&
          existing.start_time === ref.start_time &&
          existing.event_title === ref.event_title
        ) {
          continue;
        }
        existing.market_ticker = ref.market_ticker;
        existing.player = ref.player;
        existing.tour = ref.tour;
        existing.event_title = ref.event_title;
        existing.pre_mid = ref.pre_mid;
        existing.pre_ask = ref.pre_ask;
        existing.start_time = ref.start_time;
        writes.push(
          env.DB.prepare(
            `UPDATE paper_addons SET market_ticker = ?, tour = ?, event_title = ?, player = ?,
                pre_mid = ?, pre_ask = ?, start_time = ?
             WHERE id = ? AND status = 'watching'`
          ).bind(
            existing.market_ticker,
            existing.tour,
            existing.event_title,
            existing.player,
            existing.pre_mid,
            existing.pre_ask,
            existing.start_time,
            existing.id
          )
        );
      }
    } else if (existing && existing.status === "watching" && !isLive && ref && !inAddonBand(ref.pre_mid)) {
      // The favorite left the 90-99c band before the match started.
      paperAddonByEvent.delete(key);
      writes.push(env.DB.prepare("DELETE FROM paper_addons WHERE id = ? AND status = 'watching'").bind(existing.id));
    }
  }

  // Paper-only Gulin logger: freeze the pre-match favorite (higher mid, 50c or
  // more) before the start, then log one hypothetical 1-contract YES buy when
  // its live ask drops 20c or more below the pre-match mid. Holds to settlement.
  // Singles and doubles use the same filters under separate rule names.
  const gulinRules = [
    { rule: PAPER_GULIN_RULE, doubles: false },
    { rule: PAPER_GULIN_DOUBLES_RULE, doubles: true },
  ];
  if (PAPER_WATCHERS_ENABLED) for (const [eventTicker, rows] of paperGroups) {
    const allRef = prematchFavorite(rows, { allowDoubles: true });
    const isLive = rows.some((row) => row.live);
    for (const cfg of gulinRules) {
      const key = `${cfg.rule}|${eventTicker}`;
      const existing = paperAddonByEvent.get(key);
      const ref = allRef && Boolean(allRef.doubles) === cfg.doubles ? allRef : null;
      const bandOk = Boolean(ref) && ref.pre_mid >= PAPER_GULIN_MIN_PRE_MID;
      if (bandOk && !isLive && ref.start_ms > now * 1000) {
        if (!existing) {
          const watcher = {
            rule: cfg.rule,
            event_ticker: eventTicker,
            market_ticker: ref.market_ticker,
            tour: ref.tour,
            event_title: ref.event_title,
            player: ref.player,
            pre_mid: ref.pre_mid,
            pre_ask: ref.pre_ask,
            start_time: ref.start_time,
            recorded_at: stamp,
            status: "watching",
          };
          paperAddonByEvent.set(key, watcher);
          writes.push(
            env.DB.prepare(
              `INSERT INTO paper_addons(rule, event_ticker, market_ticker, tour, event_title, player,
                  pre_mid, pre_ask, start_time, recorded_at, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'watching')`
            ).bind(
              watcher.rule,
              watcher.event_ticker,
              watcher.market_ticker,
              watcher.tour,
              watcher.event_title,
              watcher.player,
              watcher.pre_mid,
              watcher.pre_ask,
              watcher.start_time,
              watcher.recorded_at
            )
          );
        } else if (existing.status === "watching") {
          if (
            existing.market_ticker === ref.market_ticker &&
            existing.player === ref.player &&
            near(existing.pre_mid, ref.pre_mid, 0.01) &&
            near(existing.pre_ask, ref.pre_ask, 0.01) &&
            existing.start_time === ref.start_time &&
            existing.event_title === ref.event_title
          ) {
            continue;
          }
          existing.market_ticker = ref.market_ticker;
          existing.player = ref.player;
          existing.tour = ref.tour;
          existing.event_title = ref.event_title;
          existing.pre_mid = ref.pre_mid;
          existing.pre_ask = ref.pre_ask;
          existing.start_time = ref.start_time;
          writes.push(
            env.DB.prepare(
              `UPDATE paper_addons SET market_ticker = ?, tour = ?, event_title = ?, player = ?,
                  pre_mid = ?, pre_ask = ?, start_time = ?
               WHERE id = ? AND status = 'watching'`
            ).bind(
              existing.market_ticker,
              existing.tour,
              existing.event_title,
              existing.player,
              existing.pre_mid,
              existing.pre_ask,
              existing.start_time,
              existing.id
            )
          );
        }
      } else if (
        existing &&
        existing.status === "watching" &&
        !isLive &&
        (!ref || ref.pre_mid < PAPER_GULIN_MIN_PRE_MID)
      ) {
        // The favorite left the band before the match started.
        paperAddonByEvent.delete(key);
        writes.push(env.DB.prepare("DELETE FROM paper_addons WHERE id = ? AND status = 'watching'").bind(existing.id));
      }
    }
  }

  // Freeze the pre-match favourite for every eligible singles match as a
  // watcher row in paper_addons. The strategy rules check their own price band
  // when they look for a live entry, so the bot watches every match that
  // appears on the board.
  const watcherRef = (rows, seriesList) => {
    if (!Array.isArray(rows) || !rows.length) return null;
    if (!seriesList.includes(String(rows[0].series || "").toUpperCase())) return null;
    return prematchFavorite(rows);
  };

  // Live dip watchers. Every eligible singles match gets a frozen pre-match
  // favourite reference for each enabled band: heavy at 96c or more, moderate
  // at 90c up to (not including) 92c. The main bets book opens a trade only
  // from 10 to 75 minutes after the start, when that favourite's live mid is
  // down enough, mid is 50c or more, spread is 5c or less and the live YES ask
  // is 5-95c. Hold to settlement.
  const dipRules = [];
  if (HEAVY_DIP_ENABLED) dipRules.push({ rule: HEAVY_DIP_RULE, preRef: heavyDipPreMatchRef });
  if (MODERATE_DIP_ENABLED) dipRules.push({ rule: MODERATE_DIP_RULE, preRef: moderateDipPreMatchRef });
  for (const { rule, preRef } of dipRules) for (const [eventTicker, rows] of paperGroups) {
    const key = `${rule}|${eventTicker}`;
    const existing = paperAddonByEvent.get(key);
    const ref = preRef(rows);
    const isLive = rows.some((row) => row.live);
    const bandOk = Boolean(ref) && ref.start_ms > now * 1000;
    if (bandOk && !isLive) {
      if (!existing) {
        const watcher = {
          rule,
          event_ticker: eventTicker,
          market_ticker: ref.market_ticker,
          tour: ref.tour,
          event_title: ref.event_title,
          player: ref.player,
          pre_mid: ref.pre_mid,
          pre_ask: ref.pre_ask,
          start_time: ref.start_time,
          recorded_at: stamp,
          status: "watching",
        };
        paperAddonByEvent.set(key, watcher);
        writes.push(
          env.DB.prepare(
            `INSERT INTO paper_addons(rule, event_ticker, market_ticker, tour, event_title, player,
                pre_mid, pre_ask, start_time, recorded_at, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'watching')`
          ).bind(
            watcher.rule,
            watcher.event_ticker,
            watcher.market_ticker,
            watcher.tour,
            watcher.event_title,
            watcher.player,
            watcher.pre_mid,
            watcher.pre_ask,
            watcher.start_time,
            watcher.recorded_at
          )
        );
      } else if (existing.status === "watching") {
        if (
          existing.market_ticker === ref.market_ticker &&
          existing.player === ref.player &&
          near(existing.pre_mid, ref.pre_mid, 0.01) &&
          near(existing.pre_ask, ref.pre_ask, 0.01) &&
          existing.start_time === ref.start_time &&
          existing.event_title === ref.event_title
        ) {
          continue;
        }
        existing.market_ticker = ref.market_ticker;
        existing.player = ref.player;
        existing.tour = ref.tour;
        existing.event_title = ref.event_title;
        existing.pre_mid = ref.pre_mid;
        existing.pre_ask = ref.pre_ask;
        existing.start_time = ref.start_time;
        writes.push(
          env.DB.prepare(
            `UPDATE paper_addons SET market_ticker = ?, tour = ?, event_title = ?, player = ?,
                pre_mid = ?, pre_ask = ?, start_time = ?
             WHERE id = ? AND status = 'watching'`
          ).bind(
            existing.market_ticker,
            existing.tour,
            existing.event_title,
            existing.player,
            existing.pre_mid,
            existing.pre_ask,
            existing.start_time,
            existing.id
          )
        );
      }
    } else if (existing && existing.status === "watching" && !isLive && !ref) {
      // The favourite left its pre-match band, or the group is no longer a
      // usable pre-match pair.
      paperAddonByEvent.delete(key);
      writes.push(env.DB.prepare("DELETE FROM paper_addons WHERE id = ? AND status = 'watching'").bind(existing.id));
    }
  }

  // OLD main favourite-dip rule (paused). Every eligible singles match has a
  // watcher with the frozen pre-match favourite. Kept for history only.
  if (PAPER_WATCHERS_ENABLED) for (const [eventTicker, rows] of paperGroups) {
    const key = `${PAPER_SWING_RULE}|${eventTicker}`;
    const existing = paperAddonByEvent.get(key);
    const ref = watcherRef(rows, PAPER_SWING_SERIES);
    const isLive = rows.some((row) => row.live);
    const bandOk = Boolean(ref) && ref.start_ms > now * 1000;
    if (bandOk && !isLive) {
      if (!existing) {
        const watcher = {
          rule: PAPER_SWING_RULE,
          event_ticker: eventTicker,
          market_ticker: ref.market_ticker,
          tour: ref.tour,
          event_title: ref.event_title,
          player: ref.player,
          pre_mid: ref.pre_mid,
          pre_ask: ref.pre_ask,
          start_time: ref.start_time,
          recorded_at: stamp,
          status: "watching",
        };
        paperAddonByEvent.set(key, watcher);
        writes.push(
          env.DB.prepare(
            `INSERT INTO paper_addons(rule, event_ticker, market_ticker, tour, event_title, player,
                pre_mid, pre_ask, start_time, recorded_at, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'watching')`
          ).bind(
            watcher.rule,
            watcher.event_ticker,
            watcher.market_ticker,
            watcher.tour,
            watcher.event_title,
            watcher.player,
            watcher.pre_mid,
            watcher.pre_ask,
            watcher.start_time,
            watcher.recorded_at
          )
        );
      } else if (existing.status === "watching") {
        if (
          existing.market_ticker === ref.market_ticker &&
          existing.player === ref.player &&
          near(existing.pre_mid, ref.pre_mid, 0.01) &&
          near(existing.pre_ask, ref.pre_ask, 0.01) &&
          existing.start_time === ref.start_time &&
          existing.event_title === ref.event_title
        ) {
          continue;
        }
        existing.market_ticker = ref.market_ticker;
        existing.player = ref.player;
        existing.tour = ref.tour;
        existing.event_title = ref.event_title;
        existing.pre_mid = ref.pre_mid;
        existing.pre_ask = ref.pre_ask;
        existing.start_time = ref.start_time;
        writes.push(
          env.DB.prepare(
            `UPDATE paper_addons SET market_ticker = ?, tour = ?, event_title = ?, player = ?,
                pre_mid = ?, pre_ask = ?, start_time = ?
             WHERE id = ? AND status = 'watching'`
          ).bind(
            existing.market_ticker,
            existing.tour,
            existing.event_title,
            existing.player,
            existing.pre_mid,
            existing.pre_ask,
            existing.start_time,
            existing.id
          )
        );
      }
    } else if (existing && existing.status === "watching" && !isLive && !ref) {
      // The match group is no longer a usable pre-match pair.
      paperAddonByEvent.delete(key);
      writes.push(env.DB.prepare("DELETE FROM paper_addons WHERE id = ? AND status = 'watching'").bind(existing.id));
    }
  }

  // Live rollover moneyline rule. Every eligible singles match has a watcher
  // with the frozen pre-match favourite. The live cycle buys the match
  // moneyline only when the favourite's pre-match mid is 85c or more and the
  // serve/down-one-point scenario occurs.
  if (PAPER_WATCHERS_ENABLED) for (const [eventTicker, rows] of paperGroups) {
    const key = `${ROLLOVER_RULE}|${eventTicker}`;
    const existing = paperAddonByEvent.get(key);
    const ref = watcherRef(rows, ROLLOVER_SERIES);
    const isLive = rows.some((row) => row.live);
    const bandOk = Boolean(ref) && ref.start_ms > now * 1000;
    if (bandOk && !isLive) {
      if (!existing) {
        const watcher = {
          rule: ROLLOVER_RULE,
          event_ticker: eventTicker,
          market_ticker: ref.market_ticker,
          tour: ref.tour,
          event_title: ref.event_title,
          player: ref.player,
          pre_mid: ref.pre_mid,
          pre_ask: ref.pre_ask,
          start_time: ref.start_time,
          recorded_at: stamp,
          status: "watching",
        };
        paperAddonByEvent.set(key, watcher);
        writes.push(
          env.DB.prepare(
            `INSERT INTO paper_addons(rule, event_ticker, market_ticker, tour, event_title, player,
                pre_mid, pre_ask, start_time, recorded_at, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'watching')`
          ).bind(
            watcher.rule,
            watcher.event_ticker,
            watcher.market_ticker,
            watcher.tour,
            watcher.event_title,
            watcher.player,
            watcher.pre_mid,
            watcher.pre_ask,
            watcher.start_time,
            watcher.recorded_at
          )
        );
      } else if (existing.status === "watching") {
        if (
          existing.market_ticker === ref.market_ticker &&
          existing.player === ref.player &&
          near(existing.pre_mid, ref.pre_mid, 0.01) &&
          near(existing.pre_ask, ref.pre_ask, 0.01) &&
          existing.start_time === ref.start_time &&
          existing.event_title === ref.event_title
        ) {
          continue;
        }
        existing.market_ticker = ref.market_ticker;
        existing.player = ref.player;
        existing.tour = ref.tour;
        existing.event_title = ref.event_title;
        existing.pre_mid = ref.pre_mid;
        existing.pre_ask = ref.pre_ask;
        existing.start_time = ref.start_time;
        writes.push(
          env.DB.prepare(
            `UPDATE paper_addons SET market_ticker = ?, tour = ?, event_title = ?, player = ?,
                pre_mid = ?, pre_ask = ?, start_time = ?
             WHERE id = ? AND status = 'watching'`
          ).bind(
            existing.market_ticker,
            existing.tour,
            existing.event_title,
            existing.player,
            existing.pre_mid,
            existing.pre_ask,
            existing.start_time,
            existing.id
          )
        );
      }
    } else if (existing && existing.status === "watching" && !isLive && !ref) {
      // The match group is no longer a usable pre-match pair.
      paperAddonByEvent.delete(key);
      writes.push(env.DB.prepare("DELETE FROM paper_addons WHERE id = ? AND status = 'watching'").bind(existing.id));
    }
  }

  // Paper-only pre-match logger for the 50-74c ask band. One hypothetical
  // 1-contract YES buy at the real ask, logged at the first pre-match quote in
  // the band. No bets, no stakes, no ledger.
  let paperEntries = 0;
  if (PAPER_WATCHERS_ENABLED) for (const [eventTicker, rows] of paperGroups) {
    const entry = prematchPaperEntry(rows, now * 1000, { allowDoubles: true });
    if (!entry) continue;
    const rule = entry.doubles ? PAPER_PREMATCH_DOUBLES_RULE : PAPER_PREMATCH_RULE;
    const key = `${rule}|${eventTicker}`;
    if (paperAddonByEvent.has(key)) continue;
    const watcher = {
      rule,
      event_ticker: eventTicker,
      market_ticker: entry.market_ticker,
      tour: entry.tour,
      event_title: entry.event_title,
      player: entry.player,
      side: "yes",
      pre_mid: entry.pre_mid,
      pre_ask: entry.pre_ask,
      start_time: entry.start_time,
      recorded_at: stamp,
      status: "triggered",
      trigger_at: entry.trigger_at,
      trigger_ts: entry.trigger_ts,
      trigger_minute: entry.trigger_minute,
      trigger_bid: entry.trigger_bid,
      trigger_ask: entry.trigger_ask,
      trigger_mid: entry.trigger_mid,
      trigger_age: entry.trigger_age,
      fee: entry.fee,
      model_prob: entry.model_prob,
    };
    paperAddonByEvent.set(key, watcher);
    writes.push(
      env.DB.prepare(
        `INSERT INTO paper_addons(rule, event_ticker, market_ticker, tour, event_title, player,
            side, pre_mid, pre_ask, start_time, recorded_at, status, trigger_at, trigger_ts,
            trigger_minute, trigger_bid, trigger_ask, trigger_mid, trigger_age, fee, model_prob)
         VALUES (?, ?, ?, ?, ?, ?, 'yes', ?, ?, ?, ?, 'triggered', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        watcher.rule,
        watcher.event_ticker,
        watcher.market_ticker,
        watcher.tour,
        watcher.event_title,
        watcher.player,
        watcher.pre_mid,
        watcher.pre_ask,
        watcher.start_time,
        watcher.recorded_at,
        watcher.trigger_at,
        watcher.trigger_ts,
        watcher.trigger_minute,
        watcher.trigger_bid,
        watcher.trigger_ask,
        watcher.trigger_mid,
        watcher.trigger_age,
        watcher.fee,
        watcher.model_prob
      )
    );
    addLog(
      "info",
      `${entry.doubles ? "PAPER PREMATCH DOUBLES ENTRY" : "PAPER PREMATCH ENTRY"} ${watcher.event_title || watcher.event_ticker}: ` +
        `YES ${watcher.player} @ ${watcher.trigger_ask}c (mid ${watcher.trigger_mid}c, bid ${watcher.trigger_bid === null ? "-" : watcher.trigger_bid}c) | paper only, no bet`
    );
    paperEntries += 1;
  }

  // Paper-only pre-match underdog logger. Logging only: no bets, no stakes,
  // no ledger. One row per match when a singles underdog priced 20-45c has a
  // strong surface record or strong recent form. Holds to settlement.
  let paperUnderdogEntries = 0;
  if (PAPER_WATCHERS_ENABLED) for (const [eventTicker, rows] of paperGroups) {
    const entry = prematchUnderdogEntry(rows, now * 1000);
    if (!entry) continue;
    const key = `${entry.rule}|${eventTicker}`;
    if (paperAddonByEvent.has(key)) continue;
    const watcher = {
      ...entry,
      event_ticker: eventTicker,
      recorded_at: stamp,
      status: "triggered",
    };
    paperAddonByEvent.set(key, watcher);
    writes.push(
      env.DB.prepare(
        `INSERT INTO paper_addons(rule, event_ticker, market_ticker, tour, event_title, player,
            side, pre_mid, pre_ask, start_time, recorded_at, status, trigger_at, trigger_ts,
            trigger_minute, trigger_bid, trigger_ask, trigger_mid, trigger_age, fee, model_prob, ev)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'triggered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        watcher.rule,
        watcher.event_ticker,
        watcher.market_ticker,
        watcher.tour,
        watcher.event_title,
        watcher.player,
        watcher.side,
        watcher.pre_mid,
        watcher.pre_ask,
        watcher.start_time,
        watcher.recorded_at,
        watcher.trigger_at,
        watcher.trigger_ts,
        watcher.trigger_minute,
        watcher.trigger_bid,
        watcher.trigger_ask,
        watcher.trigger_mid,
        watcher.trigger_age,
        watcher.fee,
        watcher.model_prob,
        watcher.ev
      )
    );
    addLog(
      "info",
      `PAPER UNDERDOG ENTRY ${watcher.event_title || eventTicker}: YES ${watcher.player} @ ${watcher.trigger_ask}c ` +
        `(mid ${watcher.trigger_mid}c, ${watcher.stats_note}) | 1 contract, paper only, no bet`
    );
    paperUnderdogEntries += 1;
  }

  // Paper-only live score model logger. Logging only: no bets, no stakes, no
  // ledger. Builds a live win chance from the score and serve rates, then logs
  // the best side when the edge after fee is at least 2c.
  let paperLiveScoreEntries = 0;
  if (PAPER_WATCHERS_ENABLED) for (const [eventTicker, rows] of paperGroups) {
    const key = `${PAPER_LIVE_SCORE_RULE}|${eventTicker}`;
    if (paperAddonByEvent.has(key)) continue;
    const entry = liveScorePaperEntry(rows, now * 1000, { liveBetReady });
    if (!entry) continue;
    const watcher = {
      ...entry,
      event_ticker: eventTicker,
      recorded_at: stamp,
      status: "triggered",
    };
    paperAddonByEvent.set(key, watcher);
    writes.push(
      env.DB.prepare(
        `INSERT INTO paper_addons(rule, event_ticker, market_ticker, tour, event_title, player,
            side, pre_mid, pre_ask, start_time, recorded_at, status, trigger_at, trigger_ts,
            trigger_minute, trigger_bid, trigger_ask, trigger_mid, trigger_age, fee, model_prob, ev)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'triggered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        watcher.rule,
        watcher.event_ticker,
        watcher.market_ticker,
        watcher.tour,
        watcher.event_title,
        watcher.player,
        watcher.side,
        watcher.pre_mid,
        watcher.pre_ask,
        watcher.start_time,
        watcher.recorded_at,
        watcher.trigger_at,
        watcher.trigger_ts,
        watcher.trigger_minute,
        watcher.trigger_bid,
        watcher.trigger_ask,
        watcher.trigger_mid,
        watcher.trigger_age,
        watcher.fee,
        watcher.model_prob,
        watcher.ev
      )
    );
    addLog(
      "info",
      `PAPER LIVE SCORE ENTRY ${watcher.event_title || eventTicker}: ` +
        `${String(watcher.side).toUpperCase()} ${watcher.player} @ ${watcher.trigger_ask}c ` +
        `(model ${(watcher.model_prob * 100).toFixed(1)}%, edge ${(watcher.ev * 100).toFixed(1)}%, score ${watcher.score_line || "-"}) ` +
        `| 1 contract, paper only, no bet`
    );
    paperLiveScoreEntries += 1;
  }

  // Paper-only live high-favorite logger. Same live rule as the old live bet,
  // but logging only: one hypothetical 1-contract YES buy, no bet or ledger.
  let paperLiveHighFavEntries = 0;
  if (PAPER_WATCHERS_ENABLED) for (const [eventTicker, rows] of paperGroups) {
    const key = `${PAPER_LIVE_HIGH_FAV_RULE}|${eventTicker}`;
    if (paperAddonByEvent.has(key)) continue;
    const entry = liveHighFavPaperEntry(rows, now * 1000, { liveBetReady });
    if (!entry) continue;
    const watcher = {
      ...entry,
      event_ticker: eventTicker,
      recorded_at: stamp,
      status: "triggered",
    };
    paperAddonByEvent.set(key, watcher);
    writes.push(
      env.DB.prepare(
        `INSERT INTO paper_addons(rule, event_ticker, market_ticker, tour, event_title, player,
            side, pre_mid, pre_ask, start_time, recorded_at, status, trigger_at, trigger_ts,
            trigger_minute, trigger_bid, trigger_ask, trigger_mid, trigger_age, fee, model_prob, ev)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'triggered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        watcher.rule,
        watcher.event_ticker,
        watcher.market_ticker,
        watcher.tour,
        watcher.event_title,
        watcher.player,
        watcher.side,
        watcher.pre_mid,
        watcher.pre_ask,
        watcher.start_time,
        watcher.recorded_at,
        watcher.trigger_at,
        watcher.trigger_ts,
        watcher.trigger_minute,
        watcher.trigger_bid,
        watcher.trigger_ask,
        watcher.trigger_mid,
        watcher.trigger_age,
        watcher.fee,
        watcher.model_prob,
        watcher.ev
      )
    );
    addLog(
      "info",
      `PAPER LIVE HIGH-FAV ENTRY ${watcher.event_title || eventTicker}: YES ${watcher.player} @ ${watcher.trigger_ask}c ` +
        `(mid ${watcher.trigger_mid}c, edge ${(watcher.ev * 100).toFixed(1)}% after fee) | 1 contract, paper only, no bet`
    );
    paperLiveHighFavEntries += 1;
  }

  // Paper-only Set 1 logger for ATP Challenger. Logging only: no bets, no
  // stakes, no ledger. Set markets stay out of the main match feed. One row per
  // match logs the best-EV side at the real ask after the real fee (1 paper
  // contract); a second rule logs the favorite YES side in the 20-34.9c
  // underdog band. Each row settles from the Set 1 market result.
  let set1Entries = 0;
  const set1Rows = data.set1_rows || [];
  if (PAPER_WATCHERS_ENABLED && set1Rows.length) {
    const matchRowsByEvent = new Map();
    for (const row of data.matches || []) {
      if (!row.event_ticker) continue;
      if (!matchRowsByEvent.has(row.event_ticker)) matchRowsByEvent.set(row.event_ticker, []);
      matchRowsByEvent.get(row.event_ticker).push(row);
    }
    const set1Groups = new Map();
    for (const row of set1Rows) {
      if (!row.event_ticker || !set1EventInfo(row.event_ticker)) continue;
      if (!set1Groups.has(row.event_ticker)) set1Groups.set(row.event_ticker, []);
      set1Groups.get(row.event_ticker).push(row);
    }
    for (const [eventTicker, rows] of set1Groups) {
      if (rows.length !== 2) continue;
      const info = set1EventInfo(eventTicker);
      const matchRows = matchRowsByEvent.get(info.match_event) || [];
      for (const entry of set1PaperEntries(rows, matchRows, now * 1000)) {
        const key = `${entry.rule}|${eventTicker}`;
        if (paperAddonByEvent.has(key)) continue;
        const title = entry.event_title || eventTicker;
        const watcher = {
          rule: entry.rule,
          event_ticker: eventTicker,
          market_ticker: entry.market_ticker,
          tour: info.tour || "ATP",
          event_title: title,
          player: entry.player,
          side: entry.side,
          pre_mid: entry.mid,
          pre_ask: entry.ask,
          start_time: entry.start_time,
          recorded_at: stamp,
          status: "triggered",
          trigger_at: stamp,
          trigger_ts: now,
          trigger_minute: null,
          trigger_bid: entry.bid,
          trigger_ask: entry.ask,
          trigger_mid: entry.mid,
          trigger_age: Math.round(entry.age),
          fee: entry.fee,
          model_prob: round(entry.fair, 6),
          ev: entry.ev,
        };
        paperAddonByEvent.set(key, watcher);
        writes.push(
          env.DB.prepare(
            `INSERT INTO paper_addons(rule, event_ticker, market_ticker, tour, event_title, player,
                side, pre_mid, pre_ask, start_time, recorded_at, status, trigger_at, trigger_ts,
                trigger_minute, trigger_bid, trigger_ask, trigger_mid, trigger_age, fee, model_prob, ev)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'triggered', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            watcher.rule,
            watcher.event_ticker,
            watcher.market_ticker,
            watcher.tour,
            watcher.event_title,
            watcher.player,
            watcher.side,
            watcher.pre_mid,
            watcher.pre_ask,
            watcher.start_time,
            watcher.recorded_at,
            watcher.trigger_at,
            watcher.trigger_ts,
            watcher.trigger_minute,
            watcher.trigger_bid,
            watcher.trigger_ask,
            watcher.trigger_mid,
            watcher.trigger_age,
            watcher.fee,
            watcher.model_prob,
            watcher.ev
          )
        );
        addLog(
          "info",
          `PAPER SET 1 ${entry.rule === PAPER_SET1_UNDERDOG_RULE ? "UNDERDOG " : ""}ENTRY ${title}: ` +
            `${String(entry.side).toUpperCase()} ${entry.player} @ ${entry.ask}c ` +
            `(mid ${entry.mid}c, fair ${(entry.fair * 100).toFixed(1)}%, EV ${(entry.ev * 100).toFixed(1)}% after fee) ` +
            `| 1 contract, paper only, no bet`
        );
        set1Entries += 1;
      }
    }
  }

  // Paper-only live snapshot logger for ATP Challenger. Saves score, serve
  // stats and both live match prices once per cycle. Separate table; no bets,
  // no stakes, no ledger.
  let liveSnapshots = 0;
  for (const snap of liveSnapshotRows(data.matches || [], now * 1000)) {
    writes.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO paper_live_snapshots(ts, ts_unix, event_ticker, tour, series, event_title,
            start_time, minute, match_status, live_source, p1, p2, sets, games, points, tiebreak,
            server, advantage, stats_p1, stats_p2, p1_bid, p1_ask, p1_mid, p1_last,
            p2_bid, p2_ask, p2_mid, p2_last, price_age, live_score)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        snap.ts,
        snap.ts_unix,
        snap.event_ticker,
        snap.tour,
        snap.series,
        snap.event_title,
        snap.start_time,
        snap.minute,
        snap.match_status,
        snap.live_source,
        snap.p1,
        snap.p2,
        snap.sets,
        snap.games,
        snap.points,
        snap.tiebreak,
        snap.server,
        snap.advantage,
        snap.stats_p1,
        snap.stats_p2,
        snap.p1_bid,
        snap.p1_ask,
        snap.p1_mid,
        snap.p1_last,
        snap.p2_bid,
        snap.p2_ask,
        snap.p2_mid,
        snap.p2_last,
        snap.price_age,
        snap.live_score
      )
    );
    liveSnapshots += 1;
  }
  writes.push(
    env.DB.prepare("DELETE FROM paper_live_snapshots WHERE ts_unix < ?").bind(
      now - PAPER_LIVE_SNAPSHOT_KEEP_DAYS * 86400
    )
  );

  let paperGulinEntries = 0;
  if (PAPER_WATCHERS_ENABLED) for (const watcher of paperAddonByEvent.values()) {
    if (watcher.status !== "watching") continue;
    if (
      watcher.rule === PAPER_SWING_RULE ||
      watcher.rule === ROLLOVER_RULE ||
      watcher.rule === HEAVY_DIP_RULE ||
      watcher.rule === MODERATE_DIP_RULE
    ) continue;
    if (PAPER_ADDON_PAUSED_RULES.includes(watcher.rule)) continue;
    const row = matchesByTicker.get(watcher.market_ticker);
    if (!row) continue;
    const isGulin = watcher.rule === PAPER_GULIN_RULE || watcher.rule === PAPER_GULIN_DOUBLES_RULE;
    const trigger = isGulin ? gulinTrigger(watcher, row, now * 1000) : paperAddonTrigger(watcher, row, now * 1000);
    if (!trigger) continue;
    Object.assign(watcher, trigger, { status: "triggered" });
    writes.push(
      env.DB.prepare(
        `UPDATE paper_addons SET status = 'triggered', trigger_at = ?, trigger_ts = ?, trigger_minute = ?,
            trigger_bid = ?, trigger_ask = ?, trigger_mid = ?, trigger_age = ?, fee = ?
         WHERE id = ? AND status = 'watching'`
      ).bind(
        watcher.trigger_at,
        watcher.trigger_ts,
        watcher.trigger_minute,
        watcher.trigger_bid,
        watcher.trigger_ask,
        watcher.trigger_mid,
        watcher.trigger_age,
        watcher.fee,
        watcher.id
      )
    );
    if (isGulin) {
      const gulinLabel = watcher.rule === PAPER_GULIN_DOUBLES_RULE ? "PAPER GULIN DOUBLES BET" : "PAPER GULIN BET";
      addLog(
        "info",
        `${gulinLabel} ${watcher.event_title || watcher.event_ticker}: YES ${watcher.player} pre ${watcher.pre_mid}c -> ` +
          `ask ${watcher.trigger_ask}c at minute ${watcher.trigger_minute} (mid ${watcher.trigger_mid}c) | 1 contract, hold to settlement, paper only, no bet`
      );
      paperGulinEntries += 1;
    } else {
      addLog(
        "info",
        `PAPER ADD-ON ${watcher.event_title || watcher.event_ticker}: YES ${watcher.player} pre ${watcher.pre_mid}c -> ` +
          `ask ${watcher.trigger_ask}c at minute ${watcher.trigger_minute} (mid ${watcher.trigger_mid}c) | logging only, no bet`
      );
      paperTriggered += 1;
    }
  }

  // --- paper live favourite-dip trades ---
  // Uses the main paper bets book and ledger, tagged with PAPER_SWING_RULE.
  // The pre-match favourite mid is 89c or more; live the same side is still the
  // favourite (mid above 50c), has dropped 15c or more, and its YES ask is
  // 45-60c with a spread of 5c or less. 1 contract YES. Take profit at +40c,
  // else hold to settlement. No stop loss. One trade per match.
  const openValueNow = () => {
    let value = 0;
    for (const bet of betRows) {
      if (bet.status !== "open") continue;
      const price = marks.get(bet.market_ticker) ?? storedPrice.get(bet.market_ticker) ?? bet.price * 100;
      const share = bet.side === "yes" ? price / 100 : 1 - price / 100;
      value += Number(bet.contracts) * share;
    }
    return value;
  };
  let swingOpened = 0;
  const usedEvents = new Set(betRows.map((bet) => bet.event_ticker));
  const betMarkets = new Set(betRows.map((bet) => bet.market_ticker));
  const betMarketLive = new Set(
    betRows.map((bet) => `${bet.market_ticker}|${Number(bet.is_live || 0) === 1 ? 1 : 0}`)
  );
  const prematchEvents = new Set(
    betRows.filter((bet) => Number(bet.is_live || 0) !== 1).map((bet) => bet.event_ticker)
  );
  const liveEvents = new Set(
    betRows.filter((bet) => Number(bet.is_live || 0) === 1).map((bet) => bet.event_ticker)
  );
  const openRowsNow = betRows.filter((bet) => bet.status === "open");
  const swingOpenCount = openRowsNow.filter(
    (bet) => isPaperSwingRule(bet.model_version)
  ).length;
  const swingCapacity = Math.min(PAPER_SWING_MAX_OPEN - swingOpenCount, MAX_OPEN_BETS - openRowsNow.length);
  const swingRefs = new Map();
  for (const watcher of paperAddonByEvent.values()) {
    if (watcher.rule !== PAPER_SWING_RULE || watcher.status !== "watching") continue;
    swingRefs.set(watcher.market_ticker, watcher);
  }
  if (false) {
    // Fixed dip-swing gates are replaced by the per-match analyst below.
    const candidates = collectSwingEntries(data.matches || [], swingRefs, {
      limit: Infinity,
    });
    for (const cand of candidates) {
      if (swingOpened >= swingCapacity) break;
      if (usedEvents.has(cand.event_ticker)) continue;
      if (betMarkets.has(cand.ticker)) continue;
      const debit = round(cand.cost + cand.fee, 4);
      if (debit > balance) break;
      const title = cand.event_title || `${cand.player} match`;
      writes.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
              side, price, contracts, cost, fee, model_prob, edge, status, last_cents, peak_cents, model_version, is_live)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'open', ?, ?, ?, 1)`
        ).bind(
          stamp,
          cand.event_ticker,
          cand.ticker,
          cand.tour,
          title,
          cand.player,
          cand.side,
          cand.price,
          cand.contracts,
          cand.cost,
          cand.fee,
          cand.model_prob,
          cand.price_cents,
          cand.price_cents,
          PAPER_SWING_RULE
        )
      );
      balance = round(balance - debit, 4);
      writes.push(
        ledgerStatement(env, {
          ts: stamp,
          kind: "bet",
          amount: -debit,
          balance,
          note: `${cand.side.toUpperCase()} ${cand.contracts}x ${cand.player} @ ${cand.price.toFixed(2)}`,
          eventKey: betEventKey(cand.ticker, 1),
        })
      );
      addLog(
        "bet",
        `SWING BET ${title}: ${cand.side.toUpperCase()} ${cand.contracts}x ${cand.player} @ ${cand.price_cents}c | ` +
          `pre ${cand.pre_mid}c -> mid ${cand.live_mid}c (drop ${cand.drop_cents}c), spread ${cand.spread}c | ` +
          `take profit +${PAPER_SWING_TAKE_PROFIT_CENTS}c else settle | balance $${balance.toFixed(2)}`
      );
      const watcher = swingRefs.get(cand.ticker);
      if (watcher) {
        const startMs = Date.parse(String(watcher.start_time || cand.start_time || ""));
        const triggerMinute = Number.isFinite(startMs) ? Math.floor((now * 1000 - startMs) / 60000) : null;
        Object.assign(watcher, {
          status: "triggered",
          trigger_at: stamp,
          trigger_ts: now,
          trigger_minute: triggerMinute,
          trigger_bid: cand.bid,
          trigger_ask: cand.price_cents,
          trigger_mid: cand.live_mid,
          trigger_age: cand.series_age,
          fee: cand.fee,
        });
        writes.push(
          env.DB.prepare(
            `UPDATE paper_addons SET status = 'triggered', trigger_at = ?, trigger_ts = ?, trigger_minute = ?,
                trigger_bid = ?, trigger_ask = ?, trigger_mid = ?, trigger_age = ?, fee = ?
             WHERE id = ? AND status = 'watching'`
          ).bind(
            watcher.trigger_at,
            watcher.trigger_ts,
            watcher.trigger_minute,
            watcher.trigger_bid,
            watcher.trigger_ask,
            watcher.trigger_mid,
            watcher.trigger_age,
            watcher.fee,
            watcher.id
          )
        );
      }
      betRows.push({
        created_at: stamp,
        event_ticker: cand.event_ticker,
        market_ticker: cand.ticker,
        tour: cand.tour,
        event_title: title,
        player: cand.player,
        side: cand.side,
        price: cand.price,
        contracts: cand.contracts,
        cost: cand.cost,
        fee: cand.fee,
        model_prob: cand.model_prob,
        edge: 0,
        status: "open",
        last_cents: cand.price_cents,
        peak_cents: cand.price_cents,
        model_version: PAPER_SWING_RULE,
        is_live: 1,
      });
      usedEvents.add(cand.event_ticker);
      betMarkets.add(cand.ticker);
      betMarketLive.add(`${cand.ticker}|1`);
      liveEvents.add(cand.event_ticker);
      swingOpened += 1;
    }
  }

  // --- live favourite dip bets (the active strategies) ---
  // Heavy and moderate bands allow up to 2 entries per match (first entry plus
  // one re-entry when the live mid falls 5c more), max 25 open dip bets total,
  // stake target 10% of available cash in whole contracts with a $1 floor.
  // Hold to settlement. The watcher is the frozen pre-match reference and
  // keeps the last entry's live mid.
  let heavyDipOpened = 0;
  let moderateDipOpened = 0;
  let dipReentries = 0;
  if (BETS_ENABLED && (HEAVY_DIP_ENABLED || MODERATE_DIP_ENABLED)) {
    const openNowCount = betRows.filter((bet) => bet.status === "open").length;
    const capacity = Math.max(
      0,
      Math.min(HEAVY_DIP_MAX_OPEN - openNowCount, MAX_OPEN_BETS - openNowCount)
    );
    for (const watcher of paperAddonByEvent.values()) {
      if (heavyDipOpened + moderateDipOpened >= capacity) break;
      const isHeavy = watcher.rule === HEAVY_DIP_RULE;
      const isModerate = watcher.rule === MODERATE_DIP_RULE;
      if (!isHeavy && !isModerate) continue;
      if (watcher.status !== "watching" && watcher.status !== "triggered") continue;
      const rows = paperGroups.get(watcher.event_ticker) || [];
      const row = rows.find((item) => String(item.ticker) === String(watcher.market_ticker));
      if (!row) continue;
      const rule = isHeavy ? HEAVY_DIP_RULE : MODERATE_DIP_RULE;
      const priorDip = betRows.filter(
        (bet) => bet.market_ticker === watcher.market_ticker &&
          (bet.model_version === HEAVY_DIP_RULE || bet.model_version === MODERATE_DIP_RULE)
      );
      const maxEntries = isHeavy ? HEAVY_DIP_MAX_ENTRIES : MODERATE_DIP_MAX_ENTRIES;
      if (priorDip.length >= maxEntries) continue;
      const entryNo = priorDip.length + 1;
      const opts = { entryNo, bankroll: balance };
      if (entryNo > 1) {
        const lastMid = Number(watcher.trigger_mid);
        if (!Number.isFinite(lastMid)) continue;
        opts.reentry = true;
        opts.lastMid = lastMid;
      }
      const cand = isHeavy
        ? heavyDipTrigger(row, watcher, now * 1000, opts)
        : moderateDipTrigger(row, watcher, now * 1000, opts);
      if (!cand) continue;
      const debit = round(cand.cost + cand.fee, 4);
      if (debit > balance) break;
      const label = isHeavy ? "HEAVY DIP BET" : "MODERATE DIP BET";
      const title = cand.event_title || `${cand.player} match`;
      writes.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
              side, price, contracts, cost, fee, model_prob, edge, status, last_cents, peak_cents,
              model_version, is_live, strategy, entry_no)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, 1, ?, ?)`
        ).bind(
          stamp,
          cand.event_ticker,
          cand.ticker,
          cand.tour,
          title,
          cand.player,
          cand.side,
          cand.price,
          cand.contracts,
          cand.cost,
          cand.fee,
          cand.model_prob,
          cand.edge,
          cand.price_cents,
          cand.price_cents,
          rule,
          cand.strategy,
          entryNo
        )
      );
      balance = round(balance - debit, 4);
      writes.push(
        ledgerStatement(env, {
          ts: stamp,
          kind: "bet",
          amount: -debit,
          balance,
          note: `${cand.side.toUpperCase()} ${cand.contracts}x ${cand.player} @ ${cand.price.toFixed(2)}`,
          eventKey: betEventKey(cand.ticker, 1, entryNo),
        })
      );
      addLog(
        "bet",
        `${label}${entryNo > 1 ? ` #${entryNo}` : ""} ${title}: ${cand.side.toUpperCase()} ${cand.contracts}x ${cand.player} @ ${cand.price_cents}c | ` +
          `pre ${cand.pre_mid}c -> live mid ${cand.live_mid}c (drop ${cand.drop_cents}c), spread ${cand.spread}c, ` +
          `minute ${cand.elapsed_min} | hold to settlement | balance $${balance.toFixed(2)}`
      );
      Object.assign(watcher, {
        status: "triggered",
        trigger_at: cand.trigger_at,
        trigger_ts: cand.trigger_ts,
        trigger_minute: cand.trigger_minute,
        trigger_bid: cand.trigger_bid,
        trigger_ask: cand.trigger_ask,
        trigger_mid: cand.trigger_mid,
        trigger_age: cand.trigger_age,
        fee: cand.fee,
      });
      writes.push(
        env.DB.prepare(
          `UPDATE paper_addons SET status = 'triggered', trigger_at = ?, trigger_ts = ?, trigger_minute = ?,
              trigger_bid = ?, trigger_ask = ?, trigger_mid = ?, trigger_age = ?, fee = ?
           WHERE id = ? AND status IN ('watching', 'triggered')`
        ).bind(
          watcher.trigger_at,
          watcher.trigger_ts,
          watcher.trigger_minute,
          watcher.trigger_bid,
          watcher.trigger_ask,
          watcher.trigger_mid,
          watcher.trigger_age,
          watcher.fee,
          watcher.id
        )
      );
      betRows.push({
        created_at: stamp,
        event_ticker: cand.event_ticker,
        market_ticker: cand.ticker,
        tour: cand.tour,
        event_title: title,
        player: cand.player,
        side: cand.side,
        price: cand.price,
        contracts: cand.contracts,
        cost: cand.cost,
        fee: cand.fee,
        model_prob: cand.model_prob,
        edge: cand.edge,
        status: "open",
        last_cents: cand.price_cents,
        peak_cents: cand.price_cents,
        model_version: rule,
        is_live: 1,
        strategy: cand.strategy,
        entry_no: entryNo,
      });
      usedEvents.add(cand.event_ticker);
      betMarkets.add(cand.ticker);
      betMarketLive.add(`${cand.ticker}|1`);
      liveEvents.add(cand.event_ticker);
      if (entryNo > 1) dipReentries += 1;
      if (isHeavy) heavyDipOpened += 1;
      else moderateDipOpened += 1;
    }
  }

  // Live favourite-serve moneyline (scenario from a FanDuel post by
  // DigNew6526). The scenario only decides when to buy. The bet is a real
  // main-ledger YES buy on the favourite to win the match at the live ask.
  // One live bet per match; hold to settlement.
  let rolloverOpened = 0;
  const rolloverWatchers = [...paperAddonByEvent.values()].filter(
    (watcher) => watcher.rule === ROLLOVER_RULE && watcher.status === "watching"
  );
  if (false) {
    // Fixed rollover gates are replaced by the per-match analyst below.
    const openNowCount = betRows.filter((bet) => bet.status === "open").length;
    const rolloverCapacity = Math.max(0, MAX_OPEN_BETS - openNowCount);
    for (const watcher of rolloverWatchers) {
      if (rolloverOpened >= rolloverCapacity) break;
      const rows = paperGroups.get(watcher.event_ticker) || [];
      if (!rows.length) continue;
      if (usedEvents.has(watcher.event_ticker)) continue;
      const cand = gameRolloverTrigger(rows, watcher, { liveBetReady, nowMs: now * 1000 });
      if (!cand) continue;
      if (usedEvents.has(cand.event_ticker) || betMarkets.has(cand.ticker) || betMarketLive.has(`${cand.ticker}|1`)) continue;
      const debit = round(cand.cost + cand.fee, 4);
      if (debit > balance) break;
      const title = cand.event_title || `${cand.player} match`;
      writes.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
              side, price, contracts, cost, fee, model_prob, edge, status, last_cents, peak_cents, model_version, is_live)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'open', ?, ?, ?, 1)`
        ).bind(
          stamp,
          cand.event_ticker,
          cand.ticker,
          cand.tour,
          title,
          cand.player,
          cand.side,
          cand.price,
          cand.contracts,
          cand.cost,
          cand.fee,
          cand.model_prob,
          cand.price_cents,
          cand.price_cents,
          ROLLOVER_RULE
        )
      );
      balance = round(balance - debit, 4);
      writes.push(
        ledgerStatement(env, {
          ts: stamp,
          kind: "bet",
          amount: -debit,
          balance,
          note: `${cand.side.toUpperCase()} ${cand.contracts}x ${cand.player} @ ${cand.price.toFixed(2)}`,
          eventKey: betEventKey(cand.ticker, 1),
        })
      );
      addLog(
        "bet",
        `ROLLOVER BET ${title}: ${cand.side.toUpperCase()} ${cand.contracts}x ${cand.player} @ ${cand.price_cents}c | ` +
          `pre ${cand.pre_mid}c, serving down ${cand.points_for}-${cand.points_against}, ` +
          `games ${cand.fav_games}-${cand.opp_games}, spread ${cand.spread}c | hold to settlement | balance $${balance.toFixed(2)}`
      );
      const startMs = Date.parse(String(cand.start_time || watcher.start_time || ""));
      const triggerMinute = Number.isFinite(startMs) ? Math.floor((now * 1000 - startMs) / 60000) : null;
      Object.assign(watcher, {
        status: "triggered",
        trigger_at: stamp,
        trigger_ts: now,
        trigger_minute: triggerMinute,
        trigger_bid: cand.bid,
        trigger_ask: cand.price_cents,
        trigger_mid: cand.live_mid,
        trigger_age: cand.series_age,
        fee: cand.fee,
      });
      writes.push(
        env.DB.prepare(
          `UPDATE paper_addons SET status = 'triggered', trigger_at = ?, trigger_ts = ?, trigger_minute = ?,
              trigger_bid = ?, trigger_ask = ?, trigger_mid = ?, trigger_age = ?, fee = ?
           WHERE id = ? AND status = 'watching'`
        ).bind(
          watcher.trigger_at,
          watcher.trigger_ts,
          watcher.trigger_minute,
          watcher.trigger_bid,
          watcher.trigger_ask,
          watcher.trigger_mid,
          watcher.trigger_age,
          watcher.fee,
          watcher.id
        )
      );
      betRows.push({
        created_at: stamp,
        event_ticker: cand.event_ticker,
        market_ticker: cand.ticker,
        tour: cand.tour,
        event_title: title,
        player: cand.player,
        side: cand.side,
        price: cand.price,
        contracts: cand.contracts,
        cost: cand.cost,
        fee: cand.fee,
        model_prob: cand.model_prob,
        edge: 0,
        status: "open",
        last_cents: cand.price_cents,
        peak_cents: cand.price_cents,
        model_version: ROLLOVER_RULE,
        is_live: 1,
      });
      usedEvents.add(cand.event_ticker);
      betMarkets.add(cand.ticker);
      betMarketLive.add(`${cand.ticker}|1`);
      liveEvents.add(cand.event_ticker);
      rolloverOpened += 1;
    }
    addLog("info", `ROLLOVER DIAG watchers ${rolloverWatchers.length} | opened ${rolloverOpened}`);
  }

  // Per-match analyst: analyse every live singles match with all data and pick
  // the best strategy for that match (see analyst.js).
  let analystOpened = 0;
  let analystLive = 0;
  let analystNoCash = 0;
  let analystChatUsed = 0;
  const analystAiOn = Boolean(aiAnalystConfig(env));
  let analystAiCalls = 0;
  if (BETS_ENABLED && ANALYST_BETS_ENABLED) {
    const chatCutoff = now * 1000 - CHAT_PICK_TTL_MIN * 60000;
    const openNowCount = betRows.filter((bet) => bet.status === "open").length;
    const analystCapacity = Math.max(0, MAX_OPEN_BETS - openNowCount);
    const notes = [];
    for (const [eventTicker, rows] of paperGroups) {
      if (!rows.some((row) => row.live)) continue;
      const series = String(rows[0].series || "").toUpperCase();
      if (!PAPER_SWING_SERIES.includes(series)) continue;
      analystLive += 1;
      if (usedEvents.has(eventTicker)) continue;
      const swingWatcher = paperAddonByEvent.get(`${PAPER_SWING_RULE}|${eventTicker}`);
      const rollWatcher = paperAddonByEvent.get(`${ROLLOVER_RULE}|${eventTicker}`);
      const favRef =
        (swingWatcher && swingWatcher.status === "watching" ? swingWatcher : null) ||
        (rollWatcher && rollWatcher.status === "watching" ? rollWatcher : null);
      let result = null;
      const chatPick = chatPickByEvent.get(eventTicker);
      const chatPickAt = chatPick ? Date.parse(String(chatPick.created_at || "")) : NaN;
      if (chatPick && Number.isFinite(chatPickAt) && chatPickAt >= chatCutoff) {
        const quant = analyzeLiveMatch(rows, { liveBetReady, nowMs: now * 1000, favRef });
        const chatResult = quant
          ? applyChatPick(rows, chatPick, quant, { liveBetReady, nowMs: now * 1000, favRef })
          : null;
        if (chatResult && chatResult.bet) {
          result = chatResult;
          analystChatUsed += 1;
        }
      }
      if (!result && analystAiOn && analystAiCalls < ANALYST_AI_MAX_CALLS) {
        analystAiCalls += 1;
        result = await aiAnalyzeLiveMatch(rows, { liveBetReady, nowMs: now * 1000, favRef, env });
      }
      if (!result) result = analyzeLiveMatch(rows, { liveBetReady, nowMs: now * 1000, favRef });
      if (!result) continue;
      const { bet: cand, analysis } = result;
      notes.push(
        `${analysis.player || analysis.event_title}: ${analysis.strategy} @ ${analysis.ask_cents}c, ` +
          `model ${(analysis.model_prob * 100).toFixed(1)}%, edge ${analysis.edge >= 0 ? "+" : ""}${(analysis.edge * 100).toFixed(1)}c` +
          `${analysis.source === "chat" ? " [chat]" : analysis.source === "ai" ? " [ai]" : ""}`
      );
      if (!cand) continue;
      if (analystOpened >= analystCapacity) continue;
      if (betMarkets.has(cand.ticker) || betMarketLive.has(`${cand.ticker}|1`)) continue;
      const debit = round(cand.cost + cand.fee, 4);
      if (debit > balance) {
        analystNoCash += 1;
        continue;
      }
      const title = cand.event_title || `${cand.player} match`;
      const version = cand.exit_policy === "take_profit_40c" ? PAPER_SWING_RULE : cand.rule || ANALYST_RULE;
      writes.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
              side, price, contracts, cost, fee, model_prob, edge, status, last_cents, peak_cents, model_version, is_live,
              strategy, score_prob, strength_tilt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, 1, ?, ?, ?)`
        ).bind(
          stamp,
          cand.event_ticker,
          cand.ticker,
          cand.tour,
          title,
          cand.player,
          cand.side,
          cand.price,
          cand.contracts,
          cand.cost,
          cand.fee,
          cand.model_prob,
          cand.edge,
          cand.price_cents,
          cand.price_cents,
          version,
          cand.strategy || null,
          cand.score_prob === null || cand.score_prob === undefined ? null : cand.score_prob,
          cand.strength_tilt === null || cand.strength_tilt === undefined ? null : cand.strength_tilt
        )
      );
      balance = round(balance - debit, 4);
      writes.push(
        ledgerStatement(env, {
          ts: stamp,
          kind: "bet",
          amount: -debit,
          balance,
          note: `${cand.side.toUpperCase()} ${cand.contracts}x ${cand.player} @ ${cand.price.toFixed(2)}`,
          eventKey: betEventKey(cand.ticker, 1),
        })
      );
      if (analysis.source === "chat") {
        writes.push(env.DB.prepare("DELETE FROM chat_picks WHERE event_ticker = ?").bind(eventTicker));
      }
      addLog(
        "bet",
        `ANALYST BET ${title}: ${cand.side.toUpperCase()} ${cand.contracts}x ${cand.player} @ ${cand.price_cents}c | ` +
          `${analysis.source === "chat" ? "chat " : analysis.source === "ai" ? "ai " : ""}${cand.strategy} edge ${cand.edge >= 0 ? "+" : ""}${(cand.edge * 100).toFixed(1)}c, ` +
          `model ${(cand.model_prob * 100).toFixed(1)}% (score ${(cand.score_prob * 100).toFixed(1)}%, tilt ${cand.strength_tilt >= 0 ? "+" : ""}${(cand.strength_tilt * 100).toFixed(1)}%), spread ${cand.spread}c | ` +
          `${cand.exit_policy === "take_profit_40c" ? `take profit +${PAPER_SWING_TAKE_PROFIT_CENTS}c else settle` : "hold to settlement"} | balance $${balance.toFixed(2)}`
      );
      betRows.push({
        created_at: stamp,
        event_ticker: cand.event_ticker,
        market_ticker: cand.ticker,
        tour: cand.tour,
        event_title: title,
        player: cand.player,
        side: cand.side,
        price: cand.price,
        contracts: cand.contracts,
        cost: cand.cost,
        fee: cand.fee,
        model_prob: cand.model_prob,
        edge: cand.edge,
        status: "open",
        last_cents: cand.price_cents,
        peak_cents: cand.price_cents,
        model_version: version,
        is_live: 1,
        strategy: cand.strategy || null,
        score_prob: cand.score_prob ?? null,
        strength_tilt: cand.strength_tilt ?? null,
      });
      usedEvents.add(cand.event_ticker);
      betMarkets.add(cand.ticker);
      betMarketLive.add(`${cand.ticker}|1`);
      liveEvents.add(cand.event_ticker);
      analystOpened += 1;
    }
    writes.push(
      env.DB.prepare("DELETE FROM chat_picks WHERE created_at < ?").bind(
        new Date(now * 1000 - 24 * 3600 * 1000).toISOString()
      )
    );
    addLog(
      "info",
      `ANALYST live ${analystLive} | opened ${analystOpened} | no cash ${analystNoCash} | chat ${analystChatUsed} | AI ${analystAiOn ? `on (${analystAiCalls})` : "off"} | ${notes.slice(0, 4).join(" ; ")}`
    );
  }

  // --- BTC 15-minute paper analyst (KXBTC15M) ---
  // One KXBTC15M market per 15-minute window. Wait for the last 2-3 minutes,
  // then buy YES at 92c+ mid and 95c or less ask (btc15m.js). The rule holds
  // to settlement and bets in a small share of windows.
  let btcOpened = 0;
  if (BETS_ENABLED && BTC15M_BETS_ENABLED) {
    let note = btcFeed ? "no open window" : "no feed";
    if (btcFeed && btcFeed.window) {
      const window = btcFeed.window;
      const openBtc = betRows.filter(
        (bet) => bet.status === "open" && String(bet.tour || "").toUpperCase() === "BTC"
      ).length;
      if (openBtc >= BTC15M_MAX_OPEN) {
        note = `max open ${openBtc}`;
      } else if (betMarkets.has(window.ticker) || betMarketLive.has(`${window.ticker}|1`)) {
        note = "already bet this window";
      } else {
        const quoteAge = Math.max(0, (now * 1000 - (window.quote_ms || now * 1000)) / 1000);
        const result = btc15mEntry({
          market: window,
          nowMs: now * 1000,
          quoteAgeSeconds: quoteAge,
          bankroll: balance,
        });
        if (!result) {
          note = "no quote";
        } else {
          const { bet: cand, analysis } = result;
          note =
            `${analysis.strategy} @ ${analysis.ask_cents}c, mid ${(analysis.market_prob * 100).toFixed(1)}%, ` +
            `edge after fee ${analysis.edge >= 0 ? "+" : ""}${(analysis.edge * 100).toFixed(1)}c, ` +
            `${analysis.minutes_left.toFixed(1)} min left`;
          if (cand) {
            const debit = round(cand.cost + cand.fee, 4);
            if (debit > balance) {
              note += ` | no cash ($${balance.toFixed(2)})`;
            } else {
              writes.push(
                env.DB.prepare(
                  `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
                      side, price, contracts, cost, fee, model_prob, edge, status, last_cents, peak_cents, model_version, is_live,
                      strategy, score_prob, strength_tilt)
                   VALUES (?, ?, ?, 'BTC', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, 1, ?, ?, NULL)`
                ).bind(
                  stamp,
                  cand.event_ticker,
                  cand.ticker,
                  cand.event_title,
                  cand.player,
                  cand.side,
                  cand.price,
                  cand.contracts,
                  cand.cost,
                  cand.fee,
                  cand.model_prob,
                  cand.edge,
                  cand.price_cents,
                  cand.price_cents,
                  BTC15M_RULE,
                  cand.strategy,
                  cand.score_prob
                )
              );
              balance = round(balance - debit, 4);
              writes.push(
                ledgerStatement(env, {
                  ts: stamp,
                  kind: "bet",
                  amount: -debit,
                  balance,
                  note: `${cand.side.toUpperCase()} ${cand.contracts}x ${cand.player} @ ${cand.price.toFixed(2)}`,
                  eventKey: betEventKey(cand.ticker, 1),
                })
              );
              addLog(
                "bet",
                `BTC15M BET ${cand.event_title}: ${cand.side.toUpperCase()} ${cand.contracts}x ${cand.player} @ ` +
                  `${cand.price_cents}c | ${cand.strategy} mid ${(cand.model_prob * 100).toFixed(1)}% ` +
                  `vs ask ${cand.price_cents}c, spread ${cand.spread}c | strike $${cand.strike}, ` +
                  `${cand.minutes_left.toFixed(1)} min left | balance $${balance.toFixed(2)}`
              );
              betRows.push({
                created_at: stamp,
                event_ticker: cand.event_ticker,
                market_ticker: cand.ticker,
                tour: "BTC",
                event_title: cand.event_title,
                player: cand.player,
                side: cand.side,
                price: cand.price,
                contracts: cand.contracts,
                cost: cand.cost,
                fee: cand.fee,
                model_prob: cand.model_prob,
                edge: cand.edge,
                status: "open",
                last_cents: cand.price_cents,
                peak_cents: cand.price_cents,
                model_version: BTC15M_RULE,
                is_live: 1,
                strategy: cand.strategy,
                score_prob: cand.score_prob,
                strength_tilt: null,
              });
              betMarkets.add(cand.ticker);
              betMarketLive.add(`${cand.ticker}|1`);
              btcOpened += 1;
            }
          }
        }
      }
    }
    addLog("info", `BTC15M ${note}${btcOpened ? ` | opened ${btcOpened}` : ""}`);
  }

  // --- place paper bets ---
  let placed = 0;
  let livePlaced = 0;
  let openCount = betRows.filter((bet) => bet.status === "open").length;
  let openLiveCount = betRows.filter((bet) => bet.status === "open" && Number(bet.is_live || 0) === 1).length;
  if (BETS_ENABLED && openCount < MAX_OPEN_BETS && (PREMATCH_BETS_ENABLED || LIVE_HIGH_FAV_BETS_ENABLED)) {
    const groups = new Map();
    for (const row of data.matches || []) {
      if (!row.event_ticker) continue;
      if (!groups.has(row.event_ticker)) groups.set(row.event_ticker, []);
      groups.get(row.event_ticker).push(row);
    }
    let cash = balance;
    let openValue = round(openValueNow(), 4);
    let equity = round(cash + openValue, 4);
    // Live matches go first so live bets get cash before pre-match bets.
    const groupList = [...groups.entries()].sort(
      (a, b) => Number(b[1].some((row) => row.live)) - Number(a[1].some((row) => row.live))
    );
    for (const [eventTicker, rows] of groupList) {
      if (openCount >= MAX_OPEN_BETS) break;
      const prematchUsed = prematchEvents.has(eventTicker);
      const liveUsed = liveEvents.has(eventTicker);
      let best = null;
      for (const row of rows) {
        if (row.live ? !LIVE_HIGH_FAV_BETS_ENABLED : !PREMATCH_BETS_ENABLED) continue;
        if (row.model_prob === null || row.model_prob === undefined) continue;
        // One pre-match bet and one live bet per match. A live bet is not
        // blocked by a pre-match bet on the same match. High-conviction bets
        // hold to settlement.
        if (row.live ? liveUsed : prematchUsed) continue;
        // Live bets need a confirmed score/status and a fresh series price.
        // The clock window alone is not enough to trade.
        if (row.live && !liveBetReady(row)) continue;
        const candidate = evaluate(row, row.model_prob, equity, {
          live: Boolean(row.live),
          depths: row.live ? { yes: row.ask_depth, no: row.bid_depth } : null,
        });
        if (candidate && (!best || candidate.edge > best.edge)) best = { ...candidate, row };
      }
      if (!best) continue;
      const isLive = Boolean(best.row.live);
      if (betMarketLive.has(`${best.row.ticker}|${isLive ? 1 : 0}`)) continue;
      if (isLive && openLiveCount >= LIVE_MAX_OPEN) continue;
      const debit = round(best.cost + best.fee, 4);
      if (debit > cash) continue;
      // Keep a cash reserve for live bets when placing a pre-match bet.
      if (!isLive && cash - debit < LIVE_CASH_RESERVE) continue;
      const title = rows[0].event_title || `${best.row.player} match`;
      writes.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
              side, price, contracts, cost, fee, model_prob, edge, status, last_cents, peak_cents, model_version, is_live)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)`
        ).bind(
          stamp,
          eventTicker,
          best.row.ticker,
          best.row.tour,
          title,
          best.row.player,
          best.side,
          best.price,
          best.contracts,
          best.cost,
          best.fee,
          best.model_prob,
          best.edge,
          best.price_cents,
          best.price_cents,
          MODEL_VERSION,
          isLive ? 1 : 0
        )
      );
      cash = round(cash - debit, 4);
      balance = cash;
      writes.push(
        ledgerStatement(env, {
          ts: stamp,
          kind: "bet",
          amount: -debit,
          balance: cash,
          note: `${best.side.toUpperCase()} ${best.contracts}x ${best.row.player} @ ${best.price.toFixed(2)}`,
          eventKey: betEventKey(best.row.ticker, isLive ? 1 : 0),
        })
      );
      const edgeText = `${best.edge >= 0 ? "+" : ""}${(best.edge * 100).toFixed(1)}%`;
      addLog(
        "bet",
        `${isLive ? "LIVE BET" : "BET"} ${title}: ${best.side.toUpperCase()} ${best.contracts}x ${best.row.player} @ ${Math.round(
          best.price_cents
        )}c | model ${(best.model_prob * 100).toFixed(1)}% vs ${(best.price * 100).toFixed(1)}% (edge ${edgeText}) | balance $${cash.toFixed(
          2
        )}`
      );
      usedEvents.add(eventTicker);
      betMarkets.add(best.row.ticker);
      betMarketLive.add(`${best.row.ticker}|${isLive ? 1 : 0}`);
      if (isLive) liveEvents.add(eventTicker);
      else prematchEvents.add(eventTicker);
      betRows.push({
        created_at: stamp,
        event_ticker: eventTicker,
        market_ticker: best.row.ticker,
        tour: best.row.tour,
        event_title: title,
        player: best.row.player,
        side: best.side,
        price: best.price,
        contracts: best.contracts,
        cost: best.cost,
        fee: best.fee,
        model_prob: best.model_prob,
        edge: best.edge,
        status: "open",
        last_cents: best.price_cents,
        peak_cents: best.price_cents,
        model_version: MODEL_VERSION,
        is_live: isLive ? 1 : 0,
      });
      openCount += 1;
      if (isLive) {
        openLiveCount += 1;
        livePlaced += 1;
      }
      placed += 1;
      const mark = best.row.mid === null || best.row.mid === undefined ? best.price * 100 : best.row.mid;
      const share = best.side === "yes" ? mark / 100 : 1 - mark / 100;
      openValue = round(openValue + best.contracts * share, 4);
      equity = round(cash + openValue, 4);
    }
  }

  // --- bankroll snapshot, every ten minutes ---
  if (now - (Number(next.snapshot_ts) || 0) >= SNAPSHOT_SECONDS) {
    let value = 0;
    let exposure = 0;
    for (const bet of betRows) {
      if (bet.status !== "open") continue;
      const price = marks.get(bet.market_ticker) ?? storedPrice.get(bet.market_ticker) ?? bet.price * 100;
      const share = bet.side === "yes" ? price / 100 : 1 - price / 100;
      value += Number(bet.contracts) * share;
      exposure += Number(bet.cost) + Number(bet.fee);
    }
    const realized = betRows
      .filter((bet) => bet.status === "settled" || bet.status === "sold")
      .reduce((sum, bet) => sum + (Number(bet.pnl) || 0), 0);
    writes.push(
      env.DB.prepare("INSERT INTO snapshots(ts, cash, equity, open_exposure, realized) VALUES (?, ?, ?, ?, ?)").bind(
        stamp,
        round(balance, 4),
        round(balance + value, 4),
        round(exposure, 4),
        round(realized, 4)
      )
    );
    next.snapshot_ts = now;
  }

  // --- one transaction with every write of the step ---
  writes.push(...eloStatements(env, eloChanges, stamp));
  writes.push(...recentStatements(env, recentRows));
  if (env.DB.kind !== "postgres") {
    writes.push(env.DB.prepare("DELETE FROM log WHERE id NOT IN (SELECT id FROM log ORDER BY id DESC LIMIT ?)").bind(LOG_KEEP));
  }
  next.surface_known = data.counts.surface_known || 0;
  next.signal_markets = data.counts.signal_markets || 0;
  next.form_known = data.counts.form_known || 0;
  next.open_markets = data.counts.match_markets || 0;
  next.live_markets = data.counts.live_markets || 0;
  next.live_events = data.counts.live_events || 0;
  next.live_score_events = data.counts.live_score_events || 0;
  next.live_kalshi_events = data.counts.live_kalshi_events || 0;
  next.live_feed = data.counts.live_feed || "off";
  next.kalshi_live_status = data.counts.kalshi_live_status || "off";
  next.book_markets = data.counts.book_markets || 0;
  next.swing_markets = data.counts.swing_markets || 0;
  next.trade_markets = data.counts.trade_markets || 0;
  next.milestone_events = data.counts.milestone_events || 0;
  next.tennis_competitions = data.counts.tennis_competitions || 0;
  next.priced_markets = data.counts.priced_markets || 0;
  next.unrated_markets = data.counts.unrated_markets || 0;
  next.doubles_markets = data.counts.doubles_markets || 0;
  next.open_events = data.counts.match_events || 0;
  next.series_checked = data.counts.series_total || 0;
  next.rated_players = data.counts.rated_players || 0;
  next.skill_weight_seen = Number(data.counts.skill_weight ?? 0);
  next.last_error = errors.length ? errors.slice(0, 3).join(" · ") : "";
  if (errors.length) next.last_error_ts = stamp;
  writes.push(settingStatement(env, "bot_state", JSON.stringify(next)));
  // Release the lease in the same transaction as the step writes. This saves
  // one outbound request and guarantees the lock clears when the step commits.
  writes.push(releaseCycleLockStatement(env, lockToken));
  // Postgres takes the whole step as one transaction (the shim splits it by
  // size); D1 takes small batches.
  const chunk = env.DB.kind === "postgres" ? writes.length : 50;
  for (let start = 0; start < writes.length; start += chunk) {
    await env.DB.batch(writes.slice(start, start + chunk));
  }
  lockReleased = true;

  return {
    bot: next,
    summary: { placed, live_placed: livePlaced, settled, sold, legacy_closed: legacyClosed, swing_opened: swingOpened, swing_cancelled: swingCancelled, bets_cancelled: betsCancelled, swing_closed: swingClosed, paper_triggered: paperTriggered, paper_entries: paperEntries, paper_underdog_entries: paperUnderdogEntries, paper_live_high_fav_entries: paperLiveHighFavEntries, paper_live_score_entries: paperLiveScoreEntries, paper_set1_entries: set1Entries, paper_gulin_entries: paperGulinEntries, paper_live_snapshots: liveSnapshots, rollover_opened: rolloverOpened, analyst_opened: analystOpened, btc_opened: btcOpened, heavy_dip_opened: heavyDipOpened, moderate_dip_opened: moderateDipOpened, dip_reentries: dipReentries, enrich: null },
  };
  } finally {
    if (!lockReleased) {
      try {
        await releaseCycleLock(env, lockToken);
      } catch {
        // The lease expires on its own if the release write fails.
      }
    }
  }
}

// Build the live feed, price every market and (when the minute is due) run one
// trading step. Returns the feed data, the dashboard health and the new state.
export async function buildLive(env, options = {}) {
  const wantModel = options.model !== false;
  const wantCycle = options.cycle !== false;
  const wantFutures = options.futures !== false;
  const refreshLimit = options.refreshLimit ?? MAX_FEED_REFRESH;
  const errors = [];
  const stamp = nowIso();
  const now = Math.floor(Date.now() / 1000);
  resetCalls();
  await ensureSchema(env);

  // One read batch: price snapshots, settings and, when the 30 s cache is cold,
  // the rating and extra-data tables.
  const staleModel = !modelCache.store || Date.now() - modelCache.ts > MODEL_CACHE_MS;
  const reads = [
    ["SELECT key, ts, body FROM series_cache", []],
    ["SELECT key, value FROM settings", []],
    ["SELECT event_ticker FROM bets WHERE status = 'open'", []],
    ["SELECT event_ticker FROM paper_addons WHERE status = 'triggered'", []],
  ];
  if (wantModel && staleModel) {
    reads.push(["SELECT player_key, tour, rating, matches FROM elo", []]);
    reads.push(...CONTEXT_QUERIES);
  }
  const results = await many(env, reads);
  const [cacheRows, settingRows, openBetRows, triggeredPaperRows, ...modelRows] = results;
  const rawSettings = {};
  for (const row of settingRows) rawSettings[row.key] = row.value;
  const settings = botSettings(rawSettings);
  const bot = parseBot(rawSettings);
  const lastCycle = Number(bot.last_cycle_ts || settings.last_cycle_ts || 0) || 0;
  const cycleDue = wantCycle && settings.paused !== "1" && now - lastCycle >= CYCLE_SECONDS;
  const openBetSeries = new Set(
    (openBetRows || [])
      .map((row) => String(row.event_ticker || "").split("-")[0])
      .filter(Boolean)
  );
  const triggeredPaperSeries = new Set(
    (triggeredPaperRows || [])
      .map((row) => String(row.event_ticker || "").split("-")[0])
      .filter(Boolean)
  );
  // Reserve one Kalshi call for each series in the first settlement group:
  // open-bet series and triggered paper add-on series. Optional extras cannot
  // spend those calls.
  const prioritySeries = new Set([...openBetSeries, ...triggeredPaperSeries]);
  const settleReserve = cycleDue ? Math.min(prioritySeries.size, SETTLE_SERIES_PER_STEP) : 0;
  const callsAboveReserve = () => Math.max(0, budgetLeft() - settleReserve);
  // Also reserve the outbound requests that come after the Kalshi calls. A
  // cycle step needs: the lock claim, the fresh minute-gate read, the claim
  // batch, the step reads and the step write batch, plus one spare for a
  // size split or a fallback lock release. A skipped cycle needs the cache
  // write alone. Anything the route runs after the feed is added on top
  // (the dashboard state read, the extra-data files).
  const reserveAfter = Math.max(0, Math.floor(Number(options.reserveAfter) || 0));
  setOutboundReserve((cycleDue ? 6 : 1) + reserveAfter);
  let elo = new Map();
  let store = null;
  if (wantModel) {
    if (staleModel) {
      elo = parseElo(modelRows[0] || []);
      store = contextStoreFromRows(modelRows.slice(1));
      modelCache = { ts: Date.now(), elo, store };
    } else {
      elo = modelCache.elo;
      store = modelCache.store;
    }
  }

  const snapshots = new Map();
  for (const row of cacheRows) {
    try {
      snapshots.set(row.key, { ts: Number(row.ts), value: JSON.parse(row.body) });
    } catch {
      // A corrupt row is fetched again.
    }
  }
  const cacheWrites = [];
  const saveCache = (cacheKey, value) => {
    const ts = Math.floor(Date.now() / 1000);
    snapshots.set(cacheKey, { ts, value });
    cacheWrites.push(
      env.DB.prepare(
        "INSERT INTO series_cache(key, ts, body) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET ts = excluded.ts, body = excluded.body"
      ).bind(cacheKey, ts, JSON.stringify(value))
    );
  };

  // BTC 15-minute window data for this cycle. Read it before the tennis
  // refresh so the call is always inside the budget. The rule needs only the
  // Kalshi quote (mid, ask, spread and time left), not the spot price.
  let btcFeed = null;
  if (cycleDue && budgetLeft() >= 1) {
    try {
      const page = await getJson("/markets", { series_ticker: BTC15M_SERIES, status: "open", limit: 5 });
      const window = pickBtcWindow(page.markets || [], now * 1000);
      if (window) btcFeed = { window };
    } catch (err) {
      errors.push(`btc market: ${err.message}`);
    }
  }

  // Live match state. With a score API key, read live status and scores; the
  // answer is cached for LIVE_FEED_TTL seconds so the free plan's 100 calls a
  // day hold. Without a key, the clock window alone marks live matches.
  let liveRows = [];
  let liveFeedStatus = "off";
  const liveKey = String(env.LIVETENNIS_API_KEY || "").trim();
  const liveHit = snapshots.get(LIVE_FEED_KEY);
  if (liveKey) {
    const ttl = Number(env.LIVE_FEED_TTL ?? LIVE_FEED_TTL);
    if (liveHit && now - liveHit.ts < ttl && Array.isArray(liveHit.value)) {
      liveRows = liveHit.value;
      liveFeedStatus = "ok";
    } else {
      try {
        liveRows = await fetchLiveMatches(liveKey);
        saveCache(LIVE_FEED_KEY, liveRows);
        liveFeedStatus = "ok";
      } catch (err) {
        errors.push(`live tennis: ${err.message}`);
        liveRows = liveHit && Array.isArray(liveHit.value) ? liveHit.value : [];
        liveFeedStatus = liveRows.length ? "stale" : "error";
      }
    }
  }

  // Tennis filters and the Tennis series list (6 h cache).
  let series = [];
  let tennisMeta = tennisFilters(snapshots.get("tennis-filters")?.value || null) || { competitions: [], scopes: [] };
  const listHit = snapshots.get("series-list");
  if (listHit && now - listHit.ts < SERIES_LIST_TTL) {
    series = listHit.value;
    tennisMeta = tennisFilters(snapshots.get("tennis-filters")?.value || null) || tennisMeta;
  } else {
    const filtersHit = snapshots.get("tennis-filters");
    if (!filtersHit || now - filtersHit.ts >= SERIES_LIST_TTL) {
      try {
        const page = await getJson("/search/filters_by_sport");
        tennisMeta = tennisFilters(page) || tennisMeta;
        saveCache("tennis-filters", tennisMeta);
      } catch (err) {
        errors.push(`tennis filters: ${err.message}`);
      }
    } else if (filtersHit.value) tennisMeta = filtersHit.value;
    try {
      const list = (await getJson("/series", { category: "Sports", tags: SERIES_TAG, limit: 1000 })).series || [];
      series = list.filter(isMatchSeries);
      for (const ticker of CORE_SERIES) {
        if (!series.some((item) => item.ticker === ticker)) series.push({ ticker, title: ticker });
      }
      saveCache("series-list", series);
    } catch (err) {
      errors.push(`series list: ${err.message}`);
      series = listHit ? listHit.value : CORE_SERIES.map((ticker) => ({ ticker, title: ticker }));
    }
  }

  // Futures (5 min cache, two calls when due). Nested markets come with events.
  let futuresRows = [];
  let futuresAge = null;
  let futuresRefreshed = false;
  const futuresHit = snapshots.get("futures");
  if (futuresHit && now - futuresHit.ts < FUTURES_TTL) {
    futuresRows = futuresHit.value;
    futuresAge = now - futuresHit.ts;
  } else if (wantFutures && callsAboveReserve() >= 2 && (callsAboveReserve() >= 6 || !futuresHit)) {
    const rows = [];
    for (const [seriesTicker, tour] of [["KXATP", "ATP"], ["KXWTA", "WTA"]]) {
      try {
        const page = await getJson("/events", {
          series_ticker: seriesTicker,
          status: "open",
          limit: 200,
          with_nested_markets: true,
        });
        for (const event of page.events || []) {
          const title = event.title || event.event_ticker;
          for (const market of event.markets || []) {
            if (market.status && market.status !== "active") continue;
            rows.push({ ...quote(market), tour, event_title: title });
          }
        }
      } catch (err) {
        errors.push(`${seriesTicker}: ${err.message}`);
      }
    }
    if (rows.length) {
      rows.sort((a, b) => (b.mid || 0) - (a.mid || 0));
      saveCache("futures", rows);
      futuresRows = rows;
      futuresAge = 0;
      futuresRefreshed = true;
    } else if (futuresHit) {
      futuresRows = futuresHit.value;
      futuresAge = now - futuresHit.ts;
    }
  } else if (futuresHit) {
    futuresRows = futuresHit.value;
    futuresAge = now - futuresHit.ts;
  }

  // Refresh stale match series. Every stale live series goes first and uses
  // the remaining call budget, so live prices stay fresh. Quiet series fill
  // the spare slots inside the refresh limit.
  const stale = series
    .map((item) => {
      const hit = snapshots.get(`series/${item.ticker}`);
      const empty = Boolean(hit && Array.isArray(hit.value) && hit.value.length === 0);
      const liveSeries = hit ? seriesHasLiveWindow(hit.value, now) : false;
      const ttl = liveSeries ? LIVE_SERIES_TTL : empty ? EMPTY_SERIES_TTL : SERIES_TTL;
      return { item, age: hit ? now - hit.ts : null, liveSeries, ttl };
    })
    .filter((entry) => entry.age === null || entry.age >= entry.ttl)
    .sort((a, b) => Number(b.liveSeries) - Number(a.liveSeries) || (b.age ?? 1e9) - (a.age ?? 1e9));
  const refreshPicks = planSeriesRefresh(stale, refreshLimit, !futuresRefreshed);
  let refreshed = 0;
  for (const entry of refreshPicks) {
    // Leave calls for the live score, settlement reserve and the seed.
    if (callsAboveReserve() <= 2) break;
    const ticker = entry.item.ticker;
    try {
      const page = await getJson("/events", {
        series_ticker: ticker,
        status: "open",
        limit: 200,
        with_nested_markets: true,
        with_milestones: true,
      });
      const markets = eventMarkets(page);
      saveCache(`series/${ticker}`, markets);
      refreshed += 1;
    } catch (err) {
      if (err.message.includes("Too many subrequests")) {
        errors.push(`${ticker}: ${err.message}`);
        break;
      }
      try {
        const page = await getJson("/markets", { series_ticker: ticker, status: "open", limit: 200 });
        const markets = (page.markets || [])
          .filter((market) => market.status === "active")
          .map((market) =>
            compactMarket({
              ...market,
              _competitor_id: (market.custom_strike && market.custom_strike.tennis_competitor) || null,
            })
          );
        saveCache(`series/${ticker}`, markets);
        refreshed += 1;
      } catch (fallbackErr) {
        errors.push(`${ticker}: ${err.message} / ${fallbackErr.message}`);
        if (fallbackErr.message.includes("Too many subrequests")) break;
      }
    }
  }

  // Paper-only Set 1 feed (ATP Challenger set-winner markets). It is fetched and
  // cached on its own key, so it stays out of the main match list and can never
  // reach the bet loop or the ledger.
  const set1Rows = [];
  for (const item of PAPER_SET1_SERIES) {
    const cacheKey = `paper-set1/${item.ticker}`;
    const hit = snapshots.get(cacheKey);
    if ((!hit || now - hit.ts >= PAPER_SET1_SERIES_TTL) && callsAboveReserve() >= 2) {
      try {
        const page = await getJson("/events", {
          series_ticker: item.ticker,
          status: "open",
          limit: 200,
          with_nested_markets: true,
          with_milestones: true,
        });
        saveCache(cacheKey, eventMarkets(page));
      } catch (err) {
        errors.push(`${item.ticker}: ${err.message}`);
      }
    }
    const got = snapshots.get(cacheKey);
    if (!got || !Array.isArray(got.value)) continue;
    const age = Math.max(0, now - got.ts);
    for (const market of got.value) {
      set1Rows.push({ ...quote(market), series: item.ticker, tour: item.tour, series_age: age });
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
    const age = Math.max(0, now - hit.ts);
    const empty = Array.isArray(hit.value) && hit.value.length === 0;
    if (age < (empty ? EMPTY_SERIES_TTL : SERIES_TTL)) fresh += 1;
    for (const market of hit.value) {
      markets.push({ ...market, _tour: tourForSeries(item), _series: item.ticker, _age: age });
    }
  }
  const events = groupEvents(markets);
  const data = {
    fetched_at: stamp,
    source: "Kalshi Trade API v2",
    errors,
    counts: {},
    matches: events.flatMap((event) => event.rows),
    futures: futuresRows,
    set1_rows: set1Rows,
  };

  // --- Kalshi live extras: live data, order books, candles, targets, trades ---
  // Every call is optional and cached, so the step stays inside its budget.
  const liveEventTickers = new Set();
  for (const row of data.matches) {
    const status = String(row.milestone_status || "").toLowerCase();
    const end = Date.parse(row.close_time || "");
    const minutes = Number.isFinite(end) ? (end - now * 1000) / 60000 : null;
    const inWindow = minutes !== null && minutes <= LIVE_WINDOW_MINUTES && minutes >= -LIVE_MAX_MINUTES_AFTER;
    const start = Date.parse(row.start_time || "");
    const started = !Number.isFinite(start) || now * 1000 >= start - 5 * 60000;
    if (isLiveStatus(row.milestone_status) || (inWindow && started)) liveEventTickers.add(row.event_ticker);
  }
  const milestoneInfo = new Map();
  const milestoneToEvent = new Map();
  const namesById = new Map();
  for (const market of markets) {
    if (market._milestone_id && !milestoneInfo.has(market._milestone_id)) {
      milestoneInfo.set(market._milestone_id, {
        id: market._milestone_id,
        title: market._milestone_title || "",
        details: {
          status: market._milestone_status,
          round: market._round,
          tournament_name: market._tournament,
          best_of: market._best_of,
        },
      });
    }
    if (market._milestone_id && market.event_ticker) milestoneToEvent.set(market._milestone_id, market.event_ticker);
    const name = playerName(market);
    if (market._competitor_id && name) namesById.set(market._competitor_id, name);
  }
  for (const row of data.matches) {
    if (row.competitor_id && row.player) namesById.set(row.competitor_id, row.player);
    if (row.milestone_id && row.event_ticker) milestoneToEvent.set(row.milestone_id, row.event_ticker);
  }
  const liveTickers = [...new Set(data.matches.filter((row) => liveEventTickers.has(row.event_ticker)).map((row) => row.ticker))].slice(0, 100);

  // Kalshi live data: real match status, sets, games, serve and advantage.
  const milestoneCandidates = [];
  for (const row of data.matches) {
    if (!liveEventTickers.has(row.event_ticker) || !row.milestone_id) continue;
    const liveStatus = isLiveStatus(row.milestone_status);
    const end = Date.parse(row.close_time || "") || now * 1000;
    milestoneCandidates.push({ id: row.milestone_id, priority: liveStatus ? 0 : 1, gap: Math.abs(end - now * 1000) });
  }
  milestoneCandidates.sort((a, b) => a.priority - b.priority || a.gap - b.gap);
  const milestoneIds = [];
  for (const item of milestoneCandidates) {
    if (milestoneIds.includes(item.id)) continue;
    milestoneIds.push(item.id);
    if (milestoneIds.length >= 100) break;
  }
  const kalshiLiveHit = snapshots.get("kalshi-live");
  const liveTtl = Number(env.KALSHI_LIVE_TTL ?? KALSHI_LIVE_TTL);
  let kalshiLiveRows = [];
  let kalshiLiveStatus = "off";
  if (kalshiLiveHit && now - kalshiLiveHit.ts < liveTtl && kalshiLiveHit.value && Array.isArray(kalshiLiveHit.value.rows)) {
    kalshiLiveRows = kalshiLiveHit.value.rows;
    kalshiLiveStatus = "cached";
  } else if (milestoneIds.length && callsAboveReserve() >= 1) {
    try {
      const page = await getJson("/live_data/batch", { milestone_ids: milestoneIds });
      kalshiLiveRows = [];
      for (const entry of page.live_datas || []) {
        const row = kalshiLiveRow(entry, namesById, milestoneInfo.get(entry.milestone_id) || null);
        if (!row) continue;
        row.event_ticker = milestoneToEvent.get(entry.milestone_id) || null;
        kalshiLiveRows.push(row);
      }
      saveCache("kalshi-live", { rows: kalshiLiveRows });
      kalshiLiveStatus = "ok";
    } catch (err) {
      errors.push(`kalshi live data: ${err.message}`);
      kalshiLiveRows = kalshiLiveHit && kalshiLiveHit.value && Array.isArray(kalshiLiveHit.value.rows) ? kalshiLiveHit.value.rows : [];
      kalshiLiveStatus = kalshiLiveRows.length ? "stale" : "error";
    }
  } else if (kalshiLiveHit && kalshiLiveHit.value && Array.isArray(kalshiLiveHit.value.rows)) {
    kalshiLiveRows = kalshiLiveHit.value.rows;
    kalshiLiveStatus = "stale";
  }
  const kalshiByEvent = new Map();
  for (const row of kalshiLiveRows) {
    if (row && row.event_ticker) kalshiByEvent.set(row.event_ticker, row);
  }

  // Order books: visible depth within KALSHI_DEPTH_CENTS of the best price.
  const bookHit = snapshots.get("kalshi-books");
  let bookMap = bookHit && bookHit.value ? bookHit.value : {};
  if (liveTickers.length && (!bookHit || now - bookHit.ts >= KALSHI_BOOK_TTL) && callsAboveReserve() >= 5) {
    try {
      const page = await getJson("/markets/orderbooks", { tickers: liveTickers });
      const depthOf = (levels) => {
        if (!Array.isArray(levels) || !levels.length) return 0;
        const parsed = levels
          .map(([price, size]) => [Number(price), Number(size)])
          .filter(([price, size]) => Number.isFinite(price) && Number.isFinite(size));
        if (!parsed.length) return 0;
        const best = Math.max(...parsed.map(([price]) => price));
        let total = 0;
        for (const [price, size] of parsed) {
          if (price >= best - KALSHI_DEPTH_CENTS / 100 - 1e-9) total += size;
        }
        return round(total, 2);
      };
      const nextMap = {};
      for (const entry of page.orderbooks || []) {
        const book = entry.orderbook_fp || {};
        nextMap[entry.ticker] = {
          bid_depth: depthOf(book.yes_dollars),
          ask_depth: depthOf(book.no_dollars),
        };
      }
      bookMap = nextMap;
      saveCache("kalshi-books", bookMap);
    } catch (err) {
      errors.push(`kalshi orderbooks: ${err.message}`);
    }
  }
  for (const row of data.matches) {
    const book = bookMap[row.ticker];
    if (book) {
      row.bid_depth = book.bid_depth;
      row.ask_depth = book.ask_depth;
    }
  }

  // Candlesticks: the price swing over the last KALSHI_CANDLE_MINUTES minutes.
  const candleHit = snapshots.get("kalshi-candles");
  let candleMap = candleHit && candleHit.value ? candleHit.value : {};
  let candleAge = candleHit ? Math.max(0, now - candleHit.ts) : Infinity;
  if (liveTickers.length && (!candleHit || now - candleHit.ts >= KALSHI_CANDLE_TTL) && callsAboveReserve() >= 5) {
    try {
      const page = await getJson("/markets/candlesticks", {
        market_tickers: liveTickers.join(","),
        start_ts: now - KALSHI_CANDLE_WINDOW_MINUTES * 60,
        end_ts: now,
        period_interval: 1,
      });
      const nextMap = {};
      for (const entry of page.markets || []) {
        const points = [];
        for (const candle of entry.candlesticks || []) {
          const bid = Number(candle.yes_bid && candle.yes_bid.close_dollars);
          const ask = Number(candle.yes_ask && candle.yes_ask.close_dollars);
          let mid = bid > 0 && ask > 0 ? ((bid + ask) / 2) * 100 : null;
          if (mid === null) {
            const price = Number(candle.price && (candle.price.close_dollars ?? candle.price.previous_dollars));
            if (price > 0) mid = price * 100;
          }
          if (mid === null) continue;
          const ts = Number(candle.end_period_ts);
          points.push([Number.isFinite(ts) ? ts : null, mid]);
        }
        if (points.length) {
          const last = points[points.length - 1][1];
          const lastT = points[points.length - 1][0] ?? now;
          const midAt = (targetTs) => {
            const hit = points.find((point) => point[0] !== null && point[0] >= targetTs);
            return hit ? hit[1] : last;
          };
          const high = Math.max(...points.map((point) => point[1]));
          const low = Math.min(...points.map((point) => point[1]));
          nextMap[entry.market_ticker] = {
            swing_5m: round(last - midAt(lastT - KALSHI_CANDLE_MINUTES * 60), 1),
            swing_10m: round(last - midAt(lastT - PAPER_SWING_LOOKBACK_MINUTES * 60), 1),
            swing_high: round(high, 1),
            swing_low: round(low, 1),
          };
        }
      }
      candleMap = nextMap;
      candleAge = 0;
      saveCache("kalshi-candles", candleMap);
    } catch (err) {
      errors.push(`kalshi candlesticks: ${err.message}`);
    }
  }
  for (const row of data.matches) {
    const candle = candleMap[row.ticker];
    if (candle) {
      row.swing_5m = candle.swing_5m;
      row.swing_10m =
        candleAge <= PAPER_SWING_MAX_SIGNAL_AGE_SECONDS ? candle.swing_10m : undefined;
      row.swing_high = candle.swing_high;
      row.swing_low = candle.swing_low;
    }
  }

  // Structured targets: player country and short name from the competitor ID.
  const targetHit = snapshots.get("kalshi-targets");
  let targetMap = targetHit && targetHit.value ? targetHit.value : {};
  const targetIds = [...new Set(data.matches.filter((row) => liveEventTickers.has(row.event_ticker)).map((row) => row.competitor_id).filter(Boolean))].slice(0, 100);
  if (targetIds.length && (!targetHit || now - targetHit.ts >= KALSHI_TARGETS_TTL) && callsAboveReserve() >= 4) {
    try {
      const page = await getJson("/structured_targets", { ids: targetIds });
      const nextMap = { ...targetMap };
      for (const target of page.structured_targets || []) {
        const details = target.details || {};
        nextMap[target.id] = {
          country: details.country_code || details.country || null,
          abbr: details.abbreviation || null,
        };
      }
      targetMap = nextMap;
      saveCache("kalshi-targets", targetMap);
    } catch (err) {
      errors.push(`kalshi structured targets: ${err.message}`);
    }
  }
  for (const row of data.matches) {
    const target = targetMap[row.competitor_id];
    if (target) {
      row.country = target.country;
      row.player_abbr = target.abbr;
    }
  }

  // Public trades: the recent tape of one live market, rotated every minute.
  const tradeHit = snapshots.get("kalshi-trades");
  let tradeMap = tradeHit && tradeHit.value ? tradeHit.value : {};
  if (liveTickers.length && (!tradeHit || now - tradeHit.ts >= KALSHI_TRADES_TTL) && callsAboveReserve() >= 4) {
    const ticker = liveTickers[Math.floor(now / KALSHI_TRADES_TTL) % liveTickers.length];
    try {
      const page = await getJson("/markets/trades", { ticker, min_ts: now - 300, limit: 200 });
      let buy = 0;
      let total = 0;
      let lastPrice = null;
      let lastTime = null;
      for (const trade of page.trades || []) {
        const size = Number(trade.count_fp) || 0;
        total += size;
        const side = String(trade.taker_outcome_side || trade.taker_side || "").toLowerCase();
        if (side === "yes") buy += size;
        const yesPrice = Number(trade.yes_price_dollars);
        if (!lastTime || String(trade.created_time) > lastTime) {
          lastTime = trade.created_time || null;
          lastPrice = Number.isFinite(yesPrice) ? round(yesPrice * 100, 1) : null;
        }
      }
      const trimmed = {};
      for (const key of liveTickers) if (tradeMap[key]) trimmed[key] = tradeMap[key];
      trimmed[ticker] = {
        trades_5m: (page.trades || []).length,
        trade_volume_5m: round(total, 2),
        trade_buy_share: total > 0 ? round(buy / total, 2) : null,
        last_trade_price: lastPrice,
        last_trade_time: lastTime,
      };
      tradeMap = trimmed;
      saveCache("kalshi-trades", tradeMap);
    } catch (err) {
      errors.push(`kalshi trades: ${err.message}`);
    }
  }
  for (const row of data.matches) {
    const trade = tradeMap[row.ticker];
    if (trade) Object.assign(row, trade);
  }
  if (kalshiByEvent.size) liveFeedStatus = "kalshi";

  // Mark live matches before pricing, so the model and the bet rule see them.
  const liveCounts = annotateLive(data.matches, liveRows, now, kalshiByEvent);
  data.counts.live_markets = liveCounts.live_markets;
  data.counts.live_events = liveCounts.live_events;
  data.counts.live_score_events = liveCounts.score_events;
  data.counts.live_kalshi_events = liveCounts.kalshi_events;
  data.counts.live_series = liveCounts.live_series;
  data.counts.live_feed = liveFeedStatus;
  data.counts.kalshi_live_status = kalshiLiveStatus;
  data.counts.book_markets = data.matches.filter((row) => row.ask_depth !== undefined).length;
  data.counts.swing_markets = data.matches.filter((row) => row.swing_5m !== undefined).length;
  data.counts.trade_markets = data.matches.filter((row) => row.trades_5m !== undefined).length;
  data.counts.milestone_events = data.matches.filter((row) => row.milestone_id).length;
  data.counts.tennis_competitions = (tennisMeta.competitions || []).length;
  data.counts.futures_markets = futuresRows.length;
  data.counts.futures_age_seconds = futuresAge;
  data.counts.KXATP = futuresRows.filter((row) => row.tour === "ATP").length;
  data.counts.KXWTA = futuresRows.filter((row) => row.tour === "WTA").length;
  data.counts.series_total = series.length;
  data.counts.match_series = series.length;
  data.series = series.map((item) => ({ ticker: item.ticker, title: item.title || item.ticker }));
  data.counts.match_markets = markets.length;
  data.counts.match_events = events.length;
  data.counts.series_fresh = fresh;
  data.counts.series_refreshed = refreshed;
  data.counts.refresh_pending = Math.max(0, stale.length - refreshed);
  data.counts.series_pending = missing.length;
  data.counts.oldest_series_seconds = series.reduce((max, item) => {
    const hit = snapshots.get(`series/${item.ticker}`);
    return Math.max(max, hit ? Math.max(0, now - hit.ts) : 0);
  }, 0);
  data.counts.call_budget = budgetLeft();
  data.counts.max_calls = MAX_CALLS;

  if (wantModel) {
    const skillWeight = Number(bot.skill_weight ?? 0) || 0;
    priceMatches(data, data.futures, elo, store, skillWeight);
    data.news = recentNews(store, 30);
  }

  let finalBot = bot;
  if (wantCycle && env.DB) {
    const outcome = await runCycleStep(env, {
      data,
      settings,
      bot,
      elo,
      store,
      stamp,
      now,
      cacheWrites,
      errors,
      btcFeed,
    });
    finalBot = outcome.bot;
    if (outcome.summary) data.counts.cycle = outcome.summary;
    else if (cacheWrites.length) {
      try {
        await env.DB.batch(cacheWrites);
      } catch {
        // A failed cache write only means the next call fetches those series again.
      }
    }
    resetLiveCache();
  } else if (cacheWrites.length) {
    try {
      await env.DB.batch(cacheWrites);
    } catch {
      // A failed cache write only means the next call fetches those series again.
    }
  }
  const health = healthFrom(finalBot, settings);
  return { data, health, bot: finalBot, settings };
}
