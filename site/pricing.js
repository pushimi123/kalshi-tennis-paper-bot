// Prices, player strength and bet selection. This is the port of
// app/pricing.py, app/ratings.py and app/strategy.py.
//
// quote() and attachModel() are the only price path: the live board reads the
// same rows the engine trades on.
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

export function dollars(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function centsOf(market, field) {
  const value = dollars(market[`${field}_dollars`]);
  return value === null ? null : Math.round(value * 10000) / 100;
}

export function volumeOf(market) {
  for (const field of ["volume_fp", "volume_24h_fp", "open_interest_fp"]) {
    const value = Number(market[field]);
    if (Number.isFinite(value)) return value;
  }
  return 0;
}

export function playerName(market) {
  for (const field of ["yes_sub_title", "no_sub_title", "title"]) {
    let value = (market[field] || "").trim();
    if (!value) continue;
    for (const suffix of [" wins", " win"]) {
      if (value.toLowerCase().endsWith(suffix)) value = value.slice(0, -suffix.length).trim();
    }
    if (["yes", "no", ""].includes(value.toLowerCase())) continue;
    return value;
  }
  return null;
}

// The one price reader. The board and the engine both use this.
export function quote(market) {
  const bid = centsOf(market, "yes_bid");
  const ask = centsOf(market, "yes_ask");
  const noAsk = centsOf(market, "no_ask");
  const last = centsOf(market, "last_price");
  let mid = null;
  if (bid !== null && ask !== null && ask > 0) mid = Math.round(((bid + ask) / 2) * 100) / 100;
  else if (last !== null && last > 0) mid = last;
  else if (ask !== null) mid = ask;
  else mid = bid;
  return {
    ticker: market.ticker,
    event_ticker: market.event_ticker || null,
    player: playerName(market),
    status: market.status,
    bid,
    ask,
    no_ask: noAsk,
    last,
    mid,
    volume: Math.round(volumeOf(market)),
    open_interest: Math.round(Number(market.open_interest_fp) || 0),
    close_time: market.close_time || null,
  };
}

export function playerKey(name) {
  return (name || "").toLowerCase().replace(/\./g, "").split(/\s+/).filter(Boolean).join(" ");
}

export function sigmoid(x) {
  if (x >= 0) return 1 / (1 + Math.exp(-x));
  const e = Math.exp(x);
  return e / (1 + e);
}

export function predict(skillA, skillB, beta) {
  return sigmoid(beta * (skillA - skillB));
}

export function feeCents(price, contracts) {
  const p = price / 100;
  const fee = 0.07 * p * (1 - p) * contracts * 100;
  return Math.ceil(Math.round(fee * 1e6) / 1e6);
}

// Futures rows -> one strength number per player, in logit units.
export function skillFromFutures(rows) {
  const events = new Map();
  for (const row of rows || []) {
    if (!row.player || row.mid === null || row.mid === undefined) continue;
    const price = row.mid / 100;
    if (!(price > 0 && price < 1)) continue;
    const eventKey = `${row.tour}|${row.event_title}`;
    if (!events.has(eventKey)) events.set(eventKey, new Map());
    const prices = events.get(eventKey);
    const pk = playerKey(row.player);
    if (!prices.has(pk)) prices.set(pk, { name: row.player, tour: row.tour, price });
  }
  const totals = new Map();
  let tournaments = 0;
  for (const [, prices] of events) {
    if (prices.size < 3) continue;
    let total = 0;
    for (const entry of prices.values()) total += entry.price;
    if (total <= 0) continue;
    const logits = [];
    for (const [pk, entry] of prices) {
      const q = Math.min(Math.max(entry.price / total, 0.002), 0.995);
      logits.push([pk, entry.tour, Math.log(q / (1 - q))]);
    }
    const mean = logits.reduce((sum, item) => sum + item[2], 0) / logits.length;
    for (const [pk, tour, value] of logits) {
      const key = `${pk}|${tour}`;
      if (!totals.has(key)) totals.set(key, []);
      totals.get(key).push(value - mean);
    }
    tournaments += 1;
  }
  const skills = new Map();
  for (const [key, values] of totals) skills.set(key, values.reduce((s, v) => s + v, 0) / values.length);
  return { skills, tournaments, players: skills.size };
}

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
  if (entry && entry.matches >= ELO_MIN_MATCHES) {
    eloSkill = ((entry.rating - ELO_START) * Math.log(10)) / 400;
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
  data.counts.rated_players = futures.players + eloRated;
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
