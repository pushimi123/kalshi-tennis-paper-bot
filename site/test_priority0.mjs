// Focused tests for the Priority 0 reliability fixes. No Kalshi calls and no
// production database: node:sqlite stands in for D1.
import { DatabaseSync } from "node:sqlite";
import { rmSync } from "node:fs";
import {
  acquireCycleLock,
  all,
  betEventKey,
  ensureSchema,
  ledgerStatement,
  postgresBatchSendCount,
  rebuildLedger,
  reconcileDatabase,
  releaseCycleLock,
  run,
} from "./db.js";
import { applySeason, fetchText, parseScore, seasonJobs, seasonKey } from "./archive.js";
import { newsFlags } from "./external.js";
import { contextFor, contextStoreFromRows, matchupFor, skillAdjustment } from "./signals.js";
import { itfDataReady, liveHighFavPaperEntry } from "./model.js";
import {
  buildItfArchive,
  buildWriteQueries,
  parseValuebetennisCsv,
  surfaceFromValuebetennis,
} from "../scripts/import_itf.mjs";
import {
  MAX_CALLS,
  MAX_SUBREQUESTS,
  budgetLeft,
  getJson,
  kalshiCalls,
  noteOutbound,
  outboundLeft,
  resetCalls,
  setOutboundReserve,
} from "./kalshi.js";
import { advanceSettlementCursor, planSeriesRefresh, planSettlementSeries } from "./live.js";
import { annotateLive, liveBetReady } from "./livefeed.js";
import {
  EVERY_MATCH_FALLBACK_MINUTES,
  ANALYST_BETS_ENABLED,
  ANALYST_RULE,
  ANALYST_AI_RULE,
  BETS_ENABLED,
  BTC15M_BETS_ENABLED,
  DIP_STAKE_FRACTION,
  HEAVY_DIP_ENABLED,
  HEAVY_DIP_LEGACY_RULES,
  HEAVY_DIP_MAX_AFTER_MINUTES,
  HEAVY_DIP_MAX_ASK,
  HEAVY_DIP_MAX_ENTRIES,
  HEAVY_DIP_MAX_OPEN,
  HEAVY_DIP_MAX_SPREAD,
  HEAVY_DIP_MIN_AFTER_MINUTES,
  HEAVY_DIP_MIN_ASK,
  HEAVY_DIP_MIN_COST_CENTS,
  HEAVY_DIP_MIN_DROP_CENTS,
  HEAVY_DIP_MIN_LIVE_MID,
  HEAVY_DIP_MIN_PRE_MID,
  HEAVY_DIP_REENTRY_DROP_CENTS,
  HEAVY_DIP_RULE,
  MODERATE_DIP_ENABLED,
  MODERATE_DIP_LEGACY_RULES,
  MODERATE_DIP_MAX_AFTER_MINUTES,
  MODERATE_DIP_MAX_ASK,
  MODERATE_DIP_MAX_ENTRIES,
  MODERATE_DIP_MAX_PRE_MID,
  MODERATE_DIP_MAX_SPREAD,
  MODERATE_DIP_MIN_AFTER_MINUTES,
  MODERATE_DIP_MIN_ASK,
  MODERATE_DIP_MIN_COST_CENTS,
  MODERATE_DIP_MIN_DROP_CENTS,
  MODERATE_DIP_MIN_LIVE_MID,
  MODERATE_DIP_MIN_PRE_MID,
  MODERATE_DIP_REENTRY_DROP_CENTS,
  MODERATE_DIP_RULE,
  PAPER_WATCHERS_ENABLED,
  BTC15M_MIN_COST_CENTS,
  BTC15M_RULE,
  CHAT_ANALYST_RULE,
  LIVE_HIGH_FAV_BETS_ENABLED,
  ROLLOVER_HEAVY_PRE_MID,
  ROLLOVER_MAX_ENTRY_CENTS,
  ROLLOVER_MAX_SPREAD,
  ROLLOVER_MIN_COST_CENTS,
  ROLLOVER_MIN_ENTRY_CENTS,
  ROLLOVER_MIN_GAME_DIFF,
  ROLLOVER_MIN_PRE_MID,
  ROLLOVER_RULE,
  PAPER_ADDON_PAUSED_RULES,
  PAPER_ADDON_RULE,
  PAPER_GULIN_DOUBLES_RULE,
  PAPER_GULIN_RULE,
  PAPER_LIVE_HIGH_FAV_RULE,
  PAPER_LIVE_SCORE_RULE,
  PAPER_SWING_LEGACY_RULES,
  PAPER_SWING_MAX_ENTRY_CENTS,
  PAPER_SWING_MIN_COST_CENTS,
  PAPER_SWING_MIN_DROP_CENTS,
  PAPER_SWING_MIN_ENTRY_CENTS,
  PAPER_SWING_MIN_LIVE_MID,
  PAPER_SWING_MIN_PRE_MID,
  PAPER_SWING_RULE,
  PAPER_SWING_TAKE_PROFIT_CENTS,
  PAPER_UNDERDOG_RULE,
  PREMATCH_BETS_ENABLED,
  isLegacySwingRule,
} from "./config.js";
import { gulinTrigger, paperAddonResult, prematchFavorite } from "./paper_addons.js";
import { dipStakeContracts, heavyDipPreMatchRef, heavyDipTrigger, moderateDipPreMatchRef, moderateDipTrigger } from "./heavy_dip.js";
import { collectSwingEntries, swingCandidate, swingContracts, swingDiagnostics, swingPreMatchRef } from "./swing.js";
import { gameRolloverPreMatchRef, gameRolloverTrigger } from "./game_rollover.js";
import { analyzeLiveMatch, strengthTilt } from "./analyst.js";
import { btc15mEntry, btcQuoteFromMarket, pickBtcWindow } from "./btc15m.js";
import { buildState } from "./state.js";
import { aiAnalyzeLiveMatch, applyChatPick } from "./ai_analyst.js";
import { exitDecision } from "./trading.js";
import { blendedServePct, liveScorePaperEntry, liveWinProbability, parseLiveScore } from "./winprob.js";
import { compareExitPolicies, summarizeExitPolicies } from "./exits.js";
import { backtestUnderdogs, prematchUnderdogEntry } from "./underdog.js";

const problems = [];
const check = (label, ok, detail = "") => {
  if (!ok) problems.push(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
};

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
  constructor(file) {
    this.db = new DatabaseSync(file);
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

const freshDb = (file) => {
  try {
    rmSync(file);
  } catch {}
  return { DB: new D1(file) };
};

// ---------------------------------------------------------------- cycle lock
{
  const env = freshDb("/tmp/site-priority0-lock.db");
  await ensureSchema(env);
  const [first, second] = await Promise.all([
    acquireCycleLock(env, 1000, 180),
    acquireCycleLock(env, 1000, 180),
  ]);
  const held = [first, second].filter(Boolean);
  check("only one concurrent request gets the cycle lock", held.length === 1, JSON.stringify([first, second]));
  const token = held[0];
  check("a request cannot take a held cycle lock", (await acquireCycleLock(env, 1100, 180)) === null);
  check("releasing the lock allows the next cycle", (await releaseCycleLock(env, token)) === true);
  const nextToken = await acquireCycleLock(env, 1100, 180);
  check("the released lock can be reacquired", typeof nextToken === "string" && nextToken !== token, String(nextToken));
  await releaseCycleLock(env, nextToken);

  const expiring = await acquireCycleLock(env, 2000, 10);
  const beforeExpiry = await acquireCycleLock(env, 2009, 10);
  const atExpiry = await acquireCycleLock(env, 2010, 10);
  check(
    "an expired lease can be taken over",
    typeof expiring === "string" && beforeExpiry === null && typeof atExpiry === "string",
    JSON.stringify({ expiring, beforeExpiry, atExpiry })
  );
  const staleToken = await acquireCycleLock(env, 3000, 10);
  const newerToken = await acquireCycleLock(env, 3010, 10);
  const staleReleased = await releaseCycleLock(env, staleToken);
  const stillHeld = await acquireCycleLock(env, 3011, 10);
  const newerReleased = await releaseCycleLock(env, newerToken);
  check(
    "a stale owner cannot release a newer lock",
    staleToken === "3010" && newerToken === "3020" && staleReleased === false && stillHeld === null && newerReleased === true,
    JSON.stringify({ staleToken, newerToken, staleReleased, stillHeld, newerReleased })
  );
}

// ---------------------------------------------------------- outbound budget
{
  resetCalls();
  check("a fresh step starts with the full Kalshi call budget", budgetLeft() === MAX_CALLS && kalshiCalls() === 0);
  setOutboundReserve(3);
  noteOutbound(12);
  const withReserve = budgetLeft();
  check(
    "database sends and reserved writes share the outbound budget",
    withReserve === MAX_SUBREQUESTS - 3 - 12 && withReserve < MAX_CALLS,
    JSON.stringify({ withReserve, max: MAX_SUBREQUESTS })
  );
  check(
    "outboundLeft reports all requests left under the hard cap",
    outboundLeft() === MAX_SUBREQUESTS - 12,
    JSON.stringify({ left: outboundLeft(), max: MAX_SUBREQUESTS })
  );
  noteOutbound(4);
  check(
    "outboundLeft drops after more non-Kalshi requests",
    outboundLeft() === MAX_SUBREQUESTS - 16,
    JSON.stringify({ left: outboundLeft() })
  );
  let refused = false;
  try {
    await getJson("/series");
  } catch (err) {
    refused = String(err.message).includes("Too many subrequests");
  }
  check(
    "Kalshi calls stop when the outbound budget is used",
    budgetLeft() === 0 && refused && kalshiCalls() === 0,
    JSON.stringify({ left: budgetLeft(), refused, calls: kalshiCalls() })
  );
  resetCalls();
  setOutboundReserve(0);
  check("resetCalls restores the budget for the next request", budgetLeft() === MAX_CALLS);
}

// ------------------------------------------------- extra-data outbound cap
{
  resetCalls();
  noteOutbound(MAX_SUBREQUESTS);
  let fetchRefused = false;
  try {
    await fetchText("https://example.test/archive.csv");
  } catch (err) {
    fetchRefused = String(err.message).includes("Too many subrequests");
  }
  check("archive reads stop at the hard outbound cap", fetchRefused && outboundLeft() === 0, String(fetchRefused));
  resetCalls();

  const csv = [
    "tourney_date,tourney_name,surface,winner_name,loser_name,winner_rank,winner_hand,winner_ht,winner_age,loser_rank,loser_hand,loser_ht,loser_age",
    "20260101,Test Open,Hard,Player One,Player Two,10,R,185,24.5,20,L,180,30.1",
    "20260102,Test Open,Hard,Player One,Player Two,10,R,185,24.5,20,L,180,30.1",
  ].join("\n");
  let batches = 0;
  const fake = {
    DB: {
      kind: "postgres",
      prepare(text) {
        return { text, args: [], bind(...args) { return { text, args }; } };
      },
      async batch() {
        batches += 1;
        return [];
      },
    },
  };
  let skipped = false;
  try {
    await applySeason(fake, "ATP", 2026, csv, "2026-12-16T00:00:00Z", { budgetLeft: () => 0 });
  } catch (err) {
    skipped = err.code === "OUTBOUND_LIMIT";
  }
  check(
    "an archive write waits when the outbound budget is too small",
    skipped && batches === 0,
    JSON.stringify({ skipped, batches })
  );
  const statement = fake.DB.prepare("INSERT INTO t VALUES (?, ?)").bind(1, 2);
  check(
    "Postgres batch send count follows the 800 statement split",
    postgresBatchSendCount(fake, Array(801).fill(statement)) === 2,
    String(postgresBatchSendCount(fake, Array(801).fill(statement)))
  );
}

// ------------------------------------------------------------ ledger keys
{
  const env = freshDb("/tmp/site-priority0-ledger.db");
  await ensureSchema(env);
  await run(
    env,
    `INSERT INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player, side, price, contracts, cost, fee, model_prob, edge, status, model_version, is_live)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, 0)`,
    ["2026-12-16T00:00:00Z", "KXTEST-1", "KXTEST-1-A", "ATP", "A vs B", "A", "yes", 0.6, 2, 1.2, 0.04, 0.8, 0.1, "calibrated-market-skill"]
  );
  const bet = await all(env, "SELECT id FROM bets WHERE market_ticker = 'KXTEST-1-A'");
  const betId = Number(bet[0].id);
  const debit = ledgerStatement(env, {
    ts: "2026-12-16T00:00:00Z",
    kind: "bet",
    amount: -1.24,
    balance: 18.76,
    note: "YES 2x A @ 0.60",
    eventKey: "bet:KXTEST-1-A",
  });
  const first = await debit.run();
  const second = await debit.run();
  const debits = await all(env, "SELECT * FROM ledger WHERE event_key = 'bet:KXTEST-1-A'");
  check(
    "a repeated bet ledger write is ignored by event key",
    Number(first.meta.changes) === 1 && Number(second.meta.changes) === 0 && debits.length === 1,
    JSON.stringify({ first: first.meta.changes, second: second.meta.changes, rows: debits.length })
  );
  const close = ledgerStatement(env, {
    ts: "2026-12-16T01:00:00Z",
    kind: "settle",
    amount: 2,
    balance: 20.76,
    note: `Bet #${betId} YES won A`,
    eventKey: `close:${betId}`,
  });
  const closeFirst = await close.run();
  const closeSecond = await close.run();
  const closes = await all(env, "SELECT * FROM ledger WHERE event_key = ?", [`close:${betId}`]);
  check(
    "a repeated closing credit is ignored by event key",
    Number(closeFirst.meta.changes) === 1 && Number(closeSecond.meta.changes) === 0 && closes.length === 1,
    JSON.stringify({ first: closeFirst.meta.changes, second: closeSecond.meta.changes, rows: closes.length })
  );
  const updateSql =
    "UPDATE bets SET status = 'settled', payout = ?, pnl = ?, settled_at = ? WHERE id = ? AND status = 'open'";
  const settleOne = await run(env, updateSql, [2, 0.76, "2026-12-16T01:00:00Z", betId]);
  const settleTwo = await run(env, updateSql, [2, 0.76, "2026-12-16T01:01:00Z", betId]);
  check(
    "settlement only updates an open bet once",
    Number(settleOne.meta.changes) === 1 && Number(settleTwo.meta.changes) === 0,
    JSON.stringify({ first: settleOne.meta.changes, second: settleTwo.meta.changes })
  );
}

// --------------------------------------- pre-match and live bet on one market
{
  const env = freshDb("/tmp/site-priority0-market-live.db");
  await ensureSchema(env);
  const insert =
    `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
      side, price, contracts, cost, fee, model_prob, edge, status, model_version, is_live)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`;
  const betArgs = ["2026-12-16T00:00:00Z", "KXTEST-2", "KXTEST-2-A", "ATP", "A vs B", "A", "yes", 0.75, 2, 1.5, 0.02, 0.8, 0.05, "calibrated-market-skill"];
  const pre = await run(env, insert, [...betArgs, 0]);
  const live = await run(env, insert, ["2026-12-16T01:00:00Z", ...betArgs.slice(1, 7), 0.85, 2, 1.7, 0.02, 0.9, 0.05, "calibrated-market-skill", 1]);
  const dup = await run(env, insert, ["2026-12-16T02:00:00Z", ...betArgs.slice(1, 7), 0.85, 2, 1.7, 0.02, 0.9, 0.05, "calibrated-market-skill", 1]);
  const insertEntry =
    `INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
      side, price, contracts, cost, fee, model_prob, edge, status, model_version, is_live, entry_no)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`;
  const secondLive = await run(env, insertEntry, ["2026-12-16T02:05:00Z", "KXTEST-2", "KXTEST-2-A", "ATP", "A vs B", "A", "yes", 0.8, 2, 1.6, 0.02, 0.9, 0.05, "calibrated-market-skill", 1, 2]);
  const dupSecond = await run(env, insertEntry, ["2026-12-16T02:06:00Z", "KXTEST-2", "KXTEST-2-A", "ATP", "A vs B", "A", "yes", 0.8, 2, 1.6, 0.02, 0.9, 0.05, "calibrated-market-skill", 1, 2]);
  check(
    "bets allow a pre-match bet and two live entries on the same market",
    Number(pre.meta.changes) === 1 && Number(live.meta.changes) === 1 && Number(dup.meta.changes) === 0 &&
      Number(secondLive.meta.changes) === 1 && Number(dupSecond.meta.changes) === 0,
    JSON.stringify({ pre: pre.meta.changes, live: live.meta.changes, dup: dup.meta.changes, second: secondLive.meta.changes, dupSecond: dupSecond.meta.changes })
  );
  const rows = await all(env, "SELECT * FROM bets ORDER BY id");
  const keys = rows.map((row) => betEventKey(row.market_ticker, row.is_live, row.entry_no));
  const plan = rebuildLedger({ bets: rows });
  check(
    "pre-match and both live entries keep separate ledger keys and balanced cash",
    keys.length === 3 &&
      keys[0] === "bet:KXTEST-2-A" &&
      keys[1] === "bet:KXTEST-2-A:live" &&
      keys[2] === "bet:KXTEST-2-A:live:2" &&
      new Set(keys).size === 3 &&
      plan.rows.length === 3 &&
      plan.rows.every((row) => row.kind === "bet") &&
      plan.finalCash === 15.14,
    JSON.stringify({ keys, rows: plan.rows.length, cash: plan.finalCash })
  );
}

// ------------------------------------------------------- settlement order
{
  const openBetSeries = new Set(["KXITFWMATCH", "KXATPCHALLENGERMATCH"]);
  const series = ["KXATPMATCH", "KXWTAMATCH", "KXITFWMATCH", "KXATPCHALLENGERMATCH", "KXITFMATCH"];
  const stats = new Map([
    ["KXITFMATCH", { missing: 2, oldest: "2026-12-10", unresolved: 5 }],
    ["KXATPMATCH", { missing: 0, oldest: "2026-12-15", unresolved: 1 }],
  ]);
  const planA = planSettlementSeries({ series, openBetSeries, stats, openCursor: 0, cursor: 0, limit: 3 });
  const planB = planSettlementSeries({ series, openBetSeries, stats, openCursor: 0, cursor: 3, limit: 3 });
  check(
    "open-bet series are always picked before optional series",
    planA.openPicks.length === 2 &&
      planA.picks.slice(0, 2).every((ticker) => openBetSeries.has(ticker)) &&
      planB.picks.slice(0, 2).every((ticker) => openBetSeries.has(ticker)),
    JSON.stringify({ picksA: planA.picks, picksB: planB.picks })
  );
  check(
    "the optional cursor never pushes an open-bet series out",
    JSON.stringify(planA.openPicks) === JSON.stringify(planB.openPicks),
    JSON.stringify({ a: planA.openPicks, b: planB.openPicks })
  );
  const triggeredPaper = new Set(["KXWTAMATCH"]);
  const paperPlan = planSettlementSeries({
    series,
    openBetSeries,
    triggeredPaperSeries: triggeredPaper,
    stats,
    openCursor: 0,
    cursor: 4,
    limit: 3,
  });
  check(
    "triggered paper add-on series go first in the settlement sweep",
    paperPlan.openPicks.length === 3 &&
      paperPlan.openPicks.includes("KXWTAMATCH") &&
      paperPlan.picks.slice(0, 3).every((ticker) => openBetSeries.has(ticker) || triggeredPaper.has(ticker)),
    JSON.stringify({ openPicks: paperPlan.openPicks, picks: paperPlan.picks })
  );
  check(
    "open-bet series stay ahead of a triggered paper series in the first group",
    paperPlan.openPicks.slice(0, 2).every((ticker) => openBetSeries.has(ticker)) &&
      paperPlan.openPicks[2] === "KXWTAMATCH",
    JSON.stringify({ openPicks: paperPlan.openPicks })
  );
  check(
    "a triggered paper series is not repeated in the optional rotation",
    paperPlan.restPicks.every((ticker) => !triggeredPaper.has(ticker) && !openBetSeries.has(ticker)) &&
      paperPlan.picks.length === new Set(paperPlan.picks).size,
    JSON.stringify({ picks: paperPlan.picks })
  );
  const paperOnly = planSettlementSeries({
    series,
    triggeredPaperSeries: new Set(["KXITFMATCH"]),
    stats,
    openCursor: 0,
    cursor: 0,
    limit: 1,
  });
  check(
    "a triggered paper series is picked even when it ranks last in the optional list",
    paperOnly.openPicks[0] === "KXITFMATCH" && paperOnly.picks[0] === "KXITFMATCH",
    JSON.stringify({ picks: paperOnly.picks })
  );
  const moreOpen = new Set(["O4", "O1", "O2", "O3"]);
  const rotationA = planSettlementSeries({ series: [], openBetSeries: moreOpen, openCursor: 0, limit: 2 });
  const nextOpen = advanceSettlementCursor(rotationA.openStart, 2, rotationA.openLen);
  const rotationB = planSettlementSeries({ series: [], openBetSeries: moreOpen, openCursor: nextOpen, limit: 2 });
  check(
    "open-bet series rotate fairly when there are more than the step limit",
    JSON.stringify(rotationA.openPicks) === JSON.stringify(["O1", "O2"]) &&
      JSON.stringify(rotationB.openPicks) === JSON.stringify(["O3", "O4"]),
    JSON.stringify({ a: rotationA.openPicks, nextOpen, b: rotationB.openPicks })
  );
  check(
    "a settlement cursor moves only by series actually attempted",
    advanceSettlementCursor(2, 1, 5) === 3 &&
      advanceSettlementCursor(2, 0, 5) === 2 &&
      advanceSettlementCursor(4, 1, 5) === 0 &&
      advanceSettlementCursor(2, 1, 0) === 0,
    JSON.stringify([
      advanceSettlementCursor(2, 1, 5),
      advanceSettlementCursor(2, 0, 5),
      advanceSettlementCursor(4, 1, 5),
    ])
  );
}

// --------------------------------------------------------- fresh feed order
{
  const liveStale = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ ticker: `L${n}`, liveSeries: true }));
  const rest = [8, 9, 10, 11].map((n) => ({ ticker: `R${n}`, liveSeries: false }));
  const picks = planSeriesRefresh([...rest, ...liveStale], 4);
  check(
    "stale live series are not capped by the refresh limit",
    picks.length === 7 && picks.every((entry) => entry.liveSeries),
    JSON.stringify(picks.map((entry) => entry.ticker))
  );
  const oneLive = planSeriesRefresh([{ ticker: "L1", liveSeries: true }, ...rest], 4);
  check(
    "quiet series fill the spare refresh slots",
    oneLive.length === 4 && oneLive[0].ticker === "L1" && oneLive.filter((entry) => !entry.liveSeries).length === 3,
    JSON.stringify(oneLive.map((entry) => entry.ticker))
  );
  const withQuiet = planSeriesRefresh([...rest, ...liveStale], 4, true);
  check(
    "a non-futures step keeps one quiet series after all live series",
    withQuiet.length === 8 && withQuiet.slice(0, 7).every((entry) => entry.liveSeries) && withQuiet[7].ticker === "R8",
    JSON.stringify(withQuiet.map((entry) => entry.ticker))
  );
  const quietOnly = planSeriesRefresh(rest, 4, true);
  check(
    "quiet series stay inside the refresh limit",
    quietOnly.length === 4 && quietOnly.every((entry) => !entry.liveSeries),
    JSON.stringify(quietOnly.map((entry) => entry.ticker))
  );
  check(
    "a single live slot never crowds out a live series",
    planSeriesRefresh([...rest, ...liveStale], 1, true)[0].liveSeries === true
  );
}

