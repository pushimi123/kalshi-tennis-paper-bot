// Larger exit-policy backtest on settled Kalshi tennis matches.
// Data files (not committed): .scratch/kalshi_inplay_events.json and
// .scratch/kalshi_inplay_candles.json. Each row is [unix_seconds, bid, ask, ...]
// for one market. Entries follow the live high-favorite rule on the pre-match
// favorite: YES mid at least 70c, ask at most 95c, spread at most 12c, inside
// the last 210 minutes before market close. The "model" probability for exit
// tests is the live mid price, because the candle file has no score feed.
import fs from "node:fs";
import { compareExitPolicies, summarizeExitPolicies } from "./exits.js";

const eventsPath = process.argv[2] || ".scratch/kalshi_inplay_events.json";
const candlesPath = process.argv[3] || ".scratch/kalshi_inplay_candles.json";
if (!fs.existsSync(eventsPath) || !fs.existsSync(candlesPath)) {
  console.error("Missing events or candles file.");
  process.exit(1);
}
const events = JSON.parse(fs.readFileSync(eventsPath, "utf8"));
const candleFile = JSON.parse(fs.readFileSync(candlesPath, "utf8"));
const candles = candleFile.candles || candleFile;
const LIVE_WINDOW_SECONDS = 210 * 60;

function buildMarket(rows, close) {
  const byMin = new Map();
  for (const row of rows || []) {
    const t = Number(row[0]);
    const bid = Number(row[1]);
    const ask = Number(row[2]);
    if (!Number.isFinite(t) || t > close || t < close - LIVE_WINDOW_SECONDS - 600) continue;
    if (!(bid > 0 && ask > bid && ask < 100)) continue;
    byMin.set(t, { t, bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
  }
  return { byMin, times: [...byMin.keys()].sort((a, b) => a - b) };
}

const positions = [];
let eventsChecked = 0;
for (const ev of events) {
  // The candle file stores one market per event (ev.pick.ticker). The other
  // side is the NO side of the same market, so both sides are available.
  const ticker = ev.pick && ev.pick.ticker;
  if (!ticker) continue;
  const close = Math.floor(Number(ev.closeMs) / 1000);
  const market = buildMarket(candles[ticker], close);
  if (!market.times.length) continue;
  eventsChecked += 1;
  const result = String((ev.pick && ev.pick.result) || "").toLowerCase();
  // First qualifying quote inside the live window. The favorite side is YES
  // when the YES mid is 70c+, or NO when the YES mid is 30c or less.
  let entry = null;
  for (const t of market.times) {
    if (t < close - LIVE_WINDOW_SECONDS) continue;
    if (t > close - 120) break; // need at least 2 minutes before close
    const q = market.byMin.get(t);
    if (!q) continue;
    if (q.spread > 12) continue;
    if (q.mid >= 70) {
      if (q.ask <= 95) entry = { t, side: "yes", entryCents: q.ask, entryProb: q.mid / 100 };
    } else if (q.mid <= 30) {
      const noAsk = 100 - q.bid;
      if (noAsk <= 95) entry = { t, side: "no", entryCents: noAsk, entryProb: (100 - q.mid) / 100 };
    }
    if (entry) break;
  }
  if (!entry) continue;
  const settleWin = entry.side === "yes" ? result === "yes" : result === "no";
  const quotes = [];
  for (const t of market.times) {
    if (t <= entry.t) continue;
    const q = market.byMin.get(t);
    if (!q) continue;
    const bid = entry.side === "yes" ? q.bid : 100 - q.ask;
    const ask = entry.side === "yes" ? q.ask : 100 - q.bid;
    const mid = entry.side === "yes" ? q.mid : 100 - q.mid;
    quotes.push({
      ts: t,
      bid,
      ask,
      spread: q.spread,
      modelProb: mid / 100,
    });
  }
  positions.push({
    event: ev.event_ticker,
    ticker,
    side: entry.side,
    series: ev.series,
    close,
    entryCents: entry.entryCents,
    entryProb: entry.entryProb,
    settleWin,
    quotes,
  });
}

const summary = summarizeExitPolicies(positions);
const midTime = positions.length
  ? (Math.min(...positions.map((p) => p.close)) + Math.max(...positions.map((p) => p.close))) / 2
  : 0;
const split = {
  first_half: summarizeExitPolicies(positions.filter((p) => p.close < midTime)),
  second_half: summarizeExitPolicies(positions.filter((p) => p.close >= midTime)),
};
const bySeries = {};
for (const p of positions) {
  (bySeries[p.series] ||= []).push(p);
}
const seriesSummary = {};
for (const [name, list] of Object.entries(bySeries)) {
  seriesSummary[name] = summarizeExitPolicies(list);
}

console.log(
  JSON.stringify(
    {
      events_in_file: events.length,
      events_with_candles: eventsChecked,
      qualifying_entries: positions.length,
      summary,
      split,
      series: seriesSummary,
    },
    null,
    2
  )
);
