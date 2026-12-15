// One trading step. A Site has no process, so one Worker request runs one step,
// at most once a minute: settle, seed history, sell exits, price, trade, snapshot.
import { BETA_DEFAULT, CYCLE_SECONDS, PREDICT_SECONDS, SNAPSHOT_SECONDS } from "./config.js";
import { ensureSchema, log, many, nowIso, one, setBotState } from "./db.js";
import { resetContextCache } from "./signals.js";
import { enrichStep } from "./external.js";
import { attachModel } from "./model.js";
import { seedElo } from "./seeding.js";
import { settle } from "./settle.js";
import { fitBeta, manageOpen, recordPredictions, snapshot, trade } from "./trading.js";

export async function runCycle(env, data, kalshi) {
  if (!env || !env.DB) return null;
  await ensureSchema(env);
  const stamp = nowIso();
  const now = Math.floor(Date.now() / 1000);
  // One round trip: paused flag, the JSON state row, the old single-key
  // fallbacks, the rows settlement and the history seed start from.
  const [pausedRows, botRows, legacyRows, settleBets, settleDue, settleBalance, backfillRows, seriesRows] =
    await many(env, [
      ["SELECT value FROM settings WHERE key = 'paused'", []],
      ["SELECT value FROM settings WHERE key = 'bot_state'", []],
      [
        "SELECT key, value FROM settings WHERE key IN ('last_cycle_ts','cycles','predicted_at','snapshot_ts','beta_fit_n')",
        [],
      ],
      ["SELECT * FROM bets WHERE status = 'open'", []],
      [
        "SELECT DISTINCT event_ticker FROM predictions WHERE outcome IS NULL AND close_time IS NOT NULL AND close_time < ? LIMIT 12",
        [stamp],
      ],
      ["SELECT balance FROM ledger ORDER BY id DESC LIMIT 1", []],
      ["SELECT value FROM settings WHERE key = 'recent_backfill'", []],
      ["SELECT ticker, ts, since, cursor FROM seed_series", []],
    ]);
  const paused = pausedRows.length ? pausedRows[0].value === "1" : false;
  const bot = {};
  if (botRows.length) {
    try {
      Object.assign(bot, JSON.parse(botRows[0].value) || {});
    } catch {
      // A corrupt state row starts a fresh one.
    }
  }
  const legacy = {};
  for (const row of legacyRows) legacy[row.key] = row.value;
  // All counters and timestamps sit in one JSON row, so a cycle writes two rows
  // (one to claim the minute, one with the results), not twenty.
  const last = Number(bot.last_cycle_ts || legacy.last_cycle_ts || 0) || 0;
  if (paused || now - last < CYCLE_SECONDS) return null;
  bot.last_cycle_ts = now;
  bot.last_cycle = stamp;
  bot.cycles = (Number(bot.cycles || legacy.cycles || 0) || 0) + 1;
  bot.predicted_at = Number(bot.predicted_at || legacy.predicted_at || 0) || 0;
  bot.snapshot_ts = Number(bot.snapshot_ts || legacy.snapshot_ts || 0) || 0;
  await setBotState(env, bot);

  // The caller may already have priced the feed; do not price it twice.
  const model =
    data.counts && data.counts.beta !== undefined
      ? { beta: Number(data.counts.beta) || BETA_DEFAULT }
      : await attachModel(env, data);

  const settled = await settle(env, kalshi, data, stamp, {
    openBets: settleBets,
    due: settleDue,
    balanceRows: settleBalance,
  });
  let seededPlayers = 0;
  try {
    const seed = await seedElo(env, kalshi, data, stamp, { backfillRows, seriesRows });
    seededPlayers = seed.players;
    bot.seed_done = seed.done;
    bot.seed_total = seed.total;
    bot.seed_pending = seed.pending ?? 0;
    // New ratings and new results change the price, so read them again now.
    if (seededPlayers) {
      resetContextCache();
      bot.predicted_at = 0;
    }
  } catch (err) {
    data.errors.push(`elo seed: ${err.message}`);
  }

  // Sell on a stop or a take profit before any new bet takes the cash.
  const exits = await manageOpen(env, data, stamp);

  const publishedAt = Number(bot.predicted_at) || 0;
  if (now - publishedAt >= PREDICT_SECONDS) {
    const written = await recordPredictions(env, data, stamp);
    bot.predicted_at = now;
    if (written) await log(env, "info", `Priced ${written} open tennis market(s)`, stamp);
  }

  const placed = await trade(env, data, stamp);

  const outcomes = await one(
    env,
    "SELECT COUNT(*) AS n FROM predictions WHERE outcome IS NOT NULL AND side_skill_diff IS NOT NULL"
  );
  const samples = outcomes ? Number(outcomes.n) : 0;
  const fittedAt = Number(bot.beta_fit_n || legacy.beta_fit_n || 0) || 0;
  if (samples >= 40 && samples - fittedAt >= 25) {
    const beta = await fitBeta(env);
    if (beta) {
      bot.beta_fit_n = samples;
      await log(env, "info", `Model refit: beta=${beta.toFixed(3)} on ${samples} outcomes`, stamp);
      model.beta = beta;
    }
  }

  const lastSnapshot = Number(bot.snapshot_ts) || 0;
  if (now - lastSnapshot >= SNAPSHOT_SECONDS) {
    await snapshot(env, data, stamp);
    bot.snapshot_ts = now;
  }

  // Extra data for the next price: news now, one archive file per step.
  let enrich = null;
  try {
    enrich = await enrichStep(env, data, kalshi);
  } catch (err) {
    data.errors.push(`extra data: ${err.message}`);
  }
  if (enrich && enrich.calls) resetContextCache();

  bot.surface_known = data.counts.surface_known || 0;
  bot.signal_markets = data.counts.signal_markets || 0;
  bot.form_known = data.counts.form_known || 0;
  bot.open_markets = data.counts.match_markets || 0;
  bot.priced_markets = data.counts.priced_markets || 0;
  bot.unrated_markets = data.counts.unrated_markets || 0;
  bot.doubles_markets = data.counts.doubles_markets || 0;
  bot.open_events = data.counts.match_events || 0;
  bot.series_checked = data.counts.series_total || 0;
  bot.rated_players = data.counts.rated_players || 0;
  bot.beta = model.beta;
  bot.last_error = data.errors.length ? data.errors.slice(0, 3).join(" · ") : "";
  if (data.errors.length) bot.last_error_ts = stamp;
  await setBotState(env, bot);

  return { placed, settled, sold: exits.sold, enrich };
}