// --------------------------------------------------------- stale live guard
{
  const base = { live: true, live_source: "kalshi", series_age: 0 };
  check("a confirmed live match with a fresh price is allowed", liveBetReady(base) === true);
  check(
    "the clock window alone is not enough for a live bet",
    liveBetReady({ live: true, live_source: "window", series_age: 0 }) === false
  );
  check(
    "a stale confirmed live price is blocked",
    liveBetReady({ live: true, live_source: "kalshi", series_age: 121 }) === false &&
      liveBetReady({ live: true, live_source: "kalshi", series_age: 120 }) === true
  );
  check(
    "a missing price age is blocked instead of treated as fresh",
    liveBetReady({ live: true, live_source: "kalshi" }) === false &&
      liveBetReady({ live: true, live_source: "kalshi", series_age: null }) === false
  );
  check(
    "a score feed, Kalshi milestone status or a passed start time can confirm a live match",
    liveBetReady({ live: true, live_source: "score", series_age: 30 }) === true &&
      liveBetReady({ live: true, live_source: "milestone", series_age: 60 }) === true &&
      liveBetReady({ live: true, live_source: "started", series_age: 30 }) === true
  );
  check("a non-live row is never a live-bet candidate", liveBetReady({ ...base, live: false }) === false);

  // Kalshi tennis milestones use short status codes: SCH (scheduled), P (in
  // progress), CO (completed). Live data uses status "started". All of them
  // must be recognised, otherwise live matches are marked not live.
  const past = new Date(Date.now() - 3600 * 1000).toISOString();
  const rowsP = [
    { event_ticker: "ST-E", player: "A One", close_time: past, start_time: past, series: "KXITFMATCH", milestone_status: "P" },
    { event_ticker: "ST-E", player: "B Two", close_time: past, start_time: past, series: "KXITFMATCH", milestone_status: "P" },
  ];
  const countsP = annotateLive(rowsP, [], Date.now() / 1000, null);
  const rowsK = [
    { event_ticker: "ST-K", player: "A One", close_time: past, start_time: past, series: "KXITFMATCH", milestone_status: "SCH" },
    { event_ticker: "ST-K", player: "B Two", close_time: past, start_time: past, series: "KXITFMATCH", milestone_status: "SCH" },
  ];
  const krow = {
    status: "started",
    match_status: null,
    p1: "A One",
    p2: "B Two",
    score: { sets: [0, 0], games: [[1], [0]], points: [15, 0], tiebreak: null, server: 1 },
    advantage: null,
    stats: null,
    event_ticker: "ST-K",
  };
  const countsK = annotateLive(rowsK, [], Date.now() / 1000, new Map([["ST-K", krow]]));
  check(
    "Kalshi status P and live-data status started mark a match live",
    rowsP[0].live === true && rowsP[0].live_source === "milestone" &&
      rowsK[0].live === true && rowsK[0].live_source === "kalshi" &&
      countsP.live_markets === 2 && countsK.kalshi_events === 1 && Boolean(rowsK[0].live_state),
    JSON.stringify({ liveP: rowsP[0].live, srcP: rowsP[0].live_source, liveK: rowsK[0].live, srcK: rowsK[0].live_source })
  );
}

