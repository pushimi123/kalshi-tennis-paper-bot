// In-play tennis win probability from the live score.
//
// The model uses four inputs: sets won, games in the current set, the current
// game points (or tiebreak points), who serves, and each player's pre-match
// serve point win rate. It then walks a simple point -> game -> set -> match
// Markov chain. It is an approximation: it ignores momentum, fatigue and
// point-specific pressure. Its purpose is to compare the score with the
// Kalshi price and log paper-only value bets.
import {
  LIVE_SERVE_PRIOR_POINTS,
  PAPER_LIVE_SCORE_MAX_PRICE,
  PAPER_LIVE_SCORE_MAX_SPREAD,
  PAPER_LIVE_SCORE_MIN_EDGE,
  PAPER_LIVE_SCORE_MIN_PRICE,
  PAPER_LIVE_SCORE_RULE,
} from "./config.js";
import { round } from "./db.js";
import { isDoublesRows } from "./paper_addons.js";
import { feeCents, playerKey } from "./pricing.js";

const clampP = (value) => {
  const p = Number(value);
  if (!Number.isFinite(p)) return 0.62;
  return Math.min(Math.max(p, 0.15), 0.85);
};

export function deuceWinProb(p) {
  const q = 1 - p;
  return (p * p) / (p * p + q * q);
}

// Probability that the server wins the game from the current point state.
// Point counts use 0,1,2,3 for 0,15,30,40 and 4+ for advantage.
export function gameWinFromPoints(pointP, a = 0, b = 0) {
  const p = clampP(pointP);
  const deuce = deuceWinProb(p);
  const memo = new Map();
  const rec = (x, y) => {
    if (x >= 4 && x - y >= 2) return 1;
    if (y >= 4 && y - x >= 2) return 0;
    if (x >= 3 && y >= 3) {
      if (x === y) return deuce;
      if (x === y + 1) return p + (1 - p) * deuce;
      return p * deuce;
    }
    const key = `${x},${y}`;
    if (memo.has(key)) return memo.get(key);
    const value = p * rec(x + 1, y) + (1 - p) * rec(x, y + 1);
    memo.set(key, value);
    return value;
  };
  return rec(Math.max(0, Number(a) || 0), Math.max(0, Number(b) || 0));
}

export function gameWinProb(pointP) {
  return gameWinFromPoints(pointP, 0, 0);
}

// Probability that player A wins a tiebreak. The serve changes after the first
// point and then every two points (a small simplification of the real rule).
export function tiebreakWinProb(serveA, serveB, a = 0, b = 0, firstServer = 1) {
  const pA = clampP(serveA);
  const pB = clampP(serveB);
  const memo = new Map();
  const pointProbA = (n) => {
    const block = Math.floor(n / 2);
    const server = block % 2 === 0 ? Number(firstServer) || 1 : 3 - (Number(firstServer) || 1);
    return server === 1 ? pA : 1 - pB;
  };
  const rec = (x, y) => {
    if (x >= 7 && x - y >= 2) return 1;
    if (y >= 7 && y - x >= 2) return 0;
    if (x >= 20 && y >= 20) {
      const avg = (pA + (1 - pB)) / 2;
      const d = deuceWinProb(avg);
      if (x === y) return d;
      return x === y + 1 ? avg + (1 - avg) * d : avg * d;
    }
    const key = `${x},${y}`;
    if (memo.has(key)) return memo.get(key);
    const p = pointProbA(x + y);
    const value = p * rec(x + 1, y) + (1 - p) * rec(x, y + 1);
    memo.set(key, value);
    return value;
  };
  return rec(Math.max(0, Number(a) || 0), Math.max(0, Number(b) || 0));
}

// Probability A wins a set from the game score, with server 1 (A) or 2 (B)
// serving the next game. A set ends at 6 games with a 2-game lead; 6-6 goes to
// a tiebreak.
function setWinFromGames(ga, gb, server, serveA, serveB, memo) {
  if (ga >= 6 && ga - gb >= 2) return 1;
  if (gb >= 6 && gb - ga >= 2) return 0;
  const key = `${ga},${gb},${server}`;
  if (memo.has(key)) return memo.get(key);
  if (ga >= 6 && gb >= 6 && ga === gb) {
    const value = tiebreakWinProb(serveA, serveB, 0, 0, server);
    memo.set(key, value);
    return value;
  }
  const pGameA = server === 1 ? gameWinProb(serveA) : 1 - gameWinProb(serveB);
  const nextServer = 3 - server;
  const value =
    pGameA * setWinFromGames(ga + 1, gb, nextServer, serveA, serveB, memo) +
    (1 - pGameA) * setWinFromGames(ga, gb + 1, nextServer, serveA, serveB, memo);
  memo.set(key, value);
  return value;
}

