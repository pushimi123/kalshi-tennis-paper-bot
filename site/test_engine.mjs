// Local test of the Worker + D1 engine against the real Kalshi API.
// node:sqlite stands in for D1 so the SQL is the same SQL.
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import worker from "./worker.js";
import { feeCents, quote, skillFromFutures } from "./pricing.js";
import { calibratedProb, evaluate, fitSkillWeight, itfDataReady } from "./model.js";
import { annotateLive, kalshiLiveRow, liveScoreText, liveStatsFor, liveWindow } from "./livefeed.js";
import { inAddonBand, inPrematchPaperBand, liveSnapshotRows, paperAddonResult, paperAddonTrigger, prematchFavorite, prematchPaperEntry, set1EventInfo, set1PaperEntries, setProbFromMatch } from "./paper_addons.js";
import { exitDecision } from "./trading.js";
import { normalizeTournament, surfaceFor, tournamentFromRules } from "./context.js";
import { skillAdjustment } from "./signals.js";
import { applySeason, parseCsv, seasonJobs } from "./archive.js";
import { newsFlags } from "./external.js";
import { settlementOf, settlementPayout } from "./live.js";

const DB_FILE = "/tmp/site-engine-test.db";
try {
  rmSync(DB_FILE);
} catch {}

class Stmt {
  constructor(db, sql, args = []) {
    this.db = db;
    this.sql = sql;
    this.args = args;
  }
  bind(...args) {
    return new Stmt(this.db, this.sql, args);
  }
  async all() {
    const rows = this.db.prepare(this.sql).all(...this.args);
    return { results: rows.map((row) => ({ ...row })), success: true, meta: {} };
  }
  async first() {
    const row = this.db.prepare(this.sql).get(...this.args);
    return row ? { ...row } : null;
  }
  async run() {
    const info = this.db.prepare(this.sql).run(...this.args);
    return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  }
}

class D1 {
  constructor() {
    this.db = new DatabaseSync(DB_FILE);
  }
  prepare(sql) {
    return new Stmt(this.db, sql);
  }
  async exec(text) {
    this.db.exec(text);
    return { count: 0, duration: 0 };
  }
  async batch(statements) {
    const out = [];
    for (const statement of statements) out.push(await statement.run());
    return out;
  }
}

const env = { DB: new D1(), FEED_CACHE_MS: 0, ASSETS: { fetch: async () => new Response("asset", { status: 200 }) } };
const base = "https://kalshi-tennis-board.test";
const get = async (path, init) => worker.fetch(new Request(base + path, init), env);