// ------------------------------------------ paper live favourite-dip rule
{
  const start = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const preRows = [
    { ticker: "SW-A", event_ticker: "SW-E", player: "Fav One", event_title: "Fav One vs Dog Two", tour: "ATP", series: "KXATPCHALLENGERMATCH", mid: 92, bid: 91, ask: 93, start_time: start, live: false },
    { ticker: "SW-B", event_ticker: "SW-E", player: "Dog Two", event_title: "Fav One vs Dog Two", tour: "ATP", series: "KXATPCHALLENGERMATCH", mid: 8, bid: 7, ask: 9, start_time: start, live: false },
  ];
  const ref = swingPreMatchRef(preRows);
  check(
    "favourite-dip rule freezes a pre-match favourite at 89c or more",
    PAPER_SWING_MIN_PRE_MID === 89 && PAPER_SWING_MIN_DROP_CENTS === 15 &&
      PAPER_SWING_MIN_LIVE_MID === 50 && PAPER_SWING_MIN_ENTRY_CENTS === 45 &&
      PAPER_SWING_MAX_ENTRY_CENTS === 60 && PAPER_SWING_TAKE_PROFIT_CENTS === 40 &&
      PAPER_SWING_MIN_COST_CENTS === 100 && PAPER_SWING_RULE.includes("_pre89_") &&
      PAPER_SWING_RULE.includes("_entry45_60_") && PAPER_SWING_RULE.includes("_tp40_") &&
      PAPER_SWING_LEGACY_RULES.includes("live_swing_drop25_entry30_45m_hold90_v4") &&
      isLegacySwingRule("live_swing_drop25_entry30_45m_hold90_v4") &&
      Boolean(ref) && ref.market_ticker === "SW-A" && ref.pre_mid === 92,
    JSON.stringify({ ref, rule: PAPER_SWING_RULE })
  );
  const lowRows = preRows.map((row) =>
    row.ticker === "SW-A"
      ? { ...row, mid: 88, bid: 87, ask: 89 }
      : { ...row, mid: 12, bid: 11, ask: 13 }
  );
  check(
    "favourite-dip needs a strong pre-match favourite and singles only",
    swingPreMatchRef(lowRows) === null &&
      swingPreMatchRef(preRows.map((row) => ({ ...row, series: "KXATPCHALLENGERDOUBLES" }))) === null &&
      swingPreMatchRef(preRows.map((row) => ({ ...row, series: "KXSOMETHINGMATCH" }))) === null &&
      Boolean(swingPreMatchRef(preRows.map((row) => ({ ...row, series: "KXITFMATCH" })))),
    ""
  );
  const liveSwing = {
    ...preRows[0],
    live: true,
    live_source: "kalshi",
    series_age: 30,
    bid: 55,
    ask: 57,
    no_ask: 43,
    mid: 56,
    model_prob: 0.5,
  };
  check(
    "favourite-dip bets at least $1 cash per trade using whole contracts",
    swingContracts(60) === 2 && swingContracts(57) === 2 && swingContracts(48) === 2 &&
      swingContracts(47) === 3 && swingContracts(45) === 3 &&
      swingContracts(60) * 60 + Math.ceil(0.07 * 0.6 * 0.4 * swingContracts(60) * 100) >= 100,
    JSON.stringify({ 60: swingContracts(60), 57: swingContracts(57), 48: swingContracts(48), 47: swingContracts(47), 45: swingContracts(45) })
  );
  const cand = swingCandidate(liveSwing, ref);
  check(
    "a dipped pre-match favourite buys YES at the 45-60c ask",
    Boolean(cand) && cand.side === "yes" && cand.price_cents === 57 && cand.price === 0.57 &&
      cand.contracts === 2 && cand.fee === 0.04 && cand.cost === 1.14 &&
      cand.pre_mid === 92 && cand.live_mid === 56 && cand.drop_cents === 36 && cand.spread === 2,
    JSON.stringify(cand)
  );
  check(
    "favourite-dip needs a confirmed fresh live quote, small spread and the same side",
    swingCandidate({ ...liveSwing, live: false }, ref) === null &&
      swingCandidate({ ...liveSwing, live_source: "window" }, ref) === null &&
      swingCandidate({ ...liveSwing, series_age: 121 }, ref) === null &&
      swingCandidate({ ...liveSwing, bid: 50, ask: 56 }, ref) === null &&
      swingCandidate(liveSwing, { ...ref, market_ticker: "OTHER" }) === null &&
      swingCandidate(liveSwing, { ...ref, pre_mid: 88 }) === null,
    ""
  );
  check(
    "favourite-dip keeps the side favourite, under 60c ask, and singles only",
    swingCandidate({ ...liveSwing, bid: 48, ask: 50, mid: 49 }, ref) === null &&
      swingCandidate({ ...liveSwing, bid: 60, ask: 61, mid: 60.5 }, ref) === null &&
      swingCandidate({ ...liveSwing, series: "KXATPDOUBLES" }, ref) === null &&
      Boolean(swingCandidate({ ...liveSwing, series: "KXITFWMATCH", ticker: "SW-A" }, ref)),
    ""
  );
  const fourUp = swingCandidate(liveSwing, ref, 4);
  check(
    "favourite-dip uses the passed contract count for cost and fee",
    Boolean(fourUp) && fourUp.contracts === 4 && fourUp.cost === 2.28 && fourUp.fee === 0.07,
    JSON.stringify(fourUp)
  );
  const liveSecond = {
    ...liveSwing,
    ticker: "SW2-A",
    event_ticker: "SW2-E",
    series: "KXWTAMATCH",
    player: "E Player",
    bid: 50,
    ask: 52,
    mid: 51,
  };
  const refs = new Map([
    ["SW-A", ref],
    ["SW2-A", { ...ref, market_ticker: "SW2-A", event_ticker: "SW2-E", pre_mid: 90 }],
  ]);
  const rows = [liveSwing, liveSwing, liveSecond, { ...liveSwing, ticker: "NOPE" }];
  const picked = collectSwingEntries(rows, refs);
  check(
    "favourite-dip picker allows one trade per match and sorts by biggest drop",
    picked.length === 2 &&
      picked.filter((item) => item.event_ticker === liveSwing.event_ticker).length === 1 &&
      picked[0].event_ticker === "SW2-E" && picked[1].event_ticker === "SW-E" &&
      picked.every((item) => item.side === "yes"),
    JSON.stringify(picked.map((item) => [item.event_ticker, item.side, item.price_cents]))
  );
  check(
    "favourite-dip picker respects the limit and contract count",
    collectSwingEntries(rows, refs, { limit: 1 }).length === 1 &&
      collectSwingEntries(rows, refs, { limit: 1 })[0].event_ticker === "SW2-E" &&
      collectSwingEntries(rows, refs, { contracts: 2 }).every(
        (item) => item.contracts === 2 && Math.abs(item.cost - 2 * item.price) < 1e-9
      ),
    ""
  );
  const diagRefs = new Map([
    ["SW-A", ref],
    ["X3", { ...ref, market_ticker: "X3", event_ticker: "X3" }],
    ["X4", { ...ref, market_ticker: "X4", event_ticker: "X4" }],
    ["X5", { ...ref, market_ticker: "X5", event_ticker: "X5" }],
    ["X7", { ...ref, market_ticker: "X7", event_ticker: "X7", pre_mid: 88 }],
  ]);
  const diag = swingDiagnostics(
    [
      liveSwing,
      { ...liveSwing, ticker: "X1", live: false },
      { ...liveSwing, ticker: "X2", event_ticker: "X2" },
      { ...liveSwing, ticker: "X3", event_ticker: "X3", bid: 10, ask: 17 },
      { ...liveSwing, ticker: "X4", event_ticker: "X4", bid: 48, ask: 50, mid: 49 },
      { ...liveSwing, ticker: "X5", event_ticker: "X5", bid: 60, ask: 61, mid: 60.5 },
      { ...liveSwing, ticker: "X6", event_ticker: "X6", series: "KXATPCHALLENGERDOUBLES" },
      { ...liveSwing, ticker: "X7", event_ticker: "X7" },
    ],
    diagRefs
  );
  check(
    "favourite-dip diagnostics count each failed filter once",
    diag.live === 7 && diag.eligible === 7 && diag.other_series === 1 && diag.pass === 1 &&
      diag.not_live === 1 && diag.no_ref === 1 && diag.spread === 1 &&
      diag.mid === 1 && diag.drop === 1 && diag.price === 1,
    JSON.stringify(diag)
  );
  const nowSeconds = Date.parse("2026-12-18T12:00:00Z") / 1000;
  const swingBet = {
    created_at: "2026-12-18T10:55:00Z",
    side: "yes",
    price: 0.57,
    contracts: 1,
    cost: 0.57,
    fee: 0.02,
    last_cents: 57,
    peak_cents: 57,
    model_version: PAPER_SWING_RULE,
    is_live: 1,
  };
  const hold = exitDecision(swingBet, { bid: 65, ask: 66 }, null, nowSeconds + 4 * 3600);
  check(
    "a favourite-dip trade holds to settlement with no time exit",
    hold.sell === false && hold.reason === "swing hold to settlement",
    JSON.stringify(hold)
  );
  const tp = exitDecision(swingBet, { bid: 97, ask: 98 }, null, nowSeconds);
  check(
    "a favourite-dip trade takes profit at +40c",
    tp.sell === true && tp.cents === 97 && tp.reason === "swing take profit +40c",
    JSON.stringify(tp)
  );
  const belowTp = exitDecision(swingBet, { bid: 96, ask: 97 }, null, nowSeconds);
  check(
    "a favourite-dip trade does not take profit below +40c",
    belowTp.sell === false && belowTp.reason === "swing hold to settlement",
    JSON.stringify(belowTp)
  );
  const wide = exitDecision(swingBet, { bid: 97, ask: 103 }, null, nowSeconds);
  check(
    "a favourite-dip trade waits out a wide spread",
    wide.sell === false && wide.reason === "swing waiting for spread",
    JSON.stringify(wide)
  );
  const missing = exitDecision(swingBet, null, null, nowSeconds);
  check("a favourite-dip trade waits when the quote is missing", missing.sell === false && missing.cents === null, JSON.stringify(missing));
  const comebackBet = {
    side: "yes",
    price: 0.09,
    contracts: 11,
    cost: 0.99,
    fee: 0.07,
    last_cents: 9,
    peak_cents: 9,
    model_version: ANALYST_RULE,
    strategy: "comeback_value",
    is_live: 1,
  };
  const comeback = exitDecision(comebackBet, { bid: 49, ask: 50 }, 0.4, nowSeconds);
  check(
    "a comeback_value analyst bet holds and reports its mark and peak",
    comeback.sell === false && comeback.reason === "holding to settlement" &&
      comeback.cents === 49 && comeback.lastCents === 49 && comeback.peakCents === 49,
    JSON.stringify(comeback)
  );
}

// ------------------------------------------------------ paper add-on config
{
  check(
    "paper add-on watches 90c+ favorites and the 70-79c add-on is paused",
    PAPER_ADDON_RULE === "live_addon_30m_pre90_d5_hold_v1" &&
      PAPER_ADDON_PAUSED_RULES.includes("live_addon_30m_70_79_d10") &&
      !PAPER_ADDON_PAUSED_RULES.includes(PAPER_ADDON_RULE),
    JSON.stringify({ rule: PAPER_ADDON_RULE, paused: PAPER_ADDON_PAUSED_RULES })
  );
}

// ------------------------------------------------------ paper Gulin logger
{
  const start = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const startMs = Date.parse(start);
  const rows = [
    { ticker: "GUL-A", event_ticker: "GUL-E", player: "Fav One", event_title: "Fav One vs Dog Two", tour: "ATP", series: "KXATPCHALLENGERMATCH", mid: 73.5, bid: 73, ask: 74, start_time: start, live: false },
    { ticker: "GUL-B", event_ticker: "GUL-E", player: "Dog Two", event_title: "Fav One vs Dog Two", tour: "ATP", series: "KXATPCHALLENGERMATCH", mid: 26.5, bid: 26, ask: 27, start_time: start, live: false },
  ];
  const fav = prematchFavorite(rows);
  const watcher = { ...fav, rule: PAPER_GULIN_RULE, status: "watching" };
  const liveRow = { ...rows[0], live: true, live_source: "kalshi", series_age: 30, bid: 51, ask: 52, mid: 51.5, start_time: start };
  const trigger = gulinTrigger(watcher, liveRow, startMs + 60 * 60000);
  check(
    "Gulin logger logs a pre-match favorite that drops 20c in-play at the live ask",
    Boolean(fav) && fav.market_ticker === "GUL-A" && fav.pre_mid === 73.5 &&
      Boolean(trigger) && trigger.side === "yes" && trigger.trigger_ask === 52 && trigger.trigger_minute === 60 &&
      trigger.fee === 0.02,
    JSON.stringify(trigger)
  );
  check(
    "Gulin logger rejects a small drop, wide spread, non-live or stale quote",
    gulinTrigger(watcher, { ...liveRow, bid: 55, ask: 56, mid: 55.5 }, startMs + 60 * 60000) === null &&
      gulinTrigger(watcher, { ...liveRow, bid: 49, ask: 55 }, startMs + 60 * 60000) === null &&
      gulinTrigger(watcher, { ...liveRow, live: false }, startMs + 60 * 60000) === null &&
      gulinTrigger(watcher, { ...liveRow, series_age: 121 }, startMs + 60 * 60000) === null,
    ""
  );
  check(
    "Gulin logger rejects an ask above 60c",
    gulinTrigger({ ...watcher, pre_mid: 90 }, { ...liveRow, bid: 61, ask: 62, mid: 61.5 }, startMs + 60 * 60000) === null,
    ""
  );
  const triggered = { ...watcher, ...trigger, status: "triggered" };
  const win = paperAddonResult(triggered, 1);
  const loss = paperAddonResult(triggered, 0);
  check(
    "Gulin logger bet holds to settlement at 1 contract with the logged ask and fee",
    win.status === "settled" && Math.abs(win.pnl - (1 - 0.52 - 0.02)) < 1e-9 &&
      loss.status === "settled" && Math.abs(loss.pnl - (0 - 0.52 - 0.02)) < 1e-9,
    JSON.stringify({ win, loss })
  );
}

// ------------------------------------------------- paper doubles loggers
{
  const start = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
  const startMs = Date.parse(start);
  const rows = [
    { ticker: "DBL-A", event_ticker: "KXATPCHALLENGERDOUBLES-26DEC18DBL", player: "Fav One / Fav Two", event_title: "Fav One / Fav Two vs Dog One / Dog Two", tour: "ATP", series: "KXATPCHALLENGERDOUBLES", mid: 68, bid: 67, ask: 68, start_time: start, live: false },
    { ticker: "DBL-B", event_ticker: "KXATPCHALLENGERDOUBLES-26DEC18DBL", player: "Dog One / Dog Two", event_title: "Fav One / Fav Two vs Dog One / Dog Two", tour: "ATP", series: "KXATPCHALLENGERDOUBLES", mid: 32, bid: 31, ask: 33, start_time: start, live: false },
  ];
  const skipped = prematchFavorite(rows);
  const fav = prematchFavorite(rows, { allowDoubles: true });
  check(
    "pre-match favorite keeps doubles off unless asked",
    skipped === null && Boolean(fav) && fav.doubles === true && fav.market_ticker === "DBL-A" && fav.pre_mid === 68 && fav.pre_ask === 68,
    JSON.stringify(fav)
  );
  const watcher = { ...fav, rule: PAPER_GULIN_DOUBLES_RULE, status: "watching" };
  const liveRow = { ...rows[0], live: true, live_source: "kalshi", series_age: 30, bid: 47, ask: 48, mid: 47.5 };
  const trigger = gulinTrigger(watcher, liveRow, startMs + 45 * 60000);
  const noTrigger = gulinTrigger(watcher, { ...liveRow, bid: 49, ask: 50, mid: 49.5 }, startMs + 45 * 60000);
  check(
    "Gulin logger logs a doubles pair with the same 20c drop and spread filters",
    Boolean(trigger) && trigger.side === "yes" && trigger.trigger_ask === 48 && trigger.trigger_minute === 45 &&
      trigger.fee === 0.02 && noTrigger === null,
    JSON.stringify(trigger)
  );
  const settled = paperAddonResult({ ...watcher, ...trigger, status: "triggered" }, 1);
  check(
    "Gulin logger doubles bet holds to settlement at 1 contract",
    settled.status === "settled" && Math.abs(settled.pnl - (1 - 0.48 - 0.02)) < 1e-9,
    JSON.stringify(settled)
  );
}

