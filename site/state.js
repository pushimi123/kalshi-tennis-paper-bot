// Dashboard state, CSV export and health, all read from the database
// (Neon Postgres, or the D1 binding when no DATABASE_URL secret is set).
import {
  BOT_POLL_SECONDS,
  EVERY_MATCH_FALLBACK_MINUTES,
  EVERY_MATCH_MAX_PRICE,
  EVERY_MATCH_MAX_SPREAD,
  EVERY_MATCH_MIN_COST_CENTS,
  EVERY_MATCH_MIN_EDGE,
  EVERY_MATCH_MIN_PRICE,
  ANALYST_BETS_ENABLED,
  ANALYST_RULE,
  BETS_ENABLED,
  BTC15M_BETS_ENABLED,
  DIP_STAKE_FRACTION,
  HEAVY_DIP_ENABLED,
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
  CHAT_PICK_TTL_MIN,
  CONVICT_CONTRACTS,
  CONVICT_MIN_EDGE,
  CONVICT_MIN_MODEL_PROB,
  FLAT_CONTRACTS,
  HOLD_TO_SETTLEMENT,
  ITF_MIN_ARCHIVE_MATCHES,
  KELLY_FRACTION,
  LIVE_CASH_RESERVE,
  LIVE_GRACE_MINUTES,
  LIVE_HIGH_FAV_MAX_ASK,
  LIVE_HIGH_FAV_MAX_SPREAD,
  LIVE_HIGH_FAV_MID,
  LIVE_STARTED_MIN_MINUTES,
  LIVE_MAX_OPEN,
  LIVE_MAX_STAKE_FRACTION,
  LIVE_MIN_EDGE,
  LIVE_WINDOW_MINUTES,
  MAX_MODEL_SHIFT,
  MAX_OPEN_BETS,
  MAX_PRICE,
  MAX_STAKE_FRACTION,
  MIN_EDGE,
  MIN_MODEL_PROB,
  MIN_PRICE,
  ROLLOVER_HEAVY_PRE_MID,
  ROLLOVER_MAX_ENTRY_CENTS,
  ROLLOVER_MAX_SPREAD,
  ROLLOVER_MIN_COST_CENTS,
  ROLLOVER_MIN_ENTRY_CENTS,
  ROLLOVER_MIN_GAME_DIFF,
  ROLLOVER_MIN_PRE_MID,
  ROLLOVER_MIN_SERVE_PCT,
  ROLLOVER_RULE,
  PAPER_LIVE_SCORE_MIN_EDGE,
  PAPER_SWING_MAX_ENTRY_CENTS,
  PAPER_SWING_MAX_OPEN,
  PAPER_SWING_MAX_SPREAD,
  PAPER_SWING_MIN_COST_CENTS,
  PAPER_SWING_MIN_DROP_CENTS,
  PAPER_SWING_MIN_ENTRY_CENTS,
  PAPER_SWING_MIN_LIVE_MID,
  PAPER_SWING_MIN_PRE_MID,
  PAPER_SWING_TAKE_PROFIT_CENTS,
  PAPER_WATCHERS_ENABLED,
  PAPER_UNDERDOG_MAX_MID,
  PAPER_UNDERDOG_MIN_MID,
  PREMATCH_BETS_ENABLED,
  LIVE_HIGH_FAV_BETS_ENABLED,
  SKIP_PRICE_MAX,
  SKIP_PRICE_MIN,
  STARTING_BANKROLL,
} from "./config.js";
import { all, botSettings, ensureSchema, log, many, nowIso, round } from "./db.js";
import { SOURCES } from "./external.js";

// Dashboard matchup rows only show a few fields. Keep them compact so
// /api/state stays small and each poll sends less JSON.
function compactSide(side) {
  if (!side) return null;
  const serve = (side.serve && side.serve.overall) || {};
  const form = side.form || {};
  const news = side.news || [];
  return {
    name: side.name,
    rank: side.rank,
    rank_points: side.rank_points,
    country: side.country,
    age: side.age,
    height: side.height,
    hand: side.hand,
    overall: side.overall,
    surface_record: side.surface_record,
    serve: {
      overall: {
        serve_points_pct: serve.serve_points_pct ?? null,
        first_in_pct: serve.first_in_pct ?? null,
        bp_saved_pct: serve.bp_saved_pct ?? null,
        games_per_match: serve.games_per_match ?? null,
      },
    },
    form: { string: form.string || null },
    rest_days: side.rest_days,
    matches_14d: side.matches_14d,
    injury: Boolean(side.injury),
    news: news.length
      ? news.slice(0, 1).map((item) => ({ kind: item.kind, headline: item.headline, link: item.link || null, ts: item.ts }))
      : [],
    signals: side.signals || [],
    adjust: side.adjust,
  };
}

function compactMatchup(matchup) {
  if (!matchup) return null;
  return {
    surface: matchup.surface || null,
    me: compactSide(matchup.me),
    opp: compactSide(matchup.opp),
    h2h: matchup.h2h || { me: 0, opp: 0, total: 0 },
  };
}

