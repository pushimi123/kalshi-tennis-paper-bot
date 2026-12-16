// Player strength and the win probability. This is the port of app/model.py and
// the skill part of app/ratings.py, plus the bet rule from app/strategy.py.
import {
  ELO_BLEND,
  ELO_MIN_MATCHES,
  ELO_START,
  KELLY_FRACTION,
  LIVE_MAX_MINUTES_AFTER,
  LIVE_MAX_STAKE_FRACTION,
  LIVE_MIN_EDGE,
  LIVE_MIN_VOLUME_CONTRACTS,
  MAX_MODEL_SHIFT,
  MAX_PRICE,
  MAX_STAKE_FRACTION,
  MIN_EDGE,
  MIN_MODEL_PROB,
  MIN_PRICE,
  MIN_STAKE,
  MIN_VOLUME_CONTRACTS,
  SKILL_MIN_SAMPLES,
  SKILL_PRIOR_VAR,
  SKILL_WEIGHT_MAX,
  SKIP_PRICE_MAX,
  SKIP_PRICE_MIN,
} from "./config.js";
import { round } from "./db.js";
import { feeCents, playerKey, sigmoid } from "./pricing.js";

export function skillFor(skills, elo, name, tour) {
  if (!name) return null;
  const key = `${playerKey(name)}|${tour}`;
  const futures = skills.get(key);
  const entry = elo.get(key);
  let eloSkill = null;
  // A player below ELO_MIN_MATCHES keeps a provisional rating: the same skill
  // gap, shrunk toward zero in proportion to the matches seen. That prices a
  // new player without trusting one lucky result.
  if (entry && entry.matches > 0) {
    const raw = ((entry.rating - ELO_START) * Math.log(10)) / 400;
    eloSkill = raw * Math.min(1, entry.matches / ELO_MIN_MATCHES);
  }
  if (eloSkill !== null && futures !== undefined) return ELO_BLEND * eloSkill + (1 - ELO_BLEND) * futures;
  if (eloSkill !== null) return eloSkill;
  return futures === undefined ? null : futures;
}

export function logit(prob) {
  const p = Math.min(Math.max(Number(prob), 0.001), 0.999);
  return Math.log(p / (1 - p));
}

// Win probability: the market price is the base, a fitted skill difference
// gives a small tilt, and the result stays within MAX_MODEL_SHIFT of the market.
export function calibratedProb(skillDiff, marketProb, skillWeight) {
  const m = Math.min(Math.max(Number(marketProb), 0.01), 0.99);
  const raw = sigmoid(logit(m) + Number(skillWeight || 0) * Number(skillDiff || 0));
  const low = Math.max(0.01, m - MAX_MODEL_SHIFT);
  const high = Math.min(0.99, m + MAX_MODEL_SHIFT);
  return round(Math.min(Math.max(raw, low), high), 6);
}

// Fit the skill weight by Newton's method with the market logit as a fixed
// offset. A normal prior N(0, SKILL_PRIOR_VAR) shrinks the result toward zero,
// so the model only moves away from the market when the sample supports it.
export function fitSkillWeight(rows) {
  const data = [];
  for (const row of rows || []) {
    if (row.outcome === null || row.outcome === undefined) continue;
    if (row.side_skill_diff === null || row.side_skill_diff === undefined) continue;
    const price = Number(row.market_price);
    if (!(price > 0.5 && price < 99.5)) continue;
    const x = Number(row.side_skill_diff);
    if (!Number.isFinite(x)) continue;
    // A scalar settlement pays part of a contract, so its outcome is a
    // fraction between 0 and 1, not only a win or a loss.
    const outcome = Number(row.outcome);
    if (!Number.isFinite(outcome)) continue;
    data.push([x, logit(price / 100), Math.min(Math.max(outcome, 0), 1)]);
  }
  const n = data.length;
  if (n < SKILL_MIN_SAMPLES) return { weight: 0, raw: 0, t: 0, se: null, n };
  let beta = 0;
  let hessian = 0;
  for (let iter = 0; iter < 80; iter += 1) {
    let gradient = 0;
    hessian = 0;
    for (const [x, z, y] of data) {
      const p = sigmoid(z + beta * x);
      gradient += (y - p) * x;
      hessian += p * (1 - p) * x * x;
    }
    if (hessian < 1e-9) break;
    let step = gradient / hessian;
    beta = Math.min(Math.max(beta + step, -5), 5);
    if (Math.abs(step) < 1e-6) break;
  }
  // MAP estimate under the prior: precision adds 1 / SKILL_PRIOR_VAR.
  const shrunk = (beta * hessian) / (hessian + 1 / SKILL_PRIOR_VAR);
  const weight = Math.min(Math.max(shrunk, 0), SKILL_WEIGHT_MAX);
  const se = hessian > 1e-9 ? 1 / Math.sqrt(hessian) : null;
  return {
    weight: round(weight, 4),
    raw: round(Math.min(Math.max(beta, -5), 5), 4),
    t: se ? round(Math.min(Math.max(beta, -5), 5) / se, 2) : 0,
    se: se ? round(se, 4) : null,
    n,
  };
}