// ------------------------------------------------------- ledger reconcile
{
  const ledgerRows = [
    { id: 1, ts: "2026-12-15T12:24:10Z", kind: "migrate", amount: 7.3, balance: 27.3, note: "Cash carried over" },
    { id: 2, ts: "2026-12-15T13:31:20Z", kind: "bet", amount: -1.1, balance: 26.2, note: "YES 1x A @ 0.10" },
    { id: 3, ts: "2026-12-15T13:31:20Z", kind: "bet", amount: -1.1, balance: 25.1, note: "YES 1x A @ 0.10" },
    { id: 4, ts: "2026-12-15T14:00:00Z", kind: "settle", amount: 1, balance: 26.1, note: "Bet #1 YES won A" },
    { id: 5, ts: "2026-12-15T14:00:00Z", kind: "settle", amount: 1, balance: 27.1, note: "Bet #1 YES won A" },
  ];
  const bets = [
    { id: 1, created_at: "2026-12-15T13:31:20Z", market_ticker: "M1", player: "A", side: "yes", price: 0.1, contracts: 1, cost: 0.1, fee: 0.0, status: "settled", payout: 1, pnl: 0.9, settled_at: "2026-12-15T14:00:00Z" },
    { id: 2, created_at: "2026-12-15T13:31:20Z", market_ticker: "M2", player: "B", side: "no", price: 0.2, contracts: 1, cost: 0.2, fee: 0.0, status: "sold", payout: 1.5, pnl: 1.3, settled_at: "2026-12-15T15:00:00Z" },
    { id: 3, created_at: "2026-12-15T13:31:20Z", market_ticker: "M3", player: "C", side: "yes", price: 0.3, contracts: 1, cost: 0.3, fee: 0.0, status: "open" },
  ];
  // Fix the test stake values so the expected cash is easy to check.
  bets[0].cost = 1.1;
  bets[1].cost = 2.2;
  bets[2].cost = 1.1;
  const plan = rebuildLedger({ ledgerRows, bets });
  const expectedCash = Math.round((20 + 7.3 - (1.1 + 2.2 + 1.1) + (1 + 1.5)) * 100) / 100;
  const keys = plan.rows.map((row) => row.event_key);
  const uniqueKeys = new Set(keys).size === keys.length;
  check(
    "reconcile removes duplicate ledger rows and adds missing ones",
    plan.oldRows === 5 && plan.newRows === 6 && plan.oldBalance === 27.1 && plan.finalCash === expectedCash,
    JSON.stringify({ oldRows: plan.oldRows, newRows: plan.newRows, oldBalance: plan.oldBalance, cash: plan.finalCash, expectedCash })
  );
  check(
    "reconciled ledger has one debit and one terminal credit per bet",
    uniqueKeys &&
      keys.includes("bet:M1") &&
      keys.includes("bet:M2") &&
      keys.includes("bet:M3") &&
      keys.includes("close:1") &&
      keys.includes("close:2") &&
      !keys.includes("close:3") &&
      plan.rows.filter((row) => row.kind === "bet").length === 3 &&
      plan.rows.filter((row) => row.kind === "settle" || row.kind === "sell").length === 2,
    JSON.stringify(keys)
  );
}

// --------------------------------------------- reconcile database dry/apply
{
  const env = freshDb("/tmp/site-priority0-reconcile.db");
  await ensureSchema(env);
  const db = env.DB.db;
  db.prepare(
    "INSERT INTO ledger(id, ts, kind, amount, balance, note) VALUES (1, '2026-12-15T12:24:10Z', 'migrate', 7.3, 27.3, 'Carry over')"
  ).run();
  db.prepare(
    "INSERT INTO ledger(id, ts, kind, amount, balance, note) VALUES (2, '2026-12-15T13:31:20Z', 'bet', -1.1, 26.2, 'YES 1x A @ 0.10')"
  ).run();
  db.prepare(
    "INSERT INTO ledger(id, ts, kind, amount, balance, note) VALUES (3, '2026-12-15T13:31:20Z', 'bet', -1.1, 25.1, 'YES 1x A @ 0.10')"
  ).run();
  db.prepare(
    "INSERT INTO ledger(id, ts, kind, amount, balance, note) VALUES (4, '2026-12-15T14:00:00Z', 'settle', 1, 26.1, 'Bet #1 YES won A')"
  ).run();
  db.prepare(
    `INSERT INTO bets(id, created_at, event_ticker, market_ticker, tour, event_title, player, side, price, contracts, cost, fee, model_prob, edge, status, payout, pnl, settled_at, model_version, is_live)
     VALUES (1, '2026-12-15T13:31:20Z', 'E1', 'M1', 'ATP', 'A vs B', 'A', 'yes', 0.1, 1, 1.1, 0.0, 0.8, 0.1, 'settled', 1, -0.1, '2026-12-15T14:00:00Z', 'calibrated-market-skill', 0)`
  ).run();
  db.prepare(
    "INSERT INTO snapshots(ts, cash, equity, open_exposure, realized) VALUES ('2026-12-16T00:00:00Z', 1, 1, 0, 0)"
  ).run();
  db.prepare(
    "INSERT INTO snapshots(ts, cash, equity, open_exposure, realized) VALUES ('2026-12-16T00:00:00Z', 1, 1, 0, 0)"
  ).run();
  const dry = await reconcileDatabase(env, { apply: false, stamp: "2026-12-16T01:00:00Z" });
  const before = await all(env, "SELECT COUNT(*) AS n FROM ledger");
  check("dry-run reconciliation does not write", dry.finalCash === 27.2 && Number(before[0].n) === 4, JSON.stringify(dry));
  const applied = await reconcileDatabase(env, { apply: true, stamp: "2026-12-16T01:00:00Z" });
  const ledger = await all(env, "SELECT * FROM ledger ORDER BY id");
  const snapshots = await all(env, "SELECT COUNT(*) AS n FROM snapshots");
  const setting = await all(env, "SELECT value FROM settings WHERE key = 'ledger_reconciled_at'");
  check(
    "applied reconciliation fixes the ledger, cash and duplicate snapshots",
    applied.applied === true &&
      applied.finalCash === 27.2 &&
      ledger.length === 3 &&
      Number(ledger[ledger.length - 1].balance) === 27.2 &&
      ledger.every((row) => row.event_key) &&
      Number(snapshots[0].n) === 1 &&
      setting[0] &&
      setting[0].value === "2026-12-16T01:00:00Z",
    JSON.stringify({ cash: applied.finalCash, rows: ledger.length, snapshots: snapshots[0].n })
  );
}

// ------------------------------------------------- match data and extra signals
{
  const straight = parseScore("6-2 6-3", 3);
  const decider = parseScore("6-4 5-7 7-6(4)", 3);
  const retired = parseScore("6-4 3-1 RET", 3);
  check(
    "score parsing counts sets and games and flags straight and deciding sets",
    straight.straight && !straight.decider && straight.games === 17 && decider.decider && !decider.straight && decider.games === 35 && !retired.straight && !retired.decider,
    JSON.stringify({ straight, decider, retired })
  );

  const env = freshDb("/tmp/site-priority0-archive.db");
  await ensureSchema(env);
  const head = [
    "tourney_date,tourney_name,surface,best_of,score,minutes,winner_name,loser_name,winner_rank,winner_rank_points,winner_ioc,winner_hand,winner_ht,winner_age,loser_rank,loser_rank_points,loser_ioc,loser_hand,loser_ht,loser_age,w_ace,w_df,w_svpt,w_1stIn,w_1stWon,w_2ndWon,w_SvGms,w_bpSaved,w_bpFaced,l_ace,l_df,l_svpt,l_1stIn,l_1stWon,l_2ndWon,l_SvGms,l_bpSaved,l_bpFaced",
  ].join("\n");
  const csv = `${head}\n20260105,Test Open,Hard,3,6-2 6-3,80,Player One,Player Two,10,5000,USA,R,175.5,24.5,20,1000,ESP,L,180,30.1,8,1,60,40,32,18,10,4,5,2,2,50,30,20,12,9,1,4\n20260106,Test Open,Hard,3,6-4 5-7 7-6(4),130,Player One,Player Two,10,5000,USA,R,175.5,24.5,20,1000,ESP,L,180,30.1,6,2,70,45,32,20,12,3,6,3,1,64,38,24,15,11,2,5`;
  await applySeason(env, "ATP", 2026, csv, "2026-12-16T00:00:00Z");
  await applySeason(env, "ATP", 2026, csv, "2026-12-16T00:00:00Z");
  const statsRows = await all(env, "SELECT * FROM player_stats ORDER BY player_key");
  const pairRows = await all(env, "SELECT * FROM h2h_season");
  const metaRow = await all(env, "SELECT * FROM player_meta WHERE player_key = 'player one'");
  const one = statsRows.find((row) => row.player_key === "player one");
  check(
    "archive stats are stored once and a repeated read does not double them",
    statsRows.length === 2 && Number(one.matches) === 2 && Number(one.aces) === 14 && Number(one.svpt) === 130 &&
      Number(one.timed) === 2 && Number(one.games) === 52 && Number(one.straight) === 1 && Number(one.deciders) === 1 &&
      Number(one.bp_saved) === 7 && Number(one.bp_faced) === 11,
    JSON.stringify(statsRows.map((row) => ({ p: row.player_key, m: row.matches, a: row.aces, g: row.games })))
  );
  check(
    "archive return points are computed from the opponent serve stats",
    Number(one.ret_pt) === 114 && Number(one.ret_won) === 43,
    JSON.stringify({ ret_pt: one.ret_pt, ret_won: one.ret_won })
  );
  check(
    "archive head-to-head is season keyed and not doubled on a reread",
    pairRows.length === 1 && Number(pairRows[0].a_wins) === 2 && Number(pairRows[0].b_wins) === 0 && Number(pairRows[0].season) === seasonKey(2026, 0),
    JSON.stringify(pairRows)
  );
  check(
    "TennisMyLife season jobs cover ATP, Challenger, WTA and ATP qualifying for three years",
    seasonJobs(new Date("2026-12-16T00:00:00Z")).length === 12 &&
      seasonJobs(new Date("2026-12-16T00:00:00Z")).some((job) => job.file === "2026_challenger.csv" && job.tier === 1) &&
      seasonJobs(new Date("2026-12-16T00:00:00Z")).some((job) => job.file === "atp_quali/2026_atp_quali.csv" && job.tier === 2),
    JSON.stringify(seasonJobs(new Date("2026-12-16T00:00:00Z")).map((job) => job.name))
  );
  check(
    "player profile keeps country, ranking points and a rounded integer height",
    metaRow.length === 1 && metaRow[0].country === "USA" && Number(metaRow[0].rank_points) === 5000 && Number(metaRow[0].height) === 176,
    JSON.stringify(metaRow)
  );

  // Form and surface-serve signals from the stored rows.
  const store = contextStoreFromRows([
    [
      { player_key: "player one", tour: "ATP", season: 20260, surface: "Hard", matches: 10, wins: 9, aces: 60, df: 10, svpt: 600, first_in: 380, first_won: 290, second_won: 120, ret_won: 240, ret_pt: 600, sv_games: 100, bp_saved: 30, bp_faced: 40, minutes: 700, timed: 10, sets_played: 22, games: 200, straight: 4, deciders: 2 },
      { player_key: "player one", tour: "ATP", season: 20250, surface: "Clay", matches: 10, wins: 4, aces: 10, df: 20, svpt: 500, first_in: 280, first_won: 200, second_won: 80, ret_won: 180, ret_pt: 500, sv_games: 90, bp_saved: 15, bp_faced: 40, minutes: 800, timed: 10, sets_played: 24, games: 220, straight: 1, deciders: 4 },
    ],
    [{ player_key: "player one", tour: "ATP", player: "Player One", rank: 10, hand: "R", height: 185, age: 24.5, country: "USA", rank_points: 5000 }],
    Array.from({ length: 8 }, (_, i) => ({ player_key: "player one", tour: "ATP", day: `2026-11-0${i + 1}`, result: "W" })),
    [{ player_key: "player one", tour: "ATP", player: "Player One", kind: "injury", headline: "Player One withdraws with a wrist injury", link: "https://example.test/1", ts: "2026-12-15T10:00:00Z" }],
    [{ a_key: "player one", b_key: "player two", tour: "ATP", season: 2026, a_wins: 2, b_wins: 1 }],
    [{ name: "test open", surface: "Hard" }],
  ]);
  const ctx = contextFor(store, "Player One", "ATP", "Hard");
  const adj = skillAdjustment(ctx, { a: 2, b: 1 });
  check(
    "rank, serve, return, surface serve/return, raw form and h2h move strength and stay capped",
    adj.signals.includes("rank") && adj.signals.includes("serve") && adj.signals.includes("return") &&
      adj.signals.includes("surface_serve") && adj.signals.includes("surface_return") &&
      adj.signals.includes("form") && adj.signals.includes("h2h") &&
      !adj.signals.includes("surface") && !adj.signals.includes("injury") && adj.adjust > 0 && adj.adjust <= 3,
    JSON.stringify(adj)
  );
  const injuredOnly = skillAdjustment({ ...ctx, rank: null, total_stats: null, surface_stats: null, form_n: 0, fatigue: 0, injury: true }, null);
  check("injury news is display only and does not move strength", injuredOnly.adjust === 0 && injuredOnly.signals.length === 0, JSON.stringify(injuredOnly));
  const tiredOnly = skillAdjustment({ ...ctx, rank: null, total_stats: null, surface_stats: null, form_n: 0, fatigue: 8 }, null);
  check("fatigue is weak and capped at 0.12", tiredOnly.adjust === -0.12 && tiredOnly.signals.includes("fatigue"), JSON.stringify(tiredOnly));
  store.meta.set("player two|ATP", { player_key: "player two", tour: "ATP", player: "Player Two", rank: 20, hand: "L", height: 180, age: 30.1, country: "ESP", rank_points: 1000 });
  const matchup = matchupFor(store, "Player One", "Player Two", "ATP", "Hard");
  check(
    "matchup comparison holds both players, serve numbers, form, news and head-to-head",
    matchup &&
      matchup.me.name === "Player One" &&
      matchup.opp.rank === 20 &&
      matchup.me.serve.surface.serve_points_pct > 60 &&
      matchup.me.serve.overall.return_points_pct > 35 &&
      matchup.me.form.string === "WWWWWWWW" &&
      matchup.me.news.length === 1 &&
      matchup.h2h.me === 2 &&
      matchup.h2h.opp === 1,
    JSON.stringify({ me: matchup && matchup.me.serve, h2h: matchup && matchup.h2h })
  );

  const rss = `<?xml version="1.0"?><rss><channel>
    <item><title>John Smith withdraws from Sydney with a wrist injury</title><description>Smith is out.</description><link>https://example.test/a</link></item>
    <item><title>Carlos Alcaraz wins the Sydney title</title><description>Carlos Alcaraz beat Daniil Medvedev.</description><link>https://example.test/b</link></item>
  </channel></rss>`;
  const flags = newsFlags(rss, [{ name: "John Smith", tour: "ATP" }, { name: "Carlos Alcaraz", tour: "ATP" }]);
  check(
    "news flags separate injury stories from general player headlines",
    flags.some((flag) => flag.player.name === "John Smith" && flag.kind === "injury") &&
      flags.some((flag) => flag.player.name === "Carlos Alcaraz" && flag.kind === "news") &&
      !flags.some((flag) => flag.player.name === "Carlos Alcaraz" && flag.kind === "injury"),
    JSON.stringify(flags.map((flag) => [flag.player.name, flag.kind]))
  );

  // ITF archive tier and Valuebetennis importer.
  const itfRow = {
    player_key: "itf one", tour: "ATP", season: 20263, surface: "Hard", matches: 12, wins: 9,
    aces: 0, df: 0, svpt: 0, first_in: 0, first_won: 0, second_won: 0, ret_won: 0, ret_pt: 0,
    sv_games: 0, bp_saved: 0, bp_faced: 0, minutes: 0, timed: 0, sets_played: 0, games: 0, straight: 0, deciders: 0,
  };
  const itfStore = contextStoreFromRows([[itfRow], [], [], [], [], []]);
  const itfCtx = contextFor(itfStore, "ITF One", "ATP", "Hard");
  check(
    "ITF archive tier is counted separately and gates the model",
    itfCtx.itf_matches === 12 && itfCtx.itf_wins === 9 && itfDataReady(itfCtx) && !itfDataReady({ itf_matches: 7 }),
    JSON.stringify({ itf_matches: itfCtx.itf_matches, ready: itfDataReady(itfCtx) })
  );
  check(
    "Valuebetennis surfaces map to our surface names",
    surfaceFromValuebetennis("dur") === "Hard" && surfaceFromValuebetennis("terre battue") === "Clay" &&
      surfaceFromValuebetennis("gazon") === "Grass" && surfaceFromValuebetennis("moquette intérieur") === "Carpet" &&
      surfaceFromValuebetennis("unknown") === null
  );
  const itfCsv = [
    "match_id;date;tournoi;categorie;genre;surface;joueur1;joueur1_id;joueur2;joueur2_id;cote1_ouverture;cote2_ouverture;cote1_cloture;cote2_cloture;vainqueur_id;score;duree_min",
    '1;"2026-01-05 10:00:00";"M15 Antalya";ITF;atp;terre battue;"Alpha One";"101";"Beta Two";"102";;;;;"101";"6-4 6-2";"80"',
    '2;"2026-01-06 10:00:00";"M15 Antalya";ITF;atp;terre battue;"Beta Two";"102";"Alpha One";"101";;;;;"102";"7-5 6-4";"90"',
    '3;"2026-01-07 10:00:00";"W15 Test";ITF;wta;dur;"Gamma Three";"103";"Delta Four";"104";;;;;"103";"6-1 6-2";"60"',
    '4;"2026-01-08 10:00:00";"Challenger Test";Challenger;atp;dur;"Alpha One";"101";"Gamma Three";"103";;;;;"101";"6-3 6-3";"70"',
  ].join("\n");
  const parsedRows = parseValuebetennisCsv(itfCsv);
  check("Valuebetennis CSV parser keeps quoted fields and the exact header", parsedRows.length === 4 && parsedRows[0].joueur1 === "Alpha One" && parsedRows[0].tournoi === "M15 Antalya");
  const archive = buildItfArchive([{ year: 2026, text: itfCsv }], {
    livePlayers: [{ name: "Alpha One", tour: "ATP" }, { name: "Gamma Three", tour: "WTA" }],
    minEloMatches: 1,
    now: "2026-12-16T00:00:00Z",
  });
  const alphaElo = archive.eloRows.find((row) => row.playerKey === "alpha one");
  check(
    "ITF importer keeps ITF singles, filters Challenger and updates Elo",
    archive.summary.matches === 3 && archive.eloRows.length === 4 && Math.abs(alphaElo.rating - 1499.17) < 0.5,
    JSON.stringify({ summary: archive.summary, alphaElo })
  );
  check(
    "ITF importer writes season tier 3 stats, h2h, surfaces and recent form for live players",
    archive.statRows.length === 4 && archive.statRows.every((row) => row.season === 20263) &&
      archive.h2hRows.length === 1 && archive.h2hRows[0].aWins === 1 && archive.h2hRows[0].bWins === 1 &&
      archive.surfaceRows.some((row) => row.name === "m15 antalya" && row.surface === "Clay") &&
      archive.recentRows.length === 3 && archive.recentRows.filter((row) => row.playerKey === "alpha one").length === 2,
    JSON.stringify({ stats: archive.statRows, h2h: archive.h2hRows, surfaces: archive.surfaceRows, recent: archive.recentRows })
  );
  const writeQueries = buildWriteQueries(archive, "2026-12-16T00:00:00Z");
  check(
    "ITF importer builds parameterised Neon upserts for every table",
    writeQueries.length >= 6 && writeQueries.some((q) => q.query.includes("INSERT INTO elo")) &&
      writeQueries.some((q) => q.query.includes("INSERT INTO player_stats")) &&
      writeQueries.some((q) => q.query.includes("INSERT INTO h2h_season")) &&
      writeQueries.some((q) => q.query.includes("INSERT INTO player_recent")) &&
      writeQueries.some((q) => q.query.includes("itf_archive_summary")),
    String(writeQueries.length)
  );
}

