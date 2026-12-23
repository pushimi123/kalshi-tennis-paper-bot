// Optional AI match analyst. When a site secret ANALYST_AI_KEY is set, the bot
// sends each live match's data to a chat model (OpenAI-compatible API) and asks
// it to choose the best side, strategy and exit for that match. When the key is
// missing, or the model call fails or returns an invalid answer, the bot uses
// the statistical analyst in analyst.js.
//
// Secrets / variables read from the Worker env:
//   ANALYST_AI_KEY   (required to turn AI analysis on)
//   ANALYST_AI_URL   (optional, default https://api.openai.com/v1/chat/completions)
//   ANALYST_AI_MODEL (optional, default gpt-4o-mini)
import {
  ANALYST_AI_DEFAULT_MODEL,
  ANALYST_AI_DEFAULT_URL,
  ANALYST_AI_RULE,
  CHAT_ANALYST_RULE,
  EVERY_MATCH_MIN_COST_CENTS,
} from "./config.js";
import { analyzeLiveMatch } from "./analyst.js";
import { round } from "./db.js";
import { liveBetReady as defaultLiveBetReady } from "./livefeed.js";
import { feeCents, playerKey } from "./pricing.js";
import { swingContracts } from "./swing.js";

const STRATEGIES = new Set([
  "favourite_dip_swing",
  "favourite_hold",
  "leader_hold",
  "comeback_value",
]);
const EXITS = new Set(["hold", "take_profit_40c"]);

const SYSTEM_PROMPT =
  "You are the match analyst for a tennis paper-trading bot on Kalshi. " +
  "Analyse the live match data and choose the best in-play bet for THIS match. " +
  "You must pick one player to win the match (a YES bet). Only in-play; one bet per match. " +
  "Use all the data: live score, serve, form, win rate, surface, rank, head-to-head, fatigue, " +
  "the pre-match favourite price, the live prices and the statistical model view. " +
  "Choose the player and strategy with the best expected value after fees. " +
  "Allowed strategies: favourite_dip_swing (pre-match favourite dipped and still has value; " +
  "take profit at +40c else settle), favourite_hold, leader_hold, comeback_value. " +
  "The model chance is anchored to the live market mid within 3c; do not bet without a positive edge after fee. " +
  "Allowed exits: hold or take_profit_40c. " +
  "Limits: live ask 5-95c, spread 10c or less. Fees are already included in the edges shown. " +
  'Return ONLY a JSON object: {"player":"<one of the two player names>","strategy":"<allowed>",' +
  '"exit":"<allowed>","confidence":0.0,"reason":"<max 20 words>"}.';

export function aiAnalystConfig(env) {
  const key = env && env.ANALYST_AI_KEY ? String(env.ANALYST_AI_KEY) : null;
  if (!key) return null;
  const url = env.ANALYST_AI_URL ? String(env.ANALYST_AI_URL) : ANALYST_AI_DEFAULT_URL;
  const model = env.ANALYST_AI_MODEL ? String(env.ANALYST_AI_MODEL) : ANALYST_AI_DEFAULT_MODEL;
  return { url, key, model };
}

function parseJsonContent(text) {
  const raw = String(text || "").trim();
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
}

function playerInfo(row, prob) {
  const me = (row.matchup && row.matchup.me) || {};
  const bid = Number(row.bid);
  const ask = Number(row.ask);
  const overall = me.overall || {};
  const surface = me.surface_record || {};
  const serve = (me.serve && me.serve.overall) || {};
  return {
    player: row.player,
    rank: me.rank ?? null,
    form: (me.form && me.form.string) || null,
    overall_win_pct: overall.win_pct ?? null,
    overall_matches: overall.matches ?? null,
    surface_win_pct: surface.win_pct ?? null,
    surface_matches: surface.matches ?? null,
    serve_points_pct: serve.serve_points_pct ?? null,
    matches_14d: me.matches_14d ?? null,
    rest_days: me.rest_days ?? null,
    live_bid: Number.isFinite(bid) ? bid : null,
    live_ask: Number.isFinite(ask) ? ask : null,
    live_mid: Number.isFinite(Number(row.mid)) ? Number(row.mid) : null,
    model_win_chance: round(prob, 4),
  };
}

export function buildPayload(rows, quant, options) {
  const state = rows.map((row) => row.live_state).find((item) => item && item.score) || null;
  const favRef = options.favRef || null;
  const analysis = quant.analysis;
  const bestTicker = analysis.ticker;
  const probOf = (row) =>
    String(row.ticker) === String(bestTicker) ? analysis.model_prob : round(1 - analysis.model_prob, 6);
  const startRaw = rows.map((row) => row.start_time).find(Boolean) || null;
  return {
    event: rows[0].event_title || null,
    tour: rows[0].tour || null,
    tournament: rows[0].tournament || null,
    surface: rows[0].surface || null,
    live_score: rows.map((row) => row.live_score).find(Boolean) || null,
    elapsed_min: analysis.elapsed_min,
    pre_match_favourite: favRef
      ? { player: favRef.player || null, pre_mid: Number(favRef.pre_mid) || null }
      : null,
    start_time: startRaw,
    players: rows.map((row) => playerInfo(row, probOf(row))),
    quant_view: {
      best_side: analysis.player,
      best_price_cents: analysis.ask_cents,
      model_prob: analysis.model_prob,
      edge_cents: round(analysis.edge * 100, 2),
      suggested_strategy: analysis.strategy,
    },
    limits: { min_ask_cents: 5, max_ask_cents: 95, max_spread_cents: 10, one_bet_per_match: true },
    has_live_score: Boolean(state),
  };
}