// Probability A wins the current set from the parsed score state.
export function setWinProb(state) {
  const serveA = clampP(state.serveA);
  const serveB = clampP(state.serveB);
  const ga = Math.max(0, Number(state.gamesA) || 0);
  const gb = Math.max(0, Number(state.gamesB) || 0);
  const server = Number(state.server) === 2 ? 2 : 1;
  if (state.tiebreak && ga === 6 && gb === 6) {
    return tiebreakWinProb(
      serveA,
      serveB,
      state.tiebreakA ?? state.points?.[0] ?? 0,
      state.tiebreakB ?? state.points?.[1] ?? 0,
      server
    );
  }
  const gamePointP = server === 1 ? serveA : 1 - serveB;
  const gameDone = !state.points;
  const pGameA = gameDone
    ? server === 1
      ? gameWinProb(serveA)
      : 1 - gameWinProb(serveB)
    : gameWinFromPoints(gamePointP, state.pointsA || 0, state.pointsB || 0);
  const memo = new Map();
  const nextServer = 3 - server;
  return (
    pGameA * setWinFromGames(ga + 1, gb, nextServer, serveA, serveB, memo) +
    (1 - pGameA) * setWinFromGames(ga, gb + 1, nextServer, serveA, serveB, memo)
  );
}

function matchFromSets(sa, sb, target, server, serveA, serveB, memo) {
  if (sa >= target) return 1;
  if (sb >= target) return 0;
  const key = `${sa},${sb},${server}`;
  if (memo.has(key)) return memo.get(key);
  const pSet = setWinFromGames(0, 0, server, serveA, serveB, new Map());
  const nextServer = 3 - server;
  const value =
    pSet * matchFromSets(sa + 1, sb, target, nextServer, serveA, serveB, memo) +
    (1 - pSet) * matchFromSets(sa, sb + 1, target, nextServer, serveA, serveB, memo);
  memo.set(key, value);
  return value;
}

// Probability A wins the match from the parsed score state.
export function matchWinProb(state) {
  const target = Number(state.bestOf) === 5 ? 3 : 2;
  const sa = Math.max(0, Number(state.setsA) || 0);
  const sb = Math.max(0, Number(state.setsB) || 0);
  if (sa >= target) return 1;
  if (sb >= target) return 0;
  const serveA = clampP(state.serveA);
  const serveB = clampP(state.serveB);
  const pSet = setWinProb(state);
  const nextServer = 3 - (Number(state.server) === 2 ? 2 : 1);
  const memo = new Map();
  return (
    pSet * matchFromSets(sa + 1, sb, target, nextServer, serveA, serveB, memo) +
    (1 - pSet) * matchFromSets(sa, sb + 1, target, nextServer, serveA, serveB, memo)
  );
}

const POINT_MAP = { 0: 0, 15: 1, 30: 2, 40: 3, 50: 4, ad: 4, adv: 4, a: 4 };

function parsePoints(points) {
  if (!Array.isArray(points) || points.length < 2) return null;
  const parse = (value) => {
    if (typeof value === "number") {
      if (value >= 15) return POINT_MAP[value] ?? 3;
      return Math.max(0, Math.floor(value));
    }
    const text = String(value || "").trim().toLowerCase();
    if (text === "" || text === "-") return 0;
    if (POINT_MAP[text] !== undefined) return POINT_MAP[text];
    const n = Number(text);
    if (!Number.isFinite(n)) return 0;
    return n >= 15 ? POINT_MAP[n] ?? 3 : Math.max(0, Math.floor(n));
  };
  return [parse(points[0]), parse(points[1])];
}

