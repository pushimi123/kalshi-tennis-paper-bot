// Paper-mode logs. They never place a bet and never touch the ledger.
// 1. 30-minute add-on slice: a 70-79c pre-match favorite that drops 10c live.
// 2. Pre-match ask slice: a pre-match favorite whose YES ask is 50-74c.
import {
  PAPER_ADDON_AFTER_MINUTES,
  PAPER_ADDON_BAND_MAX,
  PAPER_ADDON_BAND_MIN,
  PAPER_ADDON_DROP_CENTS,
  PAPER_ADDON_MIN_LIVE_MID,
  PAPER_PREMATCH_ASK_MAX,
  PAPER_PREMATCH_ASK_MIN,
} from "./config.js";
import { round } from "./db.js";
import { feeCents } from "./pricing.js";

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

// Pick the pre-match favorite from one singles match group (two market rows).
// The favorite is the side with the higher YES mid price. Returns null when
// the rows are not a clean singles pair or have no usable start time.
export function prematchFavorite(rows) {
  if (!Array.isArray(rows) || rows.length !== 2) return null;
  const title = String(rows[0].event_title || rows[1].event_title || "");
  if (/\s\/\s/.test(title)) return null;
  if (rows.some((row) => /DOUBLES/i.test(String(row.series || row.event_ticker || row.ticker || "")))) return null;
  if (rows.some((row) => /\s\/\s/.test(String(row.player || "")))) return null;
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
export function prematchPaperEntry(rows, nowMs) {
  const ref = prematchFavorite(rows);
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
// live mid is still at least 50c, and its live ask is at least 10c below the
// frozen pre-match mid.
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
  if (!Number.isFinite(ask) || !(ask > 0 && ask < 100)) return null;
  if (!Number.isFinite(mid) || !(mid >= PAPER_ADDON_MIN_LIVE_MID)) return null;
  if (!(ask <= preMid - PAPER_ADDON_DROP_CENTS)) return null;
  const age = Number(row.series_age);
  return {
    trigger_at: iso(nowMs),
    trigger_ts: Math.floor(nowMs / 1000),
    trigger_minute: Math.floor((nowMs - startMs) / 60000),
    trigger_bid: Number.isFinite(bid) ? round(bid, 2) : null,
    trigger_ask: round(ask, 2),
    trigger_mid: round(mid, 2),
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
  const pnl = round(outcome - ask / 100 - (Number.isFinite(fee) ? fee : 0), 4);
  return { status: "settled", outcome: round(outcome, 6), win: round(outcome, 6), pnl };
}
