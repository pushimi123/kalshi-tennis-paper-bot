// Paper-mode logs. They never place a bet and never touch the ledger.
// 1. 30-minute add-on slice: a 90c+ pre-match favorite that drops 5c live.
// 2. Pre-match ask slice: a pre-match favorite whose YES ask is 50-74c.
import {
  PAPER_ADDON_AFTER_MINUTES,
  PAPER_ADDON_BAND_MAX,
  PAPER_ADDON_BAND_MIN,
  PAPER_ADDON_DROP_CENTS,
  PAPER_ADDON_MAX_ASK,
  PAPER_ADDON_MAX_SPREAD,
  PAPER_ADDON_MIN_ASK,
  PAPER_ADDON_MIN_LIVE_MID,
  PAPER_GULIN_DROP_CENTS,
  PAPER_GULIN_MAX_ASK,
  PAPER_GULIN_MAX_SPREAD,
  PAPER_GULIN_MIN_ASK,
  PAPER_LIVE_SNAPSHOT_SERIES,
  PAPER_PREMATCH_ASK_MAX,
  PAPER_PREMATCH_ASK_MIN,
  PAPER_SET1_MAX_AGE_SECONDS,
  PAPER_SET1_MAX_SPREAD,
  PAPER_SET1_RULE,
  PAPER_SET1_SERIES,
  PAPER_SET1_UNDERDOG_MAX,
  PAPER_SET1_UNDERDOG_MIN,
  PAPER_SET1_UNDERDOG_RULE,
} from "./config.js";
import { round } from "./db.js";
import { liveBetReady } from "./livefeed.js";
import { feeCents, playerKey } from "./pricing.js";

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

// True when the match group is doubles: the series or event ticker has
// DOUBLES, or the event title or a player name is a pair with " / ".
export function isDoublesRows(rows) {
  return (rows || []).some(
    (row) =>
      /DOUBLES/i.test(String(row.series || row.event_ticker || row.ticker || "")) ||
      /\s\/\s/.test(String(row.event_title || "")) ||
      /\s\/\s/.test(String(row.player || ""))
  );
}

// Pick the pre-match favorite from one match group (two market rows). The
// favorite is the side with the higher YES mid price. Returns null when the
// rows are not a clean pair or have no usable start time. A doubles group is
// skipped unless options.allowDoubles is true; the result has a doubles flag.
export function prematchFavorite(rows, options = {}) {
  if (!Array.isArray(rows) || rows.length !== 2) return null;
  const doubles = isDoublesRows(rows);
  if (doubles && !options.allowDoubles) return null;
  const title = String(rows[0].event_title || rows[1].event_title || "");
  const [a, b] = rows;
  const midA = Number(a.mid);
  const midB = Number(b.mid);
  if (!(midA > 0 && midA < 100) || !(midB > 0 && midB < 100)) return null;
  const fav = midA >= midB ? a : b;
  const startRaw = fav.start_time || (rows.find((row) => row.start_time) || {}).start_time || null;
  const startMs = Date.parse(String(startRaw || ""));
  if (!Number.isFinite(startMs)) return null;
  const ask = Number(fav.ask);
  return {
    event_ticker: fav.event_ticker || (rows.find((row) => row.event_ticker) || {}).event_ticker || null,
    market_ticker: fav.ticker,
    tour: fav.tour || (rows.find((row) => row.tour) || {}).tour || null,
    event_title: title || null,
    player: fav.player || null,
    doubles,
    pre_mid: round(Number(fav.mid), 2),
    pre_ask: Number.isFinite(ask) && ask > 0 ? round(ask, 2) : null,
    start_time: startRaw,
    start_ms: startMs,
  };
}

export function inAddonBand(preMid) {
  const value = Number(preMid);
  return Number.isFinite(value) && value >= PAPER_ADDON_BAND_MIN && value < PAPER_ADDON_BAND_MAX;
}

export function inPrematchPaperBand(ask) {
  const value = Number(ask);
  return Number.isFinite(value) && value >= PAPER_PREMATCH_ASK_MIN && value < PAPER_PREMATCH_ASK_MAX;
}

