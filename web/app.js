const $ = (id) => document.getElementById(id);

const fmtMoney = (value, digits = 2) => {
  if (value === null || value === undefined) return "—";
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(digits)}`;
};

const fmtSigned = (value, digits = 2) => {
  if (value === null || value === undefined) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(digits)}`;
};

const fmtPct = (value, digits = 0) =>
  value === null || value === undefined ? "—" : `${(value * 100).toFixed(digits)}%`;

const fmtEdge = (value) =>
  value === null || value === undefined ? "—" : `${value > 0 ? "+" : ""}${(value * 100).toFixed(1)}%`;

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const timeAgo = (iso) => {
  if (!iso) return "—";
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (Number.isNaN(diff)) return "—";
  if (diff < 0) return "just now";
  if (diff < 60) return `${Math.floor(diff)}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
};

const timeUntil = (iso) => {
  if (!iso) return "—";
  const diff = (new Date(iso).getTime() - Date.now()) / 1000;
  if (Number.isNaN(diff)) return "—";
  if (diff <= 0) return "closing";
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
};

const fmtDate = (iso) => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

const trendClass = (value) => (value > 0 ? "up" : value < 0 ? "down" : "");
const trendText = (value) => (value > 0 ? "up" : value < 0 ? "down" : "flat");

function renderChart(points, starting) {
  const svg = $("equityChart");
  const width = 720;
  const height = 220;
  const pad = 10;
  if (!points.length) {
    svg.innerHTML = "";
    return;
  }
  const values = points.map((p) => p.equity);
  let min = Math.min(...values, starting);
  let max = Math.max(...values, starting);
  if (max - min < 0.5) {
    min -= 0.5;
    max += 0.5;
  }
  const span = max - min;
  const x = (i) => (points.length === 1 ? pad : pad + (i / (points.length - 1)) * (width - pad * 2));
  const y = (v) => pad + (1 - (v - min) / span) * (height - pad * 2);

  const line = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(2)},${y(p.equity).toFixed(2)}`).join(" ");
  const area = `${line} L${x(points.length - 1).toFixed(2)},${height - pad} L${x(0).toFixed(2)},${height - pad} Z`;
  const baseY = y(starting).toFixed(2);
  const last = points[points.length - 1];

  svg.innerHTML = `
    <defs>
      <linearGradient id="fill" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#c9f45c" stop-opacity="0.28"/>
        <stop offset="100%" stop-color="#c9f45c" stop-opacity="0"/>
      </linearGradient>
    </defs>
    <path d="${area}" fill="url(#fill)"></path>
    <line x1="${pad}" x2="${width - pad}" y1="${baseY}" y2="${baseY}" stroke="#3a4a3b" stroke-width="1" stroke-dasharray="4 5" vector-effect="non-scaling-stroke"></line>
    <path d="${line}" fill="none" stroke="#c9f45c" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"></path>
    <circle cx="${x(points.length - 1).toFixed(2)}" cy="${y(last.equity).toFixed(2)}" r="4" fill="#c9f45c"></circle>`;

  const low = Math.min(...values);
  const high = Math.max(...values);
  $("curveRange").textContent = `low ${fmtMoney(low)} · high ${fmtMoney(high)} · ${points.length} points`;
  $("curveRange").className = "muted";
}

function renderCalibration(rows) {
  const box = $("calibration");
  if (!rows.length) {
    box.innerHTML = `<div class="cal-empty">Calibration appears after tennis markets resolve. The bot records every prediction, then compares it with the result.</div>`;
    return;
  }
  box.innerHTML = rows
    .map((row) => {
      const predicted = Math.max(0, Math.min(1, row.predicted));
      const actual = Math.max(0, Math.min(1, row.actual));
      return `<div class="cal-row">
        <span class="num">${escapeHtml(row.label)}</span>
        <div class="bar-track" title="predicted ${fmtPct(predicted)} · actual ${fmtPct(actual)} · n=${row.n}">
          <div class="bar-fill" style="width:${(predicted * 100).toFixed(1)}%"></div>
          <div class="bar-actual" style="left:${(actual * 100).toFixed(1)}%"></div>
        </div>
        <span class="num right">${fmtPct(actual)} · ${row.n}</span>
      </div>`;
    })
    .join("");
}