// ------------------------------------------------ live score win model
{
  const even = liveWinProbability(
    { sets: [0, 0], games: [[0], [0]], points: [0, 0], server: 1 },
    { serveA: 0.62, serveB: 0.62, bestOf: 3 }
  );
  check("the live score model starts near 50% on an even match", even > 0.45 && even < 0.55, String(even));
  const ahead = liveWinProbability(
    { sets: [1, 1], games: [[6, 2, 3], [4, 6, 0]], points: [40, 0], server: 1 },
    { serveA: 0.62, serveB: 0.62, bestOf: 3 }
  );
  check("the live score model gives a big lead a high win chance", ahead > 0.85, String(ahead));
  const behind = liveWinProbability(
    { sets: [0, 1], games: [[0], [0]], points: [0, 0], server: 2 },
    { serveA: 0.62, serveB: 0.62, bestOf: 3 }
  );
  check("the live score model puts a set down below 50%", behind < 0.5, String(behind));
  const parsed = parseLiveScore({ sets: [1, 0], games: [[6, 3], [4, 2]], points: ["30", "15"], server: 2 }, 3);
  check(
    "parseLiveScore reads sets, current games, points and server",
    parsed.setsA === 1 && parsed.setsB === 0 && parsed.gamesA === 3 && parsed.gamesB === 2 && parsed.points[0] === 2 && parsed.points[1] === 1 && parsed.server === 2,
    JSON.stringify(parsed)
  );
  const blended = blendedServePct(60, 10, 10, 30);
  check("live serve stats blend with the pre-match rate", blended > 0.55 && blended < 0.57, String(blended));

  const liveState = {
    p1: "Alpha One",
    p2: "Beta Two",
    score: { sets: [0, 0], games: [[0], [0]], points: [0, 0], server: 1 },
    stats: null,
    best_of: 3,
  };
  const serveMatchup = (name, opp) => ({
    me: { name, serve: { overall: { serve_points_pct: 62 } } },
    opp: { name: opp, serve: { overall: { serve_points_pct: 62 } } },
  });
  const liveRows = [
    {
      ticker: "LP-1", event_ticker: "LP-E", player: "Alpha One", tour: "ATP", event_title: "Alpha One vs Beta Two",
      live: true, live_source: "kalshi", series_age: 10, bid: 42, ask: 44, mid: 43, no_ask: 58,
      start_time: new Date(Date.now() + 3600 * 1000).toISOString(), live_state: liveState, matchup: serveMatchup("Alpha One", "Beta Two"), live_score: "0-0",
    },
    {
      ticker: "LP-2", event_ticker: "LP-E", player: "Beta Two", tour: "ATP", event_title: "Alpha One vs Beta Two",
      live: true, live_source: "kalshi", series_age: 10, bid: 56, ask: 58, mid: 57, no_ask: 44,
      start_time: new Date(Date.now() + 3600 * 1000).toISOString(), live_state: liveState, matchup: serveMatchup("Beta Two", "Alpha One"), live_score: "0-0",
    },
  ];
  const liveEntry = liveScorePaperEntry(liveRows, Date.now(), { liveBetReady });
  check(
    "the live score logger picks a value side after the fee",
    Boolean(liveEntry) && liveEntry.rule === PAPER_LIVE_SCORE_RULE && liveEntry.side === "yes" && liveEntry.market_ticker === "LP-1" && liveEntry.ev >= 0.02,
    JSON.stringify(liveEntry)
  );
}

// ------------------------------------------------ in-play only rules and live high-fav paper logger
{
  check(
    "in-play only: pre-match and live high-favorite bets are off on the main ledger",
    PREMATCH_BETS_ENABLED === false && LIVE_HIGH_FAV_BETS_ENABLED === false,
    JSON.stringify({ PREMATCH_BETS_ENABLED, LIVE_HIGH_FAV_BETS_ENABLED })
  );
  check(
    "only the two live dip rules are on; old tennis and BTC rules and paper watchers are off",
    BETS_ENABLED === true && PAPER_WATCHERS_ENABLED === false &&
      ANALYST_BETS_ENABLED === false && BTC15M_BETS_ENABLED === false &&
      HEAVY_DIP_ENABLED === true && MODERATE_DIP_ENABLED === true,
    JSON.stringify({ BETS_ENABLED, PAPER_WATCHERS_ENABLED, ANALYST_BETS_ENABLED, BTC15M_BETS_ENABLED, HEAVY_DIP_ENABLED, MODERATE_DIP_ENABLED })
  );
  const nowMs = Date.now();
  const favRow = {
    ticker: "HF-1",
    event_ticker: "HF-E",
    player: "Fav One",
    tour: "ATP",
    series: "KXATPMATCH",
    event_title: "Fav One vs Dog Two",
    status: "active",
    live: true,
    live_source: "kalshi",
    series_age: 10,
    bid: 82,
    ask: 84,
    mid: 83,
    volume: 20,
    start_time: new Date(nowMs - 3600 * 1000).toISOString(),
    close_time: new Date(nowMs + 30 * 60 * 1000).toISOString(),
    model_prob: 0.88,
  };
  const favEntry = liveHighFavPaperEntry([favRow], nowMs, { liveBetReady });
  check(
    "live high-favorite paper logger logs a valid live favorite, not a bet",
    Boolean(favEntry) && favEntry.rule === PAPER_LIVE_HIGH_FAV_RULE && favEntry.side === "yes" && favEntry.trigger_ask === 84 && favEntry.ev >= -0.03,
    JSON.stringify(favEntry)
  );
  check(
    "live high-favorite paper logger skips stale, pre-match and low-edge rows",
    liveHighFavPaperEntry([{ ...favRow, series_age: 300 }], nowMs, { liveBetReady }) === null &&
      liveHighFavPaperEntry([{ ...favRow, live: false }], nowMs, { liveBetReady }) === null &&
      liveHighFavPaperEntry([{ ...favRow, model_prob: 0.8 }], nowMs, { liveBetReady }) === null,
    JSON.stringify({ stale: liveHighFavPaperEntry([{ ...favRow, series_age: 300 }], nowMs, { liveBetReady }), pre: liveHighFavPaperEntry([{ ...favRow, live: false }], nowMs, { liveBetReady }) })
  );
}

