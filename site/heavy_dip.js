// Live-favourite dip rules (main paper bets book and ledger).
//
// Both rules freeze the pre-match favourite before the start. From 10 to 75
// minutes after the start, they buy YES at the live ask when the same side has
// dropped enough from its frozen pre-match mid, is still at 50c or more, has a
// spread of 5c or less and an ask of 5-95c. Hold to settlement. The stake
// targets 10% of available cash in whole contracts, with a $1 minimum floor.
// A match can get up to 2 entries: a
// second entry needs the live mid at least 5c below the last entry's live mid,
// inside the same window and filters. Max 25 open dip bets across both rules.
//
// Heavy rule: pre-match favourite mid 96c or more, live drop 6c or more.
// Backtest (69 days, Oct-Dec 2026, 14,334 singles matches): n=105, win 99.0%,
// average entry 89.8c, +9.03% ROI after fee, t=8.68; +2c worse fill +6.94%;
// 1-minute delay plus +2c +6.63%; all four date folds, months and series
// positive. One loss in 105 trades.
//
// Moderate rule: pre-match favourite mid 90c up to (but not including) 92c,
// live drop 8c or more. Backtest: n=199, win 87.4%, average entry 81.1c,
// +6.19% ROI after fee, t=2.16; +2c worse fill +3.83%; all four date folds
// positive. October was flat (-0.3%) and ITF Women was -0.6%, so this is a
// lower-confidence forward paper test.
import {
  DIP_STAKE_FRACTION,
  HEAVY_DIP_MAX_AFTER_MINUTES,
  HEAVY_DIP_MAX_ASK,
  HEAVY_DIP_MAX_SPREAD,
  HEAVY_DIP_MIN_AFTER_MINUTES,
  HEAVY_DIP_MIN_ASK,
  HEAVY_DIP_MIN_COST_CENTS,
  HEAVY_DIP_MIN_DROP_CENTS,
  HEAVY_DIP_MIN_LIVE_MID,
  HEAVY_DIP_MIN_PRE_MID,
  HEAVY_DIP_REENTRY_DROP_CENTS,
  HEAVY_DIP_SERIES,
  MODERATE_DIP_MAX_AFTER_MINUTES,
  MODERATE_DIP_MAX_ASK,
  MODERATE_DIP_MAX_PRE_MID,
  MODERATE_DIP_MAX_SPREAD,
  MODERATE_DIP_MIN_AFTER_MINUTES,
  MODERATE_DIP_MIN_ASK,
  MODERATE_DIP_MIN_COST_CENTS,
  MODERATE_DIP_MIN_DROP_CENTS,
  MODERATE_DIP_MIN_LIVE_MID,
  MODERATE_DIP_MIN_PRE_MID,
  MODERATE_DIP_REENTRY_DROP_CENTS,
  MODERATE_DIP_SERIES,
} from "./config.js";
import { round } from "./db.js";
import { liveBetReady } from "./livefeed.js";
import { prematchFavorite } from "./paper_addons.js";
import { feeCents } from "./pricing.js";
import { swingContracts } from "./swing.js";

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const HEAVY_PARAMS = {
  series: HEAVY_DIP_SERIES,
  minPreMid: HEAVY_DIP_MIN_PRE_MID,
  maxPreMid: 100,
  dropMin: HEAVY_DIP_MIN_DROP_CENTS,
  afterMin: HEAVY_DIP_MIN_AFTER_MINUTES,
  maxMin: HEAVY_DIP_MAX_AFTER_MINUTES,
  minLiveMid: HEAVY_DIP_MIN_LIVE_MID,
  maxSpread: HEAVY_DIP_MAX_SPREAD,
  minAsk: HEAVY_DIP_MIN_ASK,
  maxAsk: HEAVY_DIP_MAX_ASK,
  minCostCents: HEAVY_DIP_MIN_COST_CENTS,
  reentryDrop: HEAVY_DIP_REENTRY_DROP_CENTS,
  strategy: "heavy_fav_dip",
};

const MODERATE_PARAMS = {
  series: MODERATE_DIP_SERIES,
  minPreMid: MODERATE_DIP_MIN_PRE_MID,
  maxPreMid: MODERATE_DIP_MAX_PRE_MID,
  dropMin: MODERATE_DIP_MIN_DROP_CENTS,
  afterMin: MODERATE_DIP_MIN_AFTER_MINUTES,
  maxMin: MODERATE_DIP_MAX_AFTER_MINUTES,
  minLiveMid: MODERATE_DIP_MIN_LIVE_MID,
  maxSpread: MODERATE_DIP_MAX_SPREAD,
  minAsk: MODERATE_DIP_MIN_ASK,
  maxAsk: MODERATE_DIP_MAX_ASK,
  minCostCents: MODERATE_DIP_MIN_COST_CENTS,
  reentryDrop: MODERATE_DIP_REENTRY_DROP_CENTS,
  strategy: "moderate_fav_dip",
};

const inPreBand = (preMid, p) =>
  Number.isFinite(preMid) && preMid >= p.minPreMid && preMid < p.maxPreMid;

