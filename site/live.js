// One request's worth of live feed, model and trading step.
//
// The Sites platform allows about 20 outbound fetches per Worker invocation,
// and both Kalshi and Neon over HTTP count against it. So a step reads what it
// needs in one Neon batch, stays inside a small Kalshi budget, and sends every
// write of the step as one transaction.
import {
  CONTEXT_HISTORY_DAYS,
  CYCLE_SECONDS,
  ELO_K,
  ELO_MIN_MATCHES,
  ELO_START,
  LIVE_FEED_TTL,
  LIVE_MAX_OPEN,
  LIVE_PREDICT_SECONDS,
  LIVE_SERIES_TTL,
  LOG_KEEP,
  MAX_OPEN_BETS,
  MODEL_VERSION,
  PREDICT_SECONDS,
  SEED_PAGES,
  SEED_SERIES_PER_STEP,
  SEED_TTL,
  SNAPSHOT_SECONDS,
  STARTING_BANKROLL,
} from "./config.js";
import { botSettings, ensureSchema, logStatement, many, nowIso, round, settingStatement } from "./db.js";
import { surfaceFor } from "./context.js";
import { groupEvents } from "./feed.js";
import { budgetLeft, getJson, MAX_CALLS, resetCalls } from "./kalshi.js";
import { annotateLive, fetchLiveMatches, seriesHasLiveWindow } from "./livefeed.js";
import { calibratedProb, evaluate, fitSkillWeight, skillFor } from "./model.js";
import { feeCents, playerKey, playerName, quote, skillFromFutures } from "./pricing.js";
import { CONTEXT_QUERIES, contextFor, contextStoreFromRows, h2hFor, skillAdjustment } from "./signals.js";
import { exitCents, exitDecision } from "./trading.js";

const SERIES_TTL = 180;
const FUTURES_TTL = 300;
const SERIES_LIST_TTL = 6 * 3600;
const MODEL_CACHE_MS = 30000;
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
    const rowOf = new Map(rows.filter((row) => row.player).map((row) => [row.player, row]));
    const tournament = rows.map((row) => row.tournament).find(Boolean) || null;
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