export function minutesToClose(row) {
  if (!row.close_time) return null;
  const close = Date.parse(row.close_time);
  if (!Number.isFinite(close)) return null;
  return (close - Date.now()) / 60000;
}

export function evaluate(row, modelProb, equity, rules = {}) {
  const live = Boolean(rules.live);
  if (row.status !== "active") return null;
  const minutes = minutesToClose(row);
  if (minutes === null) return null;
  if (live) {
    // The live window already opened the market. A score feed can keep a long
    // match live for a while past its expected end.
    if (minutes < -LIVE_MAX_MINUTES_AFTER) return null;
  } else if (minutes < 0) {
    // Pre-match bets open at any time before the match. A market past its
    // expected end is out of the pre-match window.
    return null;
  }
  if ((row.volume || 0) < (live ? LIVE_MIN_VOLUME_CONTRACTS : MIN_VOLUME_CONTRACTS)) return null;
  const minEdge = live ? LIVE_MIN_EDGE : MIN_EDGE;
  const stakeCap = live ? LIVE_MAX_STAKE_FRACTION : MAX_STAKE_FRACTION;

  const options = [];
  if (row.ask) options.push(["yes", modelProb, row.ask]);
  if (row.no_ask) options.push(["no", 1 - modelProb, row.no_ask]);
  let best = null;
  for (const [side, prob, ask] of options) {
    const price = ask / 100;
    if (!(price >= MIN_PRICE && price <= MAX_PRICE)) continue;
    // Conviction filter: only the side the model gives 65% or more, and no
    // coin-flip prices from 40c to 55c.
    if (prob < MIN_MODEL_PROB) continue;
    if (price >= SKIP_PRICE_MIN && price <= SKIP_PRICE_MAX) continue;
    // Kalshi takes a fee on every fill (0.07 * p * (1 - p) per contract).
    // Only the edge left after that fee counts.
    const feeRate = 0.07 * price * (1 - price);
    const edge = prob - price - feeRate;
    if (edge < minEdge) continue;
    if (best && edge <= best.edge) continue;
    const kelly = Math.max(edge, 0) / (1 - price);
    let stake = equity * Math.min(Math.max(kelly, 0) * KELLY_FRACTION, stakeCap);
    stake = Math.min(stake, equity);
    let contracts = price > 0 ? Math.floor(stake / price) : 1;
    // A live paper fill cannot be larger than the visible depth near the best
    // price, when the order book is known.
    const depth = live && rules.depths ? Number(rules.depths[side]) : NaN;
    if (live && Number.isFinite(depth)) contracts = Math.min(contracts, Math.max(0, Math.floor(depth)));
    while (contracts > 0) {
      const cost = round(contracts * price, 4);
      const fee = feeCents(ask, contracts) / 100;
      // A live bet is already small (4% cap), so one contract is enough.
      if (cost + fee <= equity && (live || cost >= MIN_STAKE)) break;
      contracts -= 1;
    }
    if (contracts <= 0) continue;
    best = {
      side,
      price,
      price_cents: ask,
      contracts,
      cost: round(contracts * price, 4),
      fee: round(feeCents(ask, contracts) / 100, 4),
      model_prob: prob,
      edge: round(edge, 4),
      kelly: round(kelly, 4),
      live,
    };
  }
  return best;
}
