// ITF live mean-reversion backtest on Kalshi 1-minute candles.
// Data (not committed): 2026-10-11 to 2026-12-18, KXITFMATCH and KXITFWMATCH.
// Rule tested: pre-match favourite mid 60-75c. In the first 40 minutes, buy the
// favourite YES at the live ask after it drops 8-15c (underdog spikes 8-15c),
// while the favourite live mid stays at least 55c and spread is 5c or less.
// Hold to settlement. Fee 0.07*p*(1-p) per contract, rounded up to 1c.
// The candle data has no set scores, so "do not buy if the favourite lost set
// 1" cannot be tested here. The 40-minute cap stands in for the no-break skip.
//
// Run: node site/backtest_itf_meanrev.mjs [events.json] [candles.json] [starts.json]
import fs from "node:fs";

const feeC = (c) => {
  const p = c / 100;
  return Math.ceil(Math.round(0.07 * p * (1 - p) * 100 * 1e6) / 1e6);
};
const ITF = ["KXITFMATCH", "KXITFWMATCH"];
const SINCE_MS = Date.parse("2026-10-11T00:00:00Z");
const UNTIL_MS = Date.parse("2026-12-19T00:00:00Z");
const eventsPath = process.argv[2] || ".scratch/itf_all_events.json";
const candlesPath = process.argv[3] || ".scratch/itf_all_candles.json";
const startsPath = process.argv[4] || ".scratch/event_start_times.json";
for (const file of [eventsPath, candlesPath, startsPath]) {
  if (!fs.existsSync(file)) {
    console.error(`Missing data file: ${file}`);
    process.exit(1);
  }
}