// One paper entry per match: the first pre-match quote whose real YES ask is in
// the 50-74c band. The paper buy is 1 contract YES at that ask plus the real
// rounded-up fee. Returns null when the match is live, started, out of band or
// has no usable ask.
export function prematchPaperEntry(rows, nowMs, options = {}) {
  const ref = prematchFavorite(rows, options);
  if (!ref) return null;
  if (!(nowMs < ref.start_ms)) return null;
  if ((rows || []).some((row) => row.live)) return null;
  const ask = Number(ref.pre_ask);
  if (!Number.isFinite(ask) || !(ask > 0 && ask < 100)) return null;
  if (!inPrematchPaperBand(ask)) return null;
  const fav = (rows || []).find((row) => row.ticker === ref.market_ticker) || {};
  const bid = Number(fav.bid);
  const age = Number(fav.series_age);
  const modelProb = Number(fav.model_prob);
  return {
    side: "yes",
    doubles: Boolean(ref.doubles),
    market_ticker: ref.market_ticker,
    tour: ref.tour,
    event_title: ref.event_title,
    player: ref.player,
    pre_mid: round(Number(ref.pre_mid), 2),
    pre_ask: round(ask, 2),
    start_time: ref.start_time,
    trigger_at: iso(nowMs),
    trigger_ts: Math.floor(nowMs / 1000),
    trigger_minute: null,
    trigger_bid: fav.bid === null || fav.bid === undefined || !Number.isFinite(bid) ? null : round(bid, 2),
    trigger_ask: round(ask, 2),
    trigger_mid: round(Number(ref.pre_mid), 2),
    trigger_age: fav.series_age === null || fav.series_age === undefined || !Number.isFinite(age) ? null : Math.round(age),
    fee: round(feeCents(ask, 1) / 100, 4),
    model_prob:
      fav.model_prob === null || fav.model_prob === undefined || !Number.isFinite(modelProb)
        ? null
        : round(modelProb, 6),
  };
}

// Trigger when the match is more than 30 minutes past its start, the favorite's
// live mid is still at least 50c, the quote is two-sided with a spread of 5c or
// less, the ask is 5-95c, and the live ask is at least 5c below the frozen
// pre-match mid.
export function paperAddonTrigger(watcher, row, nowMs) {
  if (!watcher || !row || watcher.status !== "watching") return null;
  if (String(row.ticker) !== String(watcher.market_ticker)) return null;
  if (!row.live) return null;
  const startMs = Date.parse(String(row.start_time || watcher.start_time || ""));
  if (!Number.isFinite(startMs)) return null;
  if (!(nowMs > startMs + PAPER_ADDON_AFTER_MINUTES * 60000)) return null;
  const preMid = Number(watcher.pre_mid);
  const ask = Number(row.ask);
  const bid = Number(row.bid);
  const mid = Number(row.mid);
  if (!Number.isFinite(preMid)) return null;
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) return null;
  if (!(bid > 0 && ask > bid && ask < 100)) return null;
  if (ask - bid > PAPER_ADDON_MAX_SPREAD) return null;
  if (!(ask >= PAPER_ADDON_MIN_ASK && ask <= PAPER_ADDON_MAX_ASK)) return null;
  if (!Number.isFinite(mid) || !(mid >= PAPER_ADDON_MIN_LIVE_MID)) return null;
  if (!(ask <= preMid - PAPER_ADDON_DROP_CENTS)) return null;
  const age = Number(row.series_age);
  return {
    trigger_at: iso(nowMs),
    trigger_ts: Math.floor(nowMs / 1000),
    trigger_minute: Math.floor((nowMs - startMs) / 60000),
    trigger_bid: round(bid, 2),
    trigger_ask: round(ask, 2),
    trigger_mid: round(mid, 2),
    trigger_age: row.series_age === null || row.series_age === undefined || !Number.isFinite(age) ? null : Math.round(age),
    fee: round(feeCents(ask, 1) / 100, 4),
  };
}

// Gulin logger trigger: the pre-match favorite is now live with a confirmed,
// fresh quote. The spread is 5c or less, and the YES ask is at least 20c below
// the frozen pre-match mid, from 3c up to 60c. Returns the logged paper entry
// fields, or null when the rule does not fit.
export function gulinTrigger(watcher, row, nowMs) {
  if (!watcher || !row || watcher.status !== "watching") return null;
  if (String(row.ticker) !== String(watcher.market_ticker)) return null;
  if (!liveBetReady(row)) return null;
  const preMid = Number(watcher.pre_mid);
  const bid = Number(row.bid);
  const ask = Number(row.ask);
  const mid = Number(row.mid);
  if (!Number.isFinite(preMid)) return null;
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) return null;
  if (!(bid > 0 && ask > bid && ask < 100)) return null;
  if (ask - bid > PAPER_GULIN_MAX_SPREAD) return null;
  if (!(ask >= PAPER_GULIN_MIN_ASK && ask <= PAPER_GULIN_MAX_ASK)) return null;
  if (!(ask <= preMid - PAPER_GULIN_DROP_CENTS)) return null;
  const startMs = Date.parse(String(row.start_time || watcher.start_time || ""));
  const age = Number(row.series_age);
  return {
    side: "yes",
    trigger_at: iso(nowMs),
    trigger_ts: Math.floor(nowMs / 1000),
    trigger_minute: Number.isFinite(startMs) ? Math.floor((nowMs - startMs) / 60000) : null,
    trigger_bid: round(bid, 2),
    trigger_ask: round(ask, 2),
    trigger_mid: Number.isFinite(mid) && mid > 0 ? round(mid, 2) : round((bid + ask) / 2, 2),
    trigger_age: row.series_age === null || row.series_age === undefined || !Number.isFinite(age) ? null : Math.round(age),
    fee: round(feeCents(ask, 1) / 100, 4),
  };
}