async function runCycleStep(env, { data, settings, bot, elo, store, stamp, now, cacheWrites, errors }) {
  if (settings.paused === "1") return { bot, summary: null };
  const last = Number(bot.last_cycle_ts || settings.last_cycle_ts || 0) || 0;
  if (now - last < CYCLE_SECONDS) return { bot, summary: null };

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
  const [seedRows, betRows, predRows, settledRows, balanceRows] = await many(env, [
    ["SELECT ticker, ts, since, cursor FROM seed_series", []],
    ["SELECT * FROM bets ORDER BY id", []],
    [
      "SELECT market_ticker, event_ticker, tour, event_title, player, side_skill_diff, model_prob, market_price, market_prob, is_live, close_time, outcome FROM predictions",
      [],
    ],
    ["SELECT event_ticker FROM settled_events", []],
    ["SELECT balance FROM ledger ORDER BY id DESC LIMIT 1", []],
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
  // Series with open bets first, then series with events missing from the live
  // feed (likely finished), oldest event first, then the rest.
  const settleOrder = [...knownSeries, ...[...stats.keys()].filter((ticker) => !knownSeries.has(ticker))].sort((a, b) => {
    const betDiff = Number(openBetSeries.has(b)) - Number(openBetSeries.has(a));
    if (betDiff) return betDiff;
    const sa = stats.get(a) || { missing: 0, oldest: "", unresolved: 0 };
    const sb = stats.get(b) || { missing: 0, oldest: "", unresolved: 0 };
    const missingDiff = Number(sb.missing > 0) - Number(sa.missing > 0);
    if (missingDiff) return missingDiff;
    if (sa.oldest && sb.oldest && sa.oldest !== sb.oldest) return sa.oldest < sb.oldest ? -1 : 1;
    if (sb.unresolved !== sa.unresolved) return sb.unresolved - sa.unresolved;
    return a.localeCompare(b);
  });
  const settleStart = settleOrder.length ? (Number(next.settle_cursor) || 0) % settleOrder.length : 0;
  const settlePicks = [];
  for (let i = 0; i < Math.min(SETTLE_SERIES_PER_STEP, settleOrder.length); i += 1) {
    settlePicks.push(settleOrder[(settleStart + i) % settleOrder.length]);
  }
  next.settle_cursor = settleOrder.length ? (settleStart + settlePicks.length) % settleOrder.length : 0;

  let settled = 0;
  let resolvedPredictions = 0;
  let learned = 0;
  for (const seriesTicker of settlePicks) {
    if (budgetLeft() < 1) break;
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
      const result = (market.result || "").toLowerCase();
      if (result !== "yes" && result !== "no") continue;
      const pred = predByTicker.get(market.ticker);
      if (pred && (pred.outcome === null || pred.outcome === undefined)) {
        pred.outcome = result === "yes" ? 1 : 0;
        resolvedPredictions += 1;
        writes.push(
          env.DB.prepare(
            "UPDATE predictions SET outcome = ?, resolved_at = ? WHERE market_ticker = ? AND outcome IS NULL"
          ).bind(pred.outcome, stamp, market.ticker)
        );
      }
      for (const bet of openBets) {
        if (bet.status !== "open" || bet.market_ticker !== market.ticker) continue;
        const payout = result === bet.side ? Number(bet.contracts) : 0;
        const pnl = round(payout - bet.cost - bet.fee, 4);
        balance = round(balance + payout, 4);
        bet.status = "settled";
        bet.payout = payout;
        bet.pnl = pnl;
        bet.settled_at = stamp;
        writes.push(
          env.DB.prepare("UPDATE bets SET status = 'settled', payout = ?, pnl = ?, settled_at = ? WHERE id = ?").bind(
            payout,
            pnl,
            stamp,
            bet.id
          )
        );
        writes.push(
          env.DB.prepare("INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'settle', ?, ?, ?)").bind(
            stamp,
            payout,
            balance,
            `Bet #${bet.id} ${result.toUpperCase()} ${payout ? "won" : "lost"} ${bet.player}`
          )
        );
        addLog(
          "settle",
          `SETTLED ${bet.event_title} | ${bet.side.toUpperCase()} ${bet.player} -> ${result.toUpperCase()} | P&L ${
            pnl >= 0 ? "+" : ""
          }${pnl.toFixed(2)} | balance $${balance.toFixed(2)}`
        );
        settled += 1;
      }
      const eventTicker = market.event_ticker || market.ticker;
      if (!byEvent.has(eventTicker)) byEvent.set(eventTicker, []);
      byEvent.get(eventTicker).push(market);
    }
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
  next.settled_total = (Number(next.settled_total) || 0) + settled;

  // --- close legacy fake-edge bets ---
  // Bets from before the calibrated model have no model_version. Close them at
  // the live exit price, or void them and return the stake when no price exists.
  let legacyClosed = 0;
  for (const bet of betRows) {
    if (bet.status !== "open") continue;
    if (bet.model_version === MODEL_VERSION) continue;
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
      env.DB.prepare("INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'close', ?, ?, ?)").bind(
        stamp,
        proceeds,
        balance,
        note
      )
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
      let nextCursor = known && known.cursor ? known.cursor : null;
      let end = nextCursor === null && Boolean(known);
      const pages = Math.min(SEED_PAGES, Math.max(1, budgetLeft()));
      for (let page = 0; page < pages; page += 1) {
        if (budgetLeft() < 1) break;
        const answer = await getJson("/markets", {
          series_ticker: ticker,
          status: "settled",
          limit: 1000,
          cursor: nextCursor,
        });
        markets.push(...(answer.markets || []));
        nextCursor = answer.cursor || null;
        if (!nextCursor) {
          end = true;
          break;
        }
      }
      const mark = end ? "" : nextCursor;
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

  // --- sell paper bets on a stop, a trailing stop or a take profit ---
  let sold = 0;
  for (const bet of betRows) {
    if (bet.status !== "open") continue;
    if (bet.model_version !== MODEL_VERSION) continue;
    const row = matchesByTicker.get(bet.market_ticker);
    if (!row) continue;
    const modelProb = row.model_prob === undefined ? storedProb.get(bet.market_ticker) : row.model_prob;
    const decision = exitDecision(bet, row, modelProb);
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
      env.DB.prepare("INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'sell', ?, ?, ?)").bind(
        stamp,
        proceeds,
        balance,
        `Sold #${bet.id} ${bet.side.toUpperCase()} ${bet.player} at ${Math.round(decision.cents)}c (${decision.reason})`
      )
    );
    addLog(
      "settle",
      `${decision.reason.toUpperCase()} ${bet.event_title} | sold ${bet.side.toUpperCase()} ${bet.player} @ ${Math.round(
        decision.cents
      )}c (${(decision.ret * 100).toFixed(0)}%) | P&L ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} | balance $${balance.toFixed(2)}`
    );
    sold += 1;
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

  // --- place paper bets ---
  let placed = 0;
  let livePlaced = 0;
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
  let openCount = betRows.filter((bet) => bet.status === "open").length;
  let openLiveCount = betRows.filter((bet) => bet.status === "open" && Number(bet.is_live || 0) === 1).length;
  if (openCount < MAX_OPEN_BETS) {
    const usedEvents = new Set(betRows.map((bet) => bet.event_ticker));
    const betMarkets = new Set(betRows.map((bet) => bet.market_ticker));
    const groups = new Map();
    for (const row of data.matches || []) {
      if (!row.event_ticker) continue;
      if (!groups.has(row.event_ticker)) groups.set(row.event_ticker, []);
      groups.get(row.event_ticker).push(row);
    }
    let cash = balance;
    let openValue = round(openValueNow(), 4);
    let equity = round(cash + openValue, 4);
    for (const [eventTicker, rows] of groups) {
      if (openCount >= MAX_OPEN_BETS) break;
      const eventHasBet = usedEvents.has(eventTicker);
      let best = null;
      for (const row of rows) {
        if (row.model_prob === null || row.model_prob === undefined) continue;
        // Pre-match: one bet per match. Live: a new live bet can open on a
        // match that already has a position, to hedge or to trade a price
        // swing. The bet market ticker stays unique, so the other player's
        // market is the new side.
        if (eventHasBet && !row.live) continue;
        const candidate = evaluate(row, row.model_prob, equity, { live: Boolean(row.live) });
        if (candidate && (!best || candidate.edge > best.edge)) best = { ...candidate, row };
      }
      if (!best || betMarkets.has(best.row.ticker)) continue;
      const isLive = Boolean(best.row.live);
      if (isLive && openLiveCount >= LIVE_MAX_OPEN) continue;
      const debit = round(best.cost + best.fee, 4);
      if (debit > cash) continue;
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
        env.DB.prepare("INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'bet', ?, ?, ?)").bind(
          stamp,
          -debit,
          cash,
          `${best.side.toUpperCase()} ${best.contracts}x ${best.row.player} @ ${best.price.toFixed(2)}`
        )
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
  next.live_feed = data.counts.live_feed || "off";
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
  // Postgres takes the whole step as one transaction (the shim splits it by
  // size); D1 takes small batches.
  const chunk = env.DB.kind === "postgres" ? writes.length : 50;
  for (let start = 0; start < writes.length; start += chunk) {
    await env.DB.batch(writes.slice(start, start + chunk));
  }

  return { bot: next, summary: { placed, live_placed: livePlaced, settled, sold, legacy_closed: legacyClosed, enrich: null } };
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
  ];
  if (wantModel && staleModel) {
    reads.push(["SELECT player_key, tour, rating, matches FROM elo", []]);
    reads.push(...CONTEXT_QUERIES);
  }
  const results = await many(env, reads);
  const [cacheRows, settingRows, ...modelRows] = results;
  const rawSettings = {};
  for (const row of settingRows) rawSettings[row.key] = row.value;
  const settings = botSettings(rawSettings);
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

  // Series list (6 h cache, one call).
  let series = [];
  const listHit = snapshots.get("series-list");
  if (listHit && now - listHit.ts < SERIES_LIST_TTL) {
    series = listHit.value;
  } else {
    try {
      const list = (await getJson("/series", { category: "Sports", limit: 1000 })).series || [];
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

  // Futures (5 min cache, four calls when due).
  let futuresRows = [];
  let futuresAge = null;
  const futuresHit = snapshots.get("futures");
  if (futuresHit && now - futuresHit.ts < FUTURES_TTL) {
    futuresRows = futuresHit.value;
    futuresAge = now - futuresHit.ts;
  } else if (wantFutures && budgetLeft() >= 4 && (budgetLeft() >= 8 || !futuresHit)) {
    const rows = [];
    for (const [seriesTicker, tour] of [["KXATP", "ATP"], ["KXWTA", "WTA"]]) {
      try {
        const eventsPage = await getJson("/events", { series_ticker: seriesTicker, status: "open", limit: 200 });
        const titles = new Map(
          (eventsPage.events || []).map((event) => [event.event_ticker, event.title || event.event_ticker])
        );
        const page = await getJson("/markets", { series_ticker: seriesTicker, status: "open", limit: 200 });
        for (const market of page.markets || []) {
          rows.push({ ...quote(market), tour, event_title: titles.get(market.event_ticker) || market.event_ticker });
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
    } else if (futuresHit) {
      futuresRows = futuresHit.value;
      futuresAge = now - futuresHit.ts;
    }
  } else if (futuresHit) {
    futuresRows = futuresHit.value;
    futuresAge = now - futuresHit.ts;
  }

  // Refresh the stalest match series (a few per step). A series with a match
  // in the live window is refreshed every minute, and first, so live prices
  // are fresh enough to bet on.
  const stale = series
    .map((item) => {
      const hit = snapshots.get(`series/${item.ticker}`);
      const liveSeries = hit ? seriesHasLiveWindow(hit.value, now) : false;
      const ttl = liveSeries ? LIVE_SERIES_TTL : SERIES_TTL;
      return { item, age: hit ? now - hit.ts : null, liveSeries, ttl };
    })
    .filter((entry) => entry.age === null || entry.age >= entry.ttl)
    .sort((a, b) => Number(b.liveSeries) - Number(a.liveSeries) || (b.age ?? 1e9) - (a.age ?? 1e9));
  const liveStale = stale.some((entry) => entry.liveSeries);
  const refreshPicks = stale.slice(0, refreshLimit + (liveStale ? 1 : 0));
  let refreshed = 0;
  for (const entry of refreshPicks) {
    // Leave calls for settlement and the seed.
    if (budgetLeft() <= 3) break;
    const ticker = entry.item.ticker;
    try {
      const page = await getJson("/markets", { series_ticker: ticker, status: "open", limit: 200 });
      const markets = (page.markets || []).filter((market) => market.status === "active");
      saveCache(`series/${ticker}`, markets);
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
    const age = Math.max(0, now - hit.ts);
    if (age < SERIES_TTL) fresh += 1;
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
  };
  // Mark live matches before pricing, so the model and the bet rule see them.
  const liveCounts = annotateLive(data.matches, liveRows, now);
  data.counts.live_markets = liveCounts.live_markets;
  data.counts.live_events = liveCounts.live_events;
  data.counts.live_score_events = liveCounts.score_events;
  data.counts.live_series = liveCounts.live_series;
  data.counts.live_feed = liveFeedStatus;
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

  const bot = parseBot(rawSettings);
  if (wantModel) {
    const skillWeight = Number(bot.skill_weight ?? 0) || 0;
    priceMatches(data, data.futures, elo, store, skillWeight);
  }

  let finalBot = bot;
  if (wantCycle && env.DB) {
    const outcome = await runCycleStep(env, { data, settings, bot, elo, store, stamp, now, cacheWrites, errors });
    finalBot = outcome.bot;
    if (outcome.summary) data.counts.cycle = outcome.summary;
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
