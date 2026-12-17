// The live Kalshi card and the status dot.
import { $, escapeHtml, fmtDate, fmtMid, fmtPct, fmtPrice, timeAgo, timeUntil } from "./dash-format.js";

export function renderLive(data) {
  const counts = data.counts || {};
  const matchCount = counts.match_markets || 0;
  const eventCount = counts.match_events || 0;
  const futuresCount = (counts.KXATP || 0) + (counts.KXWTA || 0);
  $("liveMeta").textContent = `${data.source} · fetched ${timeAgo(data.fetched_at)}`;
  $("futuresCount").textContent = `${futuresCount} open markets`;
  const priced = counts.priced_markets || 0;
  const share = matchCount ? Math.round((priced / matchCount) * 100) : 0;
  $("matchCount").textContent =
    `${priced} of ${matchCount} markets priced (${share}%) · ${eventCount} matches · ${counts.live_events || 0} live` +
    `${counts.live_feed && counts.live_feed !== "off" ? ` · score feed ${counts.live_feed}` : ""}` +
    `${counts.book_markets ? ` · book depth on ${counts.book_markets}` : ""}` +
    `${counts.swing_markets ? ` · 5m swing on ${counts.swing_markets}` : ""}` +
    `${counts.milestone_events ? ` · ${counts.milestone_events} with Kalshi milestone` : ""}` +
    `${liveStatsCount(data.matches) ? ` · ${liveStatsCount(data.matches)} with live stats` : ""}` +
    ` · ${counts.series_total || 0} tennis series watched`;

  const futures = data.futures || [];
  const futuresTable = $("futures");
  const futuresEmpty = $("futuresEmpty");
  if (!futures.length) {
    futuresTable.innerHTML = "";
    futuresEmpty.hidden = false;
    futuresEmpty.innerHTML =
      data.errors && data.errors.length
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
        return (
          `<tr class="group"><td colspan="8">${escapeHtml(title)} · top ${rows.length} of ${total} by mid price</td></tr>` +
          rows
            .map(
              (r) => `<tr>
            <td>${escapeHtml(r.player)} <span class="pill tour">${escapeHtml(r.tour)}</span></td>
            <td class="right num">${fmtPrice(r.bid)}</td>
            <td class="right num">${fmtPrice(r.ask)}</td>
            <td class="right num">${fmtMid(r.mid)}</td>
            <td class="right num">${fmtPrice(r.last)}</td>
            <td class="right num">${r.volume ? r.volume.toFixed(0) : "0"}</td>
            <td class="right num">${r.open_interest ? r.open_interest.toFixed(0) : "0"}</td>
            <td class="muted">${fmtDate(r.close_time)}</td>
          </tr>`
            )
            .join("")
        );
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
    matchEmpty.innerHTML =
      `<strong>Kalshi returned 0 active tennis match markets.</strong> The bot watched ${counts.series_total || 0} tennis series. ` +
      `It polls again every 60s and prices matches as soon as they are listed.`;
  } else {
    matchEmpty.hidden = true;
    const byEvent = new Map();
    for (const row of matches) {
      const key = `${row.event_title}|${row.close_time}`;
      if (!byEvent.has(key)) byEvent.set(key, []);
      byEvent.get(key).push(row);
    }
    const body = [...byEvent.values()]
      .map((rows) => {
        const head = rows[0];
        return (
          `<tr class="group"><td colspan="11">${escapeHtml(head.event_title)} · ${head.tour}${head.series ? " · " + escapeHtml(head.series) : ""}${rows.some((r) => r.live) ? " · LIVE" : ""}${head.start_time ? " · start " + fmtDate(head.start_time) : ""} · closes ${fmtDate(head.close_time)}</td></tr>` +
          rows
            .map(
              (r) => `<tr>
            <td>${escapeHtml(r.player)}${r.country ? ` <span class="muted">${escapeHtml(r.country)}</span>` : ""}${r.live ? ` <span class="pill live">live${r.live_score ? ` ${escapeHtml(r.live_score)}` : ""}</span>` : ""}</td>
            <td class="right num">${fmtPrice(r.bid)}</td>
            <td class="right num">${fmtPrice(r.ask)}</td>
            <td class="right num">${fmtMid(r.mid)}</td>
            <td class="right num">${fmtPrice(r.last)}</td>
            <td class="right num">${r.volume ? r.volume.toFixed(0) : "0"}</td>
            <td class="right num">${r.open_interest ? r.open_interest.toFixed(0) : "0"}</td>
            <td class="right num">${r.bid_depth !== undefined ? `${Math.round(r.bid_depth)}/${Math.round(r.ask_depth)}` : "—"}</td>
            <td class="right num">${r.swing_5m !== undefined ? `${r.swing_5m > 0 ? "+" : ""}${Number(r.swing_5m).toFixed(1)}c` : "—"}</td>
            <td class="right num">${fmtPct(r.model_prob, 1)}</td>
            <td class="muted">${timeUntil(r.close_time)}</td>
          </tr>`
            )
            .join("")
        );
      })
      .join("");
    matchTable.innerHTML = `<thead><tr><th>Player</th><th class="right">Bid</th><th class="right">Ask</th><th class="right">Mid</th><th class="right">Last</th><th class="right">Volume</th><th class="right">Open interest</th><th class="right">Depth 5c</th><th class="right">5m swing</th><th class="right">Model</th><th>Closes in</th></tr></thead><tbody>${body}</tbody>`;
  }
  renderLiveStats(matches);
}

