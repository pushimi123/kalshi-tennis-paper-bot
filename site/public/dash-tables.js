// Open bets, model vs market, closed bets and the activity log.
import { $, escapeHtml, fmtDate, fmtEdge, fmtMoney, fmtPct, fmtSigned, timeAgo, trendClass } from "./dash-format.js";

export function renderOpenBets(bets) {
  const table = $("openBets");
  const empty = $("openEmpty");
  $("openSummary").textContent = bets.length
    ? `${bets.length} open · ${fmtMoney(bets.reduce((s, b) => s + b.cost + b.fee, 0))} at risk`
    : "none";
  if (!bets.length) {
    table.innerHTML = "";
    empty.hidden = false;
    empty.innerHTML =
      "<strong>No open bets.</strong> The bot only bets when its model probability beats the live Kalshi price by the edge threshold.";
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

export function renderWatchlist(rows, bot) {
  const table = $("watchlist");
  const empty = $("watchEmpty");
  if (!rows.length) {
    table.innerHTML = "";
    empty.hidden = false;
    empty.innerHTML =
      `<strong>No match markets priced yet.</strong> The bot checks Kalshi tennis match markets every ${bot.poll_seconds || 60}s ` +
      `and prices a match only when both players have a rating. It last saw ${bot.open_markets || 0} open match markets ` +
      `and priced ${bot.priced_markets || 0} of them. Elo history is seeded for ${bot.seed_done || 0} of ${bot.seed_total || 0} series.`;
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

export function renderHistory(rows) {
  const table = $("history");
  const empty = $("historyEmpty");
  const won = rows.filter((r) => r.payout > 0).length;
  const sold = rows.filter((r) => r.kind === "sold").length;
  $("historySummary").textContent = rows.length
    ? `${won} won / ${rows.length} closed${sold ? ` · ${sold} sold early` : ""}`
    : "none";
  if (!rows.length) {
    table.innerHTML = "";
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  table.innerHTML = `
    <thead><tr>
      <th>Closed</th><th>Match</th><th>Side</th><th>Player</th><th class="right">Entry</th>
      <th class="right">Model</th><th class="right">P&amp;L</th>
    </tr></thead>
    <tbody>${rows
      .map(
        (r) => `<tr>
        <td class="muted">${fmtDate(r.settled_at)}${r.kind === "sold" ? ' <span class="pill tour">sold</span>' : ""}</td>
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

export function renderLog(rows) {
  $("log").innerHTML = rows
    .map((row) => `<li class="${escapeHtml(row.level)}"><time>${fmtDate(row.ts)}</time>${escapeHtml(row.message)}</li>`)
    .join("");
}
