// Paper-only in-play favourite-dip rule (main paper bets book and ledger).
//
// Freeze the pre-match favourite when its YES mid is 89c or more. If that same
// side is still the favourite live (mid above 50c), has fallen at least 15c
// from the pre-match mid, and its live YES ask is 45-60c with a spread of 5c
// or less, buy the smallest whole number of YES contracts whose price plus fee
// is at least $1 (2 contracts at 48-60c; 3 at 45-47c). Exit: take profit at
// +40c, else hold to settlement. No stop loss and no time exit. Live confirmed
// fresh quotes only, one trade per match, max 25 open swing trades.
import {
  PAPER_SWING_MIN_COST_CENTS,
  PAPER_SWING_MAX_ENTRY_CENTS,
  PAPER_SWING_MAX_SPREAD,
  PAPER_SWING_MIN_DROP_CENTS,
  PAPER_SWING_MIN_ENTRY_CENTS,
  PAPER_SWING_MIN_LIVE_MID,
  PAPER_SWING_MIN_PRE_MID,
  PAPER_SWING_SERIES,
} from "./config.js";
import { round } from "./db.js";
import { liveBetReady } from "./livefeed.js";
import { prematchFavorite } from "./paper_addons.js";
import { feeCents } from "./pricing.js";

// One pre-match match group -> the frozen favourite reference, or null. Only
// eligible singles series and a favourite mid of 89c or more fit the rule.
export function swingPreMatchRef(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const series = String(rows[0].series || "").toUpperCase();
  if (!PAPER_SWING_SERIES.includes(series)) return null;
  const ref = prematchFavorite(rows);
  if (!ref) return null;
  const preMid = Number(ref.pre_mid);
  if (!Number.isFinite(preMid) || preMid < PAPER_SWING_MIN_PRE_MID) return null;
  return { ...ref, series };
}

// Smallest whole number of contracts whose price plus fee reaches the minimum
// cash stake. Kalshi prices are in cents and fees are charged per order.
export function swingContracts(entryCents, minCostCents = PAPER_SWING_MIN_COST_CENTS) {
  const price = Math.max(1, Number(entryCents) || 0);
  const floorCents = Math.max(1, Number(minCostCents) || 1);
  let qty = Math.max(1, Math.floor(floorCents / price));
  while (qty * price + feeCents(price, qty) < floorCents) qty += 1;
  return qty;
}

// One live row + its frozen pre-match favourite reference -> one candidate, or
// null when the rule does not fit.
export function swingCandidate(row, ref, contracts = null) {
  if (!row || !row.ticker || !row.event_ticker || !row.player || !ref) return null;
  const series = String(row.series || ref.series || "").toUpperCase();
  if (!PAPER_SWING_SERIES.includes(series)) return null;
  if (String(ref.market_ticker || "") !== String(row.ticker)) return null;
  const preMid = Number(ref.pre_mid);
  if (!Number.isFinite(preMid) || preMid < PAPER_SWING_MIN_PRE_MID) return null;
  // Live only: confirmed score/status source and a fresh series price.
  if (!liveBetReady(row)) return null;
  const bid = Number(row.bid);
  const ask = Number(row.ask);
  if (!(bid > 0 && ask > bid && ask < 100)) return null;
  const spread = round(ask - bid, 2);
  if (spread > PAPER_SWING_MAX_SPREAD) return null;
  const rawMid = Number(row.mid);
  const mid = Number.isFinite(rawMid) && rawMid > 0 ? rawMid : round((bid + ask) / 2, 2);
  if (!(mid > PAPER_SWING_MIN_LIVE_MID)) return null;
  const drop = round(preMid - mid, 2);
  if (!(drop >= PAPER_SWING_MIN_DROP_CENTS)) return null;
  const entryCents = round(ask, 2);
  if (entryCents < PAPER_SWING_MIN_ENTRY_CENTS || entryCents > PAPER_SWING_MAX_ENTRY_CENTS) return null;
  const qty =
    contracts === null || contracts === undefined
      ? swingContracts(entryCents)
      : Math.max(1, Math.floor(Number(contracts) || 1));
  const price = round(entryCents / 100, 4);
  const fee = round(feeCents(entryCents, qty) / 100, 4);
  const cost = round(qty * price, 4);
  const age = Number(row.series_age);
  return {
    ticker: row.ticker,
    event_ticker: row.event_ticker,
    series,
    tour: row.tour,
    event_title: row.event_title || row.tournament || null,
    player: row.player,
    side: "yes",
    price,
    price_cents: entryCents,
    contracts: qty,
    cost,
    fee,
    pre_mid: round(preMid, 2),
    live_mid: round(mid, 2),
    drop_cents: drop,
    bid: round(bid, 2),
    spread,
    series_age: Number.isFinite(age) && age >= 0 ? Math.round(age) : null,
    start_time: row.start_time || ref.start_time || null,
    model_prob: row.model_prob === undefined ? null : row.model_prob,
  };
}