// Turn one live score object into a clean state for the model.
export function parseLiveScore(score, bestOf = 3) {
  const s = score || {};
  let setsA = null;
  let setsB = null;
  if (Array.isArray(s.sets) && s.sets.length >= 2) {
    const a = Number(s.sets[0]);
    const b = Number(s.sets[1]);
    if (Number.isFinite(a) && Number.isFinite(b)) {
      setsA = a;
      setsB = b;
    }
  }
  let gamesA = 0;
  let gamesB = 0;
  let perSetGames = null;
  if (
    Array.isArray(s.games) &&
    s.games.length >= 2 &&
    Array.isArray(s.games[0]) &&
    Array.isArray(s.games[1])
  ) {
    perSetGames = s.games;
    const g1 = s.games[0];
    const g2 = s.games[1];
    const last = Math.max(g1.length, g2.length) - 1;
    gamesA = Number(g1[last] ?? 0) || 0;
    gamesB = Number(g2[last] ?? 0) || 0;
    if (setsA === null || setsB === null) {
      const length = Math.max(g1.length, g2.length);
      let wonA = 0;
      let wonB = 0;
      for (let i = 0; i < length; i += 1) {
        const a = Number(g1[i]);
        const b = Number(g2[i]);
        if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
        // The current set is not finished; only count earlier complete sets.
        if (i === length - 1) continue;
        if (a > b) wonA += 1;
        else if (b > a) wonB += 1;
      }
      setsA = wonA;
      setsB = wonB;
    }
  } else if (Array.isArray(s.games) && s.games.length >= 2) {
    gamesA = Number(s.games[0]) || 0;
    gamesB = Number(s.games[1]) || 0;
  }
  let points = parsePoints(s.points);
  let tiebreakA = null;
  let tiebreakB = null;
  const tiebreak = Array.isArray(s.tiebreak) && s.tiebreak.length >= 2 ? parsePoints(s.tiebreak) : null;
  if (tiebreak) {
    tiebreakA = tiebreak[0];
    tiebreakB = tiebreak[1];
    points = tiebreak;
  }
  if (s.advantage === 1) points = [Math.max(points ? points[0] : 3, 4), Math.max(points ? points[1] : 3, 3)];
  else if (s.advantage === 2) points = [Math.max(points ? points[0] : 3, 3), Math.max(points ? points[1] : 3, 4)];
  return {
    bestOf: Number(bestOf) === 5 ? 5 : 3,
    setsA: setsA === null ? 0 : setsA,
    setsB: setsB === null ? 0 : setsB,
    gamesA,
    gamesB,
    points,
    tiebreak: Boolean(tiebreak || (gamesA === 6 && gamesB === 6)),
    tiebreakA,
    tiebreakB,
    server: Number(s.server) === 2 ? 2 : 1,
    perSetGames,
  };
}

// Live win probability for player A (the first player in the feed score).
export function liveWinProbability(score, { serveA = 0.62, serveB = 0.62, bestOf = 3 } = {}) {
  const state = parseLiveScore(score, bestOf);
  state.serveA = clampP(serveA);
  state.serveB = clampP(serveB);
  return round(matchWinProb(state), 6);
}

// Blend a live serve-point record with the pre-match serve rate. A short live
// sample stays close to the pre-match number.
export function blendedServePct(preMatchPct, won, lost, priorPoints = 30) {
  const pre = clampP(Number(preMatchPct) / 100);
  const w = Number(won);
  const l = Number(lost);
  if (!(Number.isFinite(w) && Number.isFinite(l)) || w + l <= 0) return pre;
  const prior = Math.max(0, Number(priorPoints) || 0);
  return clampP((w + prior * pre) / (w + l + prior));
}

