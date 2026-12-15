// Player strength and the win probability. This is the port of app/model.py and
// the skill part of app/ratings.py, plus the bet rule from app/strategy.py.
import {
  ELO_BLEND,
  ELO_MIN_MATCHES,
  ELO_START,
  KELLY_FRACTION,
  MAX_PRICE,
  MAX_STAKE_FRACTION,
  MIN_EDGE,
  MIN_MINUTES_TO_CLOSE,
  MIN_PRICE,
  MIN_STAKE,
  MIN_VOLUME_CONTRACTS,
} from "./config.js";
import { round } from "./db.js";
import { feeCents, playerKey, predict } from "./pricing.js";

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

export function minutesToClose(row) {
  if (!row.close_time) return null;
  const close = Date.parse(row.close_time);
  if (!Number.isFinite(close)) return null;
  return (close - Date.now()) / 60000;
}

export function evaluate(row, modelProb, equity) {
  if (row.status !== "active") return null;
  const minutes = minutesToClose(row);
  if (minutes === null || minutes < MIN_MINUTES_TO_CLOSE) return null;
  if ((row.volume || 0) < MIN_VOLUME_CONTRACTS) return null;

  const options = [];
  if (row.ask) options.push(["yes", modelProb, row.ask]);
  if (row.no_ask) options.push(["no", 1 - modelProb, row.no_ask]);
  let best = null;
  for (const [side, prob, ask] of options) {
    const price = ask / 100;
    if (!(price >= MIN_PRICE && price <= MAX_PRICE)) continue;
    const edge = prob - price;
    if (edge < MIN_EDGE) continue;
    if (best && edge <= best.edge) continue;
    const kelly = (prob - price) / (1 - price);
    let stake = equity * Math.min(Math.max(kelly, 0) * KELLY_FRACTION, MAX_STAKE_FRACTION);
    stake = Math.min(stake, equity);
    let contracts = price > 0 ? Math.floor(stake / price) : 1;
    while (contracts > 0) {
      const cost = round(contracts * price, 4);
      const fee = feeCents(ask, contracts) / 100;
      if (cost + fee <= equity && cost >= MIN_STAKE) break;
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
    };
  }
  return best;
}
