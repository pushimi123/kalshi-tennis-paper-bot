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
      <th class="right">Edge</th><th class="right">Size</th><th class="right">Now</th><th class="right">P&amp;L</th><th>Signals</th><th>Age</th>
    </tr></thead>
    <tbody>${bets
      .map(
        (b) => `<tr>
        <td class="title-cell">${escapeHtml(b.event_title)} <span class="pill tour">${escapeHtml(b.tour)}</span>${b.live ? ' <span class="pill live">LIVE</span>' : ""}</td>
        <td><span class="pill ${b.side}">${b.side.toUpperCase()}</span></td>
        <td>${escapeHtml(b.player)}</td>
        <td class="right num">${(b.price * 100).toFixed(0)}¢</td>
        <td class="right num">${fmtPct(b.model_prob, 1)}</td>
        <td class="right num ${b.edge > 0 ? "up" : ""}">${fmtEdge(b.edge)}</td>
        <td class="right num">${b.contracts} · ${fmtMoney(b.cost + b.fee)}</td>
        <td class="right num">${b.mark}¢</td>
        <td class="right num ${trendClass(b.unrealized)}">${fmtSigned(b.unrealized)}</td>
        <td class="muted">${signalText(b)}</td>
        <td class="muted">${timeAgo(b.created_at)}</td>
      </tr>`
      )
      .join("")}</tbody>`;
}

const signalText = (row) => {
  const parts = [];
  if (row.surface) parts.push(row.surface);
  if (row.form) parts.push(`form ${row.form}`);
  if (row.signals) parts.push(row.signals);
  return parts.length ? escapeHtml(parts.join(" · ")) : "Elo only";
};

const statPct = (value) => (value === null || value === undefined ? "—" : `${Number(value).toFixed(1)}%`);
const recordText = (record) =>
  record && record.matches ? `${record.wins}-${record.matches - record.wins} (${statPct(record.win_pct)})` : "—";
const num = (value) =>
  value === null || value === undefined ? "<span class=\"muted\">—</span>" : escapeHtml(String(value));
const newsBadge = (side) => {
  if (!side) return "";
  if (side.injury) return ' <span class="pill no">injury news</span>';
  if (side.news && side.news.length) return ' <span class="pill tour">news</span>';
  return "";
};

// Match data card: both players side by side, with surface record, form, serve
// numbers, rest, head-to-head, live score, model price and signals.
export function renderMatchups(rows) {
  const table = $("matchups");
  const empty = $("matchupEmpty");
  $("matchupMeta").textContent = rows.length
    ? `${rows.length} priced matches · live first`
    : "live and upcoming priced matches";
  if (!rows.length) {
    table.innerHTML = "";
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  const sideRow = (side, signals) => {
    const serve = (side.serve && side.serve.overall) || {};
    const form = side.form || {};
    const rank = side.rank ? `#${side.rank}${side.rank_points ? ` · ${side.rank_points} pts` : ""}` : "—";
    const profile = [side.age ? `${Number(side.age).toFixed(1)}y` : null, side.height ? `${side.height}cm` : null, side.hand || null]
      .filter(Boolean)
      .join(" · ") || "—";
    return `<tr>
      <td class="title-cell">${escapeHtml(side.name)}${side.country ? ` <span class="muted">${escapeHtml(side.country)}</span>` : ""}${newsBadge(side)}</td>
      <td class="right num">${escapeHtml(rank)}</td>
      <td class="right num">${escapeHtml(profile)}</td>
      <td class="right num">${escapeHtml(recordText(side.surface_record))}</td>
      <td class="right num">${escapeHtml(recordText(side.overall))}</td>
      <td class="right num mono">${form.string ? escapeHtml(form.string) : "—"}</td>
      <td class="right num">${num(side.rest_days === null || side.rest_days === undefined ? null : `${side.rest_days}d`)}</td>
      <td class="right num">${num(side.matches_14d || 0)}</td>
      <td class="right num">${serve.serve_points_pct === null || serve.serve_points_pct === undefined ? "—" : statPct(serve.serve_points_pct)}</td>
      <td class="right num">${serve.first_in_pct === null || serve.first_in_pct === undefined ? "—" : statPct(serve.first_in_pct)}</td>
      <td class="right num">${serve.bp_saved_pct === null || serve.bp_saved_pct === undefined ? "—" : statPct(serve.bp_saved_pct)}</td>
      <td class="right num">${num(serve.games_per_match)}</td>
      <td class="muted">${signals ? escapeHtml(signals) : "Elo only"}</td>
    </tr>`;
  };
  table.innerHTML = `
    <thead><tr>
      <th>Player</th><th class="right">Rank</th><th class="right">Age · ht · hand</th><th class="right">Surface W-L</th>
      <th class="right">Career W-L</th><th class="right">Last 10</th><th class="right">Rest</th><th class="right">14-day matches</th>
      <th class="right">Serve pts won</th><th class="right">1st serve in</th><th class="right">BP saved</th><th class="right">Games / match</th><th>Signals</th>
    </tr></thead>
    <tbody>${rows
      .map((r) => {
        const m = r.matchup || {};
        const me = m.me || {};
        const opp = m.opp || {};
        const h2h = m.h2h && m.h2h.total ? `H2H ${m.h2h.me}-${m.h2h.opp}` : "first meeting";
        const live = r.live ? ` · LIVE${r.live_score ? ` ${r.live_score}` : ""}` : "";
        const price = r.mid === null || r.mid === undefined ? "—" : `${Math.round(r.mid)}¢`;
        const signalText = (side) => {
          const parts = (side.signals || []).slice();
          if (side.adjust) parts.push(`${side.adjust > 0 ? "+" : ""}${Number(side.adjust).toFixed(2)}`);
          return parts.join(" ");
        };
        return (
          `<tr class="group"><td colspan="13">${escapeHtml(r.event_title)} · ${escapeHtml(r.tour)}` +
          `${r.tournament ? ` · ${escapeHtml(r.tournament)}` : ""}${r.surface ? ` · ${escapeHtml(r.surface)}` : ""}${live}` +
          ` · ${h2h} · model ${fmtPct(r.model_prob, 1)} vs mid ${price}</td></tr>` +
          sideRow(me, signalText(me)) +
          sideRow(opp, signalText(opp))
        );
      })
      .join("")}</tbody>`;
}