// Build one paper-only live score entry for a two-row match group, or null.
// The model win chance comes from the score; the Kalshi ask sets the price.
// The entry needs a fresh confirmed live quote, a spread of 8c or less, and
// an edge after the real 1-contract fee of at least 2c.
export function liveScorePaperEntry(rows, nowMs, options = {}) {
  if (!Array.isArray(rows) || rows.length !== 2) return null;
  if (isDoublesRows(rows)) return null;
  const state = rows.map((row) => row.live_state).find((item) => item && item.score);
  if (!state || !state.score) return null;
  const r1 = rows.find((row) => playerKey(row.player) === playerKey(state.p1)) || null;
  const r2 = rows.find((row) => playerKey(row.player) === playerKey(state.p2)) || null;
  if (!r1 || !r2) return null;
  const servePct = (row) => {
    const raw = row.matchup && row.matchup.me && row.matchup.me.serve && row.matchup.me.serve.overall
      ? row.matchup.me.serve.overall.serve_points_pct
      : null;
    if (raw === null || raw === undefined || raw === "") return 0.62;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value / 100 : 0.62;
  };
  const [serve1, serve2] = liveServeRates(
    servePct(r1),
    servePct(r2),
    state.stats,
    LIVE_SERVE_PRIOR_POINTS
  );
  const bestOf = Number(state.best_of || r1._best_of || r1.matchup_best_of || 3) === 5 ? 5 : 3;
  const p1 = liveWinProbability(state.score, { serveA: serve1, serveB: serve2, bestOf });
  const props = new Map([
    [r1.ticker, p1],
    [r2.ticker, round(1 - p1, 6)],
  ]);
  const live = options.liveBetReady || (() => true);
  let best = null;
  for (const row of rows) {
    if (!live(row)) continue;
    const bid = Number(row.bid);
    const askYes = Number(row.ask);
    if (!(bid > 0 && askYes > bid && askYes < 100)) continue;
    const spread = round(askYes - bid, 2);
    if (spread > PAPER_LIVE_SCORE_MAX_SPREAD) continue;
    const probYes = Number(props.get(row.ticker));
    if (!Number.isFinite(probYes)) continue;
    const noAskRaw = row.no_ask;
    const askNo = noAskRaw === null || noAskRaw === undefined || noAskRaw === "" ? 100 - bid : Number(noAskRaw);
    for (const option of [
      { side: "yes", ask: askYes, prob: probYes, spread },
      { side: "no", ask: askNo, prob: round(1 - probYes, 6), spread },
    ]) {
      if (!(option.ask >= PAPER_LIVE_SCORE_MIN_PRICE && option.ask <= PAPER_LIVE_SCORE_MAX_PRICE)) continue;
      const fee = round(feeCents(option.ask, 1) / 100, 4);
      const edge = round(option.prob - option.ask / 100 - fee, 6);
      if (edge < PAPER_LIVE_SCORE_MIN_EDGE) continue;
      if (!best || edge > best.edge) best = { row, option, fee, edge, spread };
    }
  }
  if (!best) return null;
  const { row, option, fee, edge, spread } = best;
  const startRaw = rows.map((item) => item.start_time).find(Boolean) || null;
  const startMs = Date.parse(String(startRaw || ""));
  const age = Number(row.series_age);
  return {
    rule: PAPER_LIVE_SCORE_RULE,
    market_ticker: row.ticker,
    tour: row.tour,
    event_title: row.event_title || null,
    player: row.player,
    side: option.side,
    pre_mid: round(Number(row.mid), 2),
    pre_ask: round(option.ask, 2),
    start_time: startRaw,
    trigger_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
    trigger_ts: Math.floor(nowMs / 1000),
    trigger_minute: Number.isFinite(startMs) ? Math.floor((nowMs - startMs) / 60000) : null,
    trigger_bid: round(Number(row.bid), 2),
    trigger_ask: round(option.ask, 2),
    trigger_mid: round(Number(row.mid), 2),
    trigger_age: Number.isFinite(age) ? Math.round(age) : null,
    fee,
    model_prob: round(option.prob, 6),
    ev: edge,
    score_line: row.live_score || null,
    spread,
  };
}

// Serve point win rate for both players from a live state's Kalshi stats and
// the pre-match values. Returns [p1, p2] in 0..1.
export function liveServeRates(pre1, pre2, stats, priorPoints = 30) {
  const fromStats = (entry) => {
    if (!entry || typeof entry !== "object") return null;
    const won = Number(entry.service_points_won ?? entry.first_serve_points_won ?? NaN);
    const lost = Number(entry.service_points_lost ?? NaN);
    if (!Number.isFinite(won) || !Number.isFinite(lost)) return null;
    return { won, lost };
  };
  const s1 = fromStats(stats && (stats.p1 || stats.first || stats.player1));
  const s2 = fromStats(stats && (stats.p2 || stats.second || stats.player2));
  const p1 = s1 ? blendedServePct(pre1 * 100, s1.won, s1.lost, priorPoints) : clampP(pre1);
  const p2 = s2 ? blendedServePct(pre2 * 100, s2.won, s2.lost, priorPoints) : clampP(pre2);
  return [p1, p2];
}
