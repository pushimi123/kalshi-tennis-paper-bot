// Backtest for the active live-favourite dip rules (HEAVY_DIP_RULE and
// MODERATE_DIP_RULE).
//
// Data: Kalshi 1-minute candles + settled results for 69 days (Oct 11 to
// Dec 18 2026), 14,334 usable singles matches across the six singles series.
// Files are read from .scratch/ in the project folder:
//   event_start_times.json, kalshi_inplay_events.json,
//   kalshi_inplay_candles.json, itf_all_events.json, itf_all_candles.json
//
// Rules tested:
//   - freeze the pre-match favourite (last quote before start, spread <= 10c,
//     quote age <= 180 min)
//   - heavy band: pre-match mid >= 96c, live drop >= 6c
//   - moderate band: pre-match mid >= 90c and < 92c, live drop >= 8c
//   - 10 to 75 minutes after start, live mid >= 50c, live spread <= 5c,
//     live favourite YES ask 5-95c
//   - up to 2 entries per match: a re-entry needs the live mid at least 5c
//     below the previous entry's live mid, in the same window and filters
//   - whole contracts with price+fee >= $1; buy YES at ask, hold to
//     settlement; 7% fee rounded up per order
//
// Usage: node site/backtest_heavy_dip.mjs
import fs from "node:fs";

const feeC = (c, qty = 1) => {
  const p = c / 100;
  return Math.ceil(Math.round(0.07 * p * (1 - p) * qty * 100 * 1e6) / 1e6);
};
const swingContracts = (price, minCost = 100) => {
  const p = Math.max(1, Number(price) || 0);
  let qty = Math.max(1, Math.floor(minCost / p));
  while (qty * p + feeC(p, qty) < minCost) qty += 1;
  return qty;
};
const SERIES6 = ["KXATPMATCH", "KXWTAMATCH", "KXATPCHALLENGERMATCH", "KXWTACHALLENGERMATCH", "KXITFMATCH", "KXITFWMATCH"];
const SINCE = Date.parse("2026-10-11T00:00:00Z");
const UNTIL = Date.parse("2026-12-19T00:00:00Z");

const starts = JSON.parse(fs.readFileSync(".scratch/event_start_times.json", "utf8"));
const evA = JSON.parse(fs.readFileSync(".scratch/kalshi_inplay_events.json", "utf8"));
const evB = JSON.parse(fs.readFileSync(".scratch/itf_all_events.json", "utf8"));
const cdA = JSON.parse(fs.readFileSync(".scratch/kalshi_inplay_candles.json", "utf8")).candles;
const cdB = JSON.parse(fs.readFileSync(".scratch/itf_all_candles.json", "utf8")).candles;
const evMap = new Map();
for (const ev of [...evA, ...evB]) if (!evMap.has(ev.event_ticker)) evMap.set(ev.event_ticker, ev);
const candle = Object.assign({}, cdA, cdB);

