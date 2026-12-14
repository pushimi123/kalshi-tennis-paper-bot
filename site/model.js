// Player strength and the win probability. This is the port of app/model.py and
// the skill part of app/ratings.py, plus the bet rule from app/strategy.py.
import {
  BETA_DEFAULT,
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
import { all, getSetting, round } from "./db.js";
import { feeCents, playerKey, predict, sigmoid, skillFromFutures } from "./pricing.js";

export { sigmoid, predict };

export async function loadElo(env) {
  const rows = await all(env, "SELECT player_key, tour, rating, matches FROM elo");
  const map = new Map();
  for (const row of rows) {
    map.set(`${row.player_key}|${row.tour}`, { rating: Number(row.rating), matches: Number(row.matches) });
  }
  return map;
}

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

// Give every match row the model probability. The board reads the same field.
export async function attachModel(env, data) {
  const beta = Number(await getSetting(env, "beta", String(BETA_DEFAULT))) || BETA_DEFAULT;
  const futures = skillFromFutures(data.futures);
  const elo = env.DB ? await loadElo(env) : new Map();
  const byEvent = new Map();
  for (const row of data.matches) {
    row.model_prob = null;
    row.skill_diff = null;
    const key = row.event_ticker || `${row.player}|${row.close_time}`;
    if (!byEvent.has(key)) byEvent.set(key, []);
    byEvent.get(key).push(row);
  }
  for (const [, rows] of byEvent) {
    const names = [...new Set(rows.map((row) => row.player).filter(Boolean))];
    if (names.length < 2) continue;
    for (const row of rows) {
      const opponent = names.find((name) => name !== row.player);
      if (!row.player || !opponent) continue;
      const skillA = skillFor(futures.skills, elo, row.player, row.tour);
      const skillB = skillFor(futures.skills, elo, opponent, row.tour);
      if (skillA === null || skillB === null) continue;
      row.skill_diff = round(skillA - skillB, 6);
      row.model_prob = round(predict(skillA, skillB, beta), 6);
    }
  }
  const eloRated = [...elo.values()].filter((entry) => entry.matches >= ELO_MIN_MATCHES).length;
  const provisional = [...elo.values()].filter((entry) => entry.matches > 0 && entry.matches < ELO_MIN_MATCHES).length;
  // Doubles markets can never be priced from single-player ratings, so they are
  // counted apart and do not lower the coverage figure.
  let priced = 0;
  let unrated = 0;
  let doubles = 0;
  for (const row of data.matches || []) {
    if (/doubles/i.test(row.series || "")) {
      doubles += 1;
    } else if (row.model_prob === null || row.model_prob === undefined) {
      unrated += 1;
    } else {
      priced += 1;
    }
  }
  data.counts.priced_markets = priced;
  data.counts.unrated_markets = unrated;
  data.counts.doubles_markets = doubles;
  data.counts.singles_markets = priced + unrated;
  data.counts.rated_players = futures.players + eloRated;
  data.counts.provisional_players = provisional;
  data.counts.beta = beta;
  data.counts.tournaments = futures.tournaments;
  return { beta, skills: futures.skills, elo };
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
