// Paper-mode add-on tracker for the 30-minute slice (70-79c pre-match favorite).
// Logging only: this module never places a bet and never touches the ledger.
import {
  PAPER_ADDON_AFTER_MINUTES,
  PAPER_ADDON_BAND_MAX,
  PAPER_ADDON_BAND_MIN,
  PAPER_ADDON_DROP_CENTS,
  PAPER_ADDON_MIN_LIVE_MID,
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
    side: "yes",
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
  const fee = round(feeCents(ask, 1) / 100, 4);
  return {
    trigger_at: iso(nowMs),
    trigger_ts: Math.floor(nowMs / 1000),
    trigger_minute: Math.floor((nowMs - startMs) / 60000),
    trigger_bid: Number.isFinite(bid) ? round(bid, 2) : null,
    trigger_ask: round(ask, 2),
    trigger_mid: round(mid, 2),
    trigger_age:
      row.series_age !== null && row.series_age !== undefined && Number.isFinite(Number(row.series_age))
        ? Math.round(Number(row.series_age))
        : null,
    fee,
  };
}

// Settle a watcher when the favorite's market gets a Kalshi result.
// Untriggered watchers become no_trigger; triggered watchers get 1-contract
// paper P&L at the logged ask plus fee.
export function paperAddonResult(watcher, yesValue) {
  const outcome = Number(yesValue);
  if (!Number.isFinite(outcome)) return null;
  if (watcher.status === "watching") {
    return { status: "no_trigger", outcome: round(outcome, 6), win: null, pnl: null };
  }
  if (watcher.status !== "triggered") return null;
  const ask = Number(watcher.trigger_ask);
  if (!Number.isFinite(ask)) return null;
  const win = watcher.side === "no" ? 1 - outcome : outcome;
  const fee = Number(watcher.fee);
  const pnl = round(win - ask / 100 - (Number.isFinite(fee) ? fee : 0), 4);
  return { status: "settled", outcome: round(outcome, 6), win: round(win, 6), pnl };
}
