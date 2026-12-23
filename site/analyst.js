// Per-match in-play analyst (main paper bets book and ledger).
//
// Before any entry the bot analyses every live singles match with all the data
// it has, then picks the best strategy for that match. No fixed entry bands:
// the analyst compares the actions on the expected edge after the real fee and
// takes the best one.
//
// Data used per match:
//   - live score, points, games, sets, server and live serve stats
//   - pre-match serve rate, win rate, surface record, last-10 form, rank,
//     head-to-head and fatigue (matches in 14 days)
//   - frozen pre-match favourite (pre-mid) for the match
//   - live bid, ask, mid and spread
//
// Win chance: the live market mid (de-vigged) is the base chance. Calibration
// on 5,212 live score states from 94 paper matches (18-22 Dec 2026) showed the
// market alone had Brier 0.1049 and log loss 0.3428, the live score model alone
// 0.1392 / 0.4540, and every blend was worse than the market. Where the score
// model called a <20c side 45%+, that side won 3.8% of the time. So the score
// model is logged for learning only and the match data tilt may move the
// chance by at most ANALYST_MAX_MODEL_SHIFT (3c) around the market. Action for
// each side: buy YES at the live ask only when the chance beats ask plus fee.
//
// Strategy chosen for the match when a positive edge exists:
//   - favourite_dip_swing: the pre-match favourite dipped below its pre-match
//     price and still shows positive edge -> buy it; take profit at entry+40c,
//     else settle.
//   - favourite_hold: pre-match favourite with positive edge, no dip -> hold.
//   - leader_hold: side the model says is ahead, positive edge -> hold.
//   - comeback_value: trailing side whose comeback chance is underpriced -> hold.
//     Take profit +40c and half take profit tested on 3,941 live low-priced
//     entries (5-45c, 69-day Kalshi candles): hold -6.8% ROI, full take profit
//     -10.4%, half take profit -8.6%. Keep hold, and take no bet when there is
//     no positive edge (no forced fallback bet).
// One live bet per match; price 5-95c, spread 10c or less, fresh confirmed
// live quote, smallest whole contract count whose price plus fee reaches $1.
import {
  ANALYST_MAX_MODEL_SHIFT,
  ANALYST_RULE,
  EVERY_MATCH_FALLBACK_MINUTES,
  EVERY_MATCH_MAX_PRICE,
  EVERY_MATCH_MAX_SPREAD,
  EVERY_MATCH_MIN_COST_CENTS,
  EVERY_MATCH_MIN_EDGE,
  EVERY_MATCH_MIN_PRICE,
  LIVE_SERVE_PRIOR_POINTS,
  PAPER_SWING_SERIES,
} from "./config.js";
import { round } from "./db.js";
import { liveBetReady } from "./livefeed.js";
import { isDoublesRows } from "./paper_addons.js";
import { feeCents, playerKey } from "./pricing.js";
import { swingContracts } from "./swing.js";
import { liveServeRates, liveWinProbability } from "./winprob.js";

const clamp = (value, lo, hi) => Math.min(Math.max(value, lo), hi);
const num = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const servePctOf = (row) => {
  const raw =
    row && row.matchup && row.matchup.me && row.matchup.me.serve && row.matchup.me.serve.overall
      ? row.matchup.me.serve.overall.serve_points_pct
      : null;
  if (raw === null || raw === undefined || raw === "") return 0.62;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value / 100 : 0.62;
};

// Last-10 win rate from a W/L string. Needs at least 5 results.
function formWinPct(form) {
  const text = String(form || "").toUpperCase().replace(/[^WL]/g, "");
  if (text.length < 5) return null;
  let wins = 0;
  for (const ch of text) if (ch === "W") wins += 1;
  return wins / text.length;
}

function overallWinPct(overall) {
  if (!overall) return null;
  const pct = num(overall.win_pct);
  if (pct === null) return null;
  const matches = num(overall.matches);
  if (matches !== null && matches < 5) return null;
  return pct / 100;
}

function surfaceWinPct(surface) {
  if (!surface) return null;
  const pct = num(surface.win_pct);
  const matches = num(surface.matches);
  if (pct === null || matches === null || matches < 3) return null;
  return pct / 100;
}

