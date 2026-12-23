// Dashboard entry: read /api/state, paint every card, keep it fresh.
import { $, fmtEdge, fmtMoney, fmtPct, fmtSigned, trendClass } from "./dash-format.js?v=2";
import { renderAnalystLearning, renderBtcLearning, renderCalibration, renderChart } from "./dash-charts.js?v=4";
import { renderContext, renderHistory, renderLog, renderMatchups, renderNews, renderOpenBets, renderWatchlist } from "./dash-tables.js?v=3";
import { refreshLive, renderStatus } from "./dash-live.js?v=5";

function render(state) {
  const bank = state.bankroll;
  $("kpiEquity").textContent = fmtMoney(bank.equity);
  $("kpiEquity").className = trendClass(bank.equity - bank.starting);
  $("kpiRoi").textContent = `${fmtEdge(bank.roi)} vs $${bank.starting.toFixed(0)} start`;
  $("kpiRoi").className = `hint ${trendClass(bank.equity - bank.starting)}`;
  $("kpiCash").textContent = fmtMoney(bank.cash);
  $("kpiRealized").textContent = fmtSigned(bank.realized);
  $("kpiRealized").className = trendClass(bank.realized);
  $("kpiWins").textContent = bank.settled_bets
    ? `${bank.wins} won of ${bank.settled_bets} · win rate ${fmtPct(bank.win_rate)}`
    : "no closed bets yet";
  $("kpiExposure").textContent = fmtMoney(bank.exposure);
  $("kpiOpen").textContent = bank.open_bets
    ? `${bank.open_bets} open bet${bank.open_bets > 1 ? "s" : ""}`
    : "no open bets";
  $("kpiUnrealized").textContent = fmtSigned(bank.unrealized);
  $("kpiUnrealized").className = trendClass(bank.unrealized);
  $("kpiTracked").textContent = state.learning.tracked_markets;
  const bot = state.bot;
  const singles = bot.priced_markets + bot.unrated_markets;
  $("kpiRated").textContent = singles
    ? `${bot.priced_markets} of ${singles} singles markets priced`
    : `${state.learning.rated_players} players rated`;
  $("coverageLine").textContent = singles
    ? `Rating coverage: ${bot.priced_markets} of ${singles} live singles match markets priced (${fmtPct(
        bot.coverage,
        0
      )}), so ${bot.unrated_markets} still wait for a rating. Elo history: ${bot.seed_done} of ${
        bot.seed_total
      } tennis series seeded. The bot prices a match only when both players have one.${
        bot.doubles_markets ? ` ${bot.doubles_markets} doubles markets are not priced.` : ""
      }`
    : `Elo history: ${bot.seed_done} of ${bot.seed_total} tennis series seeded.`;

  renderStatus(state);
  renderChart(state.equity_curve, bank.starting);
  renderCalibration(state.calibration);
  renderAnalystLearning(state.analyst_calibration, state.strategy_stats, state.tilt_buckets);
  renderBtcLearning(state.btc_stats, state.btc_calibration);
  const brier = state.learning.brier;
  const mktBrier = state.learning.market_brier;
  $("brierText").textContent =
    brier === null
      ? "no results yet"
      : `Model Brier ${brier.toFixed(3)} · Market Brier ${mktBrier === null || mktBrier === undefined ? "n/a" : mktBrier.toFixed(3)} · ${state.learning.samples} calls`;
  const liveCalls = state.learning.live_samples
    ? ` · ${state.learning.live_samples} live calls (model Brier ${Number(state.learning.live_brier).toFixed(3)} vs market ${
        state.learning.live_market_brier === null || state.learning.live_market_brier === undefined
          ? "n/a"
          : Number(state.learning.live_market_brier).toFixed(3)
      })`
    : ` · no resolved live calls yet`;
  const clv = state.learning.clv_samples
    ? ` · closing line value ${Number(state.learning.clv_cents) >= 0 ? "+" : ""}${Number(state.learning.clv_cents).toFixed(1)}c ` +
      `over ${state.learning.clv_samples} bets (beat close ${fmtPct(state.learning.clv_beat, 0)})`
    : " · no closing line yet";
  const analystCalls = state.learning.analyst_samples
    ? ` · analyst bets: model error ${Number(state.learning.analyst_brier).toFixed(3)} vs score-only ${
        state.learning.analyst_score_brier === null || state.learning.analyst_score_brier === undefined
          ? "n/a"
          : Number(state.learning.analyst_score_brier).toFixed(3)
      } over ${state.learning.analyst_samples} settled`
    : " · no settled analyst bets with fields yet";
  const btcCalls = state.learning.btc_samples
    ? ` · BTC 15m bets: model error ${Number(state.learning.btc_brier).toFixed(3)} vs market ${
        state.learning.btc_market_brier === null || state.learning.btc_market_brier === undefined
          ? "n/a"
          : Number(state.learning.btc_market_brier).toFixed(3)
      } over ${state.learning.btc_samples} settled`
    : " · no settled BTC 15m bets yet";
  $("learningFoot").textContent =
    `Skill weight ${Number(state.learning.skill_weight || 0).toFixed(2)} ` +
    `(raw ${Number(state.learning.skill_raw || 0).toFixed(2)}, t ${Number(state.learning.skill_t || 0).toFixed(2)}, n=${state.learning.fit_n || 0}) · ` +
    `${state.learning.samples} resolved predictions${liveCalls}${clv}${analystCalls}${btcCalls} · ${state.learning.rated_players} rated players. ` +
    `White line = observed win rate, bar = model, and the market price is in the tooltip.`;

  renderOpenBets(state.open_bets);
  renderWatchlist(state.watchlist, state.bot);
  renderMatchups(state.matchups || []);
  renderNews(state.news || []);
  renderContext(state.context_markets || [], state.enrich, state.bot);
  renderHistory(state.history, state.bankroll);
  renderLog(state.log);

  const p = state.params;
  $("paramsLine").textContent =
    `Rules: in-play only. Pre-match bets are off. Every singles match gets a pre-match watcher with its favourite. ` +
    `Main strategy: the bot analyses every live singles match before entry and picks the best strategy for that match from all match data ` +
    `(live score, serve, form, win rate, surface, rank, head-to-head, fatigue, pre-match favourite, live bid/ask/spread). ` +
    `When Kalshi has no live score yet, it uses the two live mid prices as the prior, tilted by the same match data. ` +
    `Strategies: favourite_dip_swing (pre-match favourite dipped below its pre-match price and still has positive edge; ` +
    `take profit +${p.paper_swing_take_profit_cents ?? 40}c else settle), favourite_hold (favourite with positive edge), ` +
    `leader_hold (model leader with positive edge), comeback_value (trailing side with underpriced comeback chance). ` +
    `The live market mid is the base chance; the match data tilt moves it by at most 3c, and the bot waits when there is no positive edge after fee. ` +
    `Chat analyst: on (a fresh pick posted in the owner's chat, valid for ${p.chat_pick_ttl_min ?? 15} min, is used first). ` +
    `AI analyst: ${p.analyst_ai === "on" ? "on" : "off"}. ` +
    `No fixed entry bands. One live bet per match in whole contracts worth at least ${fmtMoney((p.every_match_min_cost_cents ?? 100) / 100)} cash, ` +
    `ask ${p.every_match_min_price ?? 5}-${p.every_match_max_price ?? 95}c, spread ≤ ${p.every_match_max_spread ?? 10}c, live quote fresh and confirmed. ` +
    `Paper-only loggers (no bets, no ledger): live high-favorite YES at ${p.live_high_fav_mid ?? 70}c+ mid, ask ≤ ${p.live_high_fav_max_ask ?? 95}c, ` +
    `spread ≤ ${p.live_high_fav_max_spread ?? 12}c, edge ≥ ${fmtPct(p.live_min_edge ?? 0, 1)} after fee; ` +
    `and the live score win model with ${fmtPct(p.paper_live_score_min_edge ?? 0.02, 0)}+ edge after fee. ` +
    `Live high-favorite bets are off on the main ledger.`;

  const notice = $("notice");
  notice.textContent = `Simulated ${fmtMoney(bank.starting)} bankroll. The bot reads live Kalshi prices and records paper bets — no real orders are sent.`;
  if (state.account && state.account.error) {
    notice.textContent = `Kalshi account: ${state.account.error} — paper trading continues.`;
  }
}

const POLL_ACTIVE_MS = 60000;
const POLL_HIDDEN_MS = 300000;
let stateTimer = null;

async function refresh() {
  if (stateTimer) {
    clearTimeout(stateTimer);
    stateTimer = null;
  }
  try {
    const res = await fetch("/api/state", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    render(await res.json());
  } catch (err) {
    $("liveText").textContent = "cannot reach bot";
    $("liveState").querySelector(".dot").className = "dot bad";
  } finally {
    stateTimer = setTimeout(refresh, document.hidden ? POLL_HIDDEN_MS : POLL_ACTIVE_MS);
  }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh();
});

$("pauseBtn").addEventListener("click", async () => {
  const paused = $("pauseBtn").textContent === "Pause";
  await fetch(`/api/pause?paused=${paused ? 1 : 0}`, { method: "POST" });
  refresh();
});

refresh();
refreshLive();