export async function buildState(env, data) {
  if (!env || !env.DB) return { error: "No database: set the DATABASE_URL secret for this site" };
  await ensureSchema(env);
  // One round trip on Postgres: settings and every table the dashboard reads.
  const [
    settingRows,
    bets,
    storedRows,
    balanceRows,
    resolved,
    curveRows,
    watchlistRows,
    trackedRows,
    logRows,
    brierRows,
    liveBrierRows,
    nameCount,
    metaCount,
    surfaceCount,
    h2hCount,
    newsCount,
    recentCount,
    statsCount,
  ] = await many(env, [
    ["SELECT key, value FROM settings", []],
    ["SELECT * FROM bets ORDER BY id DESC", []],
    ["SELECT market_ticker, market_price FROM predictions", []],
    ["SELECT balance FROM ledger ORDER BY id DESC LIMIT 1", []],
    ["SELECT model_prob, market_price, market_prob, outcome FROM predictions WHERE outcome IS NOT NULL AND model_prob IS NOT NULL", []],
    ["SELECT ts, equity FROM snapshots ORDER BY id DESC LIMIT 200", []],
    [
      `SELECT market_ticker, event_title, tour, player, model_prob, market_price, close_time, updated_at
       FROM predictions WHERE outcome IS NULL AND model_prob IS NOT NULL AND market_price IS NOT NULL
       ORDER BY ABS(model_prob - market_price / 100.0) DESC LIMIT 40`,
      [],
    ],
    ["SELECT COUNT(*) AS n FROM predictions", []],
    ["SELECT ts, level, message FROM log ORDER BY id DESC LIMIT 40", []],
    [
      "SELECT AVG((model_prob - outcome) * (model_prob - outcome)) AS brier, AVG((COALESCE(market_prob, market_price / 100.0) - outcome) * (COALESCE(market_prob, market_price / 100.0) - outcome)) AS market_brier, COUNT(*) AS n FROM predictions WHERE outcome IS NOT NULL AND model_prob IS NOT NULL AND market_price IS NOT NULL",
      [],
    ],
    [
      "SELECT AVG((model_prob - outcome) * (model_prob - outcome)) AS brier, AVG((COALESCE(market_prob, market_price / 100.0) - outcome) * (COALESCE(market_prob, market_price / 100.0) - outcome)) AS market_brier, COUNT(*) AS n FROM predictions WHERE outcome IS NOT NULL AND model_prob IS NOT NULL AND market_price IS NOT NULL AND is_live = 1",
      [],
    ],
    ["SELECT COUNT(*) AS n FROM surface_names", []],
    ["SELECT COUNT(*) AS n FROM player_meta", []],
    [
      "SELECT COUNT(*) AS n FROM (SELECT player_key FROM player_stats GROUP BY player_key, tour HAVING SUM(matches) >= 8) AS surface_players",
      [],
    ],
    ["SELECT COUNT(*) AS n FROM (SELECT 1 FROM h2h_season GROUP BY a_key, b_key, tour) AS h2h_pairs", []],
    ["SELECT COUNT(*) AS n FROM player_news", []],
    ["SELECT COUNT(DISTINCT player_key) AS n FROM player_recent", []],
    ["SELECT COUNT(*) AS n FROM player_stats", []],
  ]);
  const raw = {};
  for (const row of settingRows) raw[row.key] = row.value;
  const settings = botSettings(raw);

  const closedStatus = (status) => status === "settled" || status === "sold" || status === "void";
  const openBets = bets.filter((bet) => bet.status === "open");
  const settledBets = bets.filter((bet) => closedStatus(bet.status)).slice(0, 100);
  const marks = new Map((data.matches || []).map((row) => [row.ticker, row.mid]));
  const stored = new Map(storedRows.map((row) => [row.market_ticker, row.market_price]));

  const extra = new Map((data.matches || []).map((row) => [row.ticker, row]));
  const openRows = openBets.map((bet) => {
    const price = marks.get(bet.market_ticker) ?? stored.get(bet.market_ticker) ?? bet.price * 100;
    const context = extra.get(bet.market_ticker);
    const share = bet.side === "yes" ? price / 100 : 1 - price / 100;
    const value = Number(bet.contracts) * share;
    const unrealized = round(value - bet.cost - bet.fee, 4);
    return {
      id: bet.id,
      created_at: bet.created_at,
      event_ticker: bet.event_ticker,
      market_ticker: bet.market_ticker,
      tour: bet.tour,
      event_title: bet.event_title,
      player: bet.player,
      side: bet.side,
      price: bet.price,
      contracts: bet.contracts,
      cost: bet.cost,
      fee: bet.fee,
      model_prob: bet.model_prob,
      edge: bet.edge,
      mark: round(price, 1),
      value: round(value, 4),
      unrealized,
      return_pct: bet.cost ? round(unrealized / (bet.cost + bet.fee), 4) : 0,
      surface: context ? context.surface : null,
      signals: context ? context.signals || "" : "",
      form: context ? context.form : null,
      fatigue: context ? context.fatigue : null,
      live: Boolean(bet.is_live),
    };
  });

  // Priced markets where extra data moved the model, strongest first.
  const contextMarkets = (data.matches || [])
    .filter((row) => row.model_prob !== null && row.model_prob !== undefined && row.signals)
    .sort((a, b) => Math.abs(Number(b.adj) || 0) - Math.abs(Number(a.adj) || 0))
    .slice(0, 12)
    .map((row) => ({
      market_ticker: row.ticker,
      event_title: row.event_title,
      tour: row.tour,
      player: row.player,
      model_prob: row.model_prob,
      mid: row.mid,
      surface: row.surface || null,
      tournament: row.tournament || null,
      signals: row.signals || "",
      form: row.form || null,
      fatigue: Number(row.fatigue) || 0,
      rank: row.rank === null || row.rank === undefined ? null : Number(row.rank),
      injury: Boolean(row.injury),
      adj: Number(row.adj) || 0,
    }));

  const cash = balanceRows.length ? Number(balanceRows[0].balance) : STARTING_BANKROLL;
  const exposure = round(openRows.reduce((sum, bet) => sum + bet.cost + bet.fee, 0), 4);
  const openValue = round(openRows.reduce((sum, bet) => sum + bet.value, 0), 4);
  const equity = round(cash + openValue, 4);
  const closed = bets.filter((bet) => closedStatus(bet.status));
  const realized = round(closed.reduce((sum, bet) => sum + (Number(bet.pnl) || 0), 0), 4);
  // Count every closed bet, not only the 100-row history slice shown in the
  // table, so the bankroll stats match the full ledger.
  const wins = closed.filter((bet) => Number(bet.payout) > Number(bet.cost) + Number(bet.fee)).length;
  const soldCount = closed.filter((bet) => bet.status === "sold").length;

  const totalBets = bets.length;
  const settledCount = closed.length;
  const allWins = closed.filter((bet) => Number(bet.payout) > Number(bet.cost) + Number(bet.fee)).length;
  const winRate = settledCount ? round(allWins / settledCount, 4) : null;
  // Closing line value: the side mid price when the match went live, minus the
  // entry price, in cents per contract. Only pre-match bets have a closing line.
  const clvRows = closed
    .filter((bet) => !Number(bet.is_live || 0) && bet.close_cents !== null && bet.close_cents !== undefined)
    .map((bet) => Number(bet.close_cents) - Number(bet.price) * 100);
  const clvSamples = clvRows.length;
  const clvCents = clvSamples ? round(clvRows.reduce((sum, value) => sum + value, 0) / clvSamples, 2) : null;
  const clvBeat = clvSamples ? round(clvRows.filter((value) => value > 0).length / clvSamples, 4) : null;

  // Calibration buckets are built in JS, so the same query runs on Postgres and SQLite.
  // Each bucket shows the model probability, the market probability and the actual rate.
  const buckets = new Map();
  for (const row of resolved) {
    const prob = Number(row.model_prob);
    const bucket = Math.min(9, Math.max(0, Math.floor(prob * 10)));
    if (!buckets.has(bucket)) buckets.set(bucket, { n: 0, predicted: 0, market: 0, marketN: 0, actual: 0 });
    const acc = buckets.get(bucket);
    acc.n += 1;
    acc.predicted += prob;
    acc.actual += Number(row.outcome);
    if (row.market_price !== null && row.market_price !== undefined) {
      acc.market += row.market_prob === null || row.market_prob === undefined ? Number(row.market_price) / 100 : Number(row.market_prob);
      acc.marketN += 1;
    }
  }
  const calibration = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bucket, acc]) => ({
      label: `${bucket * 10}-${bucket * 10 + 10}%`,
      n: acc.n,
      predicted: round(acc.predicted / acc.n, 4),
      market_predicted: acc.marketN ? round(acc.market / acc.marketN, 4) : null,
      actual: round(acc.actual / acc.n, 4),
    }));

  // Analyst bet learning: which strategy and which strength tilt work best.
  // Only analyst bets carry strategy, score_prob and strength_tilt. Only
  // settled bets count for the win rate and chance checks; sold bets (early
  // take-profit exits) count only for profit, not for the win chance check.
  // BTC 15-minute bets carry a btc_ strategy and tour BTC; they are counted
  // in their own block below, not in the tennis analyst stats.
  const isBtcBet = (bet) => String(bet.tour || "").toUpperCase() === "BTC" || /^btc_/.test(String(bet.strategy || ""));
  const analystBets = bets.filter((bet) => bet.strategy && !isBtcBet(bet));
  const hasNumber = (value) => value !== null && value !== undefined && Number.isFinite(Number(value));
  const settledOutcome = (bet) => {
    if (bet.status !== "settled") return null;
    const contracts = Number(bet.contracts);
    const payout = Number(bet.payout);
    if (!(contracts > 0) || !Number.isFinite(payout)) return null;
    return Math.min(1, Math.max(0, payout / contracts));
  };
  const summarizeBets = (rows) => {
    let n = 0;
    let wins = 0;
    let closed = 0;
    let staked = 0;
    let pnl = 0;
    let actualSum = 0;
    let modelSum = 0;
    let modelN = 0;
    let scoreSum = 0;
    let scoreN = 0;
    let tiltSum = 0;
    let tiltN = 0;
    let edgeSum = 0;
    let edgeN = 0;
    let brierModelSum = 0;
    let brierScoreSum = 0;
    for (const bet of rows) {
      if (closedStatus(bet.status)) {
        closed += 1;
        staked += Number(bet.cost) + Number(bet.fee);
        pnl += Number(bet.pnl) || 0;
        if (Number(bet.payout) > Number(bet.cost) + Number(bet.fee)) wins += 1;
      }
      const outcome = settledOutcome(bet);
      if (outcome === null) continue;
      n += 1;
      actualSum += outcome;
      if (hasNumber(bet.model_prob)) {
        const model = Number(bet.model_prob);
        modelSum += model;
        modelN += 1;
        brierModelSum += (model - outcome) * (model - outcome);
      }
      if (hasNumber(bet.score_prob)) {
        const score = Number(bet.score_prob);
        scoreSum += score;
        scoreN += 1;
        brierScoreSum += (score - outcome) * (score - outcome);
      }
      if (hasNumber(bet.strength_tilt)) {
        tiltSum += Number(bet.strength_tilt);
        tiltN += 1;
      }
      if (hasNumber(bet.edge)) {
        edgeSum += Number(bet.edge);
        edgeN += 1;
      }
    }
    return {
      n,
      closed,
      wins,
      win_rate: n ? round(actualSum / n, 4) : null,
      pnl: round(pnl, 4),
      staked: round(staked, 4),
      roi: staked ? round(pnl / staked, 4) : null,
      actual: n ? round(actualSum / n, 4) : null,
      avg_model: modelN ? round(modelSum / modelN, 4) : null,
      avg_score: scoreN ? round(scoreSum / scoreN, 4) : null,
      avg_tilt: tiltN ? round(tiltSum / tiltN, 4) : null,
      avg_edge: edgeN ? round(edgeSum / edgeN, 4) : null,
      brier_model: modelN ? round(brierModelSum / modelN, 4) : null,
      brier_score: scoreN ? round(brierScoreSum / scoreN, 4) : null,
    };
  };
  const strategyMap = new Map();
  for (const bet of analystBets) {
    if (!strategyMap.has(bet.strategy)) strategyMap.set(bet.strategy, []);
    strategyMap.get(bet.strategy).push(bet);
  }
  const strategyStats = [...strategyMap.entries()]
    .map(([strategy, rows]) => ({ strategy, ...summarizeBets(rows) }))
    .sort((a, b) => b.n - a.n || b.closed - a.closed || a.strategy.localeCompare(b.strategy));

  // Tilt buckets compare the tilted model chance with the score-only chance:
  // when the tilt works, the real win rate moves toward the model chance.
  const tiltLabels = ["≤ -5c", "-5c to 0", "0", "0 to +5c", "+5c or more"];
  const tiltPick = (tilt) => {
    if (tilt <= -0.05) return 0;
    if (tilt < 0) return 1;
    if (tilt === 0) return 2;
    if (tilt < 0.05) return 3;
    return 4;
  };
  const tiltRows = [[], [], [], [], []];
  for (const bet of analystBets) {
    if (!hasNumber(bet.strength_tilt)) continue;
    tiltRows[tiltPick(Number(bet.strength_tilt))].push(bet);
  }
  const tiltBuckets = tiltRows
    .map((rows, index) => ({ label: tiltLabels[index], ...summarizeBets(rows) }))
    .filter((row) => row.closed > 0 || row.n > 0);

  // Analyst bet calibration: tilted model chance, score-only chance and the
  // real win rate in each model chance bucket.
  const analystBuckets = new Map();
  for (const bet of analystBets) {
    const outcome = settledOutcome(bet);
    if (outcome === null || !hasNumber(bet.model_prob)) continue;
    const model = Number(bet.model_prob);
    const bucket = Math.min(9, Math.max(0, Math.floor(model * 10)));
    if (!analystBuckets.has(bucket)) analystBuckets.set(bucket, { n: 0, predicted: 0, score: 0, scoreN: 0, actual: 0 });
    const acc = analystBuckets.get(bucket);
    acc.n += 1;
    acc.predicted += model;
    acc.actual += outcome;
    if (hasNumber(bet.score_prob)) {
      acc.score += Number(bet.score_prob);
      acc.scoreN += 1;
    }
  }
  const analystCalibration = [...analystBuckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bucket, acc]) => ({
      label: `${bucket * 10}-${bucket * 10 + 10}%`,
      n: acc.n,
      predicted: round(acc.predicted / acc.n, 4),
      score_predicted: acc.scoreN ? round(acc.score / acc.scoreN, 4) : null,
      actual: round(acc.actual / acc.n, 4),
    }));
  let analystModelErr = 0;
  let analystModelN = 0;
  let analystScoreErr = 0;
  let analystScoreN = 0;
  for (const bet of analystBets) {
    const outcome = settledOutcome(bet);
    if (outcome === null) continue;
    if (hasNumber(bet.model_prob)) {
      const diff = Number(bet.model_prob) - outcome;
      analystModelErr += diff * diff;
      analystModelN += 1;
    }
    if (hasNumber(bet.score_prob)) {
      const diff = Number(bet.score_prob) - outcome;
      analystScoreErr += diff * diff;
      analystScoreN += 1;
    }
  }

  // BTC 15-minute bets: market chance at entry is saved as model_prob and
  // score_prob. Kept apart from the tennis analyst.
  const btcBets = bets.filter((bet) => isBtcBet(bet));
  const btcStrategyMap = new Map();
  for (const bet of btcBets) {
    const name = bet.strategy || "btc";
    if (!btcStrategyMap.has(name)) btcStrategyMap.set(name, []);
    btcStrategyMap.get(name).push(bet);
  }
  const btcStrategyStats = [...btcStrategyMap.entries()]
    .map(([strategy, rows]) => ({ strategy, ...summarizeBets(rows) }))
    .sort((a, b) => b.n - a.n || b.closed - a.closed || a.strategy.localeCompare(b.strategy));
  const btcBuckets = new Map();
  let btcModelErr = 0;
  let btcModelN = 0;
  let btcMarketErr = 0;
  let btcMarketN = 0;
  for (const bet of btcBets) {
    const outcome = settledOutcome(bet);
    if (outcome === null) continue;
    if (hasNumber(bet.model_prob)) {
      const model = Number(bet.model_prob);
      btcModelErr += (model - outcome) * (model - outcome);
      btcModelN += 1;
      const bucket = Math.min(9, Math.max(0, Math.floor(model * 10)));
      if (!btcBuckets.has(bucket)) btcBuckets.set(bucket, { n: 0, predicted: 0, market: 0, marketN: 0, actual: 0 });
      const acc = btcBuckets.get(bucket);
      acc.n += 1;
      acc.predicted += model;
      acc.actual += outcome;
      if (hasNumber(bet.score_prob)) {
        acc.market += Number(bet.score_prob);
        acc.marketN += 1;
      }
    }
    if (hasNumber(bet.score_prob)) {
      const market = Number(bet.score_prob);
      btcMarketErr += (market - outcome) * (market - outcome);
      btcMarketN += 1;
    }
  }
  const btcCalibration = [...btcBuckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bucket, acc]) => ({
      label: `${bucket * 10}-${bucket * 10 + 10}%`,
      n: acc.n,
      predicted: round(acc.predicted / acc.n, 4),
      market_predicted: acc.marketN ? round(acc.market / acc.marketN, 4) : null,
      actual: round(acc.actual / acc.n, 4),
    }));

  const brierRow = brierRows.length ? brierRows[0] : null;
  const liveBrierRow = liveBrierRows.length ? liveBrierRows[0] : null;

  const curve = curveRows.slice().reverse();

  const watchlist = watchlistRows.map((row) => ({
    ...row,
    edge: round(Number(row.model_prob) - Number(row.market_price) / 100, 4),
  }));

  const trackedRow = trackedRows.length ? trackedRows[0] : null;
  const logs = logRows;
  const skillWeight = Number(settings.skill_weight || 0);
  // Feed counts come from the live feed when it is present, so the dashboard
  // and the board never disagree between two engine steps.
  const feedCounts = (data && data.counts) || {};
  const pickCount = (name) => Number(feedCounts[name] ?? settings[name] ?? 0);
  let enrichSummaryValue = null;
  try {
    enrichSummaryValue = settings.enrich_summary ? JSON.parse(settings.enrich_summary) : null;
  } catch {
    enrichSummaryValue = null;
  }
  // One comparison row per priced match, live matches first, then by start.
  const seenMatchups = new Set();
  const matchups = (data.matches || [])
    .filter((row) => row.matchup && row.model_prob !== null && row.model_prob !== undefined)
    .slice()
    .sort(
      (a, b) =>
        Number(Boolean(b.live)) - Number(Boolean(a.live)) ||
        String(a.close_time || "").localeCompare(String(b.close_time || ""))
    )
    .filter((row) => {
      const id = row.event_ticker || row.ticker;
      if (seenMatchups.has(id)) return false;
      seenMatchups.add(id);
      return true;
    })
    .slice(0, 24)
    .map((row) => ({
      market_ticker: row.ticker,
      event_ticker: row.event_ticker,
      event_title: row.event_title,
      tour: row.tour,
      tournament: row.tournament || null,
      surface: row.matchup.surface || null,
      start_time: row.start_time || null,
      close_time: row.close_time || null,
      live: Boolean(row.live),
      live_score: row.live_score || null,
      model_prob: row.model_prob,
      market_prob: row.market_prob,
      mid: row.mid === undefined ? null : row.mid,
      signals: row.signals || "",
      adj: Number(row.adj) || 0,
      matchup: compactMatchup(row.matchup),
    }));

  const enrich = {
    available: true,
    tournaments: Number((nameCount[0] || {}).n || 0),
    profiled_players: Number((metaCount[0] || {}).n || 0),
    surface_players: Number((surfaceCount[0] || {}).n || 0),
    h2h_pairs: Number((h2hCount[0] || {}).n || 0),
    news_flags: Number((newsCount[0] || {}).n || 0),
    players_with_results: Number((recentCount[0] || {}).n || 0),
    stats_rows: Number((statsCount[0] || {}).n || 0),
    last_update: settings.enrich_last || null,
    summary: enrichSummaryValue,
    sources: SOURCES,
  };
  const surfaceKnown = pickCount("surface_known");
  const signalMarkets = pickCount("signal_markets");

  return {
    now: nowIso(),
    paper: true,
    paused: settings.paused === "1",
    bot: {
      last_cycle: settings.last_cycle || null,
      cycles: Number(settings.cycles || 0),
      open_markets: Number(feedCounts.match_markets ?? settings.open_markets ?? 0),
      open_events: Number(feedCounts.match_events ?? settings.open_events ?? 0),
      live_markets: pickCount("live_markets"),
      live_events: pickCount("live_events"),
      live_feed: settings.live_feed || "off",
      live_kalshi_events: pickCount("live_kalshi_events"),
      kalshi_live_status: settings.kalshi_live_status || "off",
      book_markets: pickCount("book_markets"),
      swing_markets: pickCount("swing_markets"),
      trade_markets: pickCount("trade_markets"),
      milestone_events: pickCount("milestone_events"),
      tennis_competitions: pickCount("tennis_competitions"),
      priced_markets: pickCount("priced_markets"),
      unrated_markets: pickCount("unrated_markets"),
      coverage: round(
        pickCount("priced_markets") / Math.max(1, pickCount("priced_markets") + pickCount("unrated_markets")),
        4
      ),
      doubles_markets: pickCount("doubles_markets"),
      surface_known: surfaceKnown,
      signal_markets: signalMarkets,
      form_known: pickCount("form_known"),
      form_signals: pickCount("form_signals"),
      serve_signals: pickCount("serve_signals"),
      matchup_ready: pickCount("matchup_ready"),
      seed_done: Number(settings.seed_done || 0),
      seed_total: Number(settings.seed_total || 0),
      series_checked: Number(settings.series_checked || 0),
      rated_players: Number(settings.rated_players || 0),
      skill_weight: skillWeight,
      last_error: settings.last_error || null,
      last_error_ts: settings.last_error_ts || null,
      poll_seconds: BOT_POLL_SECONDS,
      runtime: env.DB && env.DB.kind === "postgres" ? "Cloudflare Worker + Neon Postgres" : "Cloudflare Worker + D1",
    },
    bankroll: {
      starting: STARTING_BANKROLL,
      cash: round(cash, 4),
      equity,
      realized,
      unrealized: round(openValue - exposure, 4),
      exposure,
      open_bets: openRows.length,
      live_open_bets: openRows.filter((bet) => bet.live).length,
      total_bets: totalBets,
      settled_bets: settledCount,
      sold_bets: soldCount,
      wins,
      win_rate: winRate,
      roi: round((equity - STARTING_BANKROLL) / STARTING_BANKROLL, 4),
    },
    open_bets: openRows,
    context_markets: contextMarkets,
    matchups,
    news: data.news || [],
    enrich,
    history: settledBets.map((bet) => ({
      id: bet.id,
      settled_at: bet.settled_at,
      event_title: bet.event_title,
      tour: bet.tour,
      player: bet.player,
      side: bet.side,
      price: bet.price,
      contracts: bet.contracts,
      model_prob: bet.model_prob,
      edge: bet.edge,
      payout: bet.payout,
      pnl: bet.pnl,
      kind: bet.status,
      live: Boolean(bet.is_live),
      clv_cents:
        bet.close_cents === null || bet.close_cents === undefined
          ? null
          : round(Number(bet.close_cents) - Number(bet.price) * 100, 1),
    })),
    watchlist,
    calibration,
    analyst_calibration: analystCalibration,
    strategy_stats: strategyStats,
    tilt_buckets: tiltBuckets,
    btc_stats: btcStrategyStats,
    btc_calibration: btcCalibration,
    learning: {
      brier: brierRow && brierRow.brier !== null && brierRow.brier !== undefined ? round(Number(brierRow.brier), 4) : null,
      market_brier:
        brierRow && brierRow.market_brier !== null && brierRow.market_brier !== undefined
          ? round(Number(brierRow.market_brier), 4)
          : null,
      samples: brierRow ? Number(brierRow.n) : 0,
      tracked_markets: trackedRow ? Number(trackedRow.n) : 0,
      rated_players: Number(settings.rated_players || 0),
      // beta is kept as an alias for older dashboard clients.
      beta: skillWeight,
      skill_weight: skillWeight,
      skill_raw: Number(settings.skill_raw || 0),
      skill_t: Number(settings.skill_t || 0),
      fit_n: Number(settings.skill_fit_n || 0),
      live_samples: liveBrierRow ? Number(liveBrierRow.n) : 0,
      live_brier:
        liveBrierRow && liveBrierRow.brier !== null && liveBrierRow.brier !== undefined
          ? round(Number(liveBrierRow.brier), 4)
          : null,
      live_market_brier:
        liveBrierRow && liveBrierRow.market_brier !== null && liveBrierRow.market_brier !== undefined
          ? round(Number(liveBrierRow.market_brier), 4)
          : null,
      clv_cents: clvCents,
      clv_samples: clvSamples,
      clv_beat: clvBeat,
      analyst_samples: analystModelN,
      analyst_brier: analystModelN ? round(analystModelErr / analystModelN, 4) : null,
      analyst_score_samples: analystScoreN,
      analyst_score_brier: analystScoreN ? round(analystScoreErr / analystScoreN, 4) : null,
      btc_samples: btcModelN,
      btc_brier: btcModelN ? round(btcModelErr / btcModelN, 4) : null,
      btc_market_samples: btcMarketN,
      btc_market_brier: btcMarketN ? round(btcMarketErr / btcMarketN, 4) : null,
    },
    equity_curve: curve.length
      ? curve.map((row) => ({ ts: row.ts, equity: Number(row.equity) }))
      : [{ ts: nowIso(), equity: STARTING_BANKROLL }],
    log: logs,
    params: {
      min_edge: MIN_EDGE,
      min_model_prob: MIN_MODEL_PROB,
      skip_price_min: SKIP_PRICE_MIN,
      skip_price_max: SKIP_PRICE_MAX,
      min_price: MIN_PRICE,
      max_price: MAX_PRICE,
      itf_min_archive_matches: ITF_MIN_ARCHIVE_MATCHES,
      flat_contracts: FLAT_CONTRACTS,
      convict_contracts: CONVICT_CONTRACTS,
      convict_min_model_prob: CONVICT_MIN_MODEL_PROB,
      convict_min_edge: CONVICT_MIN_EDGE,
      kelly_fraction: KELLY_FRACTION,
      max_stake_fraction: MAX_STAKE_FRACTION,
      max_open_bets: MAX_OPEN_BETS,
      max_model_shift: MAX_MODEL_SHIFT,
      hold_to_settlement: HOLD_TO_SETTLEMENT,
      live_min_edge: LIVE_MIN_EDGE,
      live_max_stake_fraction: LIVE_MAX_STAKE_FRACTION,
      live_max_open: LIVE_MAX_OPEN,
      live_cash_reserve: LIVE_CASH_RESERVE,
      live_window_minutes: LIVE_WINDOW_MINUTES,
      live_grace_minutes: LIVE_GRACE_MINUTES,
      live_high_fav_mid: LIVE_HIGH_FAV_MID,
      live_high_fav_max_ask: LIVE_HIGH_FAV_MAX_ASK,
      live_high_fav_max_spread: LIVE_HIGH_FAV_MAX_SPREAD,
      live_started_min_minutes: LIVE_STARTED_MIN_MINUTES,
      paper_underdog_min_mid: PAPER_UNDERDOG_MIN_MID,
      paper_underdog_max_mid: PAPER_UNDERDOG_MAX_MID,
      paper_live_score_min_edge: PAPER_LIVE_SCORE_MIN_EDGE,
      prematch_bets_enabled: PREMATCH_BETS_ENABLED,
      live_high_fav_bets_enabled: LIVE_HIGH_FAV_BETS_ENABLED,
      bets_enabled: BETS_ENABLED,
      paper_watchers_enabled: PAPER_WATCHERS_ENABLED,
      paper_swing_min_cost_cents: PAPER_SWING_MIN_COST_CENTS,
      paper_swing_min_pre_mid: PAPER_SWING_MIN_PRE_MID,
      paper_swing_min_drop_cents: PAPER_SWING_MIN_DROP_CENTS,
      paper_swing_min_live_mid: PAPER_SWING_MIN_LIVE_MID,
      paper_swing_min_entry_cents: PAPER_SWING_MIN_ENTRY_CENTS,
      paper_swing_max_entry_cents: PAPER_SWING_MAX_ENTRY_CENTS,
      paper_swing_max_spread: PAPER_SWING_MAX_SPREAD,
      paper_swing_take_profit_cents: PAPER_SWING_TAKE_PROFIT_CENTS,
      paper_swing_max_open: PAPER_SWING_MAX_OPEN,
      heavy_dip_rule: HEAVY_DIP_RULE,
      heavy_dip_enabled: HEAVY_DIP_ENABLED,
      heavy_dip_min_pre_mid: HEAVY_DIP_MIN_PRE_MID,
      heavy_dip_min_drop_cents: HEAVY_DIP_MIN_DROP_CENTS,
      heavy_dip_min_after_minutes: HEAVY_DIP_MIN_AFTER_MINUTES,
      heavy_dip_max_after_minutes: HEAVY_DIP_MAX_AFTER_MINUTES,
      heavy_dip_min_live_mid: HEAVY_DIP_MIN_LIVE_MID,
      heavy_dip_max_spread: HEAVY_DIP_MAX_SPREAD,
      heavy_dip_min_ask: HEAVY_DIP_MIN_ASK,
      heavy_dip_max_ask: HEAVY_DIP_MAX_ASK,
      heavy_dip_min_cost_cents: HEAVY_DIP_MIN_COST_CENTS,
      heavy_dip_stake_fraction: DIP_STAKE_FRACTION,
      heavy_dip_max_open: HEAVY_DIP_MAX_OPEN,
      heavy_dip_max_entries: HEAVY_DIP_MAX_ENTRIES,
      heavy_dip_reentry_drop_cents: HEAVY_DIP_REENTRY_DROP_CENTS,
      moderate_dip_rule: MODERATE_DIP_RULE,
      moderate_dip_enabled: MODERATE_DIP_ENABLED,
      moderate_dip_min_pre_mid: MODERATE_DIP_MIN_PRE_MID,
      moderate_dip_max_pre_mid: MODERATE_DIP_MAX_PRE_MID,
      moderate_dip_min_drop_cents: MODERATE_DIP_MIN_DROP_CENTS,
      moderate_dip_min_after_minutes: MODERATE_DIP_MIN_AFTER_MINUTES,
      moderate_dip_max_after_minutes: MODERATE_DIP_MAX_AFTER_MINUTES,
      moderate_dip_min_live_mid: MODERATE_DIP_MIN_LIVE_MID,
      moderate_dip_max_spread: MODERATE_DIP_MAX_SPREAD,
      moderate_dip_min_ask: MODERATE_DIP_MIN_ASK,
      moderate_dip_max_ask: MODERATE_DIP_MAX_ASK,
      moderate_dip_min_cost_cents: MODERATE_DIP_MIN_COST_CENTS,
      moderate_dip_stake_fraction: DIP_STAKE_FRACTION,
      moderate_dip_max_entries: MODERATE_DIP_MAX_ENTRIES,
      moderate_dip_reentry_drop_cents: MODERATE_DIP_REENTRY_DROP_CENTS,
      analyst_bets_enabled: ANALYST_BETS_ENABLED,
      btc15m_bets_enabled: BTC15M_BETS_ENABLED,
      rollover_rule: ROLLOVER_RULE,
      rollover_min_pre_mid: ROLLOVER_MIN_PRE_MID,
      rollover_heavy_pre_mid: ROLLOVER_HEAVY_PRE_MID,
      rollover_min_game_diff: ROLLOVER_MIN_GAME_DIFF,
      rollover_min_serve_pct: ROLLOVER_MIN_SERVE_PCT,
      rollover_min_cost_cents: ROLLOVER_MIN_COST_CENTS,
      rollover_min_entry_cents: ROLLOVER_MIN_ENTRY_CENTS,
      rollover_max_entry_cents: ROLLOVER_MAX_ENTRY_CENTS,
      rollover_max_spread: ROLLOVER_MAX_SPREAD,
      analyst_rule: ANALYST_RULE,
      analyst_ai: env && env.ANALYST_AI_KEY ? "on" : "off",
      analyst_chat: "on",
      chat_pick_ttl_min: CHAT_PICK_TTL_MIN,
      every_match_min_price: EVERY_MATCH_MIN_PRICE,
      every_match_max_price: EVERY_MATCH_MAX_PRICE,
      every_match_max_spread: EVERY_MATCH_MAX_SPREAD,
      every_match_min_edge: EVERY_MATCH_MIN_EDGE,
      every_match_fallback_minutes: EVERY_MATCH_FALLBACK_MINUTES,
      every_match_min_cost_cents: EVERY_MATCH_MIN_COST_CENTS,
    },
    account: null,
    kalshi_env: "prod",
  };
}