function renderOpenBets(bets) {
  const table = $("openBets");
  const empty = $("openEmpty");
  $("openSummary").textContent = bets.length
    ? `${bets.length} open · ${fmtMoney(bets.reduce((s, b) => s + b.cost + b.fee, 0))} at risk`
    : "none";
  if (!bets.length) {
    table.innerHTML = "";
    empty.hidden = false;
    empty.innerHTML = "<strong>No open bets.</strong> The bot only bets when its model probability beats the live Kalshi price by the edge threshold.";
    return;
  }
  empty.hidden = true;
  table.innerHTML = `
    <thead><tr>
      <th>Match</th><th>Side</th><th>Player</th><th class="right">Entry</th><th class="right">Model</th>
      <th class="right">Edge</th><th class="right">Size</th><th class="right">Now</th><th class="right">P&amp;L</th><th>Age</th>
    </tr></thead>
    <tbody>${bets
      .map(
        (b) => `<tr>
        <td class="title-cell">${escapeHtml(b.event_title)} <span class="pill tour">${escapeHtml(b.tour)}</span></td>
        <td><span class="pill ${b.side}">${b.side.toUpperCase()}</span></td>
        <td>${escapeHtml(b.player)}</td>
        <td class="right num">${(b.price * 100).toFixed(0)}¢</td>
        <td class="right num">${fmtPct(b.model_prob, 1)}</td>
        <td class="right num ${b.edge > 0 ? "up" : ""}">${fmtEdge(b.edge)}</td>
        <td class="right num">${b.contracts} · ${fmtMoney(b.cost + b.fee)}</td>
        <td class="right num">${b.mark}¢</td>
        <td class="right num ${trendClass(b.unrealized)}">${fmtSigned(b.unrealized)}</td>
        <td class="muted">${timeAgo(b.created_at)}</td>
      </tr>`
      )
      .join("")}</tbody>`;
}

function renderWatchlist(rows, bot) {
  const table = $("watchlist");
  const empty = $("watchEmpty");
  if (!rows.length) {
    table.innerHTML = "";
    empty.hidden = false;
    empty.innerHTML =
      `<strong>No match markets priced yet.</strong> The bot checks Kalshi ATP and WTA match markets every ${bot.poll_seconds || 60}s. ` +
      `It last saw ${bot.open_markets || 0} open match markets. The live tournament markets are in the card above.`;
    return;
  }
  empty.hidden = true;
  table.innerHTML = `
    <thead><tr>
      <th>Match</th><th>Tour</th><th>Player</th><th class="right">Model</th><th class="right">Price</th>
      <th class="right">Edge</th><th>Closes</th><th>Updated</th>
    </tr></thead>
    <tbody>${rows
      .map(
        (r) => `<tr>
        <td class="title-cell">${escapeHtml(r.event_title)}</td>
        <td><span class="pill tour">${escapeHtml(r.tour)}</span></td>
        <td>${escapeHtml(r.player)}</td>
        <td class="right num">${fmtPct(r.model_prob, 1)}</td>
        <td class="right num">${Math.round(r.market_price)}¢</td>
        <td class="right num ${r.edge > 0 ? "up" : "down"}">${fmtEdge(r.edge)}</td>
        <td class="muted">${fmtDate(r.close_time)}</td>
        <td class="muted">${timeAgo(r.updated_at)}</td>
      </tr>`
      )
      .join("")}</tbody>`;
}

const fmtPrice = (value) => (value === null || value === undefined ? "—" : `${Math.round(value)}¢`);
const fmtMid = (value) =>
  value === null || value === undefined ? "—" : `${Number.isInteger(value) ? value : value.toFixed(1)}¢`;