const events = [];
for (const ev of evMap.values()) {
  const series = ev.series || String(ev.event_ticker).split("-")[0];
  if (!SERIES6.includes(series)) continue;
  if (!(ev.closeMs >= SINCE && ev.closeMs < UNTIL)) continue;
  if (!["yes", "no"].includes(ev.pick && ev.pick.result)) continue;
  const rows = candle[ev.pick.ticker];
  const st = starts[ev.event_ticker];
  if (!rows || !st) continue;
  const startSec = Math.floor(Date.parse(st) / 1000);
  if (!Number.isFinite(startSec)) continue;
  const closeSec = Math.floor(ev.closeMs / 1000);
  const byMin = new Map();
  for (const r of rows) {
    const t = r[0], bid = r[1], ask = r[2];
    if (t < startSec - 4 * 3600 || t > closeSec) continue;
    if (bid == null || ask == null || bid <= 0 || ask <= 0 || ask <= bid) continue;
    const m = Math.floor(t / 60);
    byMin.set(m, { t: m * 60, bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
  }
  const all = [...byMin.values()].sort((a, b) => a.t - b.t);
  if (all.length < 15) continue;
  let pre = null;
  for (const row of all) { if (row.t < startSec) pre = row; else break; }
  if (!pre || (startSec - pre.t) / 60 > 180) continue;
  const preFav = pre.mid >= 50;
  const preFavMid = preFav ? pre.mid : 100 - pre.mid;
  const pickWin = ev.pick.result === "yes";
  const favWin = preFav ? pickWin : !pickWin;
  const live = [];
  for (const row of all) {
    if (row.t < startSec) continue;
    live.push({
      t: row.t,
      minute: Math.floor((row.t - startSec) / 60),
      favMid: preFav ? row.mid : 100 - row.mid,
      favAsk: preFav ? row.ask : 100 - row.bid,
      favBid: preFav ? row.bid : 100 - row.ask,
      spread: row.spread,
    });
  }
  if (!live.length) continue;
  events.push({
    id: ev.event_ticker,
    ticker: ev.pick.ticker,
    series,
    start: startSec,
    close: closeSec,
    month: new Date(startSec * 1000).toISOString().slice(0, 7),
    preFavMid,
    preSpread: pre.spread,
    preAge: (startSec - pre.t) / 60,
    favWin,
    live,
  });
}

function trade(entry, win, slip = 0, extra = {}) {
  const price = entry + slip;
  if (!(price > 0 && price < 100)) return null;
  const qty = swingContracts(price, 100);
  const fee = feeC(price, qty);
  const cost = qty * price + fee;
  const net = (win ? qty * 100 : 0) - cost;
  return { entry: price, qty, fee, cost, net, win, ...extra };
}
function stat(trades) {
  const n = trades.length;
  if (!n) return null;
  let total = 0, wins = 0, cost = 0, entrySum = 0;
  for (const t of trades) {
    total += t.net;
    wins += t.win ? 1 : 0;
    cost += t.cost;
    entrySum += t.entry;
  }
  const mean = total / n;
  const sd = Math.sqrt(trades.reduce((s, t) => s + (t.net - mean) ** 2, 0) / Math.max(1, n - 1));
  return {
    n,
    win: (100 * wins) / n,
    entry: entrySum / n,
    cost: cost / 100,
    total: total / 100,
    roi: (100 * total) / cost,
    t: sd ? mean / (sd / Math.sqrt(n)) : 0,
  };
}
function fmt(label, s) {
  if (!s) return `${label.padEnd(40)} n=0`;
  return `${label.padEnd(40)} n=${String(s.n).padStart(4)} win=${s.win.toFixed(1).padStart(5)}% entry=${s.entry.toFixed(1).padStart(4)}c pnl=$${s.total.toFixed(2).padStart(7)} ROI=${s.roi.toFixed(2).padStart(6)}% t=${s.t.toFixed(2)}`;
}
function folds(trades, k = 4) {
  const sorted = trades.slice().sort((a, b) => a.start - b.start);
  const out = [];
  for (let i = 0; i < k; i++) out.push(stat(sorted.slice(Math.floor((i * sorted.length) / k), Math.floor(((i + 1) * sorted.length) / k))));
  return out;
}
function foldsLine(trades) {
  return folds(trades, 4).map((f) => (f ? `${f.n}/${f.roi.toFixed(1)}%` : "-")).join(" ");
}
function logGroups(trades, key) {
  const map = {};
  for (const t of trades) (map[t[key]] = map[t[key]] || []).push(t);
  console.log("   by " + key + ": " + Object.entries(map).sort().map(([k, v]) => `${k} n=${v.length} ${stat(v).roi.toFixed(1)}%`).join(" | "));
}

// One rule. preMax is exclusive. Delay waits for the next valid quote after
// the first qualifying minute. maxEntries > 1 allows re-entries when the live
// mid falls reentryStep cents below the last entry's live mid.
function run(cfg, slip = 0, delay = 0) {
  const {
    preMin = 90, preMax = 100, dropMin = 7, afterMin = 10, maxMin = 60,
    minLiveMid = 50, maxSpread = 5, minAsk = 5, maxAsk = 95, preSpreadMax = 10, preAgeMax = 180,
    maxEntries = 1, reentryStep = 5,
  } = cfg;
  const out = [];
  for (const ev of events) {
    if (ev.preFavMid < preMin || ev.preFavMid >= preMax) continue;
    if (ev.preSpread > preSpreadMax || ev.preAge > preAgeMax) continue;
    let entries = 0;
    let lastMid = null;
    for (let i = 0; i < ev.live.length; i++) {
      if (entries >= maxEntries) break;
      const row = ev.live[i];
      if (row.minute < afterMin) continue;
      if (row.minute > maxMin) break;
      if (row.spread > maxSpread) continue;
      if (row.favMid < minLiveMid) continue;
      const drop = ev.preFavMid - row.favMid;
      if (entries === 0) {
        if (drop < dropMin) continue;
      } else if (!(lastMid - row.favMid >= reentryStep)) continue;
      if (row.favAsk < minAsk || row.favAsk > maxAsk) continue;
      let ex = row;
      if (delay > 0) {
        ex = null;
        for (let j = i + 1; j < ev.live.length; j++) {
          const r2 = ev.live[j];
          if (r2.minute > maxMin + delay) break;
          if (r2.spread > maxSpread) continue;
          if (r2.favMid < minLiveMid) continue;
          if (r2.favAsk >= minAsk && r2.favAsk <= maxAsk) { ex = r2; break; }
        }
        if (!ex) break;
      }
      const x = trade(ex.favAsk, ev.favWin, slip, {
        start: ev.start, month: ev.month, series: ev.series, minute: ex.minute,
        preMid: ev.preFavMid, drop, id: ev.id, ask: ex.favAsk, entryNo: entries + 1,
      });
      if (x) {
        out.push(x);
        entries += 1;
        lastMid = ex.favMid;
        i = ev.live.indexOf(ex);
      }
    }
  }
  return out;
}

const HEAVY = { preMin: 96, preMax: 100, dropMin: 6, afterMin: 10, maxMin: 75, maxEntries: 2 };
const MODERATE = { preMin: 90, preMax: 92, dropMin: 8, afterMin: 10, maxMin: 75, maxEntries: 2 };
const HEAVY_ONE = { ...HEAVY, maxEntries: 1 };
const MODERATE_ONE = { ...MODERATE, maxEntries: 1 };
const OLD = { preMin: 96, preMax: 100, dropMin: 7, afterMin: 10, maxMin: 60, maxEntries: 1 };
const all = (cfgs, slip = 0, delay = 0) => cfgs.flatMap((c) => run(c, slip, delay)).sort((a, b) => a.start - b.start);

console.log(`Usable singles matches: ${events.length} (${SINCE.toString().slice(0, 10)} to 2026-12-18)`);
console.log("\n=== Old heavy rule for reference (pre>=96, drop>=7, 10-60m) ===");
console.log(fmt("ALL", stat(run(OLD))));

for (const [name, cfg] of [
  ["Heavy rule (pre>=96, drop>=6, 10-75m, up to 2 entries)", HEAVY],
  ["Moderate rule (pre 90-92, drop>=8, 10-75m, up to 2 entries)", MODERATE],
]) {
  console.log("\n=== " + name + " ===");
  const t = run(cfg);
  console.log(fmt("ALL", stat(t)));
  for (const slip of [1, 2, 3]) console.log(fmt(`+${slip}c worse fill`, stat(run(cfg, slip))));
  console.log(fmt("1-minute delayed entry", stat(run(cfg, 0, 1))));
  console.log(fmt("1-minute delay +2c slip", stat(run(cfg, 2, 1))));
  console.log("   4 date folds: " + foldsLine(t));
  logGroups(t, "month");
  logGroups(t, "series");
  console.log(
    "   losses: " + t.filter((x) => !x.win).slice(0, 12).map((x) => `${x.id} pre=${x.preMid} drop=${x.drop.toFixed(1)} min=${x.minute}`).join(" ; ") +
      (t.filter((x) => !x.win).length > 12 ? ` ... (${t.filter((x) => !x.win).length} total)` : "")
  );
}

console.log("\n=== Combined strategy (heavy + moderate) ===");
{
  const one = all([HEAVY_ONE, MODERATE_ONE]);
  console.log(fmt("1 entry per match (reference)", stat(one)));
  const t = all([HEAVY, MODERATE]);
  console.log(fmt("up to 2 entries per match (ACTIVE)", stat(t)));
  for (const slip of [1, 2, 3]) console.log(fmt(`+${slip}c worse fill`, stat(all([HEAVY, MODERATE], slip))));
  console.log(fmt("1-minute delayed entry", stat(all([HEAVY, MODERATE], 0, 1))));
  console.log(fmt("1-minute delay +2c slip", stat(all([HEAVY, MODERATE], 2, 1))));
  console.log("   4 date folds: " + foldsLine(t));
  logGroups(t, "month");
  logGroups(t, "series");
  const byEv = {};
  for (const x of t) byEv[x.id] = (byEv[x.id] || 0) + 1;
  const dist = {};
  for (const v of Object.values(byEv)) dist[v] = (dist[v] || 0) + 1;
  console.log(`   matches=${Object.keys(byEv).length} entries per match=${JSON.stringify(dist)}`);
  console.log(`   avg bets per day: ${(t.length / 69).toFixed(2)} (1 entry: ${(one.length / 69).toFixed(2)}, old heavy rule: ${(run(OLD).length / 69).toFixed(2)})`);
}

console.log("\n=== Sensitivity around the heavy thresholds (same data) ===");
for (const dropMin of [5, 6, 7, 8]) {
  for (const maxMin of [60, 75, 90]) {
    const cfg = { ...HEAVY, dropMin, maxMin };
    const t = run(cfg);
    const s = stat(t);
    if (!s) continue;
    console.log(fmt(`heavy pre>=96 d>=${dropMin} 10-${maxMin}m`, s) + ` | +2c ${stat(run(cfg, 2)).roi.toFixed(2)}% | ${foldsLine(t)}`);
  }
}
console.log("\n=== Sensitivity around the moderate thresholds (same data) ===");
for (const dropMin of [7, 8, 10, 12]) {
  for (const maxMin of [60, 75, 90]) {
    const cfg = { ...MODERATE, dropMin, maxMin };
    const t = run(cfg);
    const s = stat(t);
    if (!s) continue;
    console.log(fmt(`moderate pre 90-92 d>=${dropMin} 10-${maxMin}m`, s) + ` | +2c ${stat(run(cfg, 2)).roi.toFixed(2)}% | ${foldsLine(t)}`);
  }
}