// Compact diagnostics for one cycle: which filters reject each market with a
// pre-match favourite reference. Filters run in the same order as
// swingCandidate: live source/fresh price, reference, spread, live mid, drop,
// entry price.
export function swingDiagnostics(rows, refsByTicker = new Map()) {
  const counts = {
    live: 0,
    eligible: 0,
    other_series: 0,
    not_live: 0,
    no_ref: 0,
    spread: 0,
    mid: 0,
    drop: 0,
    price: 0,
    pass: 0,
  };
  const refs = refsByTicker instanceof Map ? refsByTicker : new Map();
  for (const row of rows || []) {
    if (!row) continue;
    const isLive = Boolean(row.live);
    if (isLive) counts.live += 1;
    const series = String(row.series || "").toUpperCase();
    if (!PAPER_SWING_SERIES.includes(series)) {
      if (isLive) counts.other_series += 1;
      continue;
    }
    counts.eligible += 1;
    if (!row.ticker || !row.event_ticker || !row.player || !liveBetReady(row)) {
      counts.not_live += 1;
      continue;
    }
    const ref = refs.get(row.ticker);
    if (!ref || String(ref.market_ticker || "") !== String(row.ticker)) {
      counts.no_ref += 1;
      continue;
    }
    const bid = Number(row.bid);
    const ask = Number(row.ask);
    if (!(bid > 0 && ask > bid && ask < 100) || round(ask - bid, 2) > PAPER_SWING_MAX_SPREAD) {
      counts.spread += 1;
      continue;
    }
    const rawMid = Number(row.mid);
    const mid = Number.isFinite(rawMid) && rawMid > 0 ? rawMid : round((bid + ask) / 2, 2);
    if (!(mid > PAPER_SWING_MIN_LIVE_MID)) {
      counts.mid += 1;
      continue;
    }
    const preMid = Number(ref.pre_mid);
    if (!Number.isFinite(preMid) || preMid < PAPER_SWING_MIN_PRE_MID || preMid - mid < PAPER_SWING_MIN_DROP_CENTS) {
      counts.drop += 1;
      continue;
    }
    const entryCents = round(ask, 2);
    if (entryCents < PAPER_SWING_MIN_ENTRY_CENTS || entryCents > PAPER_SWING_MAX_ENTRY_CENTS) {
      counts.price += 1;
      continue;
    }
    counts.pass += 1;
  }
  return counts;
}

// Pick at most one candidate per match, largest drop first. Each frozen
// favourite reference belongs to one market and one event.
export function collectSwingEntries(rows, refsByTicker = new Map(), { limit = Infinity, contracts = null } = {}) {
  const refs = refsByTicker instanceof Map ? refsByTicker : new Map();
  const byEvent = new Map();
  for (const row of rows || []) {
    if (!row) continue;
    const ref = refs.get(row.ticker);
    if (!ref) continue;
    const candidate = swingCandidate(row, ref, contracts);
    if (!candidate) continue;
    const old = byEvent.get(candidate.event_ticker);
    if (
      !old ||
      candidate.drop_cents > old.drop_cents ||
      (candidate.drop_cents === old.drop_cents && candidate.ticker < old.ticker)
    ) {
      byEvent.set(candidate.event_ticker, candidate);
    }
  }
  return [...byEvent.values()]
    .sort(
      (a, b) =>
        b.drop_cents - a.drop_cents ||
        a.price_cents - b.price_cents ||
        a.ticker.localeCompare(b.ticker)
    )
    .slice(0, Math.max(0, limit));
}