function minuteRows(rows, startSec, closeSec) {
  const byMin = new Map();
  for (const r of rows) {
    const t = r[0], bid = r[1], ask = r[2];
    if (t < startSec - 4 * 3600 || t > closeSec) continue;
    if (bid == null || ask == null || bid <= 0 || ask <= 0 || ask <= bid) continue;
    const m = Math.floor(t / 60);
    byMin.set(m, { t: m * 60, bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
  }
  return [...byMin.values()].sort((a, b) => a.t - b.t);
}

const starts = JSON.parse(fs.readFileSync(startsPath, "utf8"));
const rawEvents = JSON.parse(fs.readFileSync(eventsPath, "utf8"));
const { candles } = JSON.parse(fs.readFileSync(candlesPath, "utf8"));

const events = [];
const baseline = [];
for (const ev of rawEvents) {
  const series = ev.series || String(ev.event_ticker).split("-")[0];
  if (!ITF.includes(series)) continue;
  if (!(ev.closeMs >= SINCE_MS && ev.closeMs < UNTIL_MS)) continue;
  const rows = candles[ev.pick.ticker];
  const startRaw = starts[ev.event_ticker];
  if (!rows || !startRaw) continue;
  const startSec = Math.floor(Date.parse(startRaw) / 1000);
  if (!Number.isFinite(startSec)) continue;
  const closeSec = Math.floor(ev.closeMs / 1000);
  const all = minuteRows(rows, startSec, closeSec);
  if (all.length < 20) continue;
  let pre = null;
  for (const row of all) {
    if (row.t < startSec) pre = row;
    else break;
  }
  if (!pre || (startSec - pre.t) / 60 > 180) continue;
  const favPicked = pre.mid >= 50;
  const favWin = favPicked ? ev.pick.result === "yes" : ev.pick.result === "no";
  const preFavMid = favPicked ? pre.mid : 100 - pre.mid;
  const preFavAsk = favPicked ? pre.ask : 100 - pre.bid;
  const live = all
    .filter((row) => row.t >= startSec)
    .map((row) => ({
      t: row.t,
      minute: Math.round((row.t - startSec) / 60),
      favMid: favPicked ? row.mid : 100 - row.mid,
      favAsk: favPicked ? row.ask : 100 - row.bid,
      spread: row.spread,
    }));
  if (!live.length) continue;
  const month = new Date(startSec * 1000).toISOString().slice(0, 7);
  events.push({ id: ev.event_ticker, series, startSec, month, favWin, preFavMid, live });
  if (preFavMid >= 60 && preFavMid <= 75 && preFavAsk > 0 && preFavAsk < 100) {
    const fee = feeC(preFavAsk);
    const net = (favWin ? 100 : 0) - preFavAsk - fee;
    baseline.push({ entry: preFavAsk, fee, net, won: favWin, series, month, start: startSec, minute: 0 });
  }
}

function entryFor(ev, cfg, slip = 0) {
  if (!(ev.preFavMid >= cfg.midLo && ev.preFavMid <= cfg.midHi)) return null;
  for (const row of ev.live) {
    if (row.minute > cfg.maxMin) break;
    if (row.spread > cfg.maxSpread) continue;
    const drop = ev.preFavMid - row.favMid;
    if (drop < cfg.dropLo) continue;
    if (cfg.dropHi !== null && drop > cfg.dropHi) continue;
    if (row.favMid < cfg.minMid) continue;
    const entry = row.favAsk + slip;
    if (!(entry > 0 && entry < 100)) continue;
    const fee = feeC(entry);
    return {
      minute: row.minute,
      preMid: ev.preFavMid,
      liveMid: row.favMid,
      drop,
      entry,
      fee,
      won: ev.favWin,
      net: (ev.favWin ? 100 : 0) - entry - fee,
      series: ev.series,
      month: ev.month,
      start: ev.startSec,
    };
  }
  return null;
}

function stat(list) {
  const n = list.length;
  if (!n) return null;
  const total = list.reduce((s, x) => s + x.net, 0);
  const wins = list.filter((x) => x.won).length;
  const mean = total / n;
  const sd = Math.sqrt(list.reduce((s, x) => s + (x.net - mean) ** 2, 0) / Math.max(1, n - 1));
  const entry = list.reduce((s, x) => s + x.entry, 0) / n;
  const cost = list.reduce((s, x) => s + x.entry + x.fee, 0);
  const minute = list.reduce((s, x) => s + x.minute, 0) / n;
  return {
    n,
    win: (100 * wins) / n,
    entry,
    total: total / 100,
    avg: mean,
    roi: (100 * total) / cost,
    t: sd ? mean / (sd / Math.sqrt(n)) : 0,
    minute,
  };
}

function line(label, s) {
  if (!s) return `${label.padEnd(38)} n=0`;
  return (
    `${label.padEnd(38)} n=${String(s.n).padStart(4)}` +
    ` win=${s.win.toFixed(1).padStart(5)}%` +
    ` entry=${s.entry.toFixed(1).padStart(4)}c` +
    ` total=$${s.total.toFixed(2).padStart(7)}` +
    ` avg=${s.avg.toFixed(2).padStart(6)}c` +
    ` ROI=${s.roi.toFixed(1).padStart(5)}%` +
    ` t=${s.t.toFixed(2)} min=${s.minute.toFixed(0)}`
  );
}

function collect(cfg, slip = 0) {
  const out = [];
  for (const ev of events) {
    const hit = entryFor(ev, cfg, slip);
    if (hit) out.push(hit);
  }
  return out.sort((a, b) => a.start - b.start);
}

function report(name, cfg) {
  const all = collect(cfg, 0);
  const worse = collect(cfg, 2);
  const half = Math.floor(all.length / 2);
  console.log(`\n=== ${name} ===`);
  console.log(line("ALL", stat(all)));
  console.log(line("worse fill (+2c entry)", stat(worse)));
  console.log(line("first half", stat(all.slice(0, half))));
  console.log(line("second half", stat(all.slice(half))));
  for (const m of ["2026-10", "2026-11", "2026-12"]) {
    const part = all.filter((x) => x.month === m);
    if (part.length) console.log(line(m, stat(part)));
  }
  for (const s of ITF) {
    const part = all.filter((x) => x.series === s);
    if (part.length) console.log(line(s, stat(part)));
  }
  for (const [a, b] of [[0, 10], [10, 20], [20, 30], [30, 40]]) {
    const part = all.filter((x) => x.minute >= a && x.minute < b);
    if (part.length) console.log(line(`trigger +${a}-${b}m`, stat(part)));
  }
  for (const [a, b] of [[45, 55], [55, 60], [60, 65], [65, 71]]) {
    const part = all.filter((x) => x.entry >= a && x.entry < b);
    if (part.length) console.log(line(`entry ask ${a}-${b}c`, stat(part)));
  }
  for (const [a, b] of [[60, 65], [65, 70], [70, 76]]) {
    const part = all.filter((x) => x.preMid >= a && x.preMid < b);
    if (part.length) console.log(line(`pre-mid ${a}-${b}c`, stat(part)));
  }
}

console.log(`ITF singles events with pre-match quote and candles: ${events.length}`);
console.log(`pre-match favourite mid 60-75c: ${baseline.length}`);
console.log("\n=== BASELINE: buy pre-match 60-75c favourite at pre-match ask, hold ===");
{
  const sorted = baseline.slice().sort((a, b) => a.start - b.start);
  const half = Math.floor(sorted.length / 2);
  console.log(line("ALL", stat(sorted)));
  console.log(line("first half", stat(sorted.slice(0, half))));
  console.log(line("second half", stat(sorted.slice(half))));
  for (const m of ["2026-10", "2026-11", "2026-12"]) {
    const part = sorted.filter((x) => x.month === m);
    if (part.length) console.log(line(m, stat(part)));
  }
}

report("Strategy: drop 8-15c, mid>=55, <=40m, spread<=5", { midLo: 60, midHi: 75, dropLo: 8, dropHi: 15, minMid: 55, maxSpread: 5, maxMin: 40 });
report("Variant: drop 8-12c, mid>=55, <=40m, spread<=5", { midLo: 60, midHi: 75, dropLo: 8, dropHi: 12, minMid: 55, maxSpread: 5, maxMin: 40 });
report("Variant: drop 8-15c, mid>=55, no time cap, spread<=5", { midLo: 60, midHi: 75, dropLo: 8, dropHi: 15, minMid: 55, maxSpread: 5, maxMin: 999 });