// Settle a watcher when the favorite's market gets a Kalshi result.
// Untriggered watchers become no_trigger; triggered watchers get 1-contract
// paper P&L at the logged ask plus fee. The watcher always buys YES.
export function paperAddonResult(watcher, yesValue) {
  const outcome = Number(yesValue);
  if (!Number.isFinite(outcome)) return null;
  if (watcher.status === "watching") {
    return { status: "no_trigger", outcome: round(outcome, 6), win: null, pnl: null };
  }
  if (watcher.status !== "triggered") return null;
  const ask = Number(watcher.trigger_ask);
  if (!Number.isFinite(ask)) return null;
  const fee = Number(watcher.fee);
  // A NO paper buy pays 1 minus the YES outcome. Older rules always buy YES.
  const side = String(watcher.side || "yes").toLowerCase() === "no" ? "no" : "yes";
  const win = side === "no" ? 1 - outcome : outcome;
  const pnl = round(win - ask / 100 - (Number.isFinite(fee) ? fee : 0), 4);
  return { status: "settled", outcome: round(outcome, 6), win: round(win, 6), pnl };
}

// --- Paper-only Set 1 logger (ATP Challenger) -------------------------------
// Invert the match win chance into a per-set chance, assuming sets are
// independent. Same formula as the set-betting backtest.
export function setProbFromMatch(matchProb, bestOf = 3) {
  const target = Math.min(Math.max(Number(matchProb), 0.001), 0.999);
  let lo = 0.001;
  let hi = 0.999;
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + hi) / 2;
    const p = Number(bestOf) === 5 ? 10 * mid ** 3 - 15 * mid ** 4 + 6 * mid ** 5 : mid * mid * (3 - 2 * mid);
    if (p < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

// Map a Set 1 event ticker to its match event ticker. Only Set 1 events (suffix
// -1) of the configured series are used. Returns null for Set 2 or other series.
export function set1EventInfo(eventTicker) {
  const text = String(eventTicker || "").toUpperCase();
  for (const item of PAPER_SET1_SERIES) {
    const prefix = `${String(item.ticker).toUpperCase()}-`;
    if (!text.startsWith(prefix)) continue;
    const root = text.slice(prefix.length).match(/^(.*)-1$/);
    if (!root) continue;
    return { ...item, root_part: root[1], match_event: `${item.match}-${root[1]}` };
  }
  return null;
}

// A usable pre-match quote: not started, not live, two-sided, spread <= 5c and
// age <= 120s. Returns null when the row fails the gate.
function set1Quote(row, nowMs) {
  if (!row || row.live) return null;
  const status = String(row.milestone_status || "").toLowerCase();
  if (status && !["not_started", "scheduled", "pre_game", "prematch"].includes(status)) return null;
  const startMs = Date.parse(String(row.start_time || ""));
  if (!Number.isFinite(startMs) || !(nowMs < startMs)) return null;
  const bid = Number(row.bid);
  const ask = Number(row.ask);
  const mid = Number(row.mid);
  const age = Number(row.series_age);
  if (!(bid > 0 && ask > 0 && ask < 100 && bid <= ask)) return null;
  if (!(mid > 0 && mid < 100)) return null;
  if (!(Number.isFinite(age) && age >= 0 && age <= PAPER_SET1_MAX_AGE_SECONDS)) return null;
  if (ask - bid > PAPER_SET1_MAX_SPREAD) return null;
  const rawNoAsk = row.no_ask;
  const noAsk = rawNoAsk === null || rawNoAsk === undefined || rawNoAsk === "" ? 100 - bid : Number(rawNoAsk);
  if (!(noAsk > 0 && noAsk < 100)) return null;
  return { bid, ask, noAsk, mid, age, spread: ask - bid, startMs };
}

// Fair Set 1 chance for each player from the two match-moneyline mids. Remove
// the margin, then invert the best-of-3 or best-of-5 set formula.
function set1FairProbs(rows, matchRows, bestOf) {
  const mids = new Map();
  for (const row of matchRows || []) {
    const key = playerKey(row.player);
    const mid = Number(row.mid);
    if (key && mid > 0 && mid < 100 && !mids.has(key)) mids.set(key, mid);
  }
  let total = 0;
  for (const row of rows) {
    const mid = mids.get(playerKey(row.player));
    if (!(mid > 0 && mid < 100)) return null;
    total += mid;
  }
  if (!(total > 0)) return null;
  const fair = new Map();
  for (const row of rows) {
    const mid = mids.get(playerKey(row.player));
    fair.set(playerKey(row.player), setProbFromMatch(mid / total, bestOf));
  }
  return fair;
}

// Build the paper rows for one Set 1 match. Returns [] when the match is out of
// scope or fails the quote gate. The first row is the highest-EV side at the
// real ask after the real fee (1 contract). When the underdog mid is 20-34.9c
// a second row logs the favorite YES side. No bets, no stakes, no ledger.
export function set1PaperEntries(rows, matchRows, nowMs) {
  if (!Array.isArray(rows) || rows.length !== 2) return [];
  if (rows.some((row) => !row || !playerKey(row.player) || /\/|DOUBLES/i.test(String(row.player)))) return [];
  const keys = new Set(rows.map((row) => playerKey(row.player)));
  if (keys.size !== 2) return [];
  const info = set1EventInfo(rows[0].event_ticker);
  if (!info) return [];
  const quotes = rows.map((row) => set1Quote(row, nowMs));
  if (quotes.some((q) => q === null)) return [];
  const fair = set1FairProbs(rows, matchRows, Number(info.best_of) || 3);
  if (!fair) return [];
  const startMs = Math.min(...quotes.map((q) => q.startMs));
  const startTime = rows.find((_, i) => quotes[i].startMs === startMs).start_time;
  const eventTitle = rows.map((row) => row.player).join(" vs ");
  const options = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const q = quotes[i];
    const ps = fair.get(playerKey(row.player));
    const feeYes = round(feeCents(q.ask, 1) / 100, 4);
    options.push({
      rule: PAPER_SET1_RULE,
      market_ticker: row.ticker,
      player: row.player,
      side: "yes",
      fair: ps,
      ask: round(q.ask, 2),
      bid: round(q.bid, 2),
      mid: round(q.mid, 2),
      age: q.age,
      spread: q.spread,
      fee: feeYes,
      ev: round(ps - q.ask / 100 - feeYes, 6),
    });
    const feeNo = round(feeCents(q.noAsk, 1) / 100, 4);
    options.push({
      rule: PAPER_SET1_RULE,
      market_ticker: row.ticker,
      player: row.player,
      side: "no",
      fair: 1 - ps,
      ask: round(q.noAsk, 2),
      bid: round(100 - q.ask, 2),
      mid: round(100 - q.mid, 2),
      age: q.age,
      spread: q.spread,
      fee: feeNo,
      ev: round(1 - ps - q.noAsk / 100 - feeNo, 6),
    });
  }
  let best = options[0];
  for (const option of options) if (option.ev > best.ev) best = option;
  const out = [{ ...best, event_ticker: rows[0].event_ticker, event_title: eventTitle, start_time: startTime, start_ms: startMs }];
  const sorted = rows
    .map((row, i) => ({ row, q: quotes[i] }))
    .sort((a, b) => a.q.mid - b.q.mid);
  const dog = sorted[0];
  const fav = sorted[1];
  if (dog.q.mid >= PAPER_SET1_UNDERDOG_MIN && dog.q.mid < PAPER_SET1_UNDERDOG_MAX) {
    const favFair = fair.get(playerKey(fav.row.player));
    const fee = round(feeCents(fav.q.ask, 1) / 100, 4);
    out.push({
      rule: PAPER_SET1_UNDERDOG_RULE,
      event_ticker: rows[0].event_ticker,
      market_ticker: fav.row.ticker,
      player: fav.row.player,
      side: "yes",
      fair: favFair,
      ask: round(fav.q.ask, 2),
      bid: round(fav.q.bid, 2),
      mid: round(fav.q.mid, 2),
      age: fav.q.age,
      spread: fav.q.spread,
      fee,
      ev: round(favFair - fav.q.ask / 100 - fee, 6),
      event_title: eventTitle,
      start_time: startTime,
      start_ms: startMs,
      underdog_mid: round(dog.q.mid, 2),
    });
  }
  return out;
}

