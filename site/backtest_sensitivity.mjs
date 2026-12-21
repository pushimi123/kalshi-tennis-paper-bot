// Sensitivity test for the live v2 dip swing projection.
//
// Two risks are tested on the same Kalshi 1-minute candle sample:
//   1. Slower bot cycles: the backtest samples entries and exits every 5
//      minutes. Production can run every 1 minute, or 5-7 minutes when the
//      external pinger is delayed. This file runs the exact live-compatible
//      v2 rule (drop 20c+, entry 3-30c, one trade per ticker, TP40 / hold60)
//      on a global cycle clock with 1, 2, 5, 6, 7 and mixed 5-7 minute gaps.
//   2. Worse fills: pay more than the ask on entry and get less than the bid
//      on exit (1 to 5 cents each leg). Fees are recalculated on each fill.
//
// Data (not committed): .scratch/kalshi_inplay_events.json and
// .scratch/kalshi_inplay_candles.json.
import fs from "node:fs";

const eventsPath = process.argv[2] || ".scratch/kalshi_inplay_events.json";
const candlesPath = process.argv[3] || ".scratch/kalshi_inplay_candles.json";
if (!fs.existsSync(eventsPath) || !fs.existsSync(candlesPath)) {
  console.error("Missing events or candles file.");
  process.exit(1);
}
const picked = JSON.parse(fs.readFileSync(eventsPath, "utf8"));
const { candles } = JSON.parse(fs.readFileSync(candlesPath, "utf8"));

const fee = (cents) => {
  const p = cents / 100;
  return Math.ceil(Math.round(0.07 * p * (1 - p) * 100 * 1e6) / 1e6);
};
const inPrice = (row, side) => (side === "yes" ? row.ask : 100 - row.bid);
const outPrice = (row, side) => (side === "yes" ? row.bid : 100 - row.ask);

