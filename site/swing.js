// Paper-only in-play swing rule (mean reversion after a sharp price move).
//
// Backtest on settled Kalshi tennis matches (ATP, WTA, Challenger and ITF
// singles) with usable 1-minute quotes (Oct-Dec 2026): after YES mid moves 25c
// or more over 45 minutes, buy the side that fell (YES at ask, or NO at
// 100 - YES bid). Exit: take profit at +40c, else sell at the bid 90 minutes
// later, else wait for a valid quote or settle. No stop loss. Live confirmed
// matches only, entry 3-30c, spread 5c or less. Fee is charged on both legs.
import {
  PAPER_SWING_BANKROLL_STEP,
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
import { feeCents } from "./pricing.js";

// Swing size from bankroll equity: one contract per full $20, minimum 1.
// The high-water mark caps growth. After a drawdown the size can fall or
// hold, but it only rises when equity makes a new high. So a bounce after a
// bad streak cannot raise the stake before the bankroll fully recovers.
export function swingContractSize(equity, { peakEquity = 0, lastContracts = 1 } = {}) {
  const bank = Math.max(0, Number(equity) || 0);
  const oldPeak = Math.max(0, Number(peakEquity) || 0);
  const newHigh = bank > oldPeak;
  const peak = Math.max(oldPeak, bank);
  const target = Math.max(1, Math.floor((bank + 1e-9) / PAPER_SWING_BANKROLL_STEP));
  const last = Math.max(1, Math.floor(Number(lastContracts) || 1));
  const contracts = newHigh ? target : Math.min(last, target);
  return { contracts, peak_equity: round(peak, 4), new_high: newHigh };
}

// One live row -> one swing candidate, or null when the rule does not fit.
export function swingCandidate(row, contracts = PAPER_SWING_CONTRACTS) {
  if (!row || !row.ticker || !row.event_ticker || !row.player) return null;
  const series = String(row.series || "").toUpperCase();
  if (!PAPER_SWING_SERIES.includes(series)) return null;
  // Live only: confirmed score/status source and a fresh series price.
  if (!liveBetReady(row)) return null;
  const bid = Number(row.bid);
  const ask = Number(row.ask);
  if (!(bid > 0 && ask > bid)) return null;
  const spread = round(ask - bid, 2);
  if (spread > PAPER_SWING_MAX_SPREAD) return null;
  const swing = Number(row.swing_10m);
  if (!Number.isFinite(swing) || Math.abs(swing) < PAPER_SWING_DROP_CENTS) return null;
  // A full hold needs at least that many minutes left before expected end.
  const left = Number(row.minutes_to_end);
  if (!Number.isFinite(left) || left < PAPER_SWING_HOLD_MINUTES) return null;
  const side = swing < 0 ? "yes" : "no";
  const entryCents = side === "yes" ? ask : round(100 - bid, 2);
  if (entryCents < PAPER_SWING_MIN_ENTRY_CENTS || entryCents > PAPER_SWING_MAX_ENTRY_CENTS) return null;
  const qty = Math.max(1, Math.floor(Number(contracts) || 1));
  const price = round(entryCents / 100, 4);
  const fee = round(feeCents(entryCents, qty) / 100, 4);
  const cost = round(qty * price, 4);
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
    contracts: qty,
    cost,
    fee,
    swing_cents: round(swing, 1),
    spread,
    model_prob: row.model_prob === undefined ? null : row.model_prob,
  };
}

// Compact diagnostics for one cycle: which swing filters reject each market in
// an eligible series. Each market is counted under the first filter it fails,
// in the same order the live rule checks them: live source/fresh price, quote
// spread, lookback move, entry price band, then time left.
export function swingDiagnostics(rows) {
  const counts = { live: 0, eligible: 0, other_series: 0, not_live: 0, spread: 0, move: 0, price: 0, time: 0, pass: 0 };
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
    const bid = Number(row.bid);
    const ask = Number(row.ask);
    if (!(bid > 0 && ask > bid) || round(ask - bid, 2) > PAPER_SWING_MAX_SPREAD) {
      counts.spread += 1;
      continue;
    }
    const swing = Number(row.swing_10m);
    if (!Number.isFinite(swing) || Math.abs(swing) < PAPER_SWING_DROP_CENTS) {
      counts.move += 1;
      continue;
    }
    const side = swing < 0 ? "yes" : "no";
    const entryCents = side === "yes" ? ask : round(100 - bid, 2);
    if (entryCents < PAPER_SWING_MIN_ENTRY_CENTS || entryCents > PAPER_SWING_MAX_ENTRY_CENTS) {
      counts.price += 1;
      continue;
    }
    const left = Number(row.minutes_to_end);
    if (!Number.isFinite(left) || left < PAPER_SWING_HOLD_MINUTES) {
      counts.time += 1;
      continue;
    }
    counts.pass += 1;
  }
  return counts;
}

// Pick at most one candidate per match, biggest lookback move first. Both
// sides of one match can signal the same move, so keep the cheaper fill.
export function collectSwingEntries(rows, { limit = Infinity, contracts = PAPER_SWING_CONTRACTS } = {}) {
  const byEvent = new Map();
  for (const row of rows || []) {
    if (!row) continue;
    const candidate = swingCandidate(row, contracts);
    if (!candidate) continue;
    const old = byEvent.get(candidate.event_ticker);
    if (
      !old ||
      candidate.price_cents < old.price_cents ||
      (candidate.price_cents === old.price_cents && candidate.ticker < old.ticker)
    ) {
      byEvent.set(candidate.event_ticker, candidate);
    }
  }
  return [...byEvent.values()]
    .sort(
      (a, b) =>
        Math.abs(b.swing_cents) - Math.abs(a.swing_cents) ||
        a.price_cents - b.price_cents ||
        a.ticker.localeCompare(b.ticker)
    )
    .slice(0, Math.max(0, limit));
}
