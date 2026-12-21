// Paper-only BTC 15-minute analyst (KXBTC15M, main paper bets book).
//
// Kalshi lists one BTC market every 15 minutes. The strike is the 60-second
// average of the CF Benchmarks BRTI before the window opens. The market pays
// YES when the 60-second average before the window closes is at least the
// strike (a tie counts as YES).
//
// Fair chance: log-normal model from the BTC spot price (Coinbase BTC-USD)
// against the strike, with the 1-minute realised volatility of the last 120
// minutes. The closing value is a 60-second average, so the effective time is
// minutes left - 0.5 + 1/12 (the average behaves like the price 30 seconds
// before the close, plus a small extra variance).
//
// Entry: buy the side (YES at ask, NO at 100 - yes bid) with the best expected
// value after the real Kalshi fee, only when that value is at least
// BTC15M_MIN_EDGE. Price 5-95c, spread BTC15M_MAX_SPREAD or less, at least
// BTC15M_MIN_MINUTES_LEFT left, whole contracts worth at least $1.
// One bet per window. model_prob = fair chance of the chosen side,
// score_prob = de-vigged market chance of that side (the baseline to beat).
//
// Research (Dec 14-21 2026, 602 settled markets, 1-minute candles): the market
// mid is better calibrated than this spot model (Brier 0.196 vs 0.190 with 10
// minutes left), so this is a forward paper test with a small stake, not a
// proven edge.
import {
  BTC15M_MAX_AGE_SECONDS,
  BTC15M_MAX_MINUTES_LEFT,
  BTC15M_MAX_PRICE,
  BTC15M_MAX_SPREAD,
  BTC15M_MIN_COST_CENTS,
  BTC15M_MIN_EDGE,
  BTC15M_MIN_MINUTES_LEFT,
  BTC15M_MIN_PRICE,
  BTC15M_RULE,
  BTC15M_SERIES,
} from "./config.js";
import { round } from "./db.js";
import { noteOutbound, outboundLeft } from "./kalshi.js";
import { feeCents } from "./pricing.js";
import { swingContracts } from "./swing.js";

const clamp = (value, lo, hi) => Math.min(Math.max(value, lo), hi);
const num = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

// Standard normal CDF (Abramowitz and Stegun 7.1.26 for erf, max error 1.5e-7).
export function normCdf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const poly = ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const erf = sign * (1 - poly * Math.exp(-ax * ax));
  return clamp(0.5 * (1 + erf), 0, 1);
}

// Coinbase Exchange candles: [time, low, high, open, close, volume], newest
// first. The 1-minute log-return standard deviation of the last `lookback`
// candles, clamped so a quiet or wild sample cannot break the fair chance.
export function sigma1mFromCandles(candles, lookback = 120) {
  if (!Array.isArray(candles) || candles.length < 21) return null;
  const closes = candles
    .map((row) => ({ ts: Number(row && row[0]), close: Number(row && row[4]) }))
    .filter((row) => Number.isFinite(row.ts) && Number.isFinite(row.close) && row.close > 0)
    .sort((a, b) => a.ts - b.ts)
    .slice(-(Math.max(20, Number(lookback) || 120) + 1));
  const returns = [];
  for (let i = 1; i < closes.length; i += 1) {
    if (closes[i].ts - closes[i - 1].ts !== 60) continue;
    returns.push(Math.log(closes[i].close / closes[i - 1].close));
  }
  if (returns.length < 20) return null;
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + (value - mean) * (value - mean), 0) / returns.length;
  const sigma = Math.sqrt(variance);
  if (!Number.isFinite(sigma)) return null;
  return round(clamp(sigma, 0.0001, 0.02), 6);
}

export function parseBtcSpot(json) {
  const price = Number(json && json.price);
  return Number.isFinite(price) && price > 0 ? price : null;
}