function renderLive(data) {
  const counts = data.counts || {};
  const matchCount = counts.match_markets || 0;
  const eventCount = counts.match_events || 0;
  const futuresCount = (counts.KXATP || 0) + (counts.KXWTA || 0);
  $("liveMeta").textContent = `${data.source} · fetched ${timeAgo(data.fetched_at)}`;
  $("futuresCount").textContent = `${futuresCount} open markets`;
  $("matchCount").textContent = `${matchCount} open markets · ${eventCount} matches · ${counts.series_checked || 0} tennis series checked` +
    `${counts.live_feed && counts.live_feed !== "off" ? ` · live data ${counts.live_feed}` : ""}` +
    `${counts.milestone_events ? ` · ${counts.milestone_events} with milestone` : ""}`;

  const futures = data.futures || [];
  const futuresTable = $("futures");
  const futuresEmpty = $("futuresEmpty");
  if (!futures.length) {
    futuresTable.innerHTML = "";
    futuresEmpty.hidden = false;
    futuresEmpty.innerHTML = data.errors && data.errors.length
      ? `<strong>Kalshi request failed.</strong> ${escapeHtml(data.errors.join(" · "))}`
      : "<strong>No open tournament markets.</strong> Kalshi returned an empty list for KXATP and KXWTA.";
  } else {
    futuresEmpty.hidden = true;
    const groups = new Map();
    for (const row of futures) {
      if (!groups.has(row.event_title)) groups.set(row.event_title, []);
      groups.get(row.event_title).push(row);
    }
    const body = [...groups.entries()]
      .map(([title, allRows]) => {
        const total = allRows[0].event_total || allRows.length;
        const rows = allRows.slice(0, 5);
        return `<tr class="group"><td colspan="8">${escapeHtml(title)} · top ${rows.length} of ${total} by mid price</td></tr>` +
          rows.map((r) => `<tr>
            <td>${escapeHtml(r.player)} <span class="pill tour">${escapeHtml(r.tour)}</span></td>
            <td class="right num">${fmtPrice(r.bid)}</td>
            <td class="right num">${fmtPrice(r.ask)}</td>
            <td class="right num">${fmtMid(r.mid)}</td>
            <td class="right num">${fmtPrice(r.last)}</td>
            <td class="right num">${r.volume ? r.volume.toFixed(0) : "0"}</td>
            <td class="right num">${r.open_interest ? r.open_interest.toFixed(0) : "0"}</td>
            <td class="muted">${fmtDate(r.close_time)}</td>
          </tr>`).join("");
      })
      .join("");
    futuresTable.innerHTML = `<thead><tr><th>Player</th><th class="right">Bid</th><th class="right">Ask</th><th class="right">Mid</th><th class="right">Last</th><th class="right">Volume</th><th class="right">Open interest</th><th>Closes</th></tr></thead><tbody>${body}</tbody>`;
  }

  const matches = data.matches || [];
  const matchTable = $("matches");
  const matchEmpty = $("matchEmpty");
  if (!matches.length) {
    matchTable.innerHTML = "";
    matchEmpty.hidden = false;
    matchEmpty.innerHTML = `<strong>Kalshi returned 0 active tennis match markets.</strong> ` +
      `The bot checked ${counts.series_checked || 0} tennis series and ${counts.match_series || 0} match series. ` +
      `It polls again every ${15}s and prices matches as soon as they are listed.`;
  } else {
    matchEmpty.hidden = true;
    const byEvent = new Map();
    for (const row of matches) {
      const key = r => `${r.event_title}|${r.close_time}`;
      if (!byEvent.has(key(row))) byEvent.set(key(row), []);
      byEvent.get(key(row)).push(row);
    }
    const body = [...byEvent.values()]
      .map((rows) => {
        const head = rows[0];
        return `<tr class="group"><td colspan="11">${escapeHtml(head.event_title)} · ${head.tour}${head.series ? " · " + escapeHtml(head.series) : ""}${rows.some((r) => r.live) ? " · LIVE" : ""}${head.start_time ? " · start " + fmtDate(head.start_time) : ""} · closes ${fmtDate(head.close_time)}</td></tr>` +
          rows.map((r) => `<tr>
            <td>${escapeHtml(r.player)}${r.country ? ` <span class="muted">${escapeHtml(r.country)}</span>` : ""}${r.live ? ` <span class="pill live">live${r.live_score ? ` ${escapeHtml(r.live_score)}` : ""}</span>` : ""}</td>
            <td class="right num">${fmtPrice(r.bid)}</td>
            <td class="right num">${fmtPrice(r.ask)}</td>
            <td class="right num">${fmtMid(r.mid)}</td>
            <td class="right num">${fmtPrice(r.last)}</td>
            <td class="right num">${r.volume ? r.volume.toFixed(0) : "0"}</td>
            <td class="right num">${r.open_interest ? r.open_interest.toFixed(0) : "0"}</td>
            <td class="right num">${r.ask_depth !== undefined ? `${Math.round(r.bid_depth)}/${Math.round(r.ask_depth)}` : "—"}</td>
            <td class="right num">${r.swing_5m !== undefined ? `${r.swing_5m > 0 ? "+" : ""}${Number(r.swing_5m).toFixed(1)}¢` : "—"}</td>
            <td class="right num">${fmtPct(r.model_prob, 1)}</td>
            <td class="muted">${timeUntil(r.close_time)}</td>
          </tr>`).join("");
      })
      .join("");
    matchTable.innerHTML = `<thead><tr><th>Player</th><th class="right">Bid</th><th class="right">Ask</th><th class="right">Mid</th><th class="right">Last</th><th class="right">Volume</th><th class="right">Open interest</th><th class="right">Depth 5c</th><th class="right">5m swing</th><th class="right">Model</th><th>Closes in</th></tr></thead><tbody>${body}</tbody>`;
  }
}

