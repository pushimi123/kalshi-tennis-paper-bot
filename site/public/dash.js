// Dashboard entry: read /api/state, paint every card, keep it fresh.
import { $, fmtEdge, fmtMoney, fmtPct, fmtSigned, trendClass } from "./dash-format.js?v=2";
import { renderCalibration, renderChart } from "./dash-charts.js?v=2";
import { renderContext, renderHistory, renderLog, renderMatchups, renderNews, renderOpenBets, renderWatchlist } from "./dash-tables.js?v=2";
import { refreshLive, renderStatus } from "./dash-live.js?v=2";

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
  $("learningFoot").textContent =
    `Skill weight ${Number(state.learning.skill_weight || 0).toFixed(2)} ` +
    `(raw ${Number(state.learning.skill_raw || 0).toFixed(2)}, t ${Number(state.learning.skill_t || 0).toFixed(2)}, n=${state.learning.fit_n || 0}) · ` +
    `${state.learning.samples} resolved predictions${liveCalls}${clv} · ${state.learning.rated_players} rated players. ` +
    `White line = observed win rate, bar = model, and the market price is in the tooltip.`;

  renderOpenBets(state.open_bets);
  renderWatchlist(state.watchlist, state.bot);
  renderMatchups(state.matchups || []);
  renderNews(state.news || []);
  renderContext(state.context_markets || [], state.enrich, state.bot);
  renderHistory(state.history);
  renderLog(state.log);

  const p = state.params;
  $("paramsLine").textContent =
    `Rules: model probability ≥ ${fmtPct(p.min_model_prob ?? 0.65, 0)} · skip prices ${fmtPct(p.skip_price_min ?? 0.4, 0)}–${fmtPct(p.skip_price_max ?? 0.55, 0)} · ` +
    `edge ≥ ${fmtPct(p.min_edge, 1)} pre-match, ${fmtPct(p.live_min_edge || 0.06, 1)} live · price ${fmtPct(p.min_price)}–${fmtPct(p.max_price)} · ` +
    `half Kelly capped at ${fmtPct(p.max_stake_fraction)} (live ${fmtPct(p.live_max_stake_fraction || 0.04)}) · ` +
    `max ${p.max_open_bets} open bets (${p.live_max_open || 12} live) · ` +
    `pre-match bets open until the match starts · ` +
    `live window ${Math.round(((p.live_window_minutes || 210) / 60) * 10) / 10}h before the expected end to +${p.live_grace_minutes || 30}min · ` +
    `one bet per match · ` +
    `edge is net of the Kalshi fee · high-conviction bets hold to settlement and stop at −${fmtPct(p.stop_loss_return, 0)} · ` +
    `older low-conviction bets sell at +${fmtPct(p.take_profit_return, 0)} when the edge is gone ` +
    `(+${fmtPct(p.live_take_profit_return || 0, 0)} live), trail from +${fmtPct(p.trailing_start || 0, 0)} ` +
    `(+${fmtPct(p.live_trailing_start || 0, 0)} live), or take profit on falling momentum.`;

  const notice = $("notice");
  notice.textContent = `Simulated ${fmtMoney(bank.starting)} bankroll. The bot reads live Kalshi prices and records paper bets — no real orders are sent.`;
  if (state.account && state.account.error) {
    notice.textContent = `Kalshi account: ${state.account.error} — paper trading continues.`;
  }
}

async function refresh() {
  try {
    const res = await fetch("/api/state", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    render(await res.json());
  } catch (err) {
    $("liveText").textContent = "cannot reach bot";
    $("liveState").querySelector(".dot").className = "dot bad";
  } finally {
    setTimeout(refresh, document.hidden ? 30000 : 10000);
  }
}

$("pauseBtn").addEventListener("click", async () => {
  const paused = $("pauseBtn").textContent === "Pause";
  await fetch(`/api/pause?paused=${paused ? 1 : 0}`, { method: "POST" });
  refresh();
});

refresh();
refreshLive();
