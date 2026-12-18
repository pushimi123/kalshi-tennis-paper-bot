// Player strength and the win probability. This is the port of app/model.py and
// the skill part of app/ratings.py, plus the bet rule from app/strategy.py.
import {
  ELO_BLEND,
  ELO_MIN_MATCHES,
  ELO_START,
  CONVICT_CONTRACTS,
  CONVICT_MIN_EDGE,
  CONVICT_MIN_MODEL_PROB,
  FLAT_CONTRACTS,
  ITF_MIN_ARCHIVE_MATCHES,
  LIVE_HIGH_FAV_MAX_ASK,
  LIVE_HIGH_FAV_MAX_SPREAD,
  LIVE_HIGH_FAV_MID,
  LIVE_MAX_MINUTES_AFTER,
  LIVE_MIN_EDGE,
  LIVE_MIN_VOLUME_CONTRACTS,
  PAPER_LIVE_HIGH_FAV_RULE,
  MARKET_TOLERANCE,
  MIN_EDGE,
  MAX_MODEL_SHIFT,
  MAX_PRICE,
  MIN_MODEL_PROB,
  MIN_PRICE,
  MIN_VOLUME_CONTRACTS,
  SKILL_MIN_SAMPLES,
  SKILL_PRIOR_VAR,
  SKILL_WEIGHT_MAX,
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

export function isDoublesRow(row) {
  return /doubles/i.test(`${row.series || ""} ${row.event_title || ""}`) || /\s\/\s/.test(row.event_title || "");
}

export function isItfRow(row) {
  return /itf/i.test(`${row.series || ""} ${row.event_title || ""} ${row.tournament || ""}`);
}

// Reliable ITF history means both players have enough ITF matches in the
// offline archive (season tier 3). Without it the match stays unrated.
export function itfDataReady(ctx, min = ITF_MIN_ARCHIVE_MATCHES) {
  return Boolean(ctx && Number(ctx.itf_matches) >= Number(min || ITF_MIN_ARCHIVE_MATCHES));
}

// Rules: no doubles. ITF singles are allowed only after the archive gate in
// priceMatches. Pre-match: favorites priced 70c to 90c, 1 contract, or 2
// contracts when the model probability is at least CONVICT_MIN_MODEL_PROB and
// the net edge after fee is not negative. Model anchored to the market and not
// allowed to oppose the market side, net edge after fee of at least MIN_EDGE
// (-2c). Live: buy YES when a live favorite reaches 70c mid (ask <= 95c,
// spread <= 12c, net edge after fee at least -3c), 1 or 2 contracts.
export function evaluate(row, modelProb, equity, rules = {}) {
  if (row.status !== "active") return null;
  if (isDoublesRow(row)) return null;
  if (modelProb === null || modelProb === undefined || !Number.isFinite(Number(modelProb))) return null;
  const live = Boolean(rules.live);
  const minutes = minutesToClose(row);
  if (minutes === null) return null;
  if (live) {
    if (minutes < -LIVE_MAX_MINUTES_AFTER) return null;
  } else if (minutes < 0) {
    return null;
  }
  if ((row.volume || 0) < (live ? LIVE_MIN_VOLUME_CONTRACTS : MIN_VOLUME_CONTRACTS)) return null;

  let option = null;
  if (live) {
    const mid = Number(row.mid);
    const ask = Number(row.ask);
    const bid = Number(row.bid);
    if (!(mid >= LIVE_HIGH_FAV_MID)) return null;
    if (!(ask > 0 && ask <= LIVE_HIGH_FAV_MAX_ASK)) return null;
    if (!Number.isFinite(bid) || bid <= 0 || ask - bid > LIVE_HIGH_FAV_MAX_SPREAD) return null;
    const price = ask / 100;
    const prob = Number(modelProb);
    // Kalshi rounds the order fee up to the next whole cent. The edge check
    // must use the fee that the actual 1-contract order pays, not the
    // unrounded rate.
    const fee = feeCents(ask, FLAT_CONTRACTS) / 100;
    option = {
      side: "yes",
      prob,
      ask,
      price,
      edge: round(prob - price - fee, 6),
      strategy: "live_high_favorite",
    };
  } else {
    const marketHome =
      row.market_prob === null || row.market_prob === undefined ? null : Number(row.market_prob);
    const options = [];
    if (row.ask) options.push(["yes", Number(modelProb), Number(row.ask), marketHome]);
    if (row.no_ask) {
      options.push(["no", 1 - Number(modelProb), Number(row.no_ask), marketHome === null ? null : 1 - marketHome]);
    }
    let best = null;
    for (const [side, prob, ask, sideMarket] of options) {
      const price = ask / 100;
      if (!(price >= MIN_PRICE && price <= MAX_PRICE)) continue;
      if (!(prob >= MIN_MODEL_PROB)) continue;
      // The model stays anchored to the market and may not oppose the side.
      if (sideMarket !== null && Number.isFinite(sideMarket) && prob < sideMarket - MARKET_TOLERANCE) continue;
      // Use the actual rounded-up fee for the flat 1-contract order.
      const fee = feeCents(ask, FLAT_CONTRACTS) / 100;
      const edge = round(prob - price - fee, 6);
      if (best === null || edge > best.edge) {
        best = { side, prob, ask, price, edge, strategy: "favorite-band" };
      }
    }
    option = best;
  }
  if (!option) return null;
  const minEdge = live ? LIVE_MIN_EDGE : MIN_EDGE;
  // A bet needs a net edge after fee of at least minEdge. The pre-match branch
  // used to skip this check and could buy a negative-edge favorite.
  const stakeFor = (contracts) => {
    const fee = round(feeCents(option.ask, contracts) / 100, 4);
    const cost = round(contracts * option.price, 4);
    // Edge is per contract, so the order fee is split across the contracts.
    const edge = round(option.prob - option.price - fee / contracts, 6);
    return { contracts, cost, fee, edge };
  };
  // The most confident bets stake 2 contracts. A 1-contract bet always stays
  // valid when 2 contracts would fail the edge check or the cash check.
  const single = stakeFor(FLAT_CONTRACTS);
  let stake = single;
  if (option.prob >= CONVICT_MIN_MODEL_PROB && single.edge >= CONVICT_MIN_EDGE) {
    const double = stakeFor(CONVICT_CONTRACTS);
    if (double.edge >= minEdge && double.cost + double.fee <= equity) stake = double;
  }
  if (stake.edge < minEdge) return null;
  if (stake.cost + stake.fee > equity) return null;
  return {
    side: option.side,
    price: option.price,
    price_cents: option.ask,
    contracts: stake.contracts,
    cost: stake.cost,
    fee: stake.fee,
    model_prob: option.prob,
    edge: round(stake.edge, 4),
    kelly: 0,
    live,
    strategy: option.strategy,
  };
}

// Paper-only live high-favorite logger. Uses the same live rule as the old
// live bet, but it only logs one hypothetical 1-contract YES buy at the ask
// plus fee. It never places a bet or touches the ledger.
export function liveHighFavPaperEntry(rows, nowMs, options = {}) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const liveReady = options.liveBetReady || (() => true);
  let best = null;
  for (const row of rows || []) {
    if (!row || !row.live || !row.ticker || !row.event_ticker) continue;
    if (!liveReady(row)) continue;
    if (row.model_prob === null || row.model_prob === undefined) continue;
    const candidate = evaluate(row, row.model_prob, Infinity, {
      live: true,
      depths: { yes: row.ask_depth, no: row.bid_depth },
    });
    if (!candidate || candidate.side !== "yes") continue;
    const ask = Number(candidate.price_cents);
    const bid = Number(row.bid);
    const mid = Number(row.mid);
    if (!(bid > 0 && ask > 0 && mid > 0)) continue;
    const fee = round(feeCents(ask, 1) / 100, 4);
    const ev = round(Number(candidate.model_prob) - ask / 100 - fee, 6);
    if (ev < LIVE_MIN_EDGE) continue;
    if (!best || ev > best.ev) best = { row, ask, bid, mid, fee, ev, model_prob: candidate.model_prob };
  }
  if (!best) return null;
  const { row, ask, bid, mid, fee, ev, model_prob } = best;
  const startRaw = row.start_time || null;
  const startMs = Date.parse(String(startRaw || ""));
  const age = Number(row.series_age);
  return {
    rule: PAPER_LIVE_HIGH_FAV_RULE,
    market_ticker: row.ticker,
    tour: row.tour || null,
    event_title: row.event_title || null,
    player: row.player,
    side: "yes",
    pre_mid: round(mid, 2),
    pre_ask: round(ask, 2),
    start_time: startRaw,
    trigger_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
    trigger_ts: Math.floor(nowMs / 1000),
    trigger_minute: Number.isFinite(startMs) ? Math.floor((nowMs - startMs) / 60000) : null,
    trigger_bid: round(bid, 2),
    trigger_ask: round(ask, 2),
    trigger_mid: round(mid, 2),
    trigger_age: Number.isFinite(age) ? Math.round(age) : null,
    fee,
    model_prob: round(Number(model_prob), 6),
    ev,
  };
}
