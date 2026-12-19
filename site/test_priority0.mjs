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
import { liveBetReady } from "./livefeed.js";
import {
  LIVE_HIGH_FAV_BETS_ENABLED,
  PAPER_GULIN_DOUBLES_RULE,
  PAPER_GULIN_RULE,
  PAPER_LIVE_HIGH_FAV_RULE,
  PAPER_LIVE_SCORE_RULE,
  PAPER_SWING_DROP_CENTS,
  PAPER_SWING_HOLD_MINUTES,
  PAPER_SWING_LEGACY_RULES,
  PAPER_SWING_LOOKBACK_MINUTES,
  PAPER_SWING_MAX_ENTRY_CENTS,
  PAPER_SWING_RULE,
  PAPER_UNDERDOG_RULE,
  PREMATCH_BETS_ENABLED,
} from "./config.js";
import { gulinTrigger, paperAddonResult, prematchFavorite } from "./paper_addons.js";
import { collectSwingEntries, swingCandidate, swingContractSize, swingDiagnostics } from "./swing.js";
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
  check(
    "bets allow a pre-match bet and a live bet on the same market",
    Number(pre.meta.changes) === 1 && Number(live.meta.changes) === 1 && Number(dup.meta.changes) === 0,
    JSON.stringify({ pre: pre.meta.changes, live: live.meta.changes, dup: dup.meta.changes })
  );
  const rows = await all(env, "SELECT * FROM bets ORDER BY id");
  const keys = rows.map((row) => betEventKey(row.market_ticker, row.is_live));
  const plan = rebuildLedger({ bets: rows });
  check(
    "pre-match and live bets on one market keep separate ledger keys and balanced cash",
    keys.length === 2 &&
      keys[0] === "bet:KXTEST-2-A" &&
      keys[1] === "bet:KXTEST-2-A:live" &&
      new Set(keys).size === 2 &&
      plan.rows.length === 2 &&
      plan.rows.every((row) => row.kind === "bet") &&
      plan.finalCash === 16.76,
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
}

