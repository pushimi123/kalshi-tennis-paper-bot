// Entry-filter backtest for the live dip swing rule on Kalshi 1-minute candles.
// Default data (not committed): .scratch/kalshi_inplay_events.json and
// .scratch/kalshi_inplay_candles.json.
//
// Entry rule: in the 10 minutes before entry, YES mid moved at least X cents
// (default 25, the original baseline; the live rule now uses X=20 and entry
// <=30c). Buy the side that fell at its ask. Entry 3-50c, spread <=5c,
// sampled every 5 minutes (bot cycle). Default window is 60+ minutes before
// market close. One open trade per match at a time. The live-compatible
// projection also keeps one trade per market ticker, as the live bot does.
// Exits: take profit at entry + 40c with spread <=5c, else sell at the bid
// 60 minutes after entry. Settlement fallback if no clean quote is available.
// Fees are charged on both legs.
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
    byMin.set(t, { t, bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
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
const midTime = events.length
  ? (events[0].close + events[events.length - 1].close) / 2
  : 0;

// Build entry list for one entry-rule variant. lastExit spaces entries by the
// 60-minute hold, as the live bot does (one open trade per match at a time).
function entries({
  L = 10,
  X = 25,
  stride = 5,
  entryMin = 3,
  entryMax = 50,
  minBeforeClose = 60,
  maxBeforeClose = 999,
  uniqueTicker = false,
} = {}) {
  const list = [];
  const usedTickers = new Set();
  for (const e of events) {
    let idx = 0;
    let lastExit = -Infinity;
    for (const t of e.times) {
      idx++;
      if (stride > 1 && idx % stride !== 0) continue;
      if (t < lastExit) continue;
      const cur = e.byMin.get(t);
      if (!cur || cur.spread > 5) continue;
      const prev = e.byMin.get(t - L * 60);
      if (!prev) continue;
      const ch = cur.mid - prev.mid;
      let side = null;
      if (ch <= -X) side = "yes";
      else if (ch >= X) side = "no";
      if (!side) continue;
      const entry = inPrice(cur, side);
      if (entry < entryMin || entry > entryMax) continue;
      const minsBeforeClose = (e.close - t) / 60;
      if (minsBeforeClose < minBeforeClose || minsBeforeClose > maxBeforeClose) continue;
      if (uniqueTicker && usedTickers.has(e.ticker)) continue;
      const win = (e.ev.pick.result === "yes") === (side === "yes");
      list.push({
        e,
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
      lastExit = t + 60 * 60;
    }
  }
  return list;
}

// Exit simulation: take profit at entry + tp, else time exit at hold minutes.
// Exit checks every 5 minutes (bot cycle) with spread <=5c. If neither fires,
// settle at the match result.
function simulate(x, { hold = 60, tp = 40 } = {}) {
  const e = x.e;
  const start = x.t;
  const deadline = x.close;
  for (let s = start + 5 * 60; s <= deadline; s += 5 * 60) {
    const row = e.byMin.get(s);
    if (!row || row.spread > 5) continue;
    const bid = outPrice(row, x.side);
    if (!(bid > 0)) continue;
    if (tp !== null && bid >= x.entry + tp) {
      return { net: bid - x.entry - x.buyFee - fee(bid), exit: bid, reason: "tp", exitT: s };
    }
    if (s >= start + hold * 60) {
      return { net: bid - x.entry - x.buyFee - fee(bid), exit: bid, reason: "time", exitT: s };
    }
  }
  const payout = x.win ? 100 : 0;
  return { net: payout - x.entry - x.buyFee, exit: payout, reason: "settle", exitT: x.close };
}

function stats(list, policy = { tp: 40, hold: 60 }) {
  if (!list.length) return { n: 0 };
  const rows = list.map((x) => ({ ...x, ...simulate(x, policy) }));
  const n = rows.length;
  const net = rows.reduce((s, r) => s + r.net, 0);
  const cost = rows.reduce((s, r) => s + r.entry + r.buyFee, 0);
  const wins = rows.filter((r) => r.net > 0).length;
  const avg = net / n;
  const sd = Math.sqrt(rows.reduce((s, r) => s + (r.net - avg) ** 2, 0) / Math.max(1, n - 1));
  const sorted = rows.map((r) => r.net).sort((a, b) => a - b);
  const t = sd > 0 ? avg / (sd / Math.sqrt(n)) : 0;
  const total = +net.toFixed(2);
  return {
    n,
    winPct: +(100 * wins / n).toFixed(1),
    avgNet: +avg.toFixed(2),
    median: sorted[Math.floor(n / 2)],
    sd: +sd.toFixed(2),
    roi: +(100 * net / cost).toFixed(1),
    total,
    t: +t.toFixed(2),
  };
}

function row(name, list) {
  const tp = stats(list, { tp: 40, hold: 60 });
  const hold = stats(list, { tp: null, hold: 60 });
  const h1 = stats(list.filter((x) => x.close < midTime), { tp: 40, hold: 60 });
  const h2 = stats(list.filter((x) => x.close >= midTime), { tp: 40, hold: 60 });
  return {
    name,
    n: tp.n,
    winPct: tp.winPct,
    avgTP: tp.avgNet,
    totalTP: tp.total,
    roi: tp.roi,
    t: tp.t,
    h1: h1.avgNet ?? null,
    h2: h2.avgNet ?? null,
    avgHold: hold.avgNet ?? null,
    totalHold: hold.total ?? null,
  };
}

function printTable(title, rows) {
  console.log(`\n== ${title} ==`);
  console.log(
    "filter".padEnd(34),
    "n".padStart(5),
    "win%".padStart(6),
    "avgTP".padStart(7),
    "totalTP".padStart(9),
    "ROI%".padStart(6),
    "t".padStart(6),
    "h1".padStart(6),
    "h2".padStart(6),
    "avgHold".padStart(8)
  );
  for (const r of rows) {
    console.log(
      r.name.padEnd(34),
      String(r.n).padStart(5),
      (r.n ? r.winPct.toFixed(1) : "-").padStart(6),
      (r.n ? r.avgTP.toFixed(2) : "-").padStart(7),
      (r.n ? String(r.totalTP) : "-").padStart(9),
      (r.n ? r.roi.toFixed(1) : "-").padStart(6),
      (r.n ? r.t.toFixed(2) : "-").padStart(6),
      (r.n && r.h1 !== null ? r.h1.toFixed(2) : "-").padStart(6),
      (r.n && r.h2 !== null ? r.h2.toFixed(2) : "-").padStart(6),
      (r.n && r.avgHold !== null ? r.avgHold.toFixed(2) : "-").padStart(8)
    );
  }
}

const base = entries();
console.log("events", events.length, "base entries", base.length, "(TP40 / hold60 / 5-minute exits)");
printTable("Base and trade-characteristic slices", [
  row("ALL base", base),
  row("entry 3-10c", base.filter((x) => x.entry < 10)),
  row("entry 10-15c", base.filter((x) => x.entry >= 10 && x.entry < 15)),
  row("entry 15-20c", base.filter((x) => x.entry >= 15 && x.entry < 20)),
  row("entry 20-25c", base.filter((x) => x.entry >= 20 && x.entry < 25)),
  row("entry 25-30c", base.filter((x) => x.entry >= 25 && x.entry < 30)),
  row("entry 30-35c", base.filter((x) => x.entry >= 30 && x.entry < 35)),
  row("entry 35-40c", base.filter((x) => x.entry >= 35 && x.entry < 40)),
  row("entry 40-45c", base.filter((x) => x.entry >= 40 && x.entry < 45)),
  row("entry 45-50c", base.filter((x) => x.entry >= 45)),
  row("entry <= 15c", base.filter((x) => x.entry <= 15)),
  row("entry <= 20c", base.filter((x) => x.entry <= 20)),
  row("entry <= 25c", base.filter((x) => x.entry <= 25)),
  row("entry <= 30c", base.filter((x) => x.entry <= 30)),
  row("entry <= 35c", base.filter((x) => x.entry <= 35)),
  row("entry <= 40c", base.filter((x) => x.entry <= 40)),
  row("entry >= 20c", base.filter((x) => x.entry >= 20)),
  row("entry >= 25c", base.filter((x) => x.entry >= 25)),
  row("entry >= 30c", base.filter((x) => x.entry >= 30)),
  row("time 60-75m before close", base.filter((x) => x.minsBeforeClose < 75)),
  row("time 75-90m before close", base.filter((x) => x.minsBeforeClose >= 75 && x.minsBeforeClose < 90)),
  row("time 90-120m before close", base.filter((x) => x.minsBeforeClose >= 90 && x.minsBeforeClose < 120)),
  row("time 120-150m before close", base.filter((x) => x.minsBeforeClose >= 120 && x.minsBeforeClose < 150)),
  row("time 150-180m before close", base.filter((x) => x.minsBeforeClose >= 150 && x.minsBeforeClose < 180)),
  row("time 180m+ before close", base.filter((x) => x.minsBeforeClose >= 180)),
  row("time 60-90m before close", base.filter((x) => x.minsBeforeClose < 90)),
  row("time 90-180m before close", base.filter((x) => x.minsBeforeClose >= 90 && x.minsBeforeClose < 180)),
  row("time 60-180m before close", base.filter((x) => x.minsBeforeClose < 180)),
  row("time 120m+ before close", base.filter((x) => x.minsBeforeClose >= 120)),
  row("time 75m+ before close", base.filter((x) => x.minsBeforeClose >= 75)),
  row("time 90m+ before close", base.filter((x) => x.minsBeforeClose >= 90)),
  row("tour ATP", base.filter((x) => x.tour === "ATP")),
  row("tour WTA", base.filter((x) => x.tour === "WTA")),
  row("level Main", base.filter((x) => x.level === "Main")),
  row("level Challenger", base.filter((x) => x.level === "Challenger")),
  row("series ATP", base.filter((x) => x.series === "KXATPMATCH")),
  row("series WTA", base.filter((x) => x.series === "KXWTAMATCH")),
  row("series ATP Challenger", base.filter((x) => x.series === "KXATPCHALLENGERMATCH")),
  row("series WTA Challenger", base.filter((x) => x.series === "KXWTACHALLENGERMATCH")),
  row("side YES (fell)", base.filter((x) => x.side === "yes")),
  row("side NO (fell)", base.filter((x) => x.side === "no")),
  row("drop 25-30c", base.filter((x) => x.drop < 30)),
  row("drop 30-35c", base.filter((x) => x.drop >= 30 && x.drop < 35)),
  row("drop 35-40c", base.filter((x) => x.drop >= 35 && x.drop < 40)),
  row("drop 40-50c", base.filter((x) => x.drop >= 40 && x.drop < 50)),
  row("drop 50c+", base.filter((x) => x.drop >= 50)),
  row("drop 30c+", base.filter((x) => x.drop >= 30)),
  row("drop 35c+", base.filter((x) => x.drop >= 35)),
  row("drop 40c+", base.filter((x) => x.drop >= 40)),
]);

// Entry-rule variants that change the number of trades.
const variants = [
  ["drop >=15c", { X: 15 }],
  ["drop >=20c", { X: 20 }],
  ["drop >=22c", { X: 22 }],
  ["drop >=25c (default)", { X: 25 }],
  ["drop >=30c", { X: 30 }],
  ["drop >=35c", { X: 35 }],
  ["drop >=40c", { X: 40 }],
  ["entry max 40c", { entryMax: 40 }],
  ["entry max 50c (default)", { entryMax: 50 }],
  ["entry max 60c", { entryMax: 60 }],
  ["entry max 70c", { entryMax: 70 }],
  ["entry max 80c", { entryMax: 80 }],
  ["entry max 90c", { entryMax: 90 }],
  ["entry min 10c", { entryMin: 10 }],
  ["entry min 15c", { entryMin: 15 }],
  ["entry min 20c", { entryMin: 20 }],
  ["window 30m+ before close", { minBeforeClose: 30 }],
  ["window 45m+ before close", { minBeforeClose: 45 }],
  ["window 60m+ before close", { minBeforeClose: 60 }],
  ["window 75m+ before close", { minBeforeClose: 75 }],
  ["window 90m+ before close", { minBeforeClose: 90 }],
  ["window 60-180m before close", { minBeforeClose: 60, maxBeforeClose: 180 }],
  ["window 90-180m before close", { minBeforeClose: 90, maxBeforeClose: 180 }],
  ["window 90-210m before close", { minBeforeClose: 90, maxBeforeClose: 210 }],
  ["window 60-240m before close", { minBeforeClose: 60, maxBeforeClose: 240 }],
  ["window 60-300m before close", { minBeforeClose: 60, maxBeforeClose: 300 }],
  ["tour ATP only", { tour: "ATP" }],
  ["tour WTA only", { tour: "WTA" }],
  ["level Main only", { level: "Main" }],
  ["level Challenger only", { level: "Challenger" }],
  ["drop>=20c entry<=25c", { X: 20, entryMax: 25 }],
  ["drop>=20c entry<=30c", { X: 20, entryMax: 30 }],
  ["drop>=20c entry<=35c", { X: 20, entryMax: 35 }],
  ["drop>=22c entry<=30c", { X: 22, entryMax: 30 }],
  ["drop>=25c entry<=30c", { X: 25, entryMax: 30 }],
  ["drop>=30c entry<=30c", { X: 30, entryMax: 30 }],
  ["drop>=20c entry<=50c win 90-180m", { X: 20, minBeforeClose: 90, maxBeforeClose: 180 }],
  ["drop>=20c entry<=30c win 90-180m", { X: 20, entryMax: 30, minBeforeClose: 90, maxBeforeClose: 180 }],
  ["drop>=20c entry<=30c win 75m+", { X: 20, entryMax: 30, minBeforeClose: 75 }],
  ["drop>=20c entry<=30c ATP", { X: 20, entryMax: 30, tour: "ATP" }],
  ["drop>=20c entry<=30c WTA", { X: 20, entryMax: 30, tour: "WTA" }],
  ["drop>=25c entry<=30c win 90-180m", { X: 25, entryMax: 30, minBeforeClose: 90, maxBeforeClose: 180 }],
  ["drop>=30c entry<=30c win 90-180m", { X: 30, entryMax: 30, minBeforeClose: 90, maxBeforeClose: 180 }],
];
const variantRows = [];
for (const [name, opts] of variants) {
  const list = entries(opts).filter((x) => {
    if (opts.tour && x.tour !== opts.tour) return false;
    if (opts.level && x.level !== opts.level) return false;
    return true;
  });
  variantRows.push(row(name, list));
}
printTable("Entry-rule variants (trade count changes)", variantRows);

// Per-month stability for the slices that look most useful.
console.log("\n== Per-month average net (cents), TP40 ==");
const sliceDefs = [
  ["ALL base", () => true],
  ["entry <=25c", (x) => x.entry <= 25],
  ["entry <=30c", (x) => x.entry <= 30],
  ["entry >=30c", (x) => x.entry >= 30],
  ["time 90-180m", (x) => x.minsBeforeClose >= 90 && x.minsBeforeClose < 180],
  ["time 60-90m", (x) => x.minsBeforeClose < 90],
  ["ATP", (x) => x.tour === "ATP"],
  ["WTA", (x) => x.tour === "WTA"],
  ["drop 30c+", (x) => x.drop >= 30],
  ["drop 25-30c", (x) => x.drop < 30],
];
console.log("slice".padEnd(20), ["2026-10", "2026-11", "2026-12"].map((m) => m.padStart(14)).join(" "));
for (const [name, test] of sliceDefs) {
  const list = base.filter(test);
  const cells = ["2026-10", "2026-11", "2026-12"].map((m) => {
    const s = stats(list.filter((x) => x.month === m), { tp: 40, hold: 60 });
    return `${s.n}:${s.avgNet}`.padStart(14);
  });
  console.log(name.padEnd(20), cells.join(" "));
}
console.log("\n== Per-month average net (cents), TP40, combined variants ==");
for (const [name, opts] of [
  ["drop>=20c entry<=30c", { X: 20, entryMax: 30 }],
  ["drop>=20c entry<=25c", { X: 20, entryMax: 25 }],
  ["drop>=20c entry<=35c", { X: 20, entryMax: 35 }],
  ["drop>=25c entry<=30c", { X: 25, entryMax: 30 }],
  ["drop>=30c entry<=30c", { X: 30, entryMax: 30 }],
  ["drop>=20c entry<=30c win 90-180m", { X: 20, entryMax: 30, minBeforeClose: 90, maxBeforeClose: 180 }],
  ["drop>=25c entry<=30c win 90-180m", { X: 25, entryMax: 30, minBeforeClose: 90, maxBeforeClose: 180 }],
  ["drop>=30c entry<=30c win 90-180m", { X: 30, entryMax: 30, minBeforeClose: 90, maxBeforeClose: 180 }],
]) {
  const list = entries(opts);
  const cells = ["2026-10", "2026-11", "2026-12"].map((m) => {
    const s = stats(list.filter((x) => x.month === m), { tp: 40, hold: 60 });
    return `${s.n}:${s.avgNet}`.padStart(14);
  });
  console.log(name.padEnd(32), cells.join(" "));
}
console.log("\n== Tour split for combined variants, TP40 ==");
for (const [name, opts] of [
  ["drop>=20c entry<=30c", { X: 20, entryMax: 30 }],
  ["drop>=25c entry<=30c", { X: 25, entryMax: 30 }],
]) {
  const list = entries(opts);
  for (const tour of ["ATP", "WTA"]) {
    const s = stats(list.filter((x) => x.tour === tour), { tp: 40, hold: 60 });
    const sHold = stats(list.filter((x) => x.tour === tour), { hold: 60, tp: null });
    console.log(name.padEnd(26), tour.padEnd(4), "n", s.n, "win%", s.winPct, "avgTP", s.avgNet, "avgHold", sHold.avgNet ?? null);
  }
}

// Forward projection for the exact live v2 rule. Unlike the filter table, this
// keeps one trade per market ticker (the live bot ignores a ticker that already
// has a bet) and measures daily P&L by entry day. It assumes the next window
// has the same trade rate and edge as this 68-day sample.
console.log("\n== Live v2 projection (drop>=20c, entry<=30c, one trade per ticker) ==");
const liveList = entries({ X: 20, entryMax: 30, uniqueTicker: true });
const liveRows = liveList.map((x) => ({ ...x, ...simulate(x, { tp: 40, hold: 60 }) }));
const liveN = liveRows.length;
const liveNetC = liveRows.reduce((s, r) => s + r.net, 0);
const liveAvgC = liveNetC / liveN;
const liveSdC = Math.sqrt(liveRows.reduce((s, r) => s + (r.net - liveAvgC) ** 2, 0) / Math.max(1, liveN - 1));
const liveCost = liveRows.reduce((s, r) => s + r.entry + r.buyFee, 0) / 100;
const liveWins = liveRows.filter((r) => r.net > 0).length;
const liveDays = [...new Set(liveRows.map((r) => r.day))].sort();
const firstDayMs = Date.parse(liveDays[0] + "T00:00:00Z");
const lastDayMs = Date.parse(liveDays[liveDays.length - 1] + "T00:00:00Z");
const calendarDays = Math.round((lastDayMs - firstDayMs) / 86400000) + 1;
const liveTradesPerDay = liveN / calendarDays;
console.log(
  "trades", liveN,
  "entry days", calendarDays,
  "trades/day", liveTradesPerDay.toFixed(2),
  "win%", (100 * liveWins / liveN).toFixed(1),
  "avg net", liveAvgC.toFixed(2) + "c",
  "95% mean range", (liveAvgC - 1.96 * liveSdC / Math.sqrt(liveN)).toFixed(2) + "c to " + (liveAvgC + 1.96 * liveSdC / Math.sqrt(liveN)).toFixed(2) + "c",
  "sd", liveSdC.toFixed(2) + "c"
);
console.log(
  "sum", "$" + (liveNetC / 100).toFixed(2),
  "ROI", (100 * (liveNetC / 100) / liveCost).toFixed(1) + "%",
  "avg entry", (liveRows.reduce((s, r) => s + r.entry, 0) / liveN).toFixed(2) + "c",
  "avg fee", (liveRows.reduce((s, r) => s + r.buyFee, 0) / liveN).toFixed(2) + "c"
);
const reasonRows = {};
for (const r of liveRows) {
  if (!reasonRows[r.reason]) reasonRows[r.reason] = { n: 0, net: 0 };
  reasonRows[r.reason].n += 1;
  reasonRows[r.reason].net += r.net;
}
console.log(
  "exits",
  Object.entries(reasonRows)
    .map(([reason, v]) => `${reason} ${v.n} (${(v.net / 100 / v.n * 100).toFixed(1)}c avg)`)
    .join(" | ")
);

const dailyMap = new Map();
for (let i = 0; i < calendarDays; i++) {
  dailyMap.set(new Date(firstDayMs + i * 86400000).toISOString().slice(0, 10), 0);
}
for (const r of liveRows) dailyMap.set(r.day, dailyMap.get(r.day) + r.net / 100);
const daily = [...dailyMap.values()];
const dailyMean = daily.reduce((s, v) => s + v, 0) / daily.length;
const dailySd = Math.sqrt(daily.reduce((s, v) => s + (v - dailyMean) ** 2, 0) / Math.max(1, daily.length - 1));
console.log(
  "daily P&L",
  "days", daily.length,
  "mean", "$" + dailyMean.toFixed(2),
  "sd", "$" + dailySd.toFixed(2),
  "min", "$" + Math.min(...daily).toFixed(2),
  "max", "$" + Math.max(...daily).toFixed(2),
  "losing days", daily.filter((v) => v < 0).length
);
const monthMap = new Map();
for (const r of liveRows) {
  if (!monthMap.has(r.month)) monthMap.set(r.month, { n: 0, net: 0, days: new Set() });
  const m = monthMap.get(r.month);
  m.n += 1;
  m.net += r.net / 100;
  m.days.add(r.day);
}
console.log(
  "monthly by close month",
  [...monthMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([month, v]) => `${month}: $${v.net.toFixed(2)} (${v.n} trades, ${(v.days.size)} days)`)
    .join(" | ")
);

const points = [];
for (const r of liveRows) {
  const cost = (r.entry + r.buyFee) / 100;
  points.push([r.t, 1, cost]);
  points.push([r.exitT, 0, cost]);
}
points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
let openNow = 0;
let openCost = 0;
let peakOpen = 0;
let peakCost = 0;
for (const [, kind, cost] of points) {
  if (kind === 1) {
    openNow += 1;
    openCost += cost;
    peakOpen = Math.max(peakOpen, openNow);
    peakCost = Math.max(peakCost, openCost);
  } else {
    openNow -= 1;
    openCost -= cost;
  }
}
console.log("peak open", peakOpen, "max open limit 25", "peak cash at risk", "$" + peakCost.toFixed(2));

const byExit = [...liveRows].sort((a, b) => a.exitT - b.exitT);
let path = 0;
let pathPeak = 0;
let maxDD = 0;
for (const r of byExit) {
  path += r.net / 100;
  pathPeak = Math.max(pathPeak, path);
  maxDD = Math.min(maxDD, path - pathPeak);
}
console.log(
  "sample path",
  "profit $" + path.toFixed(2),
  "max drawdown $" + maxDD.toFixed(2),
  "worst trade", "$" + (Math.min(...liveRows.map((r) => r.net)) / 100).toFixed(2),
  "best trade", "$" + (Math.max(...liveRows.map((r) => r.net)) / 100).toFixed(2)
);

let seed = 20261218;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
const quantile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
function bootstrapProfit(days, trials = 20000) {
  const sums = [];
  for (let i = 0; i < trials; i++) {
    let sum = 0;
    for (let d = 0; d < days; d++) sum += daily[Math.floor(rand() * daily.length)];
    sums.push(sum);
  }
  sums.sort((a, b) => a - b);
  return {
    mean: sums.reduce((s, v) => s + v, 0) / sums.length,
    p05: quantile(sums, 0.05),
    median: quantile(sums, 0.5),
    p95: quantile(sums, 0.95),
    lossPct: 100 * sums.filter((v) => v < 0).length / sums.length,
  };
}
console.log("Day-resample profit range (20,000 runs, entry-day P&L):");
for (const days of [7, 30, 90, 365]) {
  const b = bootstrapProfit(days);
  console.log(
    String(days).padStart(3) + " days:",
    "mean $" + b.mean.toFixed(2),
    "5%-95% $" + b.p05.toFixed(2) + " to $" + b.p95.toFixed(2),
    "median $" + b.median.toFixed(2),
    "loss chance", b.lossPct.toFixed(1) + "%"
  );
}
console.log("Each +1c of real average edge adds about $" + (liveTradesPerDay * 30.4375 * 0.01).toFixed(2) + " per month.");