// ------------------------------------------ heavy-favourite live dip rule
{
  const nowMs = Date.now();
  const startMs = nowMs - 20 * 60000;
  const startIso = new Date(startMs).toISOString();
  const preRows = [
    { ticker: "HD-A", event_ticker: "HD-E", player: "Heavy Fav", event_title: "Heavy Fav vs Dog Two", tour: "ATP", series: "KXITFMATCH", mid: 97, bid: 96, ask: 98, start_time: startIso, live: false },
    { ticker: "HD-B", event_ticker: "HD-E", player: "Dog Two", event_title: "Heavy Fav vs Dog Two", tour: "ATP", series: "KXITFMATCH", mid: 3, bid: 2, ask: 4, start_time: startIso, live: false },
  ];
  const ref = heavyDipPreMatchRef(preRows);
  check(
    "heavy dip freezes a 96c+ pre-match favourite (singles only)",
    HEAVY_DIP_MIN_PRE_MID === 96 && HEAVY_DIP_MIN_DROP_CENTS === 6 &&
      HEAVY_DIP_MIN_AFTER_MINUTES === 10 && HEAVY_DIP_MAX_AFTER_MINUTES === 75 &&
      HEAVY_DIP_MIN_LIVE_MID === 50 && HEAVY_DIP_MAX_SPREAD === 5 &&
      HEAVY_DIP_MIN_ASK === 5 && HEAVY_DIP_MAX_ASK === 95 &&
      HEAVY_DIP_MIN_COST_CENTS === 100 && HEAVY_DIP_MAX_OPEN === 25 &&
      HEAVY_DIP_MAX_ENTRIES === 2 && HEAVY_DIP_REENTRY_DROP_CENTS === 5 &&
      HEAVY_DIP_RULE.includes("_pre96_") && HEAVY_DIP_RULE.includes("_d6_") &&
      HEAVY_DIP_RULE.includes("_75m_") && HEAVY_DIP_RULE.includes("_2e5c_") &&
      HEAVY_DIP_LEGACY_RULES.includes("live_heavy_fav_dip_pre96_d6_10_75m_hold_v2") &&
      Boolean(ref) && ref.market_ticker === "HD-A" && ref.pre_mid === 97 &&
      heavyDipPreMatchRef([
        { ...preRows[0], mid: 95, bid: 94, ask: 96 },
        { ...preRows[1], mid: 5, bid: 4, ask: 6 },
      ]) === null &&
      heavyDipPreMatchRef(preRows.map((row) => ({ ...row, series: "KXITFDOUBLES" }))) === null &&
      Boolean(heavyDipPreMatchRef(preRows.map((row) => ({ ...row, series: "KXATPCHALLENGERMATCH" })))),
    JSON.stringify({ ref, rule: HEAVY_DIP_RULE })
  );
  const liveRow = {
    ...preRows[0],
    live: true,
    live_source: "kalshi",
    series_age: 15,
    bid: 88,
    ask: 89,
    mid: 88.5,
    no_ask: 12,
    model_prob: 0.97,
  };
  const watcher = { ...ref, status: "watching", start_time: startIso };
  const cand = heavyDipTrigger(liveRow, watcher, nowMs);
  check(
    "heavy dip buys YES at the live ask when a 96c+ favourite drops 6c+",
    Boolean(cand) && cand.side === "yes" && cand.price_cents === 89 && cand.price === 0.89 &&
      cand.contracts === 2 && cand.cost === 1.78 && cand.drop_cents === 8.5 &&
      cand.elapsed_min === 20 && cand.trigger_ask === 89 && cand.trigger_minute === 20 &&
      cand.pre_mid === 97 && cand.live_mid === 88.5 && cand.spread === 1 &&
      cand.strategy === "heavy_fav_dip",
    JSON.stringify(cand)
  );
  check(
    "dip stake targets 10% of available cash with a $1 floor",
    DIP_STAKE_FRACTION === 0.1 &&
      dipStakeContracts(90, 36.61, 100) === 4 &&
      dipStakeContracts(90, 100, 100) === 11 &&
      dipStakeContracts(90, null, 100) === 2 &&
      dipStakeContracts(90, 5, 100) === 2,
    JSON.stringify({ fraction: DIP_STAKE_FRACTION, q36: dipStakeContracts(90, 36.61, 100), q100: dipStakeContracts(90, 100, 100), qNull: dipStakeContracts(90, null, 100) })
  );
  const sizedCand = heavyDipTrigger(liveRow, watcher, nowMs, { bankroll: 36.61 });
  check(
    "dip trigger sizes the bet with available cash",
    Boolean(sizedCand) && sizedCand.contracts === 4 && sizedCand.cost === 3.56 &&
      sizedCand.fee === 0.03 && sizedCand.price_cents === 89,
    JSON.stringify(sizedCand)
  );
  check(
    "heavy dip rejects early, late, wrong side, weak drop, wide spread and stale quotes",
    heavyDipTrigger(liveRow, watcher, startMs + 9 * 60000) === null &&
      heavyDipTrigger(liveRow, watcher, startMs + 76 * 60000) === null &&
      heavyDipTrigger(liveRow, { ...watcher, market_ticker: "HD-B" }, nowMs) === null &&
      heavyDipTrigger(liveRow, { ...watcher, pre_mid: 95 }, nowMs) === null &&
      heavyDipTrigger({ ...liveRow, bid: 91, ask: 92, mid: 91.5 }, watcher, nowMs) === null &&
      heavyDipTrigger({ ...liveRow, bid: 84, ask: 90 }, watcher, nowMs) === null &&
      heavyDipTrigger({ ...liveRow, live_source: "window" }, watcher, nowMs) === null &&
      heavyDipTrigger({ ...liveRow, series_age: 121 }, watcher, nowMs) === null &&
      heavyDipTrigger({ ...liveRow, series: "KXITFDOUBLES" }, watcher, nowMs) === null &&
      Boolean(heavyDipTrigger({ ...liveRow, bid: 90, ask: 92, mid: 91 }, watcher, nowMs)),
    ""
  );
  const triggerWatcher = { ...watcher, status: "triggered", trigger_mid: 88.5 };
  const reentryRow = { ...liveRow, bid: 81.5, ask: 82.5, mid: 82, no_ask: 18 };
  const reentryCand = heavyDipTrigger(reentryRow, triggerWatcher, nowMs, { reentry: true, lastMid: 88.5, entryNo: 2 });
  check(
    "heavy dip allows a second entry only when the live mid falls 5c more",
    Boolean(reentryCand) && reentryCand.entry_no === 2 && reentryCand.price_cents === 82.5 &&
      heavyDipTrigger(reentryRow, watcher, nowMs, { reentry: true, lastMid: 88.5, entryNo: 2 }) === null &&
      heavyDipTrigger({ ...liveRow, bid: 85, ask: 86, mid: 85.5 }, triggerWatcher, nowMs, { reentry: true, lastMid: 88.5, entryNo: 2 }) === null &&
      heavyDipTrigger(reentryRow, triggerWatcher, nowMs) === null &&
      cand.entry_no === 1 &&
    JSON.stringify({ reentryCand, blockedReentry: heavyDipTrigger({ ...liveRow, bid: 85, ask: 86, mid: 85.5 }, triggerWatcher, nowMs, { reentry: true, lastMid: 88.5, entryNo: 2 }) })
  );

  // Moderate band: 90c up to (not including) 92c pre-match, live drop 8c+.
  const modPreRows = [
    { ticker: "MD-A", event_ticker: "MD-E", player: "Moderate Fav", event_title: "Moderate Fav vs Dog Two", tour: "ATP", series: "KXITFMATCH", mid: 91, bid: 90, ask: 92, start_time: startIso, live: false },
    { ticker: "MD-B", event_ticker: "MD-E", player: "Dog Two", event_title: "Moderate Fav vs Dog Two", tour: "ATP", series: "KXITFMATCH", mid: 9, bid: 8, ask: 10, start_time: startIso, live: false },
  ];
  const modRef = moderateDipPreMatchRef(modPreRows);
  check(
    "moderate dip freezes a 90-92c pre-match favourite (singles only)",
    MODERATE_DIP_MIN_PRE_MID === 90 && MODERATE_DIP_MAX_PRE_MID === 92 &&
      MODERATE_DIP_MIN_DROP_CENTS === 8 &&
      MODERATE_DIP_MIN_AFTER_MINUTES === 10 && MODERATE_DIP_MAX_AFTER_MINUTES === 75 &&
      MODERATE_DIP_MIN_LIVE_MID === 50 && MODERATE_DIP_MAX_SPREAD === 5 &&
      MODERATE_DIP_MIN_ASK === 5 && MODERATE_DIP_MAX_ASK === 95 &&
      MODERATE_DIP_MIN_COST_CENTS === 100 &&
      MODERATE_DIP_RULE.includes("_pre90_92_") && MODERATE_DIP_RULE.includes("_d8_") &&
      MODERATE_DIP_RULE.includes("_75m_") &&
      MODERATE_DIP_MAX_ENTRIES === 2 && MODERATE_DIP_REENTRY_DROP_CENTS === 5 &&
      MODERATE_DIP_RULE.includes("_2e5c_") &&
      MODERATE_DIP_LEGACY_RULES.includes("live_moderate_fav_dip_pre90_92_d8_10_75m_hold_v1") &&
      Boolean(modRef) && modRef.market_ticker === "MD-A" && modRef.pre_mid === 91 &&
      moderateDipPreMatchRef([
        { ...modPreRows[0], mid: 89.5, bid: 89, ask: 90 },
        { ...modPreRows[1], mid: 10.5, bid: 10, ask: 11 },
      ]) === null &&
      moderateDipPreMatchRef([
        { ...modPreRows[0], mid: 92.5, bid: 92, ask: 93 },
        { ...modPreRows[1], mid: 7.5, bid: 7, ask: 8 },
      ]) === null &&
      moderateDipPreMatchRef([
        { ...modPreRows[0], mid: 97, bid: 96, ask: 98 },
        { ...modPreRows[1], mid: 3, bid: 2, ask: 4 },
      ]) === null &&
      moderateDipPreMatchRef(modPreRows.map((row) => ({ ...row, series: "KXITFDOUBLES" }))) === null,
    JSON.stringify({ ref: modRef, rule: MODERATE_DIP_RULE })
  );
  const modLive = {
    ...modPreRows[0],
    live: true,
    live_source: "kalshi",
    series_age: 15,
    bid: 82,
    ask: 83,
    mid: 82.5,
    no_ask: 18,
    model_prob: 0.91,
  };
  const modWatcher = { ...modRef, status: "watching", start_time: startIso };
  const modCand = moderateDipTrigger(modLive, modWatcher, nowMs);
  check(
    "moderate dip buys YES at the live ask when a 90-92c favourite drops 8c+",
    Boolean(modCand) && modCand.side === "yes" && modCand.price_cents === 83 &&
      modCand.price === 0.83 && modCand.contracts === 2 && modCand.drop_cents === 8.5 &&
      modCand.elapsed_min === 20 && modCand.pre_mid === 91 && modCand.live_mid === 82.5 &&
      modCand.spread === 1 && modCand.strategy === "moderate_fav_dip",
    JSON.stringify(modCand)
  );
  check(
    "moderate dip rejects early, late, wrong side, weak drop, wide spread and stale quotes",
    moderateDipTrigger(modLive, modWatcher, startMs + 9 * 60000) === null &&
      moderateDipTrigger(modLive, modWatcher, startMs + 76 * 60000) === null &&
      moderateDipTrigger(modLive, { ...modWatcher, market_ticker: "MD-B" }, nowMs) === null &&
      moderateDipTrigger(modLive, { ...modWatcher, pre_mid: 96 }, nowMs) === null &&
      moderateDipTrigger({ ...modLive, bid: 83, ask: 85, mid: 84 }, modWatcher, nowMs) === null &&
      moderateDipTrigger({ ...modLive, bid: 76, ask: 83 }, modWatcher, nowMs) === null &&
      moderateDipTrigger({ ...modLive, live_source: "window" }, modWatcher, nowMs) === null &&
      moderateDipTrigger({ ...modLive, series_age: 121 }, modWatcher, nowMs) === null &&
      moderateDipTrigger({ ...modLive, series: "KXITFDOUBLES" }, modWatcher, nowMs) === null,
    ""
  );
  const modTriggerWatcher = { ...modWatcher, status: "triggered", trigger_mid: 82.5 };
  const modReentryRow = { ...modLive, bid: 76.5, ask: 77.5, mid: 77 };
  check(
    "moderate dip allows a second entry only when the live mid falls 5c more",
    Boolean(moderateDipTrigger(modReentryRow, modTriggerWatcher, nowMs, { reentry: true, lastMid: 82.5, entryNo: 2 })) &&
      moderateDipTrigger({ ...modLive, bid: 78, ask: 79, mid: 78.5 }, modTriggerWatcher, nowMs, { reentry: true, lastMid: 82.5, entryNo: 2 }) === null &&
      moderateDipTrigger(modReentryRow, modTriggerWatcher, nowMs) === null,
    JSON.stringify({ modReentry: moderateDipTrigger(modReentryRow, modTriggerWatcher, nowMs, { reentry: true, lastMid: 82.5, entryNo: 2 }) })
  );
}

// ------------------------------------------------ exit policy comparison
{
  const entry = {
    entryCents: 40,
    entryProb: 0.5,
    settleWin: false,
    quotes: [
      { ts: 1, bid: 56, ask: 58, spread: 2, modelProb: 0.6 },
      { ts: 2, bid: 30, ask: 32, spread: 2, modelProb: 0.3 },
    ],
  };
  const rows = compareExitPolicies(entry);
  const byPolicy = Object.fromEntries(rows.map((row) => [row.policy, row]));
  check(
    "exit test: hold loses the stake, take profit sells at +15c",
    byPolicy.hold.pnl === -42 && byPolicy.take_profit.exit === "take_profit" && byPolicy.take_profit.pnl === 12,
    JSON.stringify(rows)
  );
  check(
    "exit test: model drop exits at the bid and charges both fees",
    byPolicy.model_exit.exit === "model_drop" && byPolicy.model_exit.pnl === -14,
    JSON.stringify(byPolicy.model_exit)
  );
  check(
    "exit test: hold only when 80%+ sure takes the profit when the model is not convinced",
    byPolicy.hold_conviction.exit === "take_profit" && byPolicy.hold_conviction.pnl === 12,
    JSON.stringify(byPolicy.hold_conviction)
  );
  const summary = summarizeExitPolicies([entry]);
  check(
    "exit policy summary has one row per policy",
    summary.length === 4 && summary.every((row) => row.n === 1),
    JSON.stringify(summary)
  );
}

// ------------------------------------------------ underdog backtest and logger
{
  const header = "match_id;date;tournoi;categorie;genre;surface;joueur1;joueur1_id;joueur2;joueur2_id;cote1_ouverture;cote2_ouverture;cote1_cloture;cote2_cloture;vainqueur_id;score;duree_min";
  const rows = [];
  for (let i = 1; i <= 5; i += 1) {
    rows.push(`${i};2026-01-0${i};Test;ITF;atp;terre battue;"Alpha One";"1";"Filler ${i}";"9${i}";;;2.0;1.8;"1";"6-4 6-4";"60"`);
  }
  rows.push('6;2026-01-09;Test;ITF;atp;terre battue;"Alpha One";"1";"Beta Two";"2";;;2.5;1.5;"1";"6-4 6-4";"60"');
  const results = backtestUnderdogs([header, ...rows].join("\n"));
  const surfaceRule = results.find((row) => row.rule === "underdog surface 55%+");
  check(
    "underdog backtest builds surface history only from earlier days",
    Boolean(surfaceRule) && surfaceRule.n === 1 && surfaceRule.win_pct === 100,
    JSON.stringify(results)
  );
  const start = new Date(Date.now() + 3600 * 1000).toISOString();
  const dogRows = [
    {
      ticker: "DOG-1", event_ticker: "DOG-E", player: "Dog One", tour: "ATP", event_title: "Dog One vs Fav Two",
      mid: 30, bid: 28, ask: 32, live: false, start_time: start, series: "KXATPMATCH", series_age: 20, model_prob: 0.34,
      matchup: { me: { surface_record: { matches: 10, win_pct: 60 }, form: { n: 10, win_pct: 50 } } },
    },
    {
      ticker: "DOG-2", event_ticker: "DOG-E", player: "Fav Two", tour: "ATP", event_title: "Dog One vs Fav Two",
      mid: 70, bid: 68, ask: 72, live: false, start_time: start, series: "KXATPMATCH", series_age: 20, model_prob: 0.66,
      matchup: { me: { surface_record: { matches: 10, win_pct: 70 }, form: { n: 10, win_pct: 70 } } },
    },
  ];
  const entry = prematchUnderdogEntry(dogRows, Date.now());
  check(
    "the paper underdog logger picks a 20-45c underdog with a strong surface record",
    Boolean(entry) && entry.rule === PAPER_UNDERDOG_RULE && entry.market_ticker === "DOG-1" && entry.trigger_ask === 32 && entry.side === "yes",
    JSON.stringify(entry)
  );
}