// ------------------------------------------------------ paper live swing
{
  const liveSwing = {
    ticker: "KXATPCHALLENGERMATCH-26DEC18AAA-B",
    event_ticker: "KXATPCHALLENGERMATCH-26DEC18AAA",
    series: "KXATPCHALLENGERMATCH",
    tour: "ATP",
    event_title: "A Player vs B Player",
    player: "A Player",
    live: true,
    live_source: "kalshi",
    series_age: 30,
    bid: 20,
    ask: 22,
    no_ask: 78,
    mid: 21,
    swing_10m: -25,
    minutes_to_end: 120,
    model_prob: 0.4,
  };
  check(
    "live dip swing uses a 25c drop over 45 minutes, a 90-minute hold and a 30c entry cap",
    PAPER_SWING_DROP_CENTS === 25 && PAPER_SWING_MAX_ENTRY_CENTS === 30 && PAPER_SWING_LOOKBACK_MINUTES === 45 &&
      PAPER_SWING_HOLD_MINUTES === 90 &&
      PAPER_SWING_RULE.includes("_45m_") && PAPER_SWING_RULE.includes("_hold90_") &&
      PAPER_SWING_LEGACY_RULES.includes("live_swing_drop20_entry30_10m_hold60_v2") &&
      PAPER_SWING_LEGACY_RULES.includes("live_swing_drop20_entry30_45m_hold60_v3"),
    JSON.stringify({ drop: PAPER_SWING_DROP_CENTS, maxEntry: PAPER_SWING_MAX_ENTRY_CENTS, hold: PAPER_SWING_HOLD_MINUTES })
  );
  const drop = swingCandidate(liveSwing);
  check(
    "a live 25c drop over 45 minutes buys YES at the ask",
    Boolean(drop) && drop.side === "yes" && drop.price_cents === 22 && drop.price === 0.22 && drop.contracts === 1 && drop.fee === 0.02 && drop.cost === 0.22,
    JSON.stringify(drop)
  );
  const riseRow = { ...liveSwing, ticker: "KXATPCHALLENGERMATCH-26DEC18AAA-A", player: "B Player", bid: 72, ask: 74, no_ask: 28, mid: 73, swing_10m: 25 };
  const rise = swingCandidate(riseRow);
  check(
    "a live 25c rise over 45 minutes buys NO at 100 - YES bid",
    Boolean(rise) && rise.side === "no" && rise.price_cents === 28 && rise.price === 0.28,
    JSON.stringify(rise)
  );
  check(
    "swing entries need a live confirmed source, fresh price and small spread",
    swingCandidate({ ...liveSwing, live: false }) === null &&
      swingCandidate({ ...liveSwing, live_source: "window" }) === null &&
      swingCandidate({ ...liveSwing, series_age: 121 }) === null &&
      swingCandidate({ ...liveSwing, bid: 39, ask: 45 }) === null,
    ""
  );
  const edgeEntry = swingCandidate({ ...liveSwing, bid: 28, ask: 30, mid: 29, swing_10m: -25 });
  check(
    "swing entries need a 25c move, a price of 30c or less and 90 minutes left",
    swingCandidate({ ...liveSwing, swing_10m: -24 }) === null &&
      swingCandidate({ ...liveSwing, swing_10m: null }) === null &&
      swingCandidate({ ...liveSwing, bid: 29, ask: 31, mid: 30, swing_10m: -25 }) === null &&
      Boolean(edgeEntry) && edgeEntry.price_cents === 30 &&
      swingCandidate({ ...liveSwing, minutes_to_end: 45 }) === null &&
      swingCandidate({ ...liveSwing, minutes_to_end: null }) === null,
    JSON.stringify({ edgeEntry })
  );
  check(
    "swing entries include ITF singles and skip doubles",
    swingCandidate({ ...liveSwing, series: "KXATPCHALLENGERDOUBLES" }) === null &&
      swingCandidate({ ...liveSwing, series: "KXATPDOUBLES" }) === null &&
      Boolean(swingCandidate({ ...liveSwing, series: "KXITFMATCH" })) &&
      Boolean(swingCandidate({ ...liveSwing, series: "KXITFWMATCH" })),
    ""
  );
  const rows = [
    liveSwing,
    { ...liveSwing, ticker: "KXATPCHALLENGERMATCH-26DEC18AAA-A", player: "B Player", bid: 80, ask: 82, no_ask: 20, mid: 81, swing_10m: 30 },
    { ...liveSwing, ticker: "OTHER-1", event_ticker: "OTHER", player: "C Player", swing_10m: -40 },
  ];
  const picked = collectSwingEntries(rows);
  check(
    "swing entry picker allows one trade per match and picks the cheaper side",
    picked.length === 2 &&
      picked.filter((item) => item.event_ticker === liveSwing.event_ticker).length === 1 &&
      picked.find((item) => item.event_ticker === liveSwing.event_ticker).price_cents === 20 &&
      picked.find((item) => item.event_ticker === liveSwing.event_ticker).side === "no" &&
      picked[0].event_ticker === "OTHER",
    JSON.stringify(picked.map((item) => [item.event_ticker, item.side, item.price_cents]))
  );
  check(
    "swing entry picker keeps matches that already have a bet and respects the limit",
    collectSwingEntries(rows, { limit: 5 }).length === 2 &&
      collectSwingEntries(rows, { limit: 1 })[0].event_ticker === "OTHER",
    ""
  );
  check(
    "swing size scales by $20 of equity and caps growth at the high-water mark",
    swingContractSize(20, { peakEquity: 20, lastContracts: 1 }).contracts === 1 &&
      swingContractSize(39.99, { peakEquity: 39.99, lastContracts: 1 }).contracts === 1 &&
      swingContractSize(40, { peakEquity: 39.99, lastContracts: 1 }).contracts === 2 &&
      swingContractSize(60, { peakEquity: 40, lastContracts: 2 }).contracts === 3 &&
      swingContractSize(41, { peakEquity: 60, lastContracts: 3 }).contracts === 2 &&
      swingContractSize(40, { peakEquity: 60, lastContracts: 1 }).contracts === 1 &&
      swingContractSize(59, { peakEquity: 60, lastContracts: 1 }).contracts === 1 &&
      swingContractSize(60, { peakEquity: 60, lastContracts: 1 }).contracts === 1 &&
      swingContractSize(60.01, { peakEquity: 60, lastContracts: 1 }).contracts === 3 &&
      swingContractSize(50, { peakEquity: 60, lastContracts: 2 }).peak_equity === 60,
    JSON.stringify({
      at40: swingContractSize(40, { peakEquity: 39.99, lastContracts: 1 }),
      drawdown: swingContractSize(41, { peakEquity: 60, lastContracts: 3 }),
      reHigh: swingContractSize(60.01, { peakEquity: 60, lastContracts: 1 }),
    })
  );
  const threeUp = swingCandidate(liveSwing, 3);
  check(
    "swing candidate uses the scaled contract count for cost and fee",
    Boolean(threeUp) && threeUp.contracts === 3 && threeUp.cost === 0.66 && threeUp.fee === 0.04,
    JSON.stringify(threeUp)
  );
  check(
    "swing entry picker passes the scaled contract count",
    collectSwingEntries(rows, { contracts: 2 }).every((item) => item.contracts === 2 && Math.abs(item.cost - 2 * item.price) < 1e-9),
    JSON.stringify(collectSwingEntries(rows, { contracts: 2 }).map((item) => [item.contracts, item.cost]))
  );
  const diag = swingDiagnostics([
    liveSwing,
    { ...liveSwing, ticker: "X1", live: false },
    { ...liveSwing, ticker: "X2", bid: 10, ask: 17 },
    { ...liveSwing, ticker: "X3", swing_10m: -5 },
    { ...liveSwing, ticker: "X4", bid: 40, ask: 42, mid: 41 },
    { ...liveSwing, ticker: "X5", minutes_to_end: 30 },
    { ...liveSwing, ticker: "X6", series: "KXATPCHALLENGERDOUBLES" },
  ]);
  check(
    "swing diagnostics count each failed filter once",
    diag.live === 6 && diag.eligible === 6 && diag.other_series === 1 && diag.pass === 1 &&
      diag.not_live === 1 && diag.spread === 1 && diag.move === 1 && diag.price === 1 && diag.time === 1,
    JSON.stringify(diag)
  );
  const nowSeconds = Date.parse("2026-12-18T12:00:00Z") / 1000;
  const swingBet = {
    created_at: "2026-12-18T10:55:00Z",
    side: "yes",
    price: 0.42,
    contracts: 1,
    cost: 0.42,
    fee: 0.02,
    last_cents: 42,
    peak_cents: 42,
    model_version: PAPER_SWING_RULE,
    is_live: 1,
  };
  const hold = exitDecision({ ...swingBet, created_at: "2026-12-18T11:30:00Z" }, { bid: 48, ask: 49 }, null, nowSeconds);
  check("a v4 swing trade holds until 90 minutes pass", hold.sell === false && hold.reason === `swing hold 90m`, JSON.stringify(hold));
  const sixty = exitDecision(swingBet, { bid: 48, ask: 49 }, null, nowSeconds);
  check("a v4 swing trade still holds at 65 minutes", sixty.sell === false && sixty.reason === `swing hold 90m`, JSON.stringify(sixty));
  const sell = exitDecision({ ...swingBet, created_at: "2026-12-18T10:25:00Z" }, { bid: 48, ask: 49 }, null, nowSeconds);
  const expectedFee = Math.ceil(0.07 * 0.48 * 0.52 * 100) / 100;
  check(
    "a v4 swing trade sells at the bid after 90 minutes",
    sell.sell === true && sell.cents === 48 && sell.value === 0.48 && Math.abs(sell.pnl - (0.48 - 0.42 - 0.02)) < 1e-9 && expectedFee > 0 &&
      sell.reason === "swing 90m exit",
    JSON.stringify(sell)
  );
  const v3Sell = exitDecision({ ...swingBet, model_version: PAPER_SWING_LEGACY_RULES[2] }, { bid: 48, ask: 49 }, null, nowSeconds);
  check("old v3 swing bets keep the 60-minute hold", v3Sell.sell === true && v3Sell.reason === "swing 60m exit", JSON.stringify(v3Sell));
  const legacySell = exitDecision(
    { ...swingBet, model_version: PAPER_SWING_LEGACY_RULES[0] },
    { bid: 48, ask: 49 },
    null,
    nowSeconds
  );
  check(
    "old v1 swing bets still use the swing exit rule",
    legacySell.sell === true && legacySell.cents === 48,
    JSON.stringify(legacySell)
  );
  const noSell = exitDecision({ ...swingBet, side: "no", created_at: "2026-12-18T10:25:00Z" }, { bid: 65, ask: 68 }, null, nowSeconds);
  check("a NO swing trade sells at the NO bid (100 - YES ask)", noSell.sell === true && noSell.cents === 32, JSON.stringify(noSell));
  const wide = exitDecision({ ...swingBet, created_at: "2026-12-18T10:25:00Z" }, { bid: 40, ask: 48 }, null, nowSeconds);
  check("a swing trade waits out a wide spread", wide.sell === false && wide.reason === "swing waiting for spread", JSON.stringify(wide));
  const missing = exitDecision(swingBet, null, null, nowSeconds);
  check("a swing trade waits when the quote is missing", missing.sell === false && missing.cents === null, JSON.stringify(missing));
  const early = { ...swingBet, created_at: "2026-12-18T11:55:00Z" };
  const tp = exitDecision(early, { bid: 82, ask: 83 }, null, nowSeconds);
  check(
    "a swing trade takes profit at +40c before 90 minutes",
    tp.sell === true && tp.cents === 82 && tp.reason === "swing take profit +40c",
    JSON.stringify(tp)
  );
  const belowTp = exitDecision(early, { bid: 81, ask: 82 }, null, nowSeconds);
  check("a swing trade does not take profit below +40c", belowTp.sell === false && belowTp.reason === "swing hold 90m", JSON.stringify(belowTp));
  const tpWide = exitDecision(early, { bid: 82, ask: 90 }, null, nowSeconds);
  check("a swing trade needs a valid quote to take profit", tpWide.sell === false && tpWide.reason === "swing hold 90m", JSON.stringify(tpWide));
  const noTp = exitDecision({ ...early, side: "no" }, { bid: 17, ask: 18 }, null, nowSeconds);
  check("a NO swing trade takes profit at +40c", noTp.sell === true && noTp.cents === 82 && noTp.reason === "swing take profit +40c", JSON.stringify(noTp));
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

console.log(problems.length ? `\n${problems.length} FAILED` : "\nALL PRIORITY 0 CHECKS PASSED");
process.exit(problems.length ? 1 : 0);
