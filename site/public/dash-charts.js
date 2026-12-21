// Equity curve and calibration bars.
import { $, escapeHtml, fmtMoney, fmtPct } from "./dash-format.js";

export function renderChart(points, starting) {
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

export function renderCalibration(rows) {
  const box = $("calibration");
  if (!rows.length) {
    box.innerHTML = `<div class="cal-empty">Calibration appears after tennis markets resolve. The bot records every prediction, then compares it with the result.</div>`;
    return;
  }
  box.innerHTML = rows
    .map((row) => {
      const predicted = Math.max(0, Math.min(1, row.predicted));
      const actual = Math.max(0, Math.min(1, row.actual));
      const market = row.market_predicted === null || row.market_predicted === undefined ? null : Math.max(0, Math.min(1, row.market_predicted));
      return `<div class="cal-row">
        <span class="num">${escapeHtml(row.label)}</span>
        <div class="bar-track" title="model ${fmtPct(predicted)} · market ${market === null ? "n/a" : fmtPct(market)} · actual ${fmtPct(actual)} · n=${row.n}">
          <div class="bar-fill" style="width:${(predicted * 100).toFixed(1)}%"></div>
          <div class="bar-actual" style="left:${(actual * 100).toFixed(1)}%"></div>
        </div>
        <span class="num right">${fmtPct(actual)} · ${row.n}</span>
      </div>`;
    })
    .join("");
}

// Analyst bet learning: chance calibration, per-strategy results and tilt buckets.
export function renderAnalystLearning(calibration, strategies, tilts) {
  const box = $("analystLearning");
  if (!box) return;
  const cal = calibration || [];
  const strat = strategies || [];
  const tilt = tilts || [];
  if (!cal.length && !strat.length && !tilt.length) {
    box.innerHTML = `<div class="cal-empty">Analyst bet learning appears after new analyst bets settle. It shows each strategy and each tilt bucket: score-only chance, tilted model chance, real win rate and profit.</div>`;
    return;
  }
  const pct = (value) => (value === null || value === undefined ? "n/a" : fmtPct(Number(value), 0));
  const signedPct = (value) =>
    value === null || value === undefined ? "n/a" : `${Number(value) >= 0 ? "+" : ""}${fmtPct(Number(value), 1)}`;
  const bars = cal
    .map((row) => {
      const model = Math.max(0, Math.min(1, Number(row.predicted)));
      const actual = Math.max(0, Math.min(1, Number(row.actual)));
      const score =
        row.score_predicted === null || row.score_predicted === undefined
          ? null
          : Math.max(0, Math.min(1, Number(row.score_predicted)));
      return `<div class="cal-row">
        <span class="num">${escapeHtml(row.label)}</span>
        <div class="bar-track" title="model ${fmtPct(model)} · score only ${score === null ? "n/a" : fmtPct(score)} · actual ${fmtPct(actual)} · n=${row.n}">
          <div class="bar-fill" style="width:${(model * 100).toFixed(1)}%"></div>
          ${score === null ? "" : `<div class="bar-score" style="left:${(score * 100).toFixed(1)}%"></div>`}
          <div class="bar-actual" style="left:${(actual * 100).toFixed(1)}%"></div>
        </div>
        <span class="num right">${fmtPct(actual)} · ${row.n}</span>
      </div>`;
    })
    .join("");
  const stratRows = strat
    .map(
      (row) => `<tr>
        <td>${escapeHtml(row.strategy)}</td>
        <td class="num">${row.n}</td>
        <td class="num">${pct(row.avg_score)}</td>
        <td class="num">${pct(row.avg_model)}</td>
        <td class="num">${pct(row.actual)}</td>
        <td class="num">${signedPct(row.roi)}</td>
        <td class="num">${fmtMoney(Number(row.pnl) || 0)}</td>
      </tr>`
    )
    .join("");
  const tiltRows = tilt
    .map(
      (row) => `<tr>
        <td>${escapeHtml(row.label)}</td>
        <td class="num">${row.n}</td>
        <td class="num">${pct(row.avg_score)}</td>
        <td class="num">${pct(row.avg_model)}</td>
        <td class="num">${pct(row.actual)}</td>
        <td class="num">${fmtMoney(Number(row.pnl) || 0)}</td>
      </tr>`
    )
    .join("");
  box.innerHTML =
    (bars
      ? `<div class="learning-sub">Analyst bet calibration: bar = tilted model, thin line = score only, white line = real win rate.</div><div class="calibration">${bars}</div>`
      : "") +
    (stratRows
      ? `<div class="learning-sub">Strategy results (settled bets)</div><div class="table-wrap"><table>
          <thead><tr><th>Strategy</th><th class="num">n</th><th class="num">Score</th><th class="num">Model</th><th class="num">Won</th><th class="num">ROI</th><th class="num">P&amp;L</th></tr></thead>
          <tbody>${stratRows}</tbody></table></div>`
      : "") +
    (tiltRows
      ? `<div class="learning-sub">Tilt results (settled bets)</div><div class="table-wrap"><table>
          <thead><tr><th>Tilt</th><th class="num">n</th><th class="num">Score</th><th class="num">Model</th><th class="num">Won</th><th class="num">P&amp;L</th></tr></thead>
          <tbody>${tiltRows}</tbody></table></div>`
      : "");
}

// BTC 15-minute learning: model chance (spot vs strike) against the market
// de-vig chance, plus results per side.
export function renderBtcLearning(strategies, calibration) {
  const box = $("btcLearning");
  if (!box) return;
  const strat = strategies || [];
  const cal = calibration || [];
  if (!strat.length && !cal.length) {
    box.innerHTML = `<div class="cal-empty">BTC 15-minute learning appears after BTC paper bets settle. It shows the model chance (BTC spot vs strike) and the market chance, plus results per side.</div>`;
    return;
  }
  const pct = (value) => (value === null || value === undefined ? "n/a" : fmtPct(Number(value), 0));
  const signedPct = (value) =>
    value === null || value === undefined ? "n/a" : `${Number(value) >= 0 ? "+" : ""}${fmtPct(Number(value), 1)}`;
  const bars = cal
    .map((row) => {
      const model = Math.max(0, Math.min(1, Number(row.predicted)));
      const actual = Math.max(0, Math.min(1, Number(row.actual)));
      const market =
        row.market_predicted === null || row.market_predicted === undefined
          ? null
          : Math.max(0, Math.min(1, Number(row.market_predicted)));
      return `<div class="cal-row">
        <span class="num">${escapeHtml(row.label)}</span>
        <div class="bar-track" title="model ${fmtPct(model)} · market ${market === null ? "n/a" : fmtPct(market)} · actual ${fmtPct(actual)} · n=${row.n}">
          <div class="bar-fill" style="width:${(model * 100).toFixed(1)}%"></div>
          ${market === null ? "" : `<div class="bar-score" style="left:${(market * 100).toFixed(1)}%"></div>`}
          <div class="bar-actual" style="left:${(actual * 100).toFixed(1)}%"></div>
        </div>
        <span class="num right">${fmtPct(actual)} · ${row.n}</span>
      </div>`;
    })
    .join("");
  const stratRows = strat
    .map(
      (row) => `<tr>
        <td>${escapeHtml(row.strategy)}</td>
        <td class="num">${row.n}</td>
        <td class="num">${pct(row.avg_score)}</td>
        <td class="num">${pct(row.avg_model)}</td>
        <td class="num">${pct(row.actual)}</td>
        <td class="num">${signedPct(row.roi)}</td>
        <td class="num">${fmtMoney(Number(row.pnl) || 0)}</td>
      </tr>`
    )
    .join("");
  box.innerHTML =
    `<div class="learning-sub">BTC 15-minute bets: bar = model (BTC spot vs strike), thin line = market de-vig, white line = real win rate.</div>` +
    (bars ? `<div class="calibration">${bars}</div>` : "") +
    (stratRows
      ? `<div class="learning-sub">BTC 15-minute results (settled bets)</div><div class="table-wrap"><table>
          <thead><tr><th>Strategy</th><th class="num">n</th><th class="num">Market</th><th class="num">Model</th><th class="num">Won</th><th class="num">ROI</th><th class="num">P&amp;L</th></tr></thead>
          <tbody>${stratRows}</tbody></table></div>`
      : "");
}