const problems = [];
const check = (label, ok, detail = "") => {
  if (!ok) problems.push(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
};

// ---------------------------------------------------------------- unit checks
const synthetic = {
  status: "active",
  tournament: "ATP Tour Test",
  series: "KXATPMATCH",
  event_title: "Player One vs Player Two",
  close_time: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
  volume: 50,
  ask: 80,
  no_ask: 22,
  mid: 79,
  bid: 78,
  market_prob: 0.78,
};
const bet = evaluate(synthetic, 0.82, 20);
check(
  "evaluate makes a flat 1-contract YES bet on a 70-90c favorite",
  Boolean(bet) && bet.side === "yes" && bet.contracts === 1 && Math.abs(bet.cost - 0.8) < 1e-9 && bet.strategy === "favorite-band",
  JSON.stringify(bet)
);
check("evaluate uses no Kelly sizing", Boolean(bet) && bet.kelly === 0);
const convictBet = evaluate(synthetic, 0.86, 20);
check(
  "evaluate stakes 2 contracts on an 85%+ confidence bet with non-negative edge",
  Boolean(convictBet) && convictBet.contracts === 2 && Math.abs(convictBet.cost - 1.6) < 1e-9 && Math.abs(convictBet.fee - 0.03) < 1e-9 && Math.abs(convictBet.edge - 0.045) < 1e-9,
  JSON.stringify(convictBet)
);
const edgeOne = evaluate({ ...synthetic, ask: 86, no_ask: 15, mid: 85, market_prob: 0.84 }, 0.85, 20);
check(
  "evaluate keeps 1 contract when the edge after fee is negative",
  Boolean(edgeOne) && edgeOne.contracts === 1 && edgeOne.edge < 0,
  JSON.stringify(edgeOne)
);
const lowCash = evaluate(synthetic, 0.86, 1.0);
check(
  "evaluate falls back to 1 contract when cash cannot cover 2",
  Boolean(lowCash) && lowCash.contracts === 1,
  JSON.stringify(lowCash)
);
check("evaluate rejects a conviction bet when cash cannot cover 1 contract", evaluate(synthetic, 0.86, 0.7) === null);
check("evaluate rejects prices below 70c", evaluate({ ...synthetic, ask: 69, mid: 68, no_ask: 33 }, 0.75, 20) === null);
check("evaluate rejects prices above 90c", evaluate({ ...synthetic, ask: 91, mid: 90, no_ask: 11 }, 0.95, 20) === null);
check("evaluate rejects a low-conviction bet", evaluate({ ...synthetic, ask: 80, no_ask: 22 }, 0.55, 20) === null);
check("evaluate allows a small negative edge up to 2c after fee", Boolean(evaluate({ ...synthetic, ask: 80, no_ask: 22 }, 0.81, 20)));
check("evaluate rejects an edge below -2c after fee", evaluate({ ...synthetic, ask: 80, no_ask: 22 }, 0.79, 20) === null);
check("evaluate allows an ITF single when the archive gate has priced it", Boolean(evaluate({ ...synthetic, series: "KXITFMATCH", event_title: "A vs B" }, 0.82, 20)));
check("itfDataReady needs enough ITF archive matches", itfDataReady({ itf_matches: 8 }) && !itfDataReady({ itf_matches: 7 }));
check("evaluate rejects a doubles match", evaluate({ ...synthetic, series: "KXITFDOUBLES", event_title: "A / B vs C / D" }, 0.82, 20) === null);
check(
  "evaluate rejects a model that opposes the market side",
  evaluate({ ...synthetic, market_prob: 0.84 }, 0.80, 20) === null
);
const noBet = evaluate(
  { ...synthetic, series: "KXWTAMATCH", event_title: "Home vs Away", ask: 20, no_ask: 80, mid: 21, market_prob: 0.2 },
  0.18,
  20
);
check(
  "evaluate can buy the NO favorite in the 70-90c band",
  Boolean(noBet) && noBet.side === "no" && noBet.contracts === 1 && noBet.cost === 0.8,
  JSON.stringify(noBet)
);
check(
  "the edge check uses the rounded-up 1-contract fee",
  Boolean(bet) &&
    Math.abs(bet.fee - 0.02) < 1e-9 &&
    Math.abs(bet.edge) < 1e-9 &&
    evaluate({ ...synthetic, ask: 80, mid: 79, bid: 78, no_ask: 22 }, 0.795, 20) === null,
  JSON.stringify({ fee: bet && bet.fee, edge: bet && bet.edge })
);
const nearMarket = calibratedProb(0.5, 0.25, 0);
check("a zero skill weight keeps the model at the market price", Math.abs(nearMarket - 0.25) < 1e-6, String(nearMarket));
const shifted = calibratedProb(3, 0.25, 1);
check("the model stays within 2c of the market price", Math.abs(shifted - 0.25) <= 0.02 + 1e-6, String(shifted));
const syntheticFit = [];
for (let i = 0; i < 80; i += 1) {
  const x = i % 2 ? 0.8 : -0.8;
  const price = 50;
  const p = 1 / (1 + Math.exp(-(0 + 0.6 * x)));
  syntheticFit.push({ side_skill_diff: x, market_price: price, outcome: i % 10 < Math.round(p * 10) ? 1 : 0 });
}
const fitted = fitSkillWeight(syntheticFit);
check("fitSkillWeight shrinks the skill weight toward zero", fitted.n === 80 && fitted.weight > 0 && fitted.weight < fitted.raw, JSON.stringify(fitted));
const scalarFit = [];
for (let i = 0; i < 80; i += 1) {
  scalarFit.push({ side_skill_diff: i % 2 ? 0.8 : -0.8, market_price: 50, outcome: 0.5 });
}
const scalarFitted = fitSkillWeight(scalarFit);
check(
  "fitSkillWeight counts a partial outcome as a fraction, not a win",
  scalarFitted.n === 80 && Math.abs(scalarFitted.weight) < 1e-6,
  JSON.stringify(scalarFitted)
);
const fullYes = settlementOf({ result: "yes" });
const fullNo = settlementOf({ result: "no" });
check(
  "a yes or no result pays a full contract or nothing",
  fullYes && fullYes.yesValue === 1 && fullNo && fullNo.yesValue === 0,
  JSON.stringify({ fullYes, fullNo })
);
const scalarPartial = settlementOf({ result: "scalar", settlement_value_dollars: "0.86" });
check(
  "a scalar result pays the reported Yes value per contract",
  Boolean(scalarPartial) && scalarPartial.yesValue === 0.86,
  JSON.stringify(scalarPartial)
);
check(
  "a scalar bet pays Yes the value and No the rest",
  settlementPayout({ side: "yes", contracts: 10 }, scalarPartial) === 8.6 &&
    settlementPayout({ side: "no", contracts: 10 }, scalarPartial) === 1.4,
  `${settlementPayout({ side: "yes", contracts: 10 }, scalarPartial)} / ${settlementPayout({ side: "no", contracts: 10 }, scalarPartial)}`
);
check(
  "a scalar result with no valid value is not settled yet",
  settlementOf({ result: "scalar" }) === null &&
    settlementOf({ result: "scalar", settlement_value_dollars: "1.5" }) === null &&
    settlementOf({ result: "" }) === null
);
const soon = evaluate({ ...synthetic, close_time: new Date(Date.now() + 3600 * 1000).toISOString() }, 0.82, 20);
check("evaluate allows a pre-match bet under 4h before the match", Boolean(soon) && soon.live === false, JSON.stringify(soon));
const past = evaluate({ ...synthetic, close_time: new Date(Date.now() - 2 * 3600 * 1000).toISOString() }, 0.82, 20);
check("evaluate rejects a market past its expected end when it is not live", past === null);
const liveNear = new Date(Date.now() + 30 * 60 * 1000).toISOString();
const liveHigh = { ...synthetic, close_time: liveNear, mid: 91.5, ask: 92, bid: 91, no_ask: 8 };
const liveBet = evaluate(liveHigh, 0.93, 20, { live: true });
check(
  "live favorite test buys YES at 70c+ mid and doubles at 93% confidence",
  Boolean(liveBet) && liveBet.side === "yes" && liveBet.live === true && liveBet.contracts === 2 && liveBet.strategy === "live_high_favorite",
  JSON.stringify(liveBet)
);
check("live favorite test rejects a mid below 70c", evaluate({ ...liveHigh, mid: 69, ask: 70, bid: 68 }, 0.72, 20, { live: true }) === null);
check("live favorite test rejects an ask above 95c", evaluate({ ...liveHigh, ask: 96, bid: 95, mid: 95.5 }, 0.97, 20, { live: true }) === null);
check("live favorite test rejects an edge below -3c after fee", evaluate(liveHigh, 0.89, 20, { live: true }) === null);
check("live favorite test allows a small negative edge up to 3c after fee", Boolean(evaluate(liveHigh, 0.91, 20, { live: true })));
check("live favorite test rejects a wide spread", evaluate({ ...liveHigh, bid: 79, ask: 92, mid: 85.5 }, 0.93, 20, { live: true }) === null);
check("live high-favorite test allows ITF singles", Boolean(evaluate({ ...liveHigh, series: "KXITFMATCH" }, 0.93, 20, { live: true })));
const liveRoundedBet = evaluate(liveHigh, 0.91, 20, { live: true });
check(
  "the live edge check uses the rounded-up 1-contract fee",
  Boolean(liveRoundedBet) &&
    liveRoundedBet.contracts === 1 &&
    Math.abs(liveRoundedBet.fee - 0.01) < 1e-9 &&
    Math.abs(liveRoundedBet.edge + 0.02) < 1e-9 &&
    evaluate(liveHigh, 0.8995, 20, { live: true }) === null,
  JSON.stringify({ fee: liveRoundedBet && liveRoundedBet.fee, edge: liveRoundedBet && liveRoundedBet.edge })
);
const nowSec = Math.floor(Date.now() / 1000);
const windowLive = liveWindow(new Date(Date.now() + 60 * 60 * 1000).toISOString(), nowSec);
check("the clock window marks a match near its expected end live", windowLive.live === true && windowLive.source === "window", JSON.stringify(windowLive));
const startedLive = liveWindow(
  new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  nowSec,
  false,
  new Date(Date.now() - 20 * 60 * 1000).toISOString()
);
check("a known start time that passed marks the match live as started", startedLive.live === true && startedLive.source === "started", JSON.stringify(startedLive));
const justStartedLive = liveWindow(
  new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  nowSec,
  false,
  new Date(Date.now() - 2 * 60 * 1000).toISOString()
);
check("a match only 2 min past its start time waits for confirmation", justStartedLive.live === true && justStartedLive.source === "window", JSON.stringify(justStartedLive));
check("a match days away is not live", liveWindow(new Date(Date.now() + 48 * 3600 * 1000).toISOString(), nowSec).live === false);
check("a match long past its expected end is not live", liveWindow(new Date(Date.now() - 2 * 3600 * 1000).toISOString(), nowSec).live === false);
const liveRowsTest = [
  { event_ticker: "LIVE-TEST", player: "John Smith", close_time: new Date(Date.now() + 30 * 60 * 1000).toISOString(), series: "KXTEST" },
  { event_ticker: "LIVE-TEST", player: "Alex Jones", close_time: new Date(Date.now() + 30 * 60 * 1000).toISOString(), series: "KXTEST" },
];
const liveCountsTest = annotateLive(
  liveRowsTest,
  [{ p1: "J. Smith", p2: "Alex Jones", status: "live", score: { games: [[6, 3], [4, 2]], points: ["40", "30"], server: 1 } }],
  nowSec
);
check(
  "the score feed marks the match live and reads the score",
  liveCountsTest.live_events === 1 && liveRowsTest[0].live === true && liveRowsTest[0].live_source === "score" && liveRowsTest[0].live_score.startsWith("6-4 3-2"),
  JSON.stringify({ counts: liveCountsTest, row: liveRowsTest[0] })
);
const notStarted = liveWindow(
  new Date(Date.now() + 120 * 60 * 1000).toISOString(),
  nowSec,
  false,
  new Date(Date.now() + 90 * 60 * 1000).toISOString()
);
check("a match before its start time is not live", notStarted.live === false, JSON.stringify(notStarted));
const kalshiEntry = {
  milestone_id: "ms1",
  type: "tennis_tournament_singles",
  details: {
    status: "live",
    match_status: "2nd_set",
    competitor1_id: "c1",
    competitor2_id: "c2",
    competitor1_round_scores: [{ outcome: "loser", score: 3 }, { outcome: "ongoing", score: 6, tiebreak_score: 4 }],
    competitor2_round_scores: [{ outcome: "winner", score: 6 }, { outcome: "ongoing", score: 6, tiebreak_score: 2 }],
    server: "c1",
    advantage: "",
  },
};
const kalshiRow = kalshiLiveRow(
  kalshiEntry,
  new Map([["c1", "John Smith"], ["c2", "Alex Jones"]]),
  { id: "ms1", title: "John Smith vs Alex Jones", details: { round: "Round Of 32", tournament_name: "ATP Challenger Test", best_of: "3", status: "live" } }
);
check(
  "Kalshi live data builds a compact row",
  Boolean(kalshiRow) && kalshiRow.p1 === "John Smith" && kalshiRow.p2 === "Alex Jones" && kalshiRow.match_status === "2nd_set",
  JSON.stringify(kalshiRow)
);
check(
  "Kalshi live score reads sets, tiebreak and server",
  liveScoreText(kalshiRow, "John Smith") === "3-6 6-6 (tb 4-2) · serve",
  liveScoreText(kalshiRow, "John Smith")
);
const kalshiRowsTest = [
  { event_ticker: "K-TEST", player: "John Smith", close_time: new Date(Date.now() + 30 * 60 * 1000).toISOString(), series: "KXTEST" },
  { event_ticker: "K-TEST", player: "Alex Jones", close_time: new Date(Date.now() + 30 * 60 * 1000).toISOString(), series: "KXTEST" },
];
const kalshiCountsTest = annotateLive(kalshiRowsTest, [], nowSec, new Map([["K-TEST", { ...kalshiRow, event_ticker: "K-TEST" }]]));
check(
  "Kalshi live data marks the match live with the score",
  kalshiCountsTest.live_events === 1 && kalshiRowsTest[0].live === true && kalshiRowsTest[0].live_source === "kalshi" && kalshiRowsTest[0].live_score.startsWith("3-6 6-6"),
  JSON.stringify({ counts: kalshiCountsTest, row: kalshiRowsTest[0] })
);
const kalshiStatsEntry = {
  milestone_id: "ms2",
  type: "tennis_tournament_singles",
  details: {
    status: "started",
    match_status: "1st_set",
    competitor1_id: "c1",
    competitor2_id: "c2",
    competitor1_round_scores: [{ outcome: "winner", score: 6 }, { outcome: "ongoing", score: 3 }],
    competitor2_round_scores: [{ outcome: "loser", score: 4 }, { outcome: "ongoing", score: 2 }],
    competitor1_overall_score: 1,
    competitor2_overall_score: 0,
    competitor1_current_round_score: 30,
    competitor2_current_round_score: 40,
    server: "c2",
    advantage: "",
    competitor1_statistics: {
      aces: 3, double_faults: 1, first_serve_successful: 10, first_serve_points_won: 8,
      second_serve_successful: 5, second_serve_points_won: 3, service_points_won: 11,
      service_points_lost: 4, points_won: 20, breakpoints_won: 1, total_breakpoints: 2, games_won: 9,
    },
    competitor2_statistics: {
      aces: 1, double_faults: 2, first_serve_successful: 12, first_serve_points_won: 7,
      second_serve_successful: 4, second_serve_points_won: 2, service_points_won: 9,
      service_points_lost: 6, points_won: 18, breakpoints_won: 0, total_breakpoints: 1, games_won: 6,
    },
  },
};
const kalshiStatsRow = kalshiLiveRow(
  kalshiStatsEntry,
  new Map([["c1", "John Smith"], ["c2", "Alex Jones"]]),
  { id: "ms2", title: "John Smith vs Alex Jones", details: { status: "started" } }
);
check(
  "Kalshi live data reads current points and match stats",
  Boolean(kalshiStatsRow) &&
    kalshiStatsRow.score.points[0] === 30 &&
    kalshiStatsRow.score.points[1] === 40 &&
    kalshiStatsRow.stats &&
    kalshiStatsRow.stats.p1.aces === 3 &&
    kalshiStatsRow.stats.p2.double_faults === 2 &&
    liveScoreText(kalshiStatsRow, "John Smith") === "6-4 3-2 (30-40)" &&
    liveScoreText(kalshiStatsRow, "Alex Jones") === "4-6 2-3 (40-30) · serve" &&
    liveStatsFor(kalshiStatsRow, "John Smith").aces === 3 &&
    liveStatsFor(kalshiStatsRow, "Alex Jones").aces === 1,
  JSON.stringify({ row: kalshiStatsRow, p1: liveScoreText(kalshiStatsRow, "John Smith"), p2: liveScoreText(kalshiStatsRow, "Alex Jones") })
);
const startedRowsTest = [
  { event_ticker: "K-TEST2", player: "John Smith", close_time: new Date(Date.now() + 30 * 60 * 1000).toISOString(), series: "KXTEST", milestone_status: "live" },
  { event_ticker: "K-TEST2", player: "Alex Jones", close_time: new Date(Date.now() + 30 * 60 * 1000).toISOString(), series: "KXTEST", milestone_status: "live" },
];
const startedCountsTest = annotateLive(
  startedRowsTest,
  [],
  nowSec,
  new Map([["K-TEST2", { ...kalshiStatsRow, event_ticker: "K-TEST2" }]])
);
check(
  "a live match with Kalshi status started still shows points and stats",
  startedCountsTest.live_events === 1 &&
    startedRowsTest[0].live === true &&
    startedRowsTest[0].live_score === "6-4 3-2 (30-40)" &&
    startedRowsTest[0].live_stats &&
    startedRowsTest[0].live_stats.aces === 3 &&
    startedRowsTest[1].live_score === "4-6 2-3 (40-30) · serve" &&
    startedRowsTest[1].live_stats.double_faults === 2,
  JSON.stringify({ counts: startedCountsTest, row: startedRowsTest[0] })
);
const notStartedEntry = {
  ...kalshiStatsEntry,
  details: {
    ...kalshiStatsEntry.details,
    status: "not_started",
    match_status: "not_started",
    competitor1_round_scores: [],
    competitor2_round_scores: [],
    competitor1_overall_score: 0,
    competitor2_overall_score: 0,
    competitor1_current_round_score: 0,
    competitor2_current_round_score: 0,
    competitor1_statistics: { games_won: 0 },
    competitor2_statistics: { games_won: 0 },
  },
};
const notStartedRow = kalshiLiveRow(
  notStartedEntry,
  new Map([["c1", "John Smith"], ["c2", "Alex Jones"]]),
  { id: "ms3", title: "John Smith vs Alex Jones", details: { status: "not_started" } }
);
const notStartedRows = [
  { event_ticker: "K-TEST3", player: "John Smith", close_time: new Date(Date.now() + 30 * 60 * 1000).toISOString(), series: "KXTEST", milestone_status: "live" },
  { event_ticker: "K-TEST3", player: "Alex Jones", close_time: new Date(Date.now() + 30 * 60 * 1000).toISOString(), series: "KXTEST", milestone_status: "live" },
];
const notStartedCounts = annotateLive(
  notStartedRows,
  [],
  nowSec,
  new Map([["K-TEST3", { ...notStartedRow, event_ticker: "K-TEST3" }]])
);
check(
  "a not started Kalshi row shows no 0-0 score or empty stats",
  notStartedRows[0].live === true &&
    notStartedRows[0].live_score === null &&
    notStartedRows[0].live_stats === null &&
    notStartedRows[1].live_score === null &&
    notStartedRows[1].live_stats === null &&
    notStartedCounts.score_events === 0,
  JSON.stringify({ counts: notStartedCounts, rows: notStartedRows })
);
const liveHighBook = evaluate({ ...liveHigh, bid: 89, ask: 92, mid: 91 }, 0.91, 100, { live: true, depths: { yes: 2, no: 100 } });
check(
  "a live high-favorite test bet stays at 1 contract below 85% regardless of depth",
  Boolean(liveHighBook) && liveHighBook.contracts === 1,
  JSON.stringify(liveHighBook)
);

// ------------------------------------------------- paper add-on log checks
const addonStart = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
const addonRows = [
  { ticker: "ADDON-A", event_ticker: "ADDON-E", player: "Fav One", event_title: "Fav One vs Dog Two", tour: "ATP", series: "KXATPMATCH", mid: 92, bid: 91, ask: 93, start_time: addonStart, live: false },
  { ticker: "ADDON-B", event_ticker: "ADDON-E", player: "Dog Two", event_title: "Fav One vs Dog Two", tour: "ATP", series: "KXATPMATCH", mid: 8, bid: 7, ask: 9, start_time: addonStart, live: false },
];
const addonFav = prematchFavorite(addonRows);
check(
  "paper add-on picks the 90c+ pre-match favorite",
  Boolean(addonFav) && addonFav.market_ticker === "ADDON-A" && addonFav.pre_mid === 92 && addonFav.pre_ask === 93 && inAddonBand(addonFav.pre_mid),
  JSON.stringify(addonFav)
);
check(
  "paper add-on ignores the wrong band and doubles",
  !inAddonBand(89.9) && !inAddonBand(100) && inAddonBand(90) && inAddonBand(99.9) &&
    prematchFavorite([
      { ...addonRows[0], event_title: "Fav One / Dog Two vs Other / Pair", player: "Fav One / Dog Two" },
      { ...addonRows[1], event_title: "Fav One / Dog Two vs Other / Pair", player: "Other / Pair" },
    ]) === null,
  ""
);
const addonWatcher = { ...addonFav, status: "watching" };
const addonStartMs = Date.parse(addonStart);
const addonLive = { ...addonRows[0], live: true, mid: 86, bid: 85, ask: 87, start_time: addonStart };
check(
  "paper add-on waits strictly more than 30 minutes",
  paperAddonTrigger(addonWatcher, addonLive, addonStartMs + 30 * 60000) === null &&
    paperAddonTrigger(addonWatcher, addonLive, addonStartMs + 30 * 60000 + 1000) !== null,
  ""
);
const addonTrigger = paperAddonTrigger(addonWatcher, addonLive, addonStartMs + 40 * 60000);
check(
  "paper add-on triggers at a 5c drop while still a favorite and charges the fee",
  Boolean(addonTrigger) &&
    addonTrigger.trigger_ask === 87 &&
    addonTrigger.trigger_mid === 86 &&
    addonTrigger.trigger_minute === 40 &&
    Math.abs(addonTrigger.fee - 0.01) < 1e-9,
  JSON.stringify(addonTrigger)
);
check(
  "paper add-on rejects a 4c drop, a wide spread, a mid below 50c, and a non-live row",
  paperAddonTrigger(addonWatcher, { ...addonLive, mid: 87.5, bid: 87, ask: 88 }, addonStartMs + 40 * 60000) === null &&
    paperAddonTrigger(addonWatcher, { ...addonLive, mid: 84, bid: 81, ask: 87 }, addonStartMs + 40 * 60000) === null &&
    paperAddonTrigger(addonWatcher, { ...addonLive, mid: 49, bid: 48, ask: 50 }, addonStartMs + 40 * 60000) === null &&
    paperAddonTrigger(addonWatcher, { ...addonLive, live: false }, addonStartMs + 40 * 60000) === null,
  ""
);
const addonTriggered = { ...addonWatcher, ...addonTrigger, status: "triggered" };
const addonWin = paperAddonResult(addonTriggered, 1);
const addonLoss = paperAddonResult(addonTriggered, 0);
const addonMiss = paperAddonResult(addonWatcher, 1);
check(
  "paper add-on settles at 1 contract with the logged ask and fee",
  addonWin.status === "settled" && Math.abs(addonWin.pnl - 0.12) < 1e-9 &&
    addonLoss.status === "settled" && Math.abs(addonLoss.pnl + 0.88) < 1e-9 &&
    addonMiss.status === "no_trigger" && addonMiss.pnl === null,
  JSON.stringify({ addonWin, addonLoss, addonMiss })
);

// ------------------------------------------ paper pre-match ask-band checks
const preStart = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
const preStartMs = Date.parse(preStart);
const preRows = [
  { ticker: "PRE-A", event_ticker: "PRE-E", player: "Fav One", event_title: "Fav One vs Dog Two", tour: "ATP", series: "KXITFMATCH", mid: 60, bid: 59, ask: 61, start_time: preStart, live: false, series_age: 12, model_prob: 0.62 },
  { ticker: "PRE-B", event_ticker: "PRE-E", player: "Dog Two", event_title: "Fav One vs Dog Two", tour: "ATP", series: "KXITFMATCH", mid: 40, bid: 39, ask: 41, start_time: preStart, live: false, series_age: 12, model_prob: 0.38 },
];
const preEntry = prematchPaperEntry(preRows, preStartMs - 60000);
check(
  "paper pre-match logger picks a 50-74c ask favorite and charges the real ask and fee",
  Boolean(preEntry) &&
    preEntry.market_ticker === "PRE-A" &&
    preEntry.side === "yes" &&
    preEntry.trigger_ask === 61 &&
    preEntry.trigger_bid === 59 &&
    preEntry.trigger_mid === 60 &&
    Math.abs(preEntry.fee - feeCents(61, 1) / 100) < 1e-9 &&
    Math.abs(preEntry.fee - 0.02) < 1e-9 &&
    Math.abs(preEntry.model_prob - 0.62) < 1e-9,
  JSON.stringify(preEntry)
);
check(
  "paper pre-match ask band is 50c up to but not including 75c",
  inPrematchPaperBand(50) && inPrematchPaperBand(74.9) && !inPrematchPaperBand(49.9) && !inPrematchPaperBand(75),
  ""
);
check(
  "paper pre-match logger rejects a live, started, wide or missing-ask match",
  prematchPaperEntry(preRows.map((row) => ({ ...row, live: true })), preStartMs - 60000) === null &&
    prematchPaperEntry(preRows, preStartMs) === null &&
    prematchPaperEntry([{ ...preRows[0], ask: 76, mid: 64 }, preRows[1]], preStartMs - 60000) === null &&
    prematchPaperEntry(preRows.map((row) => ({ ...row, ask: null })), preStartMs - 60000) === null,
  ""
);
const preDoublesRows = [
  { ticker: "PRE-DA", event_ticker: "KXITFDOUBLES-26DEC18PRE", player: "Fav One / Fav Two", event_title: "Fav One / Fav Two vs Dog One / Dog Two", tour: "ATP", series: "KXITFDOUBLES", mid: 62, bid: 60, ask: 61, start_time: preStart, live: false, series_age: 12, model_prob: null },
  { ticker: "PRE-DB", event_ticker: "KXITFDOUBLES-26DEC18PRE", player: "Dog One / Dog Two", event_title: "Fav One / Fav Two vs Dog One / Dog Two", tour: "ATP", series: "KXITFDOUBLES", mid: 38, bid: 37, ask: 39, start_time: preStart, live: false, series_age: 12, model_prob: null },
];
const preDoublesEntry = prematchPaperEntry(preDoublesRows, preStartMs - 60000, { allowDoubles: true });
check(
  "paper pre-match logger logs a doubles pair with the same ask band and fee",
  Boolean(preDoublesEntry) &&
    preDoublesEntry.doubles === true &&
    preDoublesEntry.market_ticker === "PRE-DA" &&
    preDoublesEntry.trigger_ask === 61 &&
    preDoublesEntry.trigger_bid === 60 &&
    preDoublesEntry.trigger_mid === 62 &&
    Math.abs(preDoublesEntry.fee - 0.02) < 1e-9 &&
    prematchPaperEntry(preDoublesRows, preStartMs - 60000) === null &&
    prematchPaperEntry([{ ...preDoublesRows[0], ask: 76, mid: 78 }, preDoublesRows[1]], preStartMs - 60000, { allowDoubles: true }) === null,
  JSON.stringify(preDoublesEntry)
);
const preWatcher = { ...preEntry, rule: "prematch_fav_ask_50_74", status: "triggered" };
const preWin = paperAddonResult(preWatcher, 1);
const preLoss = paperAddonResult(preWatcher, 0);
check(
  "paper pre-match entry settles at 1 contract with the logged ask and fee",
  Boolean(preEntry) &&
    preWin.status === "settled" && Math.abs(preWin.pnl - 0.37) < 1e-9 &&
    preLoss.status === "settled" && Math.abs(preLoss.pnl + 0.63) < 1e-9,
  JSON.stringify({ preWin, preLoss })
);

// ------------------------------------------------ paper Set 1 logger checks
const setStart = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
const setStartMs = Date.parse(setStart);
const setEvent = "KXATPCHALLENGERSETWINNER-26DEC18TEST-1";
const setMatchEvent = "KXATPCHALLENGERMATCH-26DEC18TEST";
const setRows = [
  { ticker: "SET-A", event_ticker: setEvent, player: "Fav One", bid: 60, ask: 62, no_ask: 40, mid: 61, start_time: setStart, live: false, series_age: 10, milestone_status: "not_started", series: "KXATPCHALLENGERSETWINNER" },
  { ticker: "SET-B", event_ticker: setEvent, player: "Dog Two", bid: 38, ask: 40, no_ask: 62, mid: 39, start_time: setStart, live: false, series_age: 10, milestone_status: "not_started", series: "KXATPCHALLENGERSETWINNER" },
];
const setMatchRows = [
  { ticker: "MATCH-A", event_ticker: setMatchEvent, player: "Fav One", mid: 75 },
  { ticker: "MATCH-B", event_ticker: setMatchEvent, player: "Dog Two", mid: 25 },
];
const setFair = setProbFromMatch(0.75, 3);
const setEntries = set1PaperEntries(setRows, setMatchRows, setStartMs - 60000);
check(
  "paper Set 1 logger reads only ATP Challenger Set 1 events and maps the match event",
  set1EventInfo(setEvent)?.match_event === setMatchEvent &&
    set1EventInfo(setEvent)?.best_of === 3 &&
    set1EventInfo("KXATPCHALLENGERSETWINNER-26DEC18TEST-2") === null &&
    set1EventInfo("KXATPSETWINNER-26DEC18TEST-1") === null,
  JSON.stringify(set1EventInfo(setEvent))
);
check(
  "paper Set 1 logger logs one 1-contract pick at the real ask with real fee and EV",
  setEntries.length === 1 &&
    setEntries[0].rule === "set1_challenger_spread5" &&
    setEntries[0].market_ticker === "SET-A" &&
    setEntries[0].side === "yes" &&
    setEntries[0].ask === 62 &&
    Math.abs(setEntries[0].fair - setFair) < 1e-9 &&
    Math.abs(setEntries[0].fee - feeCents(62, 1) / 100) < 1e-9 &&
    Math.abs(setEntries[0].ev - (setFair - 0.62 - feeCents(62, 1) / 100)) < 1e-6,
  JSON.stringify(setEntries)
);
check(
  "paper Set 1 logger rejects a wide spread, old quote, started match, live status, missing match odds and Set 2",
  set1PaperEntries([{ ...setRows[0], bid: 56, ask: 62 }, setRows[1]], setMatchRows, setStartMs - 60000).length === 0 &&
    set1PaperEntries(setRows.map((row) => ({ ...row, series_age: 121 })), setMatchRows, setStartMs - 60000).length === 0 &&
    set1PaperEntries(setRows, setMatchRows, setStartMs).length === 0 &&
    set1PaperEntries(setRows.map((row) => ({ ...row, milestone_status: "live" })), setMatchRows, setStartMs - 60000).length === 0 &&
    set1PaperEntries(setRows, [], setStartMs - 60000).length === 0 &&
    set1PaperEntries(setRows.map((row) => ({ ...row, event_ticker: "KXATPCHALLENGERSETWINNER-26DEC18TEST-2" })), setMatchRows, setStartMs - 60000).length === 0,
  ""
);
const bandRows = [
  { ...setRows[0], bid: 68, ask: 70, no_ask: 32, mid: 69 },
  { ...setRows[1], bid: 29, ask: 31, no_ask: 70, mid: 30 },
];
const bandEntries = set1PaperEntries(bandRows, setMatchRows, setStartMs - 60000);
check(
  "paper Set 1 logger also logs the favorite YES side in the 20-34.9c underdog band",
  bandEntries.length === 2 &&
    bandEntries[1].rule === "set1_challenger_underdog_20_34" &&
    bandEntries[1].market_ticker === "SET-A" &&
    bandEntries[1].side === "yes" &&
    bandEntries[1].ask === 70 &&
    bandEntries[1].underdog_mid === 30 &&
    Math.abs(bandEntries[1].ev - (setFair - 0.70 - feeCents(70, 1) / 100)) < 1e-6,
  JSON.stringify(bandEntries)
);
const setNoWin = paperAddonResult({ status: "triggered", side: "no", trigger_ask: 40, fee: 0.02 }, 0);
const setNoLoss = paperAddonResult({ status: "triggered", side: "no", trigger_ask: 40, fee: 0.02 }, 1);
check(
  "paper Set 1 NO row settles at 1 contract with the logged ask and fee",
  setNoWin.status === "settled" && Math.abs(setNoWin.pnl - 0.58) < 1e-9 && setNoWin.win === 1 &&
    setNoLoss.status === "settled" && Math.abs(setNoLoss.pnl + 0.42) < 1e-9 && setNoLoss.win === 0,
  JSON.stringify({ setNoWin, setNoLoss })
);

// --------------------------------------- paper live snapshot logger checks
const snapNow = Date.parse("2026-12-18T12:00:00Z");
const snapState = {
  p1: "Dog Two",
  p2: "Fav One",
  score: { sets: [0, 0], games: [[3], [2]], points: [30, 15], tiebreak: null, server: 1 },
  advantage: 2,
  stats: { p1: { aces: 1, double_faults: 0 }, p2: { aces: 2, double_faults: 1 } },
  match_status: "1st_set",
};
const snapRows = [
  { ticker: "SNAP-A", event_ticker: "KXATPCHALLENGERMATCH-26DEC18SNAP", player: "Fav One", tour: "ATP", series: "KXATPCHALLENGERMATCH", event_title: "Fav One vs Dog Two", start_time: "2026-12-18T11:00:00Z", live: true, live_source: "kalshi", bid: 61, ask: 63, mid: 62, last: 62, series_age: 12, match_status: "1st_set", live_score: "2-3 (15-30)", live_state: snapState },
  { ticker: "SNAP-B", event_ticker: "KXATPCHALLENGERMATCH-26DEC18SNAP", player: "Dog Two", tour: "ATP", series: "KXATPCHALLENGERMATCH", event_title: "Fav One vs Dog Two", start_time: "2026-12-18T11:00:00Z", live: true, live_source: "kalshi", bid: 37, ask: 39, mid: 38, last: 38, series_age: 12, match_status: "1st_set", live_score: "3-2 (30-15)", live_state: snapState },
];
const snapOut = liveSnapshotRows(snapRows, snapNow);
check(
  "paper live snapshot saves score, serve stats and both prices for one ATP Challenger match",
  snapOut.length === 1 &&
    snapOut[0].event_ticker === "KXATPCHALLENGERMATCH-26DEC18SNAP" &&
    snapOut[0].p1 === "Dog Two" &&
    snapOut[0].p2 === "Fav One" &&
    snapOut[0].p1_mid === 38 &&
    snapOut[0].p2_mid === 62 &&
    snapOut[0].p1_ask === 39 &&
    snapOut[0].p2_bid === 61 &&
    snapOut[0].sets === "[0,0]" &&
    snapOut[0].games === "[[3],[2]]" &&
    snapOut[0].points === "[30,15]" &&
    snapOut[0].server === 1 &&
    snapOut[0].advantage === 2 &&
    snapOut[0].stats_p1 === JSON.stringify({ aces: 1, double_faults: 0 }) &&
    snapOut[0].stats_p2 === JSON.stringify({ aces: 2, double_faults: 1 }) &&
    snapOut[0].minute === 60 &&
    snapOut[0].price_age === 12 &&
    snapOut[0].live_source === "kalshi",
  JSON.stringify(snapOut)
);
check(
  "paper live snapshot ignores other series, non-live matches, single rows and rows with no score",
  liveSnapshotRows(snapRows.map((row) => ({ ...row, series: "KXATPMATCH", event_ticker: "KXATPMATCH-26DEC18SNAP" })), snapNow).length === 0 &&
    liveSnapshotRows(snapRows.map((row) => ({ ...row, live: false })), snapNow).length === 0 &&
    liveSnapshotRows([snapRows[0]], snapNow).length === 0 &&
    liveSnapshotRows(snapRows.map((row) => ({ ...row, live_state: null, live_score: null, live_stats: null })), snapNow).length === 0,
  ""
);

const skills = skillFromFutures([
  { player: "A", tour: "ATP", event_title: "T", mid: 30 },
  { player: "B", tour: "ATP", event_title: "T", mid: 20 },
  { player: "C", tour: "ATP", event_title: "T", mid: 10 },
]);
check(
  "futures strength is centered around zero",
  Math.abs([...skills.skills.values()].reduce((s, v) => s + v, 0)) < 1e-9,
  `${[...skills.skills.values()]}`
);

// ------------------------------------------------------------- exit checks
const position = { side: "yes", price: 0.3, contracts: 10, cost: 3, fee: 0 };
const winningMark = exitDecision(position, { bid: 60, ask: 62 }, 0.62);
check(
  "a winning bet still holds to settlement (no take profit)",
  winningMark.sell === false && winningMark.reason === "holding to settlement" && winningMark.ret > 0.9,
  JSON.stringify(winningMark)
);
const stopped = exitDecision(position, { bid: 10, ask: 12 }, 0.3);
check(
  "a losing bet holds to settlement (no stop loss)",
  stopped.sell === false && stopped.reason === "holding to settlement" && stopped.ret <= -0.6,
  JSON.stringify(stopped)
);
const noSide = exitDecision({ side: "no", price: 0.4, contracts: 5, cost: 2, fee: 0 }, { bid: 55, ask: 60 }, 0.25);
check("a NO position exits at the NO bid", noSide.cents === 40, String(noSide.cents));
const liveHighConv = exitDecision(
  { side: "yes", price: 0.6, contracts: 1, cost: 0.6, fee: 0.01, model_prob: 0.8, is_live: 1, last_cents: 80, peak_cents: 80 },
  { bid: 78, ask: 80 },
  0.62
);
check(
  "a live bet also holds to settlement (no live trail or take profit)",
  liveHighConv.sell === false && liveHighConv.reason === "holding to settlement" && liveHighConv.live === true,
  JSON.stringify(liveHighConv)
);
const liveTrail = exitDecision({ side: "yes", price: 0.3, contracts: 10, cost: 3, fee: 0, is_live: 1, last_cents: 36, peak_cents: 36 }, { bid: 33.5, ask: 35.5 }, 0.6);
check(
  "a live bet holds through a giveback",
  liveTrail.sell === false && liveTrail.reason === "holding to settlement",
  JSON.stringify(liveTrail)
);
const missingPrice = exitDecision(position, null, 0.5);
check("a bet with no mark stays open", missingPrice.sell === false && missingPrice.cents === null, JSON.stringify(missingPrice));

// -------------------------------------------------- extra data unit checks
const csvText = 'a,b\n1,"x, y"\n2,"he said ""hi"""\n';
const parsed = parseCsv(csvText);
check(
  "the CSV reader keeps quoted commas and quotes",
  parsed[1][1] === "x, y" && parsed[2][1] === 'he said "hi"',
  JSON.stringify(parsed)
);
check(
  "the tournament comes out of the Kalshi rules text",
  tournamentFromRules(
    "If A wins the A vs B professional men's tennis match in the 2026 ATP Challenger La Paz Round Of 32, then the market resolves to Yes."
  ) === "2026 ATP Challenger La Paz",
  String(
    tournamentFromRules(
      "If A wins the A vs B professional men's tennis match in the 2026 ATP Challenger La Paz Round Of 32, then the market resolves to Yes."
    )
  )
);
check("tournament names lose the generic words", normalizeTournament("2026 ATP Challenger La Paz") === "la paz", normalizeTournament("2026 ATP Challenger La Paz"));
check("a Grand Slam gets its surface from the known list", surfaceFor("2026 Roland Garros", null) === "Clay" && surfaceFor("2026 Wimbledon", null) === "Grass");
check(
  "an imported tournament name gives the surface",
  surfaceFor("2026 La Paz Challenger", new Map([["la paz challenger", "Clay"]])) === "Clay"
);
check("an unknown tournament has no surface", surfaceFor("2026 M25 Tauranga", new Map()) === null);

const baseCtx = {
  surface: "Clay",
  surface_matches: 20,
  surface_wins: 16,
  matches: 40,
  wins: 24,
  rank: 10,
  fatigue: 0,
  injury: false,
  form_n: 8,
  form_wins: 7,
  total_stats: { svpt: 600, first_won: 290, second_won: 120, ret_won: 270, ret_pt: 600 },
  surface_stats: { svpt: 300, first_won: 160, second_won: 65, ret_won: 145, ret_pt: 300 },
};
const skillOnly = skillAdjustment(baseCtx, { a: 2, b: 1 });
check(
  "rank, serve, return, surface serve/return, raw form and h2h move strength",
  skillOnly.signals.includes("rank") && skillOnly.signals.includes("serve") && skillOnly.signals.includes("return") &&
    skillOnly.signals.includes("surface_serve") && skillOnly.signals.includes("surface_return") &&
    skillOnly.signals.includes("form") && skillOnly.signals.includes("h2h") && !skillOnly.signals.includes("surface"),
  JSON.stringify(skillOnly)
);
const tired = skillAdjustment({ ...baseCtx, rank: null, total_stats: null, surface_stats: null, form_n: 0, fatigue: 7 }, null);
check(
  "fatigue is weak: seven matches in 14 days costs only 0.09",
  tired.signals.includes("fatigue") && Math.abs(tired.adjust + 0.09) < 1e-6,
  JSON.stringify(tired)
);
const hurt = skillAdjustment({ ...baseCtx, rank: null, total_stats: null, surface_stats: null, form_n: 0, injury: true }, null);
check("injury news is display only and costs no strength", hurt.adjust === 0 && hurt.signals.length === 0, JSON.stringify(hurt));
check(
  "the adjustment stays inside its cap",
  Math.abs(skillAdjustment(baseCtx, { a: 3, b: 0 }).adjust) <= 3
);
check("a thin surface record is ignored", skillAdjustment({ ...baseCtx, surface_matches: 4 }, null).signals.includes("surface_serve") === false);

const rss = `<?xml version="1.0"?><rss><channel>
<item><title>Carlos Alcaraz withdraws from Paris with a wrist injury</title><description>bad news for the Spaniard</description><link>https://example.test/1</link></item>
<item><title>Jannik Sinner wins a thriller</title><link>https://example.test/2</link></item>
</channel></rss>`;
const flags = newsFlags(rss, [{ name: "Carlos Alcaraz", tour: "ATP" }, { name: "Jannik Sinner", tour: "ATP" }]);
check(
  "news flags mark the injury story and the general headline correctly",
  flags.some((flag) => flag.player.name === "Carlos Alcaraz" && flag.kind === "injury") &&
    flags.some((flag) => flag.player.name === "Jannik Sinner" && flag.kind === "news"),
  JSON.stringify(flags)
);
const shared = newsFlags(rss, [
  { name: "Carlos Alcaraz", tour: "ATP" },
  { name: "Mateo Alcaraz", tour: "ATP" },
]);
check("a shared surname does not flag the wrong player", shared.every((flag) => flag.player.name === "Carlos Alcaraz"), JSON.stringify(shared));
check(
  "TennisMyLife season jobs cover ATP, Challenger, WTA and ATP qualifying for three years",
  seasonJobs(new Date("2026-12-14T00:00:00Z")).length === 12
);

// --------------------------------------------------------------- live checks
// Warm a few real cycles first: the engine seeds Elo from settled results before
// it can price a match, a few series per step.
const forceCycle = async () => {
  try {
    // The cycle gate is stored in the bot_state JSON row (and the old key).
    env.DB.db.prepare("DELETE FROM settings WHERE key = 'bot_state'").run();
    env.DB.db.prepare("DELETE FROM settings WHERE key = 'last_cycle_ts'").run();
  } catch {}
  return (await get("/api/live")).json();
};
for (let i = 0; i < 5; i += 1) await forceCycle();

const liveRes = await get("/api/live");
const live = await liveRes.json();
check("/api/live answers 200", liveRes.status === 200, String(liveRes.status));
check("/api/live reports no fatal error", !live.error, live.error || "");
console.log(
  `live counts: ${live.counts.match_markets} markets, ${live.counts.match_events} matches, ` +
    `${live.counts.series_total} series, ${live.counts.series_fresh} fresh, ${live.counts.futures_markets} futures, ` +
    `${live.counts.rated_players} rated players`
);
if (live.errors && live.errors.length) console.log("live errors:", live.errors.slice(0, 3));
const priced = (live.matches || []).filter((row) => row.model_prob !== null);
check("the live feed prices match markets with the engine model", priced.length > 0, `${priced.length} priced`);
check(
  "the live feed reports live match counts",
  typeof live.counts.live_markets === "number" && typeof live.counts.live_events === "number" && typeof live.counts.live_feed === "string",
  JSON.stringify({ live_markets: live.counts.live_markets, live_events: live.counts.live_events, live_feed: live.counts.live_feed })
);
check(
  "every priced row carries a probability between 0 and 1",
  priced.every((row) => row.model_prob > 0 && row.model_prob < 1 && row.ticker),
  ""
);
const sample = priced[0];
if (sample) {
  console.log(
    `sample: ${sample.event_title} | ${sample.player} bid ${sample.bid} ask ${sample.ask} mid ${sample.mid} model ${(sample.model_prob * 100).toFixed(1)}%`
  );
  const mirrored = (live.matches || []).filter(
    (row) => row.event_ticker === sample.event_ticker && row.player !== sample.player
  );
  if (mirrored.length) {
    check(
      "the two sides of one match add up to 100%",
      Math.abs(sample.model_prob + mirrored[0].model_prob - 1) < 0.002,
      `${sample.model_prob} + ${mirrored[0].model_prob}`
    );
  }
  const fromRaw = quote({
    ticker: sample.ticker,
    yes_bid_dollars: sample.bid === null ? null : String(sample.bid / 100),
    yes_ask_dollars: sample.ask === null ? null : String(sample.ask / 100),
    status: sample.status,
    close_time: sample.close_time,
  });
  check("quote() returns the same mid as the feed", fromRaw.mid === sample.mid, `${fromRaw.mid} vs ${sample.mid}`);
}

// Compare the dashboard with the same feed snapshot just returned above, not a
// second live fetch whose series cache may have moved on.
const savedFeedTtl = env.FEED_CACHE_MS;
env.FEED_CACHE_MS = 30000;
const stateRes = await get("/api/state");
env.FEED_CACHE_MS = savedFeedTtl;
const state = await stateRes.json();
check("/api/state answers 200", stateRes.status === 200, String(stateRes.status));
check("/api/state has a bankroll", Boolean(state.bankroll) && typeof state.bankroll.equity === "number", JSON.stringify(state.bankroll));
check(
  "the dashboard counts equal the live feed counts",
  state.bot.open_markets === live.counts.match_markets && state.bot.open_events === live.counts.match_events,
  `${state.bot.open_markets}/${state.bot.open_events} vs ${live.counts.match_markets}/${live.counts.match_events}`
);
check(
  "equity equals cash plus open bet value",
  Math.abs(state.bankroll.equity - (state.bankroll.cash + state.bankroll.exposure + state.bankroll.unrealized)) < 0.02,
  `${state.bankroll.equity} vs ${state.bankroll.cash} + ${state.bankroll.exposure} + ${state.bankroll.unrealized}`
);
check("the model priced markets into the prediction table", state.learning.tracked_markets > 0, String(state.learning.tracked_markets));
check(
  "the dashboard shows how much of the feed is priced",
  state.bot.priced_markets > 0 &&
    state.bot.priced_markets + state.bot.unrated_markets + state.bot.doubles_markets === state.bot.open_markets &&
    state.bot.coverage > 0 &&
    state.bot.coverage <= 1,
  `${state.bot.priced_markets} priced + ${state.bot.unrated_markets} unrated + ${state.bot.doubles_markets} doubles = ${state.bot.open_markets} (${state.bot.coverage})`
);
check(
  "the dashboard shows the Elo seed progress",
  state.bot.seed_total > 0 && state.bot.seed_done >= 0,
  `${state.bot.seed_done} of ${state.bot.seed_total} series`
);
check("the dashboard watchlist shows priced markets", state.watchlist.length > 0, `${state.watchlist.length} rows`);
check(
  "every open bet stakes 1 or 2 contracts",
  state.open_bets.every((bet) => [1, 2].includes(Number(bet.contracts))),
  JSON.stringify(state.open_bets.map((bet) => bet.contracts))
);
check(
  "every pre-match open bet is a 70-90c single favorite",
  state.open_bets.every(
    (bet) => bet.live || (bet.price >= 0.70 - 1e-6 && bet.price <= 0.90 + 1e-6 && !/\s\/\s/.test(bet.event_title || ""))
  ),
  JSON.stringify(state.open_bets.map((bet) => [bet.event_title, bet.price, bet.live]))
);
check("no more than 40 open bets", state.bankroll.open_bets <= 40, String(state.bankroll.open_bets));
check(
  "the dashboard reports the market-anchored rules",
  state.params.min_price === 0.70 &&
    state.params.max_price === 0.90 &&
    state.params.min_edge === -0.02 &&
    state.params.min_model_prob === 0.60 &&
    state.params.flat_contracts === 1 &&
    state.params.convict_contracts === 2 &&
    state.params.convict_min_model_prob === 0.85 &&
    state.params.convict_min_edge === 0 &&
    state.params.max_model_shift === 0.02 &&
    state.params.hold_to_settlement === true &&
    state.params.itf_min_archive_matches === 8 &&
    state.params.kelly_fraction === 0 &&
    state.params.max_stake_fraction === 0 &&
    state.params.max_open_bets === 40 &&
    state.params.live_min_edge === -0.03 &&
    state.params.live_max_open === 25 &&
    state.params.live_cash_reserve === 5 &&
    state.params.live_high_fav_mid === 70 &&
    state.params.live_high_fav_max_ask === 95 &&
    state.params.live_high_fav_max_spread === 12 &&
    state.params.live_started_min_minutes === 5,
  JSON.stringify(state.params)
);
check(
  "closed bet history is complete",
    state.history.length === Math.min(state.bankroll.settled_bets, 100) &&
    state.history.every((bet) => ["settled", "sold", "void"].includes(bet.kind)) &&
    "clv_samples" in state.learning &&
    "clv_cents" in state.learning,
  JSON.stringify({ history: state.history.length, settled: state.bankroll.settled_bets, clv: state.learning.clv_samples })
);
check(
  "open and closed bets carry a live flag",
  state.open_bets.every((bet) => typeof bet.live === "boolean") && state.history.every((bet) => typeof bet.live === "boolean"),
  ""
);
check(
  "at most one open bet per match (pre-match or live)",
  new Set(state.open_bets.map((bet) => bet.event_ticker)).size === state.open_bets.length,
  JSON.stringify(state.open_bets.map((bet) => `${bet.event_ticker}:${bet.live ? "live" : "pre"}`))
);
// Kalshi prices can move between cycles, so check the dashboard row against
// the stored prediction it was built from and the 2c market anchor.
const pricedWatch = state.watchlist[0];
if (pricedWatch) {
  const storedWatch = env.DB.db
    .prepare("SELECT model_prob, market_price, market_prob FROM predictions WHERE market_ticker = ?")
    .get(pricedWatch.market_ticker);
  check(
    "the dashboard watchlist price matches the stored prediction and stays within 2c of the de-vigged market",
    Boolean(storedWatch) &&
      Math.abs(Number(storedWatch.model_prob) - pricedWatch.model_prob) < 1e-6 &&
      storedWatch.market_prob !== null &&
      Math.abs(pricedWatch.model_prob - Number(storedWatch.market_prob)) <= 0.02 + 1e-6,
    storedWatch
      ? `${storedWatch.model_prob} vs ${pricedWatch.model_prob}, de-vig ${storedWatch.market_prob}`
      : "prediction row missing"
  );
}
check("the dashboard has an equity curve", state.equity_curve.length > 0, String(state.equity_curve.length));
console.log(
  `state: equity $${state.bankroll.equity} cash $${state.bankroll.cash} tracked ${state.learning.tracked_markets} skill ${state.learning.skill_weight} model Brier ${state.learning.brier} market Brier ${state.learning.market_brier}`
);
check(
  "the dashboard reports the model Brier and the market Brier",
  "brier" in state.learning &&
    "market_brier" in state.learning &&
    typeof state.learning.skill_weight === "number" &&
    (state.learning.samples === 0 || (state.learning.brier !== null && state.learning.market_brier !== null)),
  JSON.stringify({ model: state.learning.brier, market: state.learning.market_brier, skill: state.learning.skill_weight })
);
if (state.bot.last_error) console.log("bot last_error:", state.bot.last_error);

const health = await (await get("/api/health")).json();
check("/api/health reports a fresh cycle", health.ok === true, JSON.stringify(health));

// Legacy fake-edge bets close, and old prediction rows are recalibrated.
const rawDb = env.DB.db;
rawDb
  .prepare(
    "INSERT INTO predictions(market_ticker, event_ticker, tour, event_title, player, side_skill_diff, model_prob, market_price, close_time, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  )
  .run("TEST-LEGACY-1", "TEST-LEGACY-EVENT", "ATP", "Test Legacy vs Test Other", "Test Legacy", 0.5, 0.5, 20, null, new Date().toISOString());
const legacyRow = priced[0];
const legacyInsert = rawDb
  .prepare(
    "INSERT INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player, side, price, contracts, cost, fee, model_prob, edge, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')"
  )
  .run(
    new Date().toISOString(),
    legacyRow.event_ticker,
    legacyRow.ticker,
    legacyRow.tour || "ATP",
    legacyRow.event_title || "Test",
    legacyRow.player || "Test",
    "yes",
    0.2,
    5,
    1,
    0.02,
    0.5,
    0.3
  );
const legacyId = Number(legacyInsert.lastInsertRowid);
await forceCycle();
const oldPred = await env.DB.prepare(
  "SELECT model_prob, market_prob FROM predictions WHERE market_ticker = 'TEST-LEGACY-1'"
).first();
check(
  "old predictions are recalibrated with the calibrated model",
  Boolean(oldPred) && Math.abs(Number(oldPred.model_prob) - 0.2) < 1e-4 && Math.abs(Number(oldPred.market_prob) - 0.2) < 1e-4,
  JSON.stringify(oldPred)
);
const legacyClosed = await env.DB.prepare("SELECT status, payout, pnl FROM bets WHERE id = ?").bind(legacyId).first();
check(
  "legacy open bets are closed or voided",
  Boolean(legacyClosed) && (legacyClosed.status === "sold" || legacyClosed.status === "void") && legacyClosed.payout !== null,
  JSON.stringify(legacyClosed)
);
const afterLegacy = await (await get("/api/state")).json();
check(
  "legacy bets are gone from the open book",
  afterLegacy.open_bets.every((bet) => bet.id !== legacyId),
  JSON.stringify(afterLegacy.open_bets.map((bet) => bet.id).slice(0, 5))
);

// Clear the minute gate so /api/tick runs a real step and returns its summary.
env.DB.db.prepare("DELETE FROM settings WHERE key = 'bot_state'").run();
env.DB.db.prepare("DELETE FROM settings WHERE key = 'last_cycle_ts'").run();
const tickRes = await get("/api/tick");
const tick = await tickRes.json();
check(
  "/api/tick runs a step for an external pinger",
  tickRes.status === 200 && typeof tick.match_markets === "number" && typeof tick.priced_markets === "number",
  JSON.stringify(tick).slice(0, 160)
);
check(
  "/api/tick reports the paper live snapshot count",
  Boolean(tick.cycle) && typeof tick.cycle.paper_live_snapshots === "number",
  JSON.stringify(tick.cycle || {}).slice(0, 160)
);
check(
  "/api/tick reports paper swing trades",
  Boolean(tick.cycle) && typeof tick.cycle.swing_opened === "number" && typeof tick.cycle.swing_closed === "number",
  JSON.stringify(tick.cycle || {}).slice(0, 160)
);
check(
  "/api/tick reports paper Gulin log entries",
  Boolean(tick.cycle) && typeof tick.cycle.paper_gulin_entries === "number",
  JSON.stringify(tick.cycle || {}).slice(0, 160)
);

// ------------------------------------------------ extra data live checks
const fixture = [
  "tourney_id,tourney_name,surface,tourney_date,winner_name,winner_rank,winner_hand,winner_ht,winner_age,loser_name,loser_rank,loser_hand,loser_ht,loser_age",
  "2026-1,La Paz Challenger,Clay,20261101,Test Player One,120,R,185,24.5,Test Player Two,200,L,180,30.1",
  "2026-2,La Paz Challenger,Clay,20261102,Test Player One,120,R,185,24.5,Test Player Two,200,L,180,30.1",
  "2026-3,La Paz Challenger,Clay,20261103,Test Player Two,200,L,180,30.1,Test Player One,120,R,185,24.5",
].join("\n");
const applied = await applySeason(env, "ATP", 2026, fixture, new Date().toISOString());
check(
  "the archive file is read into per-surface records",
  applied.players === 2 && applied.tournaments === 1,
  JSON.stringify(applied)
);
const surfaced = await env.DB.prepare(
  "SELECT matches, wins FROM player_stats WHERE player_key = 'test player one' AND surface = 'Clay' AND season = 20260"
).first();
check("per-surface records are stored under the TennisMyLife season key", surfaced && Number(surfaced.matches) === 3, JSON.stringify(surfaced));
const named = await env.DB.prepare("SELECT surface FROM surface_names WHERE name = 'la paz challenger'").first();
check("the tournament surface is stored", named && named.surface === "Clay", JSON.stringify(named));
const h2hRow = await env.DB.prepare("SELECT a_wins, b_wins FROM h2h_season WHERE season = 20260").first();
check("head-to-head is stored for repeat meetings", Boolean(h2hRow) && Number(h2hRow.a_wins) + Number(h2hRow.b_wins) === 3, JSON.stringify(h2hRow));

const enrichRes = await get("/api/enrich");
const enriched = await enrichRes.json();
check(
  "/api/enrich runs an extra-data step",
  enrichRes.status === 200 && enriched.enrich && typeof enriched.enrich.calls === "number",
  JSON.stringify(enriched.enrich || {}).slice(0, 160)
);
await forceCycle();
const after = await (await get("/api/state")).json();
check(
  "the dashboard reports the extra data and its sources",
  after.enrich && after.enrich.available === true && (after.enrich.sources || []).length >= 2 && after.enrich.tournaments > 0,
  JSON.stringify({ tournaments: after.enrich && after.enrich.tournaments, sources: after.enrich && (after.enrich.sources || []).length })
);
check(
  "surface coverage is reported against the live singles feed",
  typeof after.bot.surface_known === "number" && after.bot.surface_known <= after.bot.priced_markets + after.bot.unrated_markets,
  `${after.bot.surface_known} of ${after.bot.priced_markets + after.bot.unrated_markets}`
);
check(
  "dated results reach the priced markets",
  after.bot.form_known > 0,
  `${after.bot.form_known} of ${after.bot.priced_markets} priced markets`
);
check(
  "an extra signal only reprices markets that already have a price",
  (live.matches || []).every(
    (row) => !row.signals || (row.model_prob !== null && row.model_prob !== undefined)
  ),
  ""
);
console.log(
  `extra data: ${after.enrich.tournaments} tournaments, ${after.enrich.profiled_players} players, ` +
    `${after.enrich.surface_players} with surface records, ${after.enrich.news_flags} news flags, ` +
    `${after.bot.signal_markets} markets moved`
);

const csv = await get("/api/export/predictions.csv");
const text = await csv.text();
check("the predictions CSV downloads", csv.status === 200 && text.split("\n").length > 1, `${text.split("\n").length} lines`);
const addonCsv = await get("/api/export/paper_addons.csv");
const addonText = await addonCsv.text();
check(
  "the paper add-on log CSV downloads",
  addonCsv.status === 200 && (addonText === "\n" || addonText.startsWith("id,rule,")),
  addonText.slice(0, 80)
);

const snapCsv = await get("/api/export/paper_live_snapshots.csv");
const snapText = await snapCsv.text();
check(
  "the paper live snapshot CSV downloads",
  snapCsv.status === 200 && (snapText === "\n" || snapText.startsWith("id,ts,")),
  snapText.slice(0, 80)
);
const badSnap = env.DB.db.prepare("SELECT COUNT(*) AS n FROM paper_live_snapshots WHERE series != 'KXATPCHALLENGERMATCH'").get();
const snapCount = env.DB.db.prepare("SELECT COUNT(*) AS n FROM paper_live_snapshots").get();
check(
  "paper live snapshots keep only ATP Challenger rows",
  Number(badSnap.n) === 0,
  `${snapCount.n} rows, ${badSnap.n} other`
);

const board = await get("/board.html");
check("board.html is served from the assets", board.status === 200, String(board.status));

console.log(problems.length ? `\n${problems.length} FAILED` : "\nALL CHECKS PASSED");
process.exit(problems.length ? 1 : 0);