function liveStatsCount(matches) {
  return new Set(
    (matches || [])
      .filter((row) => row.live && row.live_stats)
      .map((row) => row.event_ticker || row.ticker || row.event_title)
  ).size;
}

const statPct = (numerator, denominator) => {
  if (numerator === undefined || numerator === null || denominator === undefined || denominator === null) return "—";
  if (!(denominator > 0)) return "—";
  return `${Math.round((numerator / denominator) * 100)}%`;
};
const ratioText = (part, total) =>
  part === undefined || part === null || total === undefined || total === null ? "—" : `${part}/${total}`;

// Live match stats: points in the score pill, then per-player serve and break
// numbers from Kalshi live data (Genius Sports). Only live rows with stats show.
function renderLiveStats(matches) {
  const table = $("liveStats");
  const empty = $("liveStatsEmpty");
  if (!table || !empty) return;
  const byEvent = new Map();
  for (const row of matches || []) {
    if (!row.live || !row.live_stats) continue;
    const key = row.event_ticker || row.ticker || row.event_title;
    if (!byEvent.has(key)) byEvent.set(key, []);
    byEvent.get(key).push(row);
  }
  const groups = [...byEvent.values()];
  $("liveStatsMeta").textContent = groups.length
    ? `${groups.length} live match${groups.length === 1 ? "" : "es"} with stats`
    : "no live stats yet";
  if (!groups.length) {
    table.innerHTML = "";
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  const body = groups
    .map((rows) => {
      const head = rows[0];
      const status = String(head.match_status || "").replace(/_/g, " ");
      return (
        `<tr class="group"><td colspan="10">${escapeHtml(head.event_title || "")}${status ? ` · ${escapeHtml(status)}` : ""}</td></tr>` +
        rows
          .map((row) => {
            const s = row.live_stats || {};
            const servicePoints = (s.service_points_won ?? 0) + (s.service_points_lost ?? 0);
            return `<tr>
            <td>${escapeHtml(row.player)}</td>
            <td>${row.live_score ? `<span class="pill live">${escapeHtml(row.live_score)}</span>` : "—"}</td>
            <td class="right num">${s.aces ?? "—"}</td>
            <td class="right num">${s.double_faults ?? "—"}</td>
            <td class="right num">${statPct(s.first_serve_successful, servicePoints)}</td>
            <td class="right num">${statPct(s.first_serve_points_won, s.first_serve_successful)}</td>
            <td class="right num">${statPct(s.second_serve_points_won, s.second_serve_successful)}</td>
            <td class="right num">${statPct(s.service_points_won, servicePoints)}</td>
            <td class="right num">${ratioText(s.breakpoints_won, s.total_breakpoints)}</td>
            <td class="right num">${s.points_won ?? "—"}</td>
          </tr>`;
          })
          .join("")
      );
    })
    .join("");
  table.innerHTML = `<thead><tr><th>Player</th><th>Score</th><th class="right">Aces</th><th class="right">Double faults</th><th class="right">1st serve in</th><th class="right">1st serve won</th><th class="right">2nd serve won</th><th class="right">Service points won</th><th class="right">Break points</th><th class="right">Points won</th></tr></thead><tbody>${body}</tbody>`;
}

const LIVE_POLL_ACTIVE_MS = 60000;
const LIVE_POLL_HIDDEN_MS = 300000;
let liveTimer = null;

export async function refreshLive() {
  if (liveTimer) {
    clearTimeout(liveTimer);
    liveTimer = null;
  }
  try {
    const res = await fetch("/api/live", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    renderLive(await res.json());
  } catch (err) {
    $("liveMeta").textContent = `cannot reach Kalshi feed (${err.message})`;
  } finally {
    liveTimer = setTimeout(refreshLive, document.hidden ? LIVE_POLL_HIDDEN_MS : LIVE_POLL_ACTIVE_MS);
  }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshLive();
});

export function renderStatus(state) {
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
    text.textContent = `live · checked ${timeAgo(bot.last_cycle)} · ${bot.priced_markets}/${bot.open_markets} priced${
      bot.live_markets ? ` · ${bot.live_markets} live` : ""
    }`;
  }
  $("pauseBtn").textContent = state.paused ? "Resume" : "Pause";
  live.title = bot.last_error || "";
}