// Pre-match strength tilt for player 1 (state.p1) from the matchup data of
// both players. Positive means player 1 is stronger before the match. Capped
// so one signal cannot dominate the live score.
export function strengthTilt(r1, r2) {
  const m1 = (r1 && r1.matchup && r1.matchup.me) || {};
  const m2 = (r2 && r2.matchup && r2.matchup.me) || {};
  let tilt = 0;
  const f1 = formWinPct(m1.form && m1.form.string);
  const f2 = formWinPct(m2.form && m2.form.string);
  if (f1 !== null && f2 !== null) tilt += clamp((f1 - f2) * 0.25, -0.06, 0.06);
  const o1 = overallWinPct(m1.overall);
  const o2 = overallWinPct(m2.overall);
  if (o1 !== null && o2 !== null) tilt += clamp((o1 - o2) * 0.25, -0.05, 0.05);
  const s1 = surfaceWinPct(m1.surface_record);
  const s2 = surfaceWinPct(m2.surface_record);
  if (s1 !== null && s2 !== null) tilt += clamp((s1 - s2) * 0.2, -0.04, 0.04);
  const rk1 = num(m1.rank);
  const rk2 = num(m2.rank);
  if (rk1 > 0 && rk2 > 0) tilt += clamp((Math.log(rk2) - Math.log(rk1)) * 0.02, -0.06, 0.06);
  const h2h = r1 && r1.matchup && r1.matchup.h2h;
  const total = h2h ? num(h2h.total) : null;
  if (total >= 2) {
    const won = num(h2h.me) || 0;
    const lost = num(h2h.opp) || 0;
    tilt += clamp(((won - lost) / total) * 0.05, -0.04, 0.04);
  }
  const n1 = num(m1.matches_14d);
  const n2 = num(m2.matches_14d);
  if (n1 !== null && n2 !== null) tilt += clamp((n2 - n1) * 0.01, -0.03, 0.03);
  return round(clamp(tilt, -0.15, 0.15), 6);
}