// Whole contracts for a target stake of DIP_STAKE_FRACTION of available cash.
// The $1 minimum cost still sets the floor. The target never goes below the
// floor, and the order cost stays within the target unless the floor is higher.
export function dipStakeContracts(entryCents, bankrollDollars = null, minCostCents = 100) {
  const price = Math.max(1, Number(entryCents) || 0);
  const minQty = swingContracts(price, minCostCents);
  const bankroll = Number(bankrollDollars);
  if (!(bankroll > 0) || !Number.isFinite(bankroll)) return minQty;
  const floor = Math.max(1, Number(minCostCents) || 1);
  const targetCents = Math.max(floor, bankroll * 100 * DIP_STAKE_FRACTION);
  let qty = Math.max(minQty, Math.floor(targetCents / price));
  while (qty > minQty && qty * price + feeCents(price, qty) > targetCents + 1e-9) qty -= 1;
  return qty;
}

// One pre-match singles match group -> frozen favourite reference, or null.
function dipPreMatchRef(rows, p) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const series = String(rows[0].series || "").toUpperCase();
  if (!p.series.includes(series)) return null;
  const ref = prematchFavorite(rows);
  if (!ref) return null;
  const preMid = Number(ref.pre_mid);
  if (!inPreBand(preMid, p)) return null;
  return { ...ref, series };
}

// Heavy favourites only: pre-match YES mid of 96c or more.
export function heavyDipPreMatchRef(rows) {
  return dipPreMatchRef(rows, HEAVY_PARAMS);
}

// Moderate favourites: pre-match YES mid of 90c up to (not including) 92c.
export function moderateDipPreMatchRef(rows) {
  return dipPreMatchRef(rows, MODERATE_PARAMS);
}

// One live row plus its frozen pre-match favourite watcher -> candidate, or
// null when the rule does not fit. The watcher must be watching the favourite
// market. A triggered watcher can place one more entry (opts.reentry) when the
// live mid is at least reentryDrop cents below the last entry mid (opts.lastMid).
// Live source and price age are checked by liveBetReady.
function dipTrigger(row, watcher, nowMs, p, opts = {}) {
  const reentry = Boolean(opts && opts.reentry);
  if (!watcher || !row) return null;
  if (reentry ? watcher.status !== "triggered" : watcher.status !== "watching") return null;
  if (String(row.ticker) !== String(watcher.market_ticker)) return null;
  const series = String(row.series || "").toUpperCase();
  if (!p.series.includes(series)) return null;
  if (!row.event_ticker || !row.player) return null;
  if (!liveBetReady(row)) return null;
  const preMid = Number(watcher.pre_mid);
  if (!inPreBand(preMid, p)) return null;
  const startMs = Date.parse(String(row.start_time || watcher.start_time || ""));
  if (!Number.isFinite(startMs)) return null;
  const minute = Math.floor((nowMs - startMs) / 60000);
  if (minute < p.afterMin || minute > p.maxMin) return null;
  const bid = Number(row.bid);
  const ask = Number(row.ask);
  if (!(bid > 0 && ask > bid && ask < 100)) return null;
  const spread = round(ask - bid, 2);
  if (spread > p.maxSpread) return null;
  const rawMid = Number(row.mid);
  const mid = Number.isFinite(rawMid) && rawMid > 0 ? rawMid : round((bid + ask) / 2, 2);
  if (!(mid >= p.minLiveMid)) return null;
  const drop = round(preMid - mid, 2);
  if (!(drop >= p.dropMin)) return null;
  if (reentry) {
    const lastMid = Number(opts.lastMid);
    if (!Number.isFinite(lastMid) || round(lastMid - mid, 2) < p.reentryDrop) return null;
  }
  const entryCents = round(ask, 2);
  if (entryCents < p.minAsk || entryCents > p.maxAsk) return null;
  const qty = dipStakeContracts(entryCents, opts.bankroll, p.minCostCents);
  const price = round(entryCents / 100, 4);
  const fee = round(feeCents(entryCents, qty) / 100, 4);
  const cost = round(qty * price, 4);
  const age = Number(row.series_age);
  const modelProb = round(preMid / 100, 4);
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
    model_prob: modelProb,
    edge: round(modelProb - price, 4),
    pre_mid: round(preMid, 2),
    live_mid: round(mid, 2),
    drop_cents: drop,
    bid: round(bid, 2),
    spread,
    series_age: Number.isFinite(age) && age >= 0 ? Math.round(age) : null,
    start_time: row.start_time || watcher.start_time || null,
    elapsed_min: minute,
    trigger_at: iso(nowMs),
    trigger_ts: Math.floor(nowMs / 1000),
    trigger_minute: minute,
    trigger_bid: round(bid, 2),
    trigger_ask: entryCents,
    trigger_mid: round(mid, 2),
    trigger_age: Number.isFinite(age) && age >= 0 ? Math.round(age) : null,
    entry_no: Number(opts.entryNo) || 1,
    strategy: p.strategy,
  };
}

export function heavyDipTrigger(row, watcher, nowMs, opts = {}) {
  return dipTrigger(row, watcher, nowMs, HEAVY_PARAMS, opts);
}

export function moderateDipTrigger(row, watcher, nowMs, opts = {}) {
  return dipTrigger(row, watcher, nowMs, MODERATE_PARAMS, opts);
}