// Public JSON read outside Kalshi. Counts it against the shared outbound
// budget before the request, so the step writes keep their reserve.
export async function fetchPublicJson(url, timeoutMs = 8000) {
  if (outboundLeft() < 1) throw new Error("Too many subrequests: fetch skipped");
  noteOutbound(1);
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": "kalshi-tennis-board/1.4" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

// One Kalshi KXBTC15M market -> the fields the BTC analyst needs, or null.
export function btcQuoteFromMarket(market, nowMs = Date.now()) {
  if (!market || !market.ticker) return null;
  const bid = num(market.yes_bid_dollars);
  const ask = num(market.yes_ask_dollars);
  if (bid === null || ask === null) return null;
  const bidC = round(bid * 100, 2);
  const askC = round(ask * 100, 2);
  if (!(bidC > 0 && askC > bidC && askC < 100)) return null;
  const closeMs = Date.parse(String(market.close_time || ""));
  const openMs = Date.parse(String(market.open_time || ""));
  if (!Number.isFinite(closeMs)) return null;
  const label = new Date(closeMs).toISOString().slice(11, 16);
  return {
    ticker: String(market.ticker),
    event_ticker: String(market.event_ticker || String(market.ticker).split("-").slice(0, 2).join("-")),
    bid: bidC,
    ask: askC,
    mid: round((bidC + askC) / 2, 2),
    spread: round(askC - bidC, 2),
    strike: num(market.floor_strike),
    open_time: market.open_time ? String(market.open_time) : null,
    close_time: String(market.close_time),
    close_ms: closeMs,
    quote_ms: nowMs,
    minutes_left: round((closeMs - nowMs) / 60000, 3),
    title: market.title || "BTC 15min",
    label: `${label} UTC`,
  };
}

// Pick the current KXBTC15M window from the open markets list. A later window
// can be listed early with no strike yet; skip it.
export function pickBtcWindow(markets, nowMs = Date.now()) {
  if (!Array.isArray(markets)) return null;
  let best = null;
  for (const market of markets) {
    if (!market || !market.ticker) continue;
    if (market.status && market.status !== "active") continue;
    const quote = btcQuoteFromMarket(market, nowMs);
    if (!quote) continue;
    if (quote.close_ms <= nowMs) continue;
    if (quote.minutes_left > 15.5) continue;
    if (!best || quote.close_ms < best.close_ms) best = quote;
  }
  return best;
}

// Chance that the closing 60-second average is at least the strike.
export function btcFairProb({ spot, strike, sigma1m, minutesLeft }) {
  const s = num(spot);
  const k = num(strike);
  const sigma = num(sigma1m);
  const left = num(minutesLeft);
  if (!(s > 0) || !(k > 0) || !(sigma > 0) || !(left > 0)) return null;
  const teff = Math.max(0.05, left - 0.5 + 1 / 12);
  const z = Math.log(s / k) / (sigma * Math.sqrt(teff));
  return round(clamp(normCdf(z), 0.02, 0.98), 6);
}

// One BTC window plus the BTC spot price and volatility -> { bet, analysis }.
// bet is null while the analyst waits (no edge yet). Returns null when the
// window cannot be priced.
export function btc15mEntry({ market, spot, sigma1m, nowMs = Date.now(), quoteAgeSeconds = 0 }) {
  const quote =
    market && market.ask !== undefined && market.minutes_left !== undefined
      ? market
      : btcQuoteFromMarket(market, nowMs);
  if (!quote) return null;
  if (!(Number(quoteAgeSeconds) <= BTC15M_MAX_AGE_SECONDS)) return null;
  // Recompute the time left when the quote carries its close time, so a quote
  // read a few seconds earlier in the same step is not used stale.
  const minutesLeft = Number.isFinite(quote.close_ms) ? (quote.close_ms - nowMs) / 60000 : quote.minutes_left;
  if (minutesLeft < BTC15M_MIN_MINUTES_LEFT || minutesLeft > BTC15M_MAX_MINUTES_LEFT) return null;
  if (!(quote.spread <= BTC15M_MAX_SPREAD)) return null;
  if (!(quote.strike > 0)) return null;
  const fairYes = btcFairProb({ spot, strike: quote.strike, sigma1m, minutesLeft });
  if (fairYes === null) return null;
  const marketYes = round(quote.mid / 100, 6);
  const options = [];
  for (const [side, price, prob, marketProb] of [
    ["yes", quote.ask, fairYes, marketYes],
    ["no", round(100 - quote.bid, 2), round(1 - fairYes, 6), round(1 - marketYes, 6)],
  ]) {
    if (!(price >= BTC15M_MIN_PRICE && price <= BTC15M_MAX_PRICE)) continue;
    const qty = swingContracts(price, BTC15M_MIN_COST_CENTS);
    const fee = round(feeCents(price, qty) / 100, 4);
    const edge = round(prob - price / 100 - fee / qty, 6);
    options.push({ side, price, qty, fee, edge, prob, marketProb });
  }
  if (!options.length) return null;
  options.sort((a, b) => b.edge - a.edge || a.price - b.price);
  const best = options[0];
  const value = best.edge >= BTC15M_MIN_EDGE;
  const strategy = value ? (best.side === "yes" ? "btc_spot_edge_yes" : "btc_spot_edge_no") : "wait";
  const player = best.side === "yes" ? "BTC Up" : "BTC Down";
  const title = `BTC 15m Up/Down · closes ${quote.label}`;
  const analysis = {
    event_title: title,
    ticker: quote.ticker,
    player,
    ask_cents: round(best.price, 2),
    model_prob: round(best.prob, 6),
    market_prob: round(best.marketProb, 6),
    edge: best.edge,
    strategy,
    value,
    strike: quote.strike,
    spot: round(Number(spot), 2),
    sigma1m: Number(sigma1m),
    minutes_left: round(minutesLeft, 3),
  };
  if (!value) return { bet: null, analysis };
  const cost = round((best.qty * best.price) / 100, 4);
  return {
    bet: {
      rule: BTC15M_RULE,
      ticker: quote.ticker,
      market_ticker: quote.ticker,
      event_ticker: quote.event_ticker,
      tour: "BTC",
      series: BTC15M_SERIES,
      event_title: title,
      player,
      side: best.side,
      price: round(best.price / 100, 4),
      price_cents: round(best.price, 2),
      contracts: best.qty,
      cost,
      fee: best.fee,
      bid: quote.bid,
      ask: quote.ask,
      live_mid: quote.mid,
      spread: quote.spread,
      edge: best.edge,
      strategy,
      exit_policy: "hold",
      reason: "spot_edge",
      model_prob: round(best.prob, 6),
      score_prob: round(best.marketProb, 6),
      strength_tilt: null,
      strike: quote.strike,
      spot: round(Number(spot), 2),
      sigma1m: Number(sigma1m),
      start_time: quote.open_time,
      close_time: quote.close_time,
      minutes_left: round(minutesLeft, 3),
      score_line: `spot ${round(Number(spot), 2)} vs strike ${quote.strike}`,
    },
    analysis,
  };
}
