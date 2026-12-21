// In-play every-match rule (main paper bets book and ledger).
//
// Every live singles match gets one in-play bet. This rule is the fallback
// after the two stronger setups (strong-favourite dip and live favourite-serve
// moneyline). For each match it reads all available data and chooses a
// strategy for that match:
//   - live win chance: live score + serve model, tilted by pre-match form,
//     overall and surface win rate, rank, head-to-head and fatigue;
//   - side: the side with the best edge after the real fee;
//   - strategy: back the stronger side when it is still priced below its
//     chance (leader_value), back the trailing side when its comeback chance
//     is underpriced (comeback_value), or, if neither side shows value, wait
//     and after EVERY_MATCH_FALLBACK_MINUTES take the best priced side anyway
//     (best_price_fallback), so no match is left without a bet.
// The live ask must be 5-95c, the spread 10c or less, and the quote fresh and
// confirmed live. The smallest whole contract count whose price plus fee
// reaches $1 is bought. One live bet per match; hold to settlement.
import {
  EVERY_MATCH_FALLBACK_MINUTES,
  EVERY_MATCH_MAX_PRICE,
  EVERY_MATCH_MAX_SPREAD,
  EVERY_MATCH_MIN_COST_CENTS,
  EVERY_MATCH_MIN_EDGE,
  EVERY_MATCH_MIN_PRICE,
  EVERY_MATCH_RULE,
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

// One live match group -> one every-match candidate, or null.
export function everyMatchCandidate(rows, options = {}) {
  if (!Array.isArray(rows) || rows.length !== 2) return null;
  if (isDoublesRows(rows)) return null;
  const series = String(rows[0].series || "").toUpperCase();
  if (!PAPER_SWING_SERIES.includes(series)) return null;
  const state = rows.map((row) => row.live_state).find((item) => item && item.score);
  if (!state || !state.score) return null;
  const r1 = rows.find((row) => playerKey(row.player) === playerKey(state.p1)) || null;
  const r2 = rows.find((row) => playerKey(row.player) === playerKey(state.p2)) || null;
  if (!r1 || !r2) return null;
  const live = options.liveBetReady || liveBetReady;
  const [serve1, serve2] = liveServeRates(
    servePctOf(r1),
    servePctOf(r2),
    state.stats,
    LIVE_SERVE_PRIOR_POINTS
  );
  const bestOf = Number(state.best_of || r1._best_of || r1.matchup_best_of || 3) === 5 ? 5 : 3;
  const scoreProb = liveWinProbability(state.score, { serveA: serve1, serveB: serve2, bestOf });
  const tilt = strengthTilt(r1, r2);
  const p1 = round(clamp(scoreProb + tilt, 0.03, 0.97), 6);
  const props = new Map([
    [r1.ticker, p1],
    [r2.ticker, round(1 - p1, 6)],
  ]);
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
    if (!best || edge > best.edge || (edge === best.edge && ask < best.ask)) {
      best = { row, prob, bid, ask, spread, qty, fee, edge };
    }
  }
  if (!best) return null;
  const value = best.edge >= EVERY_MATCH_MIN_EDGE;
  if (!value && !fallback) return null;
  const { row, prob, bid, ask, spread, qty, fee, edge } = best;
  const strategy = value
    ? prob >= 0.5
      ? "leader_value"
      : "comeback_value"
    : "best_price_fallback";
  const age = Number(row.series_age);
  const price = round(ask / 100, 4);
  const cost = round(qty * price, 4);
  return {
    rule: EVERY_MATCH_RULE,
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
    live_mid: round(Number(row.mid) > 0 ? Number(row.mid) : (bid + ask) / 2, 2),
    spread,
    edge,
    strategy,
    reason: value ? "value" : "fallback",
    model_prob: round(prob, 6),
    score_prob: round(scoreProb, 6),
    strength_tilt: tilt,
    series_age: Number.isFinite(age) && age >= 0 ? Math.round(age) : null,
    start_time: startRaw,
    elapsed_min: Number.isFinite(elapsedMin) ? Math.round(elapsedMin) : null,
    score_line: row.live_score || null,
  };
}