// ------------------------------------------------ live rollover moneyline
{
  const start = new Date(Date.now() + 3600 * 1000).toISOString();
  const preRows = [
    { ticker: "GR-A", event_ticker: "GR-E", player: "Fav One", event_title: "Fav One vs Dog Two", tour: "ATP", series: "KXATPCHALLENGERMATCH", mid: 86, bid: 85, ask: 87, start_time: start, live: false },
    { ticker: "GR-B", event_ticker: "GR-E", player: "Dog Two", event_title: "Fav One vs Dog Two", tour: "ATP", series: "KXATPCHALLENGERMATCH", mid: 14, bid: 13, ask: 15, start_time: start, live: false },
  ];
  const ref = gameRolloverPreMatchRef(preRows);
  check(
    "rollover freezes a pre-match favourite at 65c or more",
    ROLLOVER_MIN_PRE_MID === 65 && ROLLOVER_HEAVY_PRE_MID === 85 &&
      ROLLOVER_MIN_GAME_DIFF === 3 && ROLLOVER_MIN_COST_CENTS === 100 &&
      ROLLOVER_MIN_ENTRY_CENTS === 50 && ROLLOVER_MAX_ENTRY_CENTS === 94 &&
      ROLLOVER_MAX_SPREAD === 5 && ROLLOVER_RULE.includes("rollover") &&
      Boolean(ref) && ref.market_ticker === "GR-A" && ref.pre_mid === 86,
    JSON.stringify({ ref, rule: ROLLOVER_RULE })
  );
  const lowRows = preRows.map((row) => row.ticker === "GR-A" ? { ...row, mid: 64, bid: 63, ask: 65 } : { ...row, mid: 36, bid: 35, ask: 37 });
  check(
    "rollover rejects a favourite below 65c and doubles",
    gameRolloverPreMatchRef(lowRows) === null &&
      gameRolloverPreMatchRef(preRows.map((row) => ({ ...row, series: "KXATPCHALLENGERDOUBLES" }))) === null &&
      Boolean(gameRolloverPreMatchRef(preRows.map((row) => ({ ...row, series: "KXITFMATCH" })))),
    ""
  );

  const makeRows = (opts = {}) => {
    const bid = opts.favBid ?? 84;
    const ask = opts.favAsk ?? 86;
    const mid = (bid + ask) / 2;
    const state = {
      p1: "Fav One",
      p2: "Dog Two",
      score: {
        sets: [1, 0],
        games: opts.games || [[6, 3], [2, 4]],
        points: opts.points || [30, 40],
        tiebreak: opts.tiebreak || null,
        server: opts.server ?? 1,
      },
      stats: opts.stats === undefined ? { p1: { service_points_won: 34, service_points_lost: 16 }, p2: null } : opts.stats,
      advantage: opts.advantage ?? null,
      best_of: 3,
    };
    return [
      { ticker: "GR-A", event_ticker: "GR-E", player: "Fav One", tour: "ATP", series: "KXATPCHALLENGERMATCH", event_title: "Fav One vs Dog Two", live: opts.live ?? true, live_source: "kalshi", series_age: opts.age ?? 20, bid, ask, mid, model_prob: 0.87, start_time: start, live_state: state, live_score: "6-2 3-4 (30-40)" },
      { ticker: "GR-B", event_ticker: "GR-E", player: "Dog Two", tour: "ATP", series: "KXATPCHALLENGERMATCH", event_title: "Fav One vs Dog Two", live: opts.live ?? true, live_source: "kalshi", series_age: opts.age ?? 20, bid: 10, ask: 12, mid: 11, start_time: start, live_state: state, live_score: "2-6 4-3 (40-30)" },
    ];
  };
  const watcher = { rule: ROLLOVER_RULE, id: 1, event_ticker: "GR-E", market_ticker: "GR-A", player: "Fav One", pre_mid: 85, series: "KXATPCHALLENGERMATCH", event_title: "Fav One vs Dog Two", tour: "ATP", start_time: start };
  const cand = gameRolloverTrigger(makeRows(), watcher, { liveBetReady, nowMs: Date.now() });
  check(
    "rollover buys the match moneyline on a serving favourite down one point after a +3 game difference",
    Boolean(cand) && cand.rule === ROLLOVER_RULE && cand.side === "yes" && cand.ticker === "GR-A" &&
      cand.price_cents === 86 && cand.price === 0.86 && cand.contracts === 2 &&
      Math.abs(cand.cost - 1.72) < 1e-9 && Math.abs(cand.fee - 0.02) < 1e-9 && cand.spread === 2 &&
      cand.set_index === 1 && cand.fav_games === 3 && cand.opp_games === 4 &&
      cand.points_for === 30 && cand.points_against === 40 && cand.set_game_no === 8 &&
      cand.match_game_no === 16 && cand.game_key === "1:3:4" && cand.serve_pct === 0.68,
    JSON.stringify(cand)
  );
  check(
    "rollover needs the favourite serving",
    gameRolloverTrigger(makeRows({ server: 2 }), watcher, { liveBetReady, nowMs: Date.now() }) === null,
    ""
  );
  check(
    "rollover takes one-point deficits for 65c+ favourites, 0-30 only for 85c+ favourites, and rejects lower favourites",
    Boolean(gameRolloverTrigger(makeRows({ points: [0, 15] }), watcher, { liveBetReady, nowMs: Date.now() })) &&
      Boolean(gameRolloverTrigger(makeRows({ points: [15, 30] }), watcher, { liveBetReady, nowMs: Date.now() })) &&
      Boolean(gameRolloverTrigger(makeRows({ points: [0, 30] }), watcher, { liveBetReady, nowMs: Date.now() })) &&
      Boolean(gameRolloverTrigger(makeRows({ points: [0, 15] }), { ...watcher, pre_mid: 65 }, { liveBetReady, nowMs: Date.now() })) &&
      Boolean(gameRolloverTrigger(makeRows({ points: [0, 30] }), { ...watcher, pre_mid: 90 }, { liveBetReady, nowMs: Date.now() })) &&
      gameRolloverTrigger(makeRows({ points: [0, 30] }), { ...watcher, pre_mid: 70 }, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ points: [0, 15] }), { ...watcher, pre_mid: 64 }, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ points: [0, 40] }), watcher, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ points: [40, 40] }), watcher, { liveBetReady, nowMs: Date.now() }) === null,
    ""
  );
  check(
    "rollover skips tiebreaks, advantage, small game leads, low serve stats and stale feeds",
    gameRolloverTrigger(makeRows({ games: [[6, 6], [0, 6]], points: [30, 40] }), watcher, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ points: [50, 40] }), watcher, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ games: [[6, 2], [4, 3]] }), watcher, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ stats: { p1: { service_points_won: 10, service_points_lost: 20 }, p2: null } }), watcher, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ live: false }), watcher, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ age: 300 }), watcher, { liveBetReady, nowMs: Date.now() }) === null,
    ""
  );
  check(
    "rollover skips a wide spread or an entry price outside 50-94c",
    gameRolloverTrigger(makeRows({ favBid: 78, favAsk: 86 }), watcher, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ favBid: 94, favAsk: 95 }), watcher, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ favBid: 96, favAsk: 97 }), watcher, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ favBid: 47, favAsk: 49 }), watcher, { liveBetReady, nowMs: Date.now() }) === null &&
      gameRolloverTrigger(makeRows({ favBid: 0, favAsk: 86 }), watcher, { liveBetReady, nowMs: Date.now() }) === null &&
      Boolean(gameRolloverTrigger(makeRows({ favBid: 92, favAsk: 94 }), { ...watcher, pre_mid: 95 }, { liveBetReady, nowMs: Date.now() })),
      Boolean(gameRolloverTrigger(makeRows({ favBid: 64, favAsk: 66 }), { ...watcher, pre_mid: 70 }, { liveBetReady, nowMs: Date.now() })),
    ""
  );
  check(
    "rollover stake is the smallest whole contract count whose price plus fee reaches $1",
    swingContracts(86, ROLLOVER_MIN_COST_CENTS) === 2 &&
      swingContracts(60, ROLLOVER_MIN_COST_CENTS) === 2 &&
      swingContracts(45, ROLLOVER_MIN_COST_CENTS) === 3,
    JSON.stringify({ at86: swingContracts(86, 100), at60: swingContracts(60, 100), at45: swingContracts(45, 100) })
  );
}

// ------------------------------------------------ per-match analyst
{
  const state = {
    p1: "Alpha One",
    p2: "Beta Two",
    score: { sets: [0, 0], games: [[0], [0]], points: [0, 0], server: 1 },
    stats: null,
    best_of: 3,
  };
  const serveMatchup = (name, opp, pct) => ({
    me: { name, serve: { overall: { serve_points_pct: pct } } },
    opp: { name: opp, serve: { overall: { serve_points_pct: pct } } },
  });
  const makeRows = (opts = {}) => [
    {
      ticker: "EM-1", event_ticker: "EM-E", player: "Alpha One", tour: "ATP", series: "KXATPMATCH",
      event_title: "Alpha One vs Beta Two", live: true, live_source: "kalshi", series_age: 10,
      bid: opts.aBid ?? 42, ask: opts.aAsk ?? 44, mid: opts.aMid ?? 43, no_ask: 58,
      start_time: opts.start || new Date(Date.now() - 5 * 60000).toISOString(), live_state: state,
      matchup: serveMatchup("Alpha One", "Beta Two", opts.serve ?? 62), live_score: "0-0",
    },
    {
      ticker: "EM-2", event_ticker: "EM-E", player: "Beta Two", tour: "ATP", series: "KXATPMATCH",
      event_title: "Alpha One vs Beta Two", live: true, live_source: "kalshi", series_age: 10,
      bid: opts.bBid ?? 56, ask: opts.bAsk ?? 58, mid: opts.bMid ?? 57, no_ask: 44,
      start_time: opts.start || new Date(Date.now() - 5 * 60000).toISOString(), live_state: state,
      matchup: serveMatchup("Beta Two", "Alpha One", opts.serve ?? 62), live_score: "0-0",
    },
  ];
  // All-data per-match strategy: strong pre-match data tilts the live win chance.
  const richMatchup = (strong, weak) => ({
    me: {
      name: strong ? "Alpha One" : "Beta Two",
      rank: strong ? 50 : 400,
      form: { string: strong ? "WWWWW" : "LLLLL" },
      overall: { matches: 30, wins: strong ? 21 : 12, win_pct: strong ? 70 : 40 },
      surface_record: { matches: 10, wins: strong ? 6 : 4, win_pct: strong ? 65 : 40 },
      matches_14d: strong ? 1 : 4,
      serve: { overall: { serve_points_pct: 62 } },
    },
    opp: {
      name: strong ? "Beta Two" : "Alpha One",
      rank: strong ? 400 : 50,
      form: { string: strong ? "LLLLL" : "WWWWW" },
      overall: { matches: 30, wins: strong ? 12 : 21, win_pct: strong ? 40 : 70 },
      surface_record: { matches: 10, wins: strong ? 4 : 6, win_pct: strong ? 40 : 65 },
      matches_14d: strong ? 4 : 1,
      serve: { overall: { serve_points_pct: 62 } },
    },
    h2h: strong ? { me: 3, opp: 1, total: 4 } : { me: 1, opp: 3, total: 4 },
  });
  const strongRows = (opts = {}) =>
    makeRows({ aBid: 56, aAsk: 57, aMid: 56.5, bBid: 43, bAsk: 44, bMid: 43.5, ...opts }).map((row, index) => ({
      ...row,
      matchup: richMatchup(index === 0, index === 1),
    }));
  const fairRes = analyzeLiveMatch(makeRows(), { liveBetReady, nowMs: Date.now() });
  check(
    "analyst does not bet when the market is fairly priced (no fake edge)",
    fairRes.bet === null && fairRes.analysis.strategy === "wait",
    JSON.stringify(fairRes.analysis)
  );
  const valuePick = analyzeLiveMatch(strongRows(), { liveBetReady, nowMs: Date.now() }).bet;
  check(
    "analyst bets the side with the best edge after fee",
    Boolean(valuePick) && valuePick.rule === ANALYST_RULE && valuePick.side === "yes" &&
      valuePick.ticker === "EM-1" && valuePick.reason === "value" && valuePick.strategy === "leader_hold" &&
      valuePick.edge >= 0 && valuePick.price_cents === 57 && valuePick.contracts === swingContracts(57, 100) &&
      Math.abs(valuePick.model_prob - 0.595) < 1e-6,
    JSON.stringify(valuePick)
  );
  const favRef = { market_ticker: "EM-1", player: "Alpha One", pre_mid: 70 };
  const dipPick = analyzeLiveMatch(strongRows(), { liveBetReady, nowMs: Date.now(), favRef }).bet;
  check(
    "analyst picks the dip swing exit for a dipped pre-match favourite with positive edge",
    Boolean(dipPick) && dipPick.strategy === "favourite_dip_swing" && dipPick.exit_policy === "take_profit_40c",
    JSON.stringify(dipPick)
  );
  const favHoldPick = analyzeLiveMatch(strongRows(), {
    liveBetReady,
    nowMs: Date.now(),
    favRef: { ...favRef, pre_mid: 50 },
  }).bet;
  check(
    "analyst holds a pre-match favourite with positive edge when there is no dip",
    Boolean(favHoldPick) && favHoldPick.strategy === "favourite_hold" && favHoldPick.exit_policy === "hold",
    JSON.stringify(favHoldPick)
  );
  const tiltedRows = makeRows().map((row, index) => ({
    ...row,
    matchup: richMatchup(index === 0, index === 1),
  }));
  const tiltedPick = analyzeLiveMatch(tiltedRows, { liveBetReady, nowMs: Date.now() }).bet;
  check(
    "analyst caps the match data tilt to 3c around the live market chance",
    strengthTilt(tiltedRows[0], tiltedRows[1]) > 0.1 &&
      Boolean(tiltedPick) && tiltedPick.ticker === "EM-1" &&
      tiltedPick.strength_tilt > 0.1 && Math.abs(tiltedPick.model_prob - 0.46) < 1e-6 &&
      tiltedPick.score_prob !== tiltedPick.model_prob && tiltedPick.strategy === "comeback_value",
    JSON.stringify({ tilt: strengthTilt(tiltedRows[0], tiltedRows[1]), pick: tiltedPick })
  );
  const comebackRows = makeRows({ aBid: 18, aAsk: 19, aMid: 18.5, bBid: 80, bAsk: 82, bMid: 81 }).map((row, index) => ({
    ...row,
    matchup: richMatchup(index === 0, index === 1),
  }));
  const comebackPick = analyzeLiveMatch(comebackRows, { liveBetReady, nowMs: Date.now() }).bet;
  check(
    "analyst backs the cheaper side only when its market-anchored chance still beats the ask and fee",
    Boolean(comebackPick) && comebackPick.ticker === "EM-1" &&
      comebackPick.strategy === "comeback_value" && comebackPick.model_prob < 0.5 &&
      comebackPick.edge >= 0,
    JSON.stringify(comebackPick)
  );
  const minusFive = new Date(Date.now() - 5 * 60000).toISOString();
  const minusTwentyFive = new Date(Date.now() - 25 * 60000).toISOString();
  const fairRows = (start) => makeRows({ aBid: 49, aAsk: 51, aMid: 50, bBid: 49, bAsk: 51, bMid: 50, serve: 50, start });
  const waitRes = analyzeLiveMatch(fairRows(minusFive), { liveBetReady, nowMs: Date.now() });
  const lateRes = analyzeLiveMatch(fairRows(minusTwentyFive), { liveBetReady, nowMs: Date.now() });
  check(
    "analyst waits when there is no positive edge, even after 20 minutes in play",
    EVERY_MATCH_FALLBACK_MINUTES === 20 &&
      Boolean(waitRes) && waitRes.bet === null && waitRes.analysis.strategy === "wait" &&
      Boolean(lateRes) && lateRes.bet === null && lateRes.analysis.strategy === "wait",
    JSON.stringify({ wait: waitRes, late: lateRes })
  );
  check(
    "analyst skips a wide spread, doubles and a stale quote",
    analyzeLiveMatch(makeRows({ aBid: 30, aAsk: 45 }), { liveBetReady, nowMs: Date.now() })?.bet === null &&
      analyzeLiveMatch(makeRows().map((row) => ({ ...row, series: "KXATPCHALLENGERDOUBLES" })), { liveBetReady, nowMs: Date.now() }) === null &&
      analyzeLiveMatch(makeRows().map((row) => ({ ...row, series_age: 300 })), { liveBetReady, nowMs: Date.now() }) === null,
    ""
  );

  // A new live market without a live score is still analysed from its live
  // price and match data, once a confirmed live source and fresh price exist.
  const noScoreRows = makeRows().map((row, index) => ({
    ...row,
    live_state: null,
    live_score: null,
    live_source: "started",
    matchup: richMatchup(index === 0, index === 1),
  }));
  const noScoreRes = analyzeLiveMatch(noScoreRows, { liveBetReady, nowMs: Date.now() });
  check(
    "analyst analyses a new live market without a live score from the live price and match data",
    Boolean(noScoreRes && noScoreRes.bet) && noScoreRes.bet.rule === ANALYST_RULE &&
      noScoreRes.bet.ticker === "EM-1" && noScoreRes.analysis.strategy === "comeback_value" &&
      noScoreRes.bet.model_prob > noScoreRes.bet.score_prob && noScoreRes.bet.edge >= 0 &&
      analyzeLiveMatch(
        noScoreRows.map((row) => ({ ...row, live_source: "window" })),
        { liveBetReady, nowMs: Date.now() }
      ) === null,
    JSON.stringify(noScoreRes)
  );

  // Optional AI analyst: uses the model pick when configured, falls back otherwise.
  const aiEnv = {
    ANALYST_AI_KEY: "test-key",
    ANALYST_AI_URL: "https://example.test/v1/chat/completions",
    ANALYST_AI_MODEL: "test-model",
  };
  const aiReply = (content) => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }),
  });
  const aiPick = await aiAnalyzeLiveMatch(strongRows(), {
    liveBetReady,
    nowMs: Date.now(),
    env: aiEnv,
    fetchFn: async () =>
      aiReply({ player: "Alpha One", strategy: "leader_hold", exit: "hold", confidence: 0.7, reason: "test pick" }),
  });
  check(
    "AI analyst bets the player and strategy the model chooses when the bet has a positive edge",
    Boolean(aiPick && aiPick.bet) && aiPick.bet.rule === ANALYST_AI_RULE && aiPick.bet.ticker === "EM-1" &&
      aiPick.bet.player === "Alpha One" && aiPick.bet.strategy === "leader_hold" && aiPick.bet.exit_policy === "hold" &&
      aiPick.bet.edge >= 0 && aiPick.analysis.source === "ai" && aiPick.analysis.ai_reason === "test pick",
    JSON.stringify(aiPick)
  );
  const negativeAi = await aiAnalyzeLiveMatch(makeRows(), {
    liveBetReady,
    nowMs: Date.now(),
    env: aiEnv,
    fetchFn: async () =>
      aiReply({ player: "Beta Two", strategy: "leader_hold", exit: "hold", confidence: 0.7, reason: "no edge" }),
  });
  check(
    "AI analyst refuses a pick without a positive edge after fee",
    Boolean(negativeAi) && negativeAi.bet === null,
    JSON.stringify(negativeAi)
  );
  const chatQuant = analyzeLiveMatch(strongRows(), { liveBetReady, nowMs: Date.now() });
  const chatPick = applyChatPick(
    strongRows(),
    { player: "Alpha One", strategy: "leader_hold", exit: "hold", confidence: 0.6, reason: "chat test" },
    chatQuant,
    { liveBetReady, nowMs: Date.now() }
  );
  check(
    "chat analyst uses the pick posted in chat with its rule and safety limits",
    Boolean(chatPick && chatPick.bet) && chatPick.bet.rule === CHAT_ANALYST_RULE && chatPick.bet.ticker === "EM-1" &&
      chatPick.bet.strategy === "leader_hold" && chatPick.bet.exit_policy === "hold" &&
      chatPick.analysis.source === "chat" && chatPick.analysis.ai_reason === "chat test",
    JSON.stringify(chatPick)
  );
  const aiFallback = await aiAnalyzeLiveMatch(strongRows(), {
    liveBetReady,
    nowMs: Date.now(),
    env: aiEnv,
    fetchFn: async () => {
      throw new Error("network down");
    },
  });
  const aiOff = await aiAnalyzeLiveMatch(strongRows(), { liveBetReady, nowMs: Date.now(), env: {} });
  check(
    "AI analyst falls back to the statistical analyst when the model call fails or no key is set",
    Boolean(aiFallback && aiFallback.bet) && aiFallback.bet.rule === ANALYST_RULE && aiFallback.bet.ticker === "EM-1" &&
      aiFallback.analysis.strategy === "leader_hold" && aiOff?.bet?.rule === ANALYST_RULE,
    JSON.stringify({ fallback: aiFallback, off: aiOff })
  );
}