export async function setPaused(env, paused) {
  await ensureSchema(env);
  const value = paused ? "1" : "0";
  await env.DB.prepare(
    "INSERT INTO settings(key, value) VALUES ('paused', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  )
    .bind(value)
    .run();
  await log(env, "info", paused ? "Bot paused by user" : "Bot resumed by user", nowIso());
  return paused;
}

export async function exportCsv(env, table) {
  await ensureSchema(env);
  let rows;
  if (table === "bets") rows = await all(env, "SELECT * FROM bets ORDER BY id");
  else if (table === "paper_addons") rows = await all(env, "SELECT * FROM paper_addons ORDER BY id");
  else if (table === "paper_live_snapshots") rows = await all(env, "SELECT * FROM paper_live_snapshots ORDER BY id");
  else rows = await all(env, "SELECT * FROM predictions ORDER BY updated_at DESC LIMIT 20000");
  if (!rows.length) return "\n";
  const columns = Object.keys(rows[0]);
  const escape = (value) => {
    const text = value === null || value === undefined ? "" : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  return [columns.join(","), ...rows.map((row) => columns.map((column) => escape(row[column])).join(","))].join("\n");
}

export async function health(env) {
  if (!env || !env.DB) return { ok: false, error: "No database: set the DATABASE_URL secret for this site" };
  await ensureSchema(env);
  const raw = {};
  for (const row of await all(env, "SELECT key, value FROM settings")) raw[row.key] = row.value;
  const settings = botSettings(raw);
  const seconds = settings.last_cycle ? (Date.now() - Date.parse(settings.last_cycle)) / 1000 : null;
  return {
    ok: seconds !== null && seconds < 300,
    seed_pending: Number(settings.seed_pending || 0),
    priced_markets: Number(settings.priced_markets || 0),
    unrated_markets: Number(settings.unrated_markets || 0),
    last_cycle: settings.last_cycle || null,
    cycles: Number(settings.cycles || 0),
    seconds_since_cycle: seconds === null ? null : Math.round(seconds),
    last_error: settings.last_error || null,
    paused: settings.paused === "1",
  };
}
