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