const events = [];
for (const ev of picked) {
  const rows = candles[ev.pick.ticker];
  if (!rows || rows.length < 30) continue;
  const close = Math.floor(ev.closeMs / 1000);
  const start = close - 4 * 3600 - 600;
  const byMin = new Map();
  for (const [t, bid, ask] of rows) {
    if (t < start || t > close) continue;
    if (bid == null || ask == null || bid <= 0 || ask <= 0 || ask <= bid) continue;
    const m = Math.floor(t / 60);
    byMin.set(m, { t: m * 60, bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
  }
  if (byMin.size < 20) continue;
  const series = String(ev.series || "");
  events.push({
    ev,
    ticker: ev.pick.ticker,
    series,
    tour: /WTA/i.test(series) ? "WTA" : "ATP",
    level: /CHALLENGER/i.test(series) ? "Challenger" : "Main",
    close,
    byMin,
    times: [...byMin.keys()].sort((a, b) => a - b),
  });
}
events.sort((a, b) => a.close - b.close);

let firstMin = Infinity;
let lastMin = -Infinity;
for (const e of events) {
  if (!e.times.length) continue;
  firstMin = Math.min(firstMin, e.times[0]);
  lastMin = Math.max(lastMin, Math.floor(e.close / 60));
}

// ---------------------------------------------------------------- baseline
// Same live-compatible v2 entry list as site/backtest_swing_filters.mjs:
// drop 20c+, entry 3-30c, one trade per ticker, 5-minute aligned sampling.
function entries({ L = 10, X = 20, stride = 5, entryMin = 3, entryMax = 30, minBeforeClose = 60, uniqueTicker = true } = {}) {
  const list = [];
  const usedTickers = new Set();
  for (const e of events) {
    let idx = 0;
    let lastExit = -Infinity;
    for (const m of e.times) {
      idx++;
      if (stride > 1 && idx % stride !== 0) continue;
      const t = m * 60;
      if (t < lastExit) continue;
      const cur = e.byMin.get(m);
      if (!cur || cur.spread > 5) continue;
      const prev = e.byMin.get(m - L);
      if (!prev) continue;
      const ch = cur.mid - prev.mid;
      let side = null;
      if (ch <= -X) side = "yes";
      else if (ch >= X) side = "no";
      if (!side) continue;
      const entry = inPrice(cur, side);
      if (entry < entryMin || entry > entryMax) continue;
      const minsBeforeClose = (e.close - t) / 60;
      if (minsBeforeClose < minBeforeClose) continue;
      if (uniqueTicker && usedTickers.has(e.ticker)) continue;
      const win = (e.ev.pick.result === "yes") === (side === "yes");
      list.push({
        e,
        ticker: e.ticker,
        t,
        side,
        entry,
        buyFee: fee(entry),
        win,
        close: e.close,
        series: e.series,
        tour: e.tour,
        level: e.level,
        event: e.ev.event_ticker,
        month: new Date(e.close * 1000).toISOString().slice(0, 7),
        day: new Date(t * 1000).toISOString().slice(0, 10),
        minsBeforeClose,
        drop: -ch,
      });
      if (uniqueTicker) usedTickers.add(e.ticker);
      lastExit = t + 3600;
    }
  }
  return list;
}

const TP = 40;
const HOLD = 60;

// Baseline 5-minute aligned exits, now with optional fill adjustments.
function simulate5(x, { sEntry = 0, sExit = 0 } = {}) {
  const fillEntry = x.entry + sEntry;
  const buyFee = fee(fillEntry);
  const start = x.t;
  for (let s = start + 300; s <= x.close; s += 300) {
    const row = x.e.byMin.get(s / 60);
    if (!row || row.spread > 5) continue;
    const bid = outPrice(row, x.side);
    if (!(bid > 0)) continue;
    if (bid >= fillEntry + TP) {
      const fillExit = Math.max(0, bid - sExit);
      return { net: fillExit - fillEntry - buyFee - fee(fillExit), exit: fillExit, quotedExit: bid, reason: "tp", exitT: s };
    }
    if (s >= start + HOLD * 60) {
      const fillExit = Math.max(0, bid - sExit);
      return { net: fillExit - fillEntry - buyFee - fee(fillExit), exit: fillExit, quotedExit: bid, reason: "time", exitT: s };
    }
  }
  const payout = x.win ? 100 : 0;
  return { net: payout - fillEntry - buyFee, exit: payout, quotedExit: payout, reason: "settle", exitT: x.close };
}

const baseList = entries();
const baseRows = baseList.map((x) => ({ ...x, ...simulate5(x) }));
const sampleDays = (() => {
  const days = [...new Set(baseRows.map((r) => r.day))].sort();
  return Math.round((Date.parse(days[days.length - 1] + "T00:00:00Z") - Date.parse(days[0] + "T00:00:00Z")) / 86400000) + 1;
})();

function summarize(base) {
  const n = base.length;
  if (!n) return { n: 0, winPct: 0, avgNet: 0, total: 0, roi: 0, perDay: 0, perMonth: 0, per90: 0, per365: 0 };
  const net = base.reduce((s, r) => s + r.net, 0);
  const cost = base.reduce((s, r) => s + r.entry + r.buyFee, 0);
  const wins = base.filter((r) => r.net > 0).length;
  const total = net / 100;
  return {
    n,
    winPct: (100 * wins) / n,
    avgNet: net / n,
    total,
    roi: (100 * net) / cost,
    perDay: total / sampleDays,
    perMonth: (total / sampleDays) * 30,
    per90: (total / sampleDays) * 90,
    per365: (total / sampleDays) * 365,
  };
}

const base = summarize(baseRows);
const fmt = (v, d = 2) => Number(v).toFixed(d);
const pctDrop = (total) => (100 * (total - base.total)) / base.total;

console.log(
  `Live v2 sample: ${events.length} matches, ${sampleDays} days, baseline ${base.n} trades, ` +
    `$${fmt(base.total)} total, ${fmt(base.avgNet)}c avg, $${fmt(base.perMonth)}/30d, $${fmt(base.per90)}/90d, $${fmt(base.per365)}/365d`
);

// -------------------------------------------------------- cycle sensitivity
function fixedCycleSet(interval, phase = 0) {
  const set = new Set();
  let m = firstMin + (((phase - firstMin) % interval) + interval) % interval;
  for (; m <= lastMin; m += interval) set.add(m);
  return set;
}

function mixedCycleSet(seed) {
  let s = seed >>> 0;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const set = new Set();
  let m = firstMin + Math.floor(rand() * 5);
  while (m <= lastMin) {
    set.add(m);
    m += 5 + Math.floor(rand() * 3); // 5, 6 or 7 minute gap
  }
  return set;
}

function simulateCycle(x, cycleSet, { sEntry = 0, sExit = 0 } = {}) {
  const fillEntry = x.entry + sEntry;
  const buyFee = fee(fillEntry);
  const startMin = Math.floor(x.t / 60);
  const endMin = Math.floor(x.close / 60);
  for (let m = startMin + 1; m <= endMin; m++) {
    if (!cycleSet.has(m)) continue;
    const row = x.e.byMin.get(m);
    if (!row || row.spread > 5) continue;
    const bid = outPrice(row, x.side);
    if (!(bid > 0)) continue;
    const s = m * 60;
    if (bid >= fillEntry + TP) {
      const fillExit = Math.max(0, bid - sExit);
      return { net: fillExit - fillEntry - buyFee - fee(fillExit), exit: fillExit, quotedExit: bid, reason: "tp", exitT: s };
    }
    if (s >= x.t + HOLD * 60) {
      const fillExit = Math.max(0, bid - sExit);
      return { net: fillExit - fillEntry - buyFee - fee(fillExit), exit: fillExit, quotedExit: bid, reason: "time", exitT: s };
    }
  }
  const payout = x.win ? 100 : 0;
  return { net: payout - fillEntry - buyFee, exit: payout, quotedExit: payout, reason: "settle", exitT: x.close };
}

function runCadence(cycleSet, fill = {}) {
  const rows = [];
  for (const e of events) {
    for (const m of e.times) {
      if (!cycleSet.has(m)) continue;
      const cur = e.byMin.get(m);
      if (!cur || cur.spread > 5) continue;
      const prev = e.byMin.get(m - 10);
      if (!prev) continue;
      const ch = cur.mid - prev.mid;
      let side = null;
      if (ch <= -20) side = "yes";
      else if (ch >= 20) side = "no";
      if (!side) continue;
      const entry = inPrice(cur, side);
      if (entry < 3 || entry > 30) continue;
      const t = m * 60;
      if ((e.close - t) / 60 < 60) continue;
      const win = (e.ev.pick.result === "yes") === (side === "yes");
      const x = {
        e,
        ticker: e.ticker,
        t,
        side,
        entry,
        buyFee: fee(entry),
        win,
        close: e.close,
        day: new Date(t * 1000).toISOString().slice(0, 10),
      };
      rows.push({ ...x, ...simulateCycle(x, cycleSet, fill) });
      break; // one trade per ticker, as the live bot does
    }
  }
  return rows;
}

function avgRuns(runs) {
  const n = runs.reduce((s, r) => s + r.n, 0) / runs.length;
  const total = runs.reduce((s, r) => s + r.total, 0) / runs.length;
  return {
    n,
    total,
    winPct: runs.reduce((s, r) => s + r.winPct, 0) / runs.length,
    avgNet: n ? (total * 100) / n : 0,
    perMonth: (total / sampleDays) * 30,
    per90: (total / sampleDays) * 90,
    per365: (total / sampleDays) * 365,
    dropPct: pctDrop(total),
  };
}

const cadenceSpecs = [
  ["1 min (fastest candle)", [fixedCycleSet(1, 0)]],
  ["2 min", [fixedCycleSet(2, 0), fixedCycleSet(2, 1)]],
  ["5 min aligned (baseline)", null],
  ["5 min random phase", [0, 1, 2, 3, 4].map((p) => fixedCycleSet(5, p))],
  ["6 min", [0, 1, 2, 3, 4, 5].map((p) => fixedCycleSet(6, p))],
  ["7 min", [0, 1, 2, 3, 4, 5, 6].map((p) => fixedCycleSet(7, p))],
  ["5-7 min mixed", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((s) => mixedCycleSet(s))],
];

console.log("\n== Cycle speed (exits on the same cycle grid, fills at quote) ==");
console.log(
  "cadence".padEnd(26),
  "trades".padStart(7),
  "trades/day".padStart(10),
  "win%".padStart(6),
  "avg net".padStart(8),
  "total $".padStart(9),
  "$/30d".padStart(7),
  "$/90d".padStart(7),
  "$/365d".padStart(8),
  "vs base%".padStart(8)
);
for (const [name, sets] of cadenceSpecs) {
  if (!sets) {
    console.log(
      name.padEnd(26),
      String(base.n).padStart(7),
      fmt(base.n / sampleDays).padStart(10),
      fmt(base.winPct, 1).padStart(6),
      fmt(base.avgNet).padStart(8),
      fmt(base.total).padStart(9),
      fmt(base.perMonth).padStart(7),
      fmt(base.per90).padStart(7),
      fmt(base.per365).padStart(8),
      fmt(0, 1).padStart(8)
    );
    continue;
  }
  const runs = sets.map((set) => summarize(runCadence(set)));
  const r = avgRuns(runs);
  console.log(
    name.padEnd(26),
    fmt(r.n, 1).padStart(7),
    fmt(r.n / sampleDays).padStart(10),
    fmt(r.winPct, 1).padStart(6),
    fmt(r.avgNet).padStart(8),
    fmt(r.total).padStart(9),
    fmt(r.perMonth).padStart(7),
    fmt(r.per90).padStart(7),
    fmt(r.per365).padStart(8),
    fmt(r.dropPct, 1).padStart(8)
  );
}

// ------------------------------------------------------------ fill quality
// The baseline already assumes you pay the ask on entry and sell at the bid
// (the full spread). These rows add slippage on top of that quote.
console.log("\n== Worse fills (baseline 5-minute trades, 858) ==");
console.log(
  "scenario".padEnd(26),
  "trades".padStart(7),
  "win%".padStart(6),
  "avg net".padStart(8),
  "total $".padStart(9),
  "$/30d".padStart(7),
  "$/90d".padStart(7),
  "$/365d".padStart(8),
  "vs base%".padStart(8)
);
function printFill(name, rows) {
  const s = summarize(rows);
  console.log(
    name.padEnd(26),
    String(s.n).padStart(7),
    fmt(s.winPct, 1).padStart(6),
    fmt(s.avgNet).padStart(8),
    fmt(s.total).padStart(9),
    fmt(s.perMonth).padStart(7),
    fmt(s.per90).padStart(7),
    fmt(s.per365).padStart(8),
    fmt(pctDrop(s.total), 1).padStart(8)
  );
}
printFill("quote fill (baseline)", baseRows);
for (const slip of [1, 2, 3, 5]) {
  printFill(`entry +${slip}c`, baseList.map((x) => ({ ...x, ...simulate5(x, { sEntry: slip }) })));
}
for (const slip of [1, 2, 3, 5]) {
  printFill(`exit -${slip}c`, baseList.map((x) => ({ ...x, ...simulate5(x, { sExit: slip }) })));
}
for (const slip of [1, 2, 3, 5]) {
  printFill(`entry +${slip}c, exit -${slip}c`, baseList.map((x) => ({ ...x, ...simulate5(x, { sEntry: slip, sExit: slip }) })));
}

// ------------------------------------- combined: slower cycle + worse fills
console.log("\n== Combined: 5-7 minute mixed cycle + worse fills (12 schedules) ==");
console.log(
  "scenario".padEnd(26),
  "trades".padStart(7),
  "win%".padStart(6),
  "avg net".padStart(8),
  "total $".padStart(9),
  "$/30d".padStart(7),
  "$/90d".padStart(7),
  "$/365d".padStart(8),
  "vs base%".padStart(8)
);
const mixedSets = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((s) => mixedCycleSet(s));
function printMixed(name, fill) {
  const runs = mixedSets.map((set) => summarize(runCadence(set, fill)));
  const r = avgRuns(runs);
  console.log(
    name.padEnd(26),
    fmt(r.n, 1).padStart(7),
    fmt(r.winPct, 1).padStart(6),
    fmt(r.avgNet).padStart(8),
    fmt(r.total).padStart(9),
    fmt(r.perMonth).padStart(7),
    fmt(r.per90).padStart(7),
    fmt(r.per365).padStart(8),
    fmt(r.dropPct, 1).padStart(8)
  );
}
printMixed("quote fill", {});
for (const slip of [1, 2, 3, 5]) {
  printMixed(`entry +${slip}c, exit -${slip}c`, { sEntry: slip, sExit: slip });
}

// ------------------------------------------------ exit reason / TP check
console.log("\n== Exit mix at 5-7 minute mixed cycle (quote fill) ==");
{
  const all = [];
  for (const set of mixedSets) all.push(...runCadence(set));
  const by = {};
  for (const r of all) {
    if (!by[r.reason]) by[r.reason] = { n: 0, net: 0 };
    by[r.reason].n += 1;
    by[r.reason].net += r.net;
  }
  console.log(
    Object.entries(by)
      .map(([reason, v]) => `${reason}: ${v.n} (${fmt(v.net / v.n)}c avg)`)
      .join(" | ")
  );
}

// ------------------------------------- day-resampled profit ranges
// Same 69-day entry window and 90% range as the earlier projection. Mixed
// cycle daily P&L is the average across the 12 schedules.
const firstDay = [...new Set(baseRows.map((r) => r.day))].sort()[0];
const dayList = [];
for (let i = 0; i < sampleDays; i++) {
  dayList.push(new Date(Date.parse(firstDay + "T00:00:00Z") + i * 86400000).toISOString().slice(0, 10));
}
function dailyFromRows(rows) {
  const map = new Map(dayList.map((d) => [d, 0]));
  for (const r of rows) map.set(r.day, map.get(r.day) + r.net / 100);
  return dayList.map((d) => map.get(d));
}
function dailyAverage(runsRows) {
  const list = runsRows.map(dailyFromRows);
  return dayList.map((_, i) => list.reduce((s, d) => s + d[i], 0) / list.length);
}
function bootstrap(daily, days, trials = 5000) {
  let seed = 20261218;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const sums = [];
  for (let i = 0; i < trials; i++) {
    let sum = 0;
    for (let d = 0; d < days; d++) sum += daily[Math.floor(rand() * daily.length)];
    sums.push(sum);
  }
  sums.sort((a, b) => a - b);
  return {
    mean: sums.reduce((s, v) => s + v, 0) / sums.length,
    p05: sums[Math.floor(0.05 * sums.length)],
    p95: sums[Math.floor(0.95 * sums.length)],
  };
}
const mixedQuoteRows = [];
const mixed2Rows = [];
for (const set of mixedSets) {
  mixedQuoteRows.push(runCadence(set));
  mixed2Rows.push(runCadence(set, { sEntry: 2, sExit: 2 }));
}
const scenarios = [
  ["baseline 5m aligned, quote", dailyFromRows(baseRows)],
  ["5-7m mixed, quote", dailyAverage(mixedQuoteRows)],
  ["baseline 5m, entry+2c exit-2c", dailyFromRows(baseList.map((x) => ({ ...x, ...simulate5(x, { sEntry: 2, sExit: 2 }) })))],
  ["5-7m mixed, entry+2c exit-2c", dailyAverage(mixed2Rows)],
];
console.log("\n== Day-resample 90% range (5,000 runs) ==");
console.log("scenario".padEnd(32), "30d mean".padStart(10), "30d 5-95%".padStart(18), "90d mean".padStart(10), "90d 5-95%".padStart(18), "365d mean".padStart(11), "365d 5-95%".padStart(19));
for (const [name, daily] of scenarios) {
  const b30 = bootstrap(daily, 30);
  const b90 = bootstrap(daily, 90);
  const b365 = bootstrap(daily, 365);
  console.log(
    name.padEnd(32),
    ("$" + fmt(b30.mean)).padStart(10),
    (`$${fmt(b30.p05)} - $${fmt(b30.p95)}`).padStart(18),
    ("$" + fmt(b90.mean)).padStart(10),
    (`$${fmt(b90.p05)} - $${fmt(b90.p95)}`).padStart(18),
    ("$" + fmt(b365.mean)).padStart(11),
    (`$${fmt(b365.p05)} - $${fmt(b365.p95)}`).padStart(19)
  );
}