// ------------------------------------------------ analyst bet learning stats
{
  const env = freshDb("/tmp/site-priority0-analyst-learning.db");
  await ensureSchema(env);
  const insert = `INSERT INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player, side, price, contracts, cost, fee, model_prob, edge, status, payout, pnl, settled_at, model_version, is_live, strategy, score_prob, strength_tilt)
    VALUES (?, ?, ?, ?, ?, ?, 'yes', 0.6, 1, 0.6, 0.02, ?, 0.05, ?, ?, ?, ?, 'live_match_analyst_v1', 1, ?, ?, ?)`;
  const row = (ticker, strategy, model, score, tilt, status, payout, pnl) => [
    "2026-12-21T00:00:00Z",
    `E-${ticker}`,
    ticker,
    "ATP",
    "A vs B",
    "A",
    model,
    status,
    payout,
    pnl,
    "2026-12-21T01:00:00Z",
    strategy,
    score,
    tilt,
  ];
  // leader_hold with positive tilt: one win, one loss; score-only said 50%, tilt moved it to 54%.
  await run(env, insert, row("L1", "leader_hold", 0.54, 0.5, 0.04, "settled", 1, 0.38));
  await run(env, insert, row("L2", "leader_hold", 0.54, 0.5, 0.04, "settled", 0, -0.62));
  // best_price_fallback with zero tilt: one win.
  await run(env, insert, row("F1", "best_price_fallback", 0.55, 0.55, 0, "settled", 1, 0.38));
  // a sold dip swing counts for profit only, not for the win chance check.
  await run(env, insert, row("D1", "favourite_dip_swing", 0.6, 0.52, 0.08, "sold", 0.95, 0.33));
  const st = await buildState(env, { counts: {}, matches: [], news: [] });
  const strat = Object.fromEntries((st.strategy_stats || []).map((item) => [item.strategy, item]));
  const tilt = Object.fromEntries((st.tilt_buckets || []).map((item) => [item.label, item]));
  const cal = (st.analyst_calibration || [])[0];
  const hold = strat.leader_hold;
  check(
    "learning stats group analyst bets by strategy with win rate, profit and chance error",
    Boolean(hold) && hold.n === 2 && hold.wins === 1 && hold.actual === 0.5 && hold.avg_model === 0.54 &&
      hold.avg_score === 0.5 && hold.avg_tilt === 0.04 && hold.brier_model === 0.2516 && hold.brier_score === 0.25 &&
      hold.pnl === -0.24 && hold.roi === -0.1935 &&
      strat.best_price_fallback?.n === 1 && strat.best_price_fallback?.actual === 1 &&
      strat.favourite_dip_swing?.n === 0 && strat.favourite_dip_swing?.closed === 1 && strat.favourite_dip_swing?.pnl === 0.33,
    JSON.stringify(st.strategy_stats)
  );
  check(
    "learning stats bucket analyst bets by strength tilt and compare score-only chance with the tilted chance",
    Boolean(tilt["0 to +5c"]) && tilt["0 to +5c"].n === 2 && tilt["0 to +5c"].avg_tilt === 0.04 &&
      tilt["0 to +5c"].avg_score === 0.5 && tilt["0 to +5c"].avg_model === 0.54 && tilt["0 to +5c"].actual === 0.5 &&
      tilt["0"]?.n === 1 && tilt["0"]?.actual === 1 && tilt["+5c or more"]?.closed === 1 &&
      Boolean(cal) && cal.label === "50-60%" && cal.n === 3 && cal.predicted === 0.5433 &&
      cal.score_predicted === 0.5167 && cal.actual === 0.6667 &&
      st.learning.analyst_samples === 3 && st.learning.analyst_brier === 0.2352 &&
      st.learning.analyst_score_samples === 3 && st.learning.analyst_score_brier === 0.2342,
    JSON.stringify({ tilt: st.tilt_buckets, cal: st.analyst_calibration, learning: st.learning })
  );
}

// ------------------------------------------------ BTC 15-minute analyst
{
  const market = {
    ticker: "KXBTC15M-26DEC210530-30",
    event_ticker: "KXBTC15M-26DEC210530",
    status: "active",
    title: "BTC price up in next 15 mins?",
    yes_bid_dollars: "0.92",
    yes_ask_dollars: "0.94",
    floor_strike: 45140.17,
    open_time: "2026-12-21T10:15:00Z",
    close_time: "2026-12-21T10:30:00Z",
  };
  const nowMs = Date.parse("2026-12-21T10:27:30Z");
  const quote = btcQuoteFromMarket(market, nowMs);
  const win = pickBtcWindow(
    [
      { ...market, ticker: "NEXT", open_time: "2026-12-21T10:30:00Z", close_time: "2026-12-21T10:45:00Z" },
      market,
    ],
    nowMs
  );
  check(
    "btcQuoteFromMarket and pickBtcWindow read the current 15-minute window",
    Boolean(quote) && quote.ask === 94 && quote.bid === 92 && quote.minutes_left === 2.5 && quote.spread === 2 &&
      Boolean(win) && win.ticker === market.ticker,
    JSON.stringify({ quote, win })
  );
  const res = btc15mEntry({ market, nowMs });
  const bet = res && res.bet;
  check(
    "BTC late-favourite entry buys YES in the last 3 minutes at 92c+ mid and 95c or less ask, with a €2.50 minimum stake",
    Boolean(res) && Boolean(bet) && bet.rule === BTC15M_RULE && bet.tour === "BTC" && bet.side === "yes" &&
      BTC15M_MIN_COST_CENTS === 250 && bet.contracts === 3 && bet.price === 0.94 && bet.price_cents === 94 &&
      bet.cost === 2.82 && bet.fee === 0.02 &&
      bet.strategy === "btc_late_fav_yes" && bet.model_prob === 0.93 && bet.score_prob === 0.93 &&
      bet.strength_tilt === null && bet.reason === "late_favorite" && bet.event_ticker === "KXBTC15M-26DEC210530",
    JSON.stringify({ res })
  );
  const small = btc15mEntry({ market, nowMs, bankroll: 16.89 });
  const smallBet = small && small.bet;
  check(
    "BTC stake keeps the €2.50 minimum when cash is low: $16.89 buys 3 contracts at 94c",
    Boolean(smallBet) && smallBet.contracts === 3 && smallBet.cost === 2.82 && smallBet.fee === 0.02,
    JSON.stringify({ small })
  );
  const liveTick = btc15mEntry({ market, nowMs: Date.parse("2026-12-21T10:28:05Z") });
  check(
    "BTC late-favourite entry also fires on the live :05 tick near the 2-minute mark",
    Boolean(liveTick) && Boolean(liveTick.bet) && liveTick.bet.strategy === "btc_late_fav_yes",
    JSON.stringify({ liveTick })
  );
  const scaled = btc15mEntry({ market, nowMs, bankroll: 100 });
  const scaledBet = scaled && scaled.bet;
  check(
    "BTC stake grows with bankroll: $100 cash targets $10 and buys 10 contracts at 94c",
    Boolean(scaledBet) && scaledBet.contracts === 10 && scaledBet.cost === 9.4 && scaledBet.fee === 0.04,
    JSON.stringify({ scaled })
  );
  const lowMid = btc15mEntry({ market: { ...market, yes_bid_dollars: "0.90", yes_ask_dollars: "0.92" }, nowMs });
  const early = btc15mEntry({ market, nowMs: Date.parse("2026-12-21T10:20:00Z") });
  const late = btc15mEntry({ market, nowMs: Date.parse("2026-12-21T10:29:30Z") });
  const expensive = btc15mEntry({ market: { ...market, yes_bid_dollars: "0.95", yes_ask_dollars: "0.96" }, nowMs });
  const wide = btc15mEntry({
    market: { ...market, yes_bid_dollars: "0.90", yes_ask_dollars: "0.97" },
    nowMs,
  });
  const noStrike = btc15mEntry({ market: { ...market, floor_strike: null }, nowMs });
  const stale = btc15mEntry({ market, nowMs, quoteAgeSeconds: 121 });
  check(
    "BTC late-favourite entry waits below 92c, outside 2-3 min, above 95c or on bad quotes",
    Boolean(lowMid) && lowMid.bet === null && lowMid.analysis.strategy === "wait" &&
      Boolean(early) && early.bet === null && early.analysis.strategy === "wait" &&
      Boolean(late) && late.bet === null && late.analysis.strategy === "wait" &&
      Boolean(expensive) && expensive.bet === null && expensive.analysis.strategy === "wait" &&
      wide === null && noStrike === null && stale === null,
    JSON.stringify({ lowMid, early, late, expensive, wide, noStrike, stale })
  );
}

// ------------------------------------------------ BTC 15-minute learning stats
{
  const env = freshDb("/tmp/site-priority0-btc-learning.db");
  await ensureSchema(env);
  const insertBtc = `INSERT INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player, side, price, contracts, cost, fee, model_prob, edge, status, payout, pnl, settled_at, model_version, is_live, strategy, score_prob, strength_tilt)
    VALUES (?, ?, ?, 'BTC', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'btc15m_spot_edge_v1', 1, ?, ?, NULL)`;
  // YES win: model 80% vs market 61%, 2 contracts, +$0.72.
  await run(env, insertBtc, [
    "2026-12-21T10:20:00Z", "KXBTC15M-26DEC210530", "KXBTC15M-26DEC210530-30", "BTC 15m Up/Down closes 10:30 UTC",
    "BTC Up", "yes", 0.62, 2, 1.24, 0.04, 0.8, 0.16, "settled", 2, 0.72, "2026-12-21T10:31:00Z", "btc_spot_edge_yes", 0.61,
  ]);
  // NO loss: model 55% vs market 60%, 3 contracts, -$1.34.
  await run(env, insertBtc, [
    "2026-12-21T10:20:00Z", "KXBTC15M-26DEC210545", "KXBTC15M-26DEC210545-45", "BTC 15m Up/Down closes 10:45 UTC",
    "BTC Down", "no", 0.43, 3, 1.29, 0.05, 0.55, 0.1, "settled", 0, -1.34, "2026-12-21T10:46:00Z", "btc_spot_edge_no", 0.6,
  ]);
  const st = await buildState(env, { counts: {}, matches: [], news: [] });
  const btc = Object.fromEntries((st.btc_stats || []).map((item) => [item.strategy, item]));
  const up = btc.btc_spot_edge_yes;
  const down = btc.btc_spot_edge_no;
  const cal = st.btc_calibration || [];
  check(
    "BTC learning stats are kept apart from the tennis analyst and compare model with market chance",
    Boolean(up) && up.n === 1 && up.actual === 1 && up.avg_model === 0.8 && up.avg_score === 0.61 &&
      up.brier_model === 0.04 && up.brier_score === 0.1521 && up.pnl === 0.72 && up.closed === 1 &&
      Boolean(down) && down.n === 1 && down.actual === 0 && down.avg_model === 0.55 && down.avg_score === 0.6 &&
      down.brier_model === 0.3025 && down.brier_score === 0.36 && down.pnl === -1.34 &&
      (st.strategy_stats || []).length === 0 && (st.analyst_calibration || []).length === 0 &&
      cal.length === 2 && cal[0].label === "50-60%" && cal[0].n === 1 && cal[0].predicted === 0.55 &&
      cal[0].market_predicted === 0.6 && cal[0].actual === 0 &&
      cal[1].label === "80-90%" && cal[1].predicted === 0.8 && cal[1].market_predicted === 0.61 && cal[1].actual === 1 &&
      st.learning.btc_samples === 2 && st.learning.btc_brier === 0.1713 && st.learning.btc_market_brier === 0.2561,
    JSON.stringify({ btc: st.btc_stats, cal, learning: st.learning, strat: st.strategy_stats })
  );
}

console.log(problems.length ? `\n${problems.length} FAILED` : "\nALL PRIORITY 0 CHECKS PASSED");
process.exit(problems.length ? 1 : 0);