// Analyse one live match group. Returns null when the group cannot be
// analysed, or { bet, analysis }. bet is null while the analyst waits.
export function analyzeLiveMatch(rows, options = {}) {
  if (!Array.isArray(rows) || rows.length !== 2) return null;
  if (isDoublesRows(rows)) return null;
  const series = String(rows[0].series || "").toUpperCase();
  if (!PAPER_SWING_SERIES.includes(series)) return null;
  const live = options.liveBetReady || liveBetReady;
  const state = rows.map((row) => row.live_state).find((item) => item && item.score) || null;
  const r1 = state
    ? rows.find((row) => playerKey(row.player) === playerKey(state.p1)) || null
    : rows[0];
  const r2 = state
    ? rows.find((row) => playerKey(row.player) === playerKey(state.p2)) || null
    : rows[1];
  if (!r1 || !r2) return null;
  const tilt = strengthTilt(r1, r2);
  // The live market mid (de-vigged) is the base chance. A new live market with
  // no live score (common in ITF and Challenger) uses the same base.
  const midOf = (row) => {
    const mid = num(row.mid);
    if (mid !== null && mid > 0) return mid;
    const bid = num(row.bid);
    const ask = num(row.ask);
    return bid !== null && ask !== null && ask > bid ? (bid + ask) / 2 : null;
  };
  const m1 = midOf(r1);
  const m2 = midOf(r2);
  if (m1 === null || m2 === null || !(m1 + m2 > 0)) return null;
  const marketProb = round(clamp(m1 / (m1 + m2), 0.02, 0.98), 6);
  let scoreProb = marketProb;
  if (state) {
    const [serve1, serve2] = liveServeRates(
      servePctOf(r1),
      servePctOf(r2),
      state.stats,
      LIVE_SERVE_PRIOR_POINTS
    );
    const bestOf = Number(state.best_of || r1._best_of || r1.matchup_best_of || 3) === 5 ? 5 : 3;
    scoreProb = liveWinProbability(state.score, { serveA: serve1, serveB: serve2, bestOf });
  }
  const shift = clamp(tilt, -ANALYST_MAX_MODEL_SHIFT, ANALYST_MAX_MODEL_SHIFT);
  const p1 = round(clamp(marketProb + shift, 0.03, 0.97), 6);
  const props = new Map([
    [r1.ticker, p1],
    [r2.ticker, round(1 - p1, 6)],
  ]);
  const favRef = options.favRef || null;
  const favTicker = favRef && favRef.market_ticker ? String(favRef.market_ticker) : null;
  const favPlayer = favRef && favRef.player ? playerKey(favRef.player) : null;
  const preMid = favRef ? num(favRef.pre_mid) : null;
  const nowMs = options.nowMs ?? Date.now();
  const startRaw = rows.map((row) => row.start_time).find(Boolean) || null;
  const startMs = Date.parse(String(startRaw || ""));
  const elapsedMin = Number.isFinite(startMs) ? (nowMs - startMs) / 60000 : null;
  const fallback = !Number.isFinite(startMs) || elapsedMin >= EVERY_MATCH_FALLBACK_MINUTES;
  let best = null;
  for (const row of [r1, r2]) {
    if (!live(row)) continue;
    const bid = Number(row.bid);
    const ask = Number(row.ask);
    if (!(bid > 0 && ask > bid && ask < 100)) continue;
    const spread = round(ask - bid, 2);
    if (spread > EVERY_MATCH_MAX_SPREAD) continue;
    if (!(ask >= EVERY_MATCH_MIN_PRICE && ask <= EVERY_MATCH_MAX_PRICE)) continue;
    const prob = Number(props.get(row.ticker));
    if (!Number.isFinite(prob)) continue;
    const qty = swingContracts(ask, EVERY_MATCH_MIN_COST_CENTS);
    const fee = round(feeCents(ask, qty) / 100, 4);
    const edge = round(prob - ask / 100 - fee / qty, 6);
    const rawMid = Number(row.mid);
    const mid = Number.isFinite(rawMid) && rawMid > 0 ? rawMid : round((bid + ask) / 2, 2);
    const isFav = Boolean(favRef) && ((favTicker && String(row.ticker) === favTicker) || (favPlayer && playerKey(row.player) === favPlayer));
    const dipped = Boolean(isFav && preMid !== null && mid < preMid - 0.5);
    if (!best || edge > best.edge || (edge === best.edge && ask < best.ask)) {
      best = { row, prob, bid, ask, spread, qty, fee, edge, mid, isFav, dipped };
    }
  }
  if (!best) return null;
  const value = best.edge >= EVERY_MATCH_MIN_EDGE;
  const strategy = value
    ? best.isFav && best.dipped
      ? "favourite_dip_swing"
      : best.isFav
        ? "favourite_hold"
        : best.prob >= 0.5
          ? "leader_hold"
          : "comeback_value"
    : "wait";
  const { row, prob, bid, ask, spread, qty, fee, edge } = best;
  const analysis = {
    event_title: row.event_title || rows[0].event_title || null,
    ticker: row.ticker,
    player: row.player,
    ask_cents: round(ask, 2),
    model_prob: round(prob, 6),
    edge,
    strategy,
    value,
    fallback,
    pre_mid: preMid === null ? null : round(preMid, 2),
    elapsed_min: Number.isFinite(elapsedMin) ? Math.round(elapsedMin) : null,
  };
  if (!value) return { bet: null, analysis };
  const exitPolicy = strategy === "favourite_dip_swing" ? "take_profit_40c" : "hold";
  const age = Number(row.series_age);
  const price = round(ask / 100, 4);
  const cost = round(qty * price, 4);
  return {
    bet: {
      rule: ANALYST_RULE,
      ticker: row.ticker,
      market_ticker: row.ticker,
      event_ticker: row.event_ticker,
      tour: row.tour || null,
      series,
      event_title: row.event_title || null,
      player: row.player,
      side: "yes",
      price,
      price_cents: round(ask, 2),
      contracts: qty,
      cost,
      fee,
      bid: round(bid, 2),
      live_mid: round(best.mid, 2),
      spread,
      edge,
      strategy,
      exit_policy: exitPolicy,
      reason: value ? "value" : "fallback",
      model_prob: round(prob, 6),
      score_prob: round(scoreProb, 6),
      strength_tilt: tilt,
      pre_mid: preMid === null ? null : round(preMid, 2),
      series_age: Number.isFinite(age) && age >= 0 ? Math.round(age) : null,
      start_time: startRaw,
      elapsed_min: Number.isFinite(elapsedMin) ? Math.round(elapsedMin) : null,
      score_line: row.live_score || null,
    },
    analysis,
  };
}