async function refreshLive() {
  try {
    const res = await fetch("/api/live", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    renderLive(await res.json());
  } catch (err) {
    $("liveMeta").textContent = `cannot reach Kalshi feed (${err.message})`;
  } finally {
    setTimeout(refreshLive, document.hidden ? 60000 : 15000);
  }
}

function renderHistory(rows) {
  const table = $("history");
  const empty = $("historyEmpty");
  const won = rows.filter((r) => r.payout > 0).length;
  $("historySummary").textContent = rows.length ? `${won} won / ${rows.length} settled` : "none";
  if (!rows.length) {
    table.innerHTML = "";
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  table.innerHTML = `
    <thead><tr>
      <th>Settled</th><th>Match</th><th>Side</th><th>Player</th><th class="right">Entry</th>
      <th class="right">Model</th><th class="right">P&amp;L</th>
    </tr></thead>
    <tbody>${rows
      .map(
        (r) => `<tr>
        <td class="muted">${fmtDate(r.settled_at)}</td>
        <td class="title-cell">${escapeHtml(r.event_title)}</td>
        <td><span class="pill ${r.side}">${r.side.toUpperCase()}</span></td>
        <td>${escapeHtml(r.player)}</td>
        <td class="right num">${(r.price * 100).toFixed(0)}¢</td>
        <td class="right num">${fmtPct(r.model_prob, 1)}</td>
        <td class="right num ${trendClass(r.pnl)}">${fmtSigned(r.pnl)}</td>
      </tr>`
      )
      .join("")}</tbody>`;
}

function renderLog(rows) {
  $("log").innerHTML = rows
    .map(
      (row) => `<li class="${escapeHtml(row.level)}"><time>${fmtDate(row.ts)}</time>${escapeHtml(row.message)}</li>`
    )
    .join("");
}

function renderStatus(state) {
  const live = $("liveState");
  const dot = live.querySelector(".dot");
  const text = $("liveText");
  const bot = state.bot;
  const errorFresh = bot.last_error_ts && Date.now() - new Date(bot.last_error_ts).getTime() < 5 * 60 * 1000;
  dot.className = "dot";
  if (state.paused) {
    dot.classList.add("bad");
    text.textContent = "paused";
  } else if (errorFresh) {
    dot.classList.add("bad");
    text.textContent = "API error — retrying";
  } else {
    dot.classList.add("ok");
    text.textContent = `live · checked ${timeAgo(bot.last_cycle)} · ${bot.open_markets} markets`;
  }
  $("pauseBtn").textContent = state.paused ? "Resume" : "Pause";
  $("liveState").title = bot.last_error || "";
}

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
    : "no settled bets yet";
  $("kpiExposure").textContent = fmtMoney(bank.exposure);
  $("kpiOpen").textContent = bank.open_bets ? `${bank.open_bets} open bet${bank.open_bets > 1 ? "s" : ""}` : "no open bets";
  $("kpiUnrealized").textContent = fmtSigned(bank.unrealized);
  $("kpiUnrealized").className = trendClass(bank.unrealized);
  $("kpiTracked").textContent = state.learning.tracked_markets;
  $("kpiRated").textContent = `${state.learning.rated_players} players rated`;

  renderStatus(state);
  renderChart(state.equity_curve, bank.starting);
  renderCalibration(state.calibration);
  const brier = state.learning.brier;
  $("brierText").textContent = brier === null ? "no results yet" : `Brier ${brier.toFixed(3)} · ${state.learning.samples} calls`;
  $("learningFoot").textContent =
    `Model scale β ${state.learning.beta.toFixed(2)} · ${state.learning.samples} resolved predictions · ` +
    `${state.learning.rated_players} rated players. White line = observed win rate, bar = predicted.`;

  renderOpenBets(state.open_bets);
  renderWatchlist(state.watchlist, state.bot);
  renderHistory(state.history);
  renderLog(state.log);

  const p = state.params;
  $("paramsLine").textContent =
    `Rules: model probability ≥ ${fmtPct(p.min_model_prob ?? 0.65, 0)} · edge ≥ ${fmtPct(p.min_edge, 1)} · price ${fmtPct(p.min_price)}–${fmtPct(p.max_price)} · ` +
    `half Kelly capped at ${fmtPct(p.max_stake_fraction)} of equity · max ${p.max_open_bets} open bets · ` +
    `pre-match bets open until the match starts.`;

  const notice = $("notice");
  notice.textContent =
    `Simulated ${fmtMoney(bank.starting)} bankroll. The bot reads live Kalshi prices and records paper bets — no real orders are sent.`;
  if (state.account && state.account.error) {
    notice.textContent = `Kalshi account: ${state.account.error} — paper trading continues.`;
  } else if (state.account) {
    notice.textContent = `Paper trading on Kalshi ${state.kalshi_env}. Read-only account link: balance ${fmtMoney(
      state.account.balance
    )}, ${state.account.positions} positions. No real orders are sent.`;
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
