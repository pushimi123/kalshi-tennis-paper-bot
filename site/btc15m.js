// Paper-only BTC 15-minute analyst (KXBTC15M, main paper bets book).
//
// Kalshi lists one BTC market every 15 minutes. The strike is the 60-second
// average of the CF Benchmarks BRTI before the window opens. The market pays
// YES when the 60-second average before the window closes is at least the
// strike (a tie counts as YES).
//
// Strategy (full backtest, 6,017 settled windows, 19 Oct - 21 Dec 2026): wait
// for the last 2-3 minutes, then buy YES when the market mid is at least 92c
// and the ask is at most 95c. The backtest gave 352 bets, 96.6% wins and
// +2.57% ROI after the real fee (t=2.52). All three date thirds were positive,
// and a 1c worse fill still gave +1.51%. With 10% bankroll sizing from $20 it
// ended at $38.45 (+$18.45) with a worst drawdown of $11.40 from the $44.11
// peak; the test half returned +1.69% (t=0.98). Every-window favourite betting
// lost 2.04% ROI and the old spot-vs-strike model did not beat the market, so
// neither is used for entry.
//
// Entry: one bet per window, max 4 open; asks 5-95c, market mid at least 92c,
// spread 4c or less, 2-3 minutes left, whole contracts worth at least 250c
// (€2.50). The stake target is 10% of available cash with the 250c minimum as
// the floor, so size grows with the bankroll.
// model_prob and score_prob both hold the market mid chance of YES at entry,
// so calibration shows how the chosen high-probability side settles against
// its price.
import {
  BTC15M_MAX_AGE_SECONDS,
  BTC15M_MAX_MINUTES_LEFT,
  BTC15M_MAX_PRICE,
  BTC15M_MAX_SPREAD,
  BTC15M_MIN_COST_CENTS,
  BTC15M_MIN_MID,
  BTC15M_MIN_MINUTES_LEFT,
  BTC15M_MIN_PRICE,
  BTC15M_RULE,
  BTC15M_SERIES,
  BTC15M_STAKE_FRACTION,
  BTC15M_STRATEGY,
} from "./config.js";
import { round } from "./db.js";
import { feeCents } from "./pricing.js";
import { swingContracts } from "./swing.js";

const num = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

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

// Whole contracts for a target stake. A bankroll of $100 targets $10 (10%).
// The 250c (€2.50) minimum cost always sets the floor, and the total price
// plus fee never passes the target unless the floor is higher.
export function btcStakeContracts(priceCents, bankrollDollars = null) {
  const price = Number(priceCents);
  const minQty = swingContracts(price, BTC15M_MIN_COST_CENTS);
  const bankroll = Number(bankrollDollars);
  if (!(bankroll > 0) || !Number.isFinite(bankroll) || !(price > 0)) return minQty;
  const targetCents = Math.max(BTC15M_MIN_COST_CENTS, bankroll * 100 * BTC15M_STAKE_FRACTION);
  let qty = Math.max(minQty, Math.floor(targetCents / price));
  while (qty > minQty && qty * price + feeCents(price, qty) > targetCents + 1e-9) qty -= 1;
  return qty;
}

// One BTC window -> { bet, analysis }. bet is null while the rule waits.
// Returns null when the window has no usable quote.
export function btc15mEntry({ market, nowMs = Date.now(), quoteAgeSeconds = 0, bankroll = null }) {
  const quote =
    market && market.ask !== undefined && market.minutes_left !== undefined
      ? market
      : btcQuoteFromMarket(market, nowMs);
  if (!quote) return null;
  if (!(Number(quoteAgeSeconds) <= BTC15M_MAX_AGE_SECONDS)) return null;
  // Recompute the time left when the quote carries its close time, so a quote
  // read a few seconds earlier in the same step is not used stale.
  const minutesLeft = Number.isFinite(quote.close_ms) ? (quote.close_ms - nowMs) / 60000 : quote.minutes_left;
  if (!(quote.spread <= BTC15M_MAX_SPREAD)) return null;
  if (!(quote.strike > 0)) return null;
  const marketYes = round(quote.mid / 100, 6);
  const qty = btcStakeContracts(quote.ask, bankroll);
  const fee = round(feeCents(quote.ask, qty) / 100, 4);
  const edge = round(marketYes - quote.ask / 100 - fee / qty, 6);
  const inWindow = minutesLeft >= BTC15M_MIN_MINUTES_LEFT && minutesLeft <= BTC15M_MAX_MINUTES_LEFT;
  const value =
    inWindow &&
    quote.mid >= BTC15M_MIN_MID &&
    quote.ask >= BTC15M_MIN_PRICE &&
    quote.ask <= BTC15M_MAX_PRICE;
  const strategy = value ? BTC15M_STRATEGY : "wait";
  const player = "BTC Up";
  const title = `BTC 15m Up/Down · closes ${quote.label}`;
  const analysis = {
    event_title: title,
    ticker: quote.ticker,
    player,
    ask_cents: round(quote.ask, 2),
    mid_cents: round(quote.mid, 2),
    model_prob: marketYes,
    market_prob: marketYes,
    edge,
    strategy,
    value,
    strike: quote.strike,
    minutes_left: round(minutesLeft, 3),
  };
  if (!value) return { bet: null, analysis };
  const cost = round((qty * quote.ask) / 100, 4);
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
      side: "yes",
      price: round(quote.ask / 100, 4),
      price_cents: round(quote.ask, 2),
      contracts: qty,
      cost,
      fee,
      bid: quote.bid,
      ask: quote.ask,
      live_mid: quote.mid,
      spread: quote.spread,
      edge,
      strategy,
      exit_policy: "hold",
      reason: "late_favorite",
      model_prob: marketYes,
      score_prob: marketYes,
      strength_tilt: null,
      strike: quote.strike,
      start_time: quote.open_time,
      close_time: quote.close_time,
      minutes_left: round(minutesLeft, 3),
      score_line: `mid ${quote.mid}c, ask ${quote.ask}c, ${round(minutesLeft, 1)} min left`,
    },
    analysis,
  };
}