function buildBetFromPick(rows, pick, quant, options, meta = {}) {
  const rule = meta.rule || ANALYST_AI_RULE;
  const source = meta.source || "ai";
  const reasonTag = meta.reason || "ai";
  const live = options.liveBetReady || defaultLiveBetReady;
  const name = String(pick.player || "").trim();
  const row =
    rows.find((item) => playerKey(item.player) === playerKey(name)) ||
    rows.find((item) => String(item.player || "").trim().toLowerCase() === name.toLowerCase());
  if (!row) return null;
  if (!live(row)) return null;
  const bid = Number(row.bid);
  const ask = Number(row.ask);
  if (!(bid > 0 && ask > bid && ask < 100)) return null;
  const spread = round(ask - bid, 2);
  if (spread > 10) return null;
  if (!(ask >= 5 && ask <= 95)) return null;
  const analysis = quant.analysis;
  const prob =
    String(row.ticker) === String(analysis.ticker)
      ? Number(analysis.model_prob)
      : round(1 - Number(analysis.model_prob), 6);
  if (!Number.isFinite(prob)) return null;
  const qty = swingContracts(ask, EVERY_MATCH_MIN_COST_CENTS);
  const fee = round(feeCents(ask, qty) / 100, 4);
  const edge = round(prob - ask / 100 - fee / qty, 6);
  if (edge < 0) return null;
  const strategy = STRATEGIES.has(String(pick.strategy)) ? String(pick.strategy) : analysis.strategy;
  const exitPolicy = EXITS.has(String(pick.exit))
    ? String(pick.exit)
    : strategy === "favourite_dip_swing"
      ? "take_profit_40c"
      : "hold";
  const age = Number(row.series_age);
  const price = round(ask / 100, 4);
  const cost = round(qty * price, 4);
  const reason = String(pick.reason || "").slice(0, 160);
  return {
    bet: {
      rule,
      ticker: row.ticker,
      market_ticker: row.ticker,
      event_ticker: row.event_ticker,
      tour: row.tour || null,
      series: String(row.series || rows[0].series || "").toUpperCase(),
      event_title: row.event_title || null,
      player: row.player,
      side: "yes",
      price,
      price_cents: round(ask, 2),
      contracts: qty,
      cost,
      fee,
      bid: round(bid, 2),
      live_mid: round(Number(row.mid) > 0 ? Number(row.mid) : (bid + ask) / 2, 2),
      spread,
      edge,
      strategy,
      exit_policy: exitPolicy,
      reason: reasonTag,
      model_prob: round(prob, 6),
      score_prob: analysis.score_prob ?? null,
      strength_tilt: analysis.strength_tilt ?? null,
      pre_mid: analysis.pre_mid ?? null,
      series_age: Number.isFinite(age) && age >= 0 ? Math.round(age) : null,
      start_time: row.start_time || null,
      elapsed_min: analysis.elapsed_min,
      score_line: row.live_score || null,
      ai_confidence: Number.isFinite(Number(pick.confidence)) ? Number(pick.confidence) : null,
      ai_reason: reason || null,
    },
    analysis: {
      ...analysis,
      player: row.player,
      ticker: row.ticker,
      ask_cents: round(ask, 2),
      model_prob: round(prob, 6),
      edge,
      strategy,
      source,
      ai_confidence: Number.isFinite(Number(pick.confidence)) ? Number(pick.confidence) : null,
      ai_reason: reason || null,
    },
  };
}

// Apply a pick posted by the owner's coding chat. The same safety limits as
// the AI analyst apply; returns null when the pick cannot be used.
export function applyChatPick(rows, pick, quant, options = {}) {
  return buildBetFromPick(rows, pick, quant, options, {
    rule: CHAT_ANALYST_RULE,
    reason: "chat",
    source: "chat",
  });
}

// Analyse one live match with the AI model. Falls back to the statistical
// analyst when AI is not configured, the call fails or the answer is invalid.
export async function aiAnalyzeLiveMatch(rows, options = {}) {
  const quant = analyzeLiveMatch(rows, options);
  if (!quant) return null;
  const cfg = aiAnalystConfig(options.env);
  if (!cfg) return quant;
  const fetchFn = options.fetchFn || fetch;
  try {
    const payload = buildPayload(rows, quant, options);
    const response = await fetchFn(cfg.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.key}`,
      },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: JSON.stringify(payload) },
        ],
      }),
    });
    if (!response || !response.ok) return quant;
    const body = await response.json();
    const content =
      (body && body.choices && body.choices[0] && body.choices[0].message && body.choices[0].message.content) ||
      (body && body.output_text) ||
      "";
    const pick = parseJsonContent(content);
    if (!pick || !pick.player) return quant;
    const aiResult = buildBetFromPick(rows, pick, quant, options);
    if (!aiResult) return quant;
    return aiResult;
  } catch {
    return quant;
  }
}