// Player news card: the newest headlines that name a player in the data.
export function renderNews(rows) {
  const list = $("newsList");
  const empty = $("newsEmpty");
  $("newsMeta").textContent = rows.length ? `${rows.length} headlines` : "no headlines yet";
  if (!rows.length) {
    list.innerHTML = "";
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  list.innerHTML = rows
    .map((row) => {
      const tag = `${fmtDate(row.ts)}${row.player ? ` · ${row.player}` : ""}${row.kind === "injury" ? " · injury or withdrawal" : ""}`;
      const headline = row.link
        ? `<a href="${escapeHtml(row.link)}" target="_blank" rel="noopener">${escapeHtml(row.headline)}</a>`
        : escapeHtml(row.headline);
      return `<li class="${row.kind === "injury" ? "warn" : "bet"}"><time>${escapeHtml(tag)}</time>${headline}</li>`;
    })
    .join("");
}

// The extra-data card: what was read, and which matches it moved.
export function renderContext(rows, enrich, bot) {
  const table = $("contextMarkets");
  const empty = $("contextEmpty");
  const data = enrich || {};
  const singles = (bot.priced_markets || 0) + (bot.unrated_markets || 0);
  $("extraMeta").textContent = data.last_update
    ? `updated ${timeAgo(data.last_update)}`
    : "no extra data yet";
  $("extraLine").textContent =
    `Read from free public sources: ${data.tournaments || 0} tournaments with a known surface, ` +
    `${data.profiled_players || 0} player profiles, ${data.surface_players || 0} players with a surface record, ` +
    `${data.stats_rows || 0} player-season stat lines, ${data.h2h_pairs || 0} head-to-head pairs, ` +
    `${data.news_flags || 0} injury or withdrawal flags, ${data.players_with_results || 0} players with dated results. ` +
    `Surface is known for ${bot.surface_known || 0} of ${singles} live singles markets, dated results cover ` +
    `${bot.form_known || 0} priced markets, and extra data moved ${bot.signal_markets || 0} of them ` +
    `(form ${bot.form_signals || 0}, surface-serve ${bot.serve_signals || 0}). ` +
    `A market with no extra data is priced by Elo alone.`;
  const sources = (data.sources || [])
    .map((source) => `${source.name} — ${source.use} (${source.licence})`)
    .join(". ");
  $("extraSources").textContent = sources ? `Sources: ${sources}.` : "";
  if (!rows.length) {
    table.innerHTML = "";
    empty.hidden = false;
    return;
  }
  empty.hidden = true;
  table.innerHTML = `
    <thead><tr>
      <th>Match</th><th>Player</th><th>Surface</th><th>Signals</th><th class="right">Form</th>
      <th class="right">14-day matches</th><th class="right">Model</th><th class="right">Price</th><th class="right">Shift</th>
    </tr></thead>
    <tbody>${rows
      .map(
        (r) => `<tr>
        <td class="title-cell">${escapeHtml(r.event_title)} <span class="pill tour">${escapeHtml(r.tour)}</span></td>
        <td>${escapeHtml(r.player)}${r.rank ? ` <span class="muted">#${r.rank}</span>` : ""}${
          r.injury ? ' <span class="pill no">news</span>' : ""
        }</td>
        <td>${r.surface ? escapeHtml(r.surface) : '<span class="muted">unknown</span>'}</td>
        <td class="muted">${escapeHtml(r.signals)}</td>
        <td class="right num">${r.form ? escapeHtml(r.form) : "—"}</td>
        <td class="right num">${r.fatigue}</td>
        <td class="right num">${fmtPct(r.model_prob, 1)}</td>
        <td class="right num">${r.mid === null ? "—" : `${Math.round(r.mid)}¢`}</td>
        <td class="right num ${r.adj >= 0 ? "up" : "down"}">${r.adj >= 0 ? "+" : ""}${r.adj.toFixed(2)}</td>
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

export function renderHistory(rows, bankroll = null) {
  const table = $("history");
  const empty = $("historyEmpty");
  const total = bankroll ? Number(bankroll.settled_bets) : rows.length;
  const won = bankroll ? Number(bankroll.wins) : rows.filter((r) => r.payout > 0).length;
  const sold = bankroll ? Number(bankroll.sold_bets) : rows.filter((r) => r.kind === "sold").length;
  $("historySummary").textContent = total
    ? `${won} won / ${total} closed${sold ? ` · ${sold} sold early` : ""}`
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
        <td class="muted">${fmtDate(r.settled_at)}${r.kind === "sold" ? ' <span class="pill tour">sold</span>' : ""}${r.live ? ' <span class="pill live">live</span>' : ""}</td>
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
