// Paper-only in-play swing rule (mean reversion after a sharp price move).
//
// Backtest on 4,047 settled Kalshi tennis matches (Oct-Dec 2026, 1-minute
// quotes): after YES mid falls 25c or more over 10 minutes, buy that side (YES
// at ask) and sell at the bid 60 minutes later. When YES rises 25c or more,
// buy NO at its ask (100 - YES bid) and sell at the NO bid. One contract, one
// open position per match, entry price 3-50c, spread 5c or less, fee on both
// legs. 717 trades, 64.2% winners, +12.15c net per trade, ROI 35%.
import {
  PAPER_SWING_CONTRACTS,
  PAPER_SWING_DROP_CENTS,
  PAPER_SWING_HOLD_MINUTES,
  PAPER_SWING_MAX_ENTRY_CENTS,
  PAPER_SWING_MAX_SPREAD,
  PAPER_SWING_MIN_ENTRY_CENTS,
  PAPER_SWING_SERIES,
} from "./config.js";
import { round } from "./db.js";
import { liveBetReady } from "./livefeed.js";
import { isDoublesRow } from "./model.js";
import { feeCents } from "./pricing.js";

// One live row -> one swing candidate, or null when the rule does not fit.
export function swingCandidate(row) {
  if (!row || !row.ticker || !row.event_ticker || !row.player) return null;
  const series = String(row.series || "").toUpperCase();
  if (!PAPER_SWING_SERIES.includes(series)) return null;
  if (isDoublesRow(row)) return null;
  // Live only: confirmed score/status source and a fresh series price.
  if (!liveBetReady(row)) return null;
  const bid = Number(row.bid);
  const ask = Number(row.ask);
  if (!(bid > 0 && ask > 0 && ask > bid)) return null;
  const spread = round(ask - bid, 2);
  if (spread > PAPER_SWING_MAX_SPREAD) return null;
  if (row.swing_10m === null || row.swing_10m === undefined) return null;
  const swing = Number(row.swing_10m);
  if (!Number.isFinite(swing)) return null;
  let side = null;
  let entryCents = null;
  if (swing <= -PAPER_SWING_DROP_CENTS) {
    side = "yes";
    entryCents = ask;
  } else if (swing >= PAPER_SWING_DROP_CENTS) {
    side = "no";
    const noAsk = Number(row.no_ask);
    entryCents = noAsk > 0 ? noAsk : round(100 - bid, 2);
  } else {
    return null;
  }
  if (entryCents < PAPER_SWING_MIN_ENTRY_CENTS || entryCents > PAPER_SWING_MAX_ENTRY_CENTS) return null;
  // A full 60-minute hold needs at least 60 minutes left before expected end.
  if (row.minutes_to_end !== null && row.minutes_to_end !== undefined) {
    const left = Number(row.minutes_to_end);
    if (Number.isFinite(left) && left < PAPER_SWING_HOLD_MINUTES) return null;
  }
  const contracts = PAPER_SWING_CONTRACTS;
  const price = round(entryCents / 100, 4);
  const fee = round(feeCents(entryCents, contracts) / 100, 4);
  const cost = round(contracts * price, 4);
  return {
    ticker: row.ticker,
    event_ticker: row.event_ticker,
    series,
    tour: row.tour,
    event_title: row.event_title || row.tournament || null,
    player: row.player,
    side,
    price,
    price_cents: entryCents,
    contracts,
    cost,
    fee,
    swing_cents: round(swing, 1),
    spread,
    model_prob: row.model_prob === undefined ? null : row.model_prob,
  };
}

// Pick at most one candidate per match, biggest 10-minute move first. Both
// sides of one match can signal the same move, so keep only the cheaper fill.
export function collectSwingEntries(rows, { excludeEvents = new Set(), excludeMarkets = new Set(), limit = Infinity } = {}) {
  const best = new Map();
  for (const row of rows || []) {
    if (!row || !row.event_ticker || !row.ticker) continue;
    if (excludeEvents.has(row.event_ticker) || excludeMarkets.has(row.ticker)) continue;
    const candidate = swingCandidate(row);
    if (!candidate) continue;
    const old = best.get(row.event_ticker);
    if (
      !old ||
      candidate.price_cents < old.price_cents ||
      (candidate.price_cents === old.price_cents && Math.abs(candidate.swing_cents) > Math.abs(old.swing_cents)) ||
      (candidate.price_cents === old.price_cents &&
        Math.abs(candidate.swing_cents) === Math.abs(old.swing_cents) &&
        candidate.ticker < old.ticker)
    ) {
      best.set(row.event_ticker, candidate);
    }
  }
  const list = [...best.values()].sort(
    (a, b) =>
      Math.abs(b.swing_cents) - Math.abs(a.swing_cents) ||
      a.price_cents - b.price_cents ||
      a.ticker.localeCompare(b.ticker)
  );
  return list.slice(0, Math.max(0, limit));
}