// --- Paper-only live snapshot logger (ATP Challenger) ----------------------
// Build one snapshot per live ATP Challenger match for this cycle. Each row
// holds the score (sets, games, points, tiebreak, server, advantage), serve
// stats for both players and both live match prices. Logging only: no bets, no
// stakes, no ledger.
const numOrNull = (value, digits = 2) => {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? round(number, digits) : null;
};
const jsonOrNull = (value) => (value === null || value === undefined ? null : JSON.stringify(value));

export function liveSnapshotRows(matches, nowMs) {
  const allowed = new Set(PAPER_LIVE_SNAPSHOT_SERIES.map((ticker) => String(ticker).toUpperCase()));
  const groups = new Map();
  for (const row of matches || []) {
    if (!row || !row.event_ticker) continue;
    const series = String(row.series || String(row.event_ticker).split("-")[0] || "").toUpperCase();
    if (!allowed.has(series)) continue;
    if (!groups.has(row.event_ticker)) groups.set(row.event_ticker, []);
    groups.get(row.event_ticker).push(row);
  }
  const out = [];
  for (const [eventTicker, rows] of groups) {
    if (rows.length < 2) continue;
    const liveRows = rows.filter((row) => row.live);
    if (!liveRows.length) continue;
    const state = rows.map((row) => row.live_state).find(Boolean) || null;
    const score = state && state.score ? state.score : null;
    const stats = state && state.stats ? state.stats : null;
    const hasScore = Boolean(score || stats || liveRows.some((row) => row.live_score || row.live_stats));
    if (!hasScore) continue;
    // Keep the score orientation from the live state when its names match the
    // two market rows. Otherwise use a stable player-name order.
    let p1Row = null;
    let p2Row = null;
    if (state && state.p1 && state.p2) {
      p1Row = rows.find((row) => playerKey(row.player) === playerKey(state.p1)) || null;
      p2Row = rows.find((row) => playerKey(row.player) === playerKey(state.p2)) || null;
    }
    if (!p1Row || !p2Row) {
      const sorted = rows.slice().sort((a, b) => playerKey(a.player).localeCompare(playerKey(b.player)));
      p1Row = sorted[0];
      p2Row = sorted[1];
    }
    const p1 = (state && state.p1 && p1Row && playerKey(p1Row.player) === playerKey(state.p1) ? state.p1 : p1Row.player) || null;
    const p2 = (state && state.p2 && p2Row && playerKey(p2Row.player) === playerKey(state.p2) ? state.p2 : p2Row.player) || null;
    const startRaw = (rows.find((row) => row.start_time) || {}).start_time || null;
    const startMs = Date.parse(String(startRaw || ""));
    const minute = Number.isFinite(startMs) ? Math.floor((nowMs - startMs) / 60000) : null;
    const ageRaw = rows.map((row) => numOrNull(row.series_age, 0)).find((value) => value !== null);
    const price = (row) => ({
      bid: row ? numOrNull(row.bid) : null,
      ask: row ? numOrNull(row.ask) : null,
      mid: row ? numOrNull(row.mid) : null,
      last: row ? numOrNull(row.last) : null,
    });
    const a = price(p1Row);
    const b = price(p2Row);
    out.push({
      ts: iso(nowMs),
      ts_unix: Math.floor(nowMs / 1000),
      event_ticker: eventTicker,
      tour: (rows.find((row) => row.tour) || {}).tour || "ATP",
      series: (rows.find((row) => row.series) || {}).series || null,
      event_title: (rows.find((row) => row.event_title) || {}).event_title || null,
      start_time: startRaw,
      minute,
      match_status: (rows.find((row) => row.match_status) || {}).match_status || (state && state.match_status) || null,
      live_source: (liveRows.find((row) => row.live_source) || {}).live_source || null,
      p1,
      p2,
      sets: jsonOrNull(score && score.sets),
      games: jsonOrNull(score && score.games),
      points: jsonOrNull(score && score.points),
      tiebreak: jsonOrNull(score && score.tiebreak),
      server: score ? numOrNull(score.server, 0) : null,
      advantage: state ? numOrNull(state.advantage, 0) : null,
      stats_p1: jsonOrNull(stats && stats.p1),
      stats_p2: jsonOrNull(stats && stats.p2),
      p1_bid: a.bid,
      p1_ask: a.ask,
      p1_mid: a.mid,
      p1_last: a.last,
      p2_bid: b.bid,
      p2_ask: b.ask,
      p2_mid: b.mid,
      p2_last: b.last,
      price_age: ageRaw === undefined ? null : ageRaw,
      live_score: (liveRows.find((row) => row.live_score) || {}).live_score || null,
    });
  }
  return out;
}
