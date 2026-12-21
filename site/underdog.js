// Pre-match underdog research and paper-only logger.
//
// The backtest reads Valuebetennis season files (semicolon CSV, CC BY 4.0)
// with opening and closing Pinnacle odds. It builds each player's surface
// record and recent form only from earlier matches, then tests whether
// underdog filters beat the closing price.
import {
  PAPER_UNDERDOG_FORM_MIN_MATCHES,
  PAPER_UNDERDOG_FORM_MIN_PCT,
  PAPER_UNDERDOG_MAX_MID,
  PAPER_UNDERDOG_MIN_MID,
  PAPER_UNDERDOG_RULE,
  PAPER_UNDERDOG_SURFACE_MIN_MATCHES,
  PAPER_UNDERDOG_SURFACE_MIN_PCT,
} from "./config.js";
import { round } from "./db.js";
import { feeCents } from "./pricing.js";
import { isDoublesRows, prematchFavorite } from "./paper_addons.js";

const normName = (value) =>
  String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// Simple delimited CSV reader (quoted fields, doubled quotes).
export function parseDelimited(text, delimiter = ";") {
  const rows = [];
  let field = "";
  let row = [];
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch !== "\r") field += ch;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  if (rows.length < 2) return [];
  const head = rows[0].map((name) => name.trim().toLowerCase());
  const out = [];
  for (const values of rows.slice(1)) {
    if (!values.length || (values.length === 1 && !values[0])) continue;
    const item = {};
    for (let i = 0; i < head.length; i += 1) item[head[i]] = values[i] === undefined ? "" : values[i];
    out.push(item);
  }
  return out;
}

export function impliedProb(oddsA, oddsB) {
  const a = Number(oddsA);
  const b = Number(oddsB);
  if (!(a > 1 && b > 1)) return null;
  const ia = 1 / a;
  const ib = 1 / b;
  return ia / (ia + ib);
}

// Parse season rows into chronological matches with odds and names.
export function parseUnderdogMatches(text) {
  return parseDelimited(text, ";")
    .map((r) => {
      const date = String(r.date || "").slice(0, 10);
      const o1 = Number(r.cote1_cloture);
      const o2 = Number(r.cote2_cloture);
      if (!date || !(o1 > 1 && o2 > 1)) return null;
      const winner = normName(r.vainqueur_id);
      const p1 = normName(r.joueur1);
      const p2 = normName(r.joueur2);
      const p1Id = String(r.joueur1_id || p1);
      const p2Id = String(r.joueur2_id || p2);
      if (!p1 || !p2 || p1 === p2) return null;
      const winnerId = String(r.vainqueur_id || "");
      const p1Won = winnerId ? p1Id === winnerId : winner === p1;
      return {
        date,
        surface: String(r.surface || "unknown").toLowerCase(),
        tour: String(r.genre || "").toLowerCase(),
        category: String(r.categorie || ""),
        player1: p1,
        player2: p2,
        id1: p1Id,
        id2: p2Id,
        odds1: o1,
        odds2: o2,
        open1: Number(r.cote1_ouverture) || null,
        open2: Number(r.cote2_ouverture) || null,
        p1Won,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.date.localeCompare(b.date));
}

// Build pre-match features from earlier days only, then score each underdog.
export function backtestUnderdogs(text) {
  const matches = parseUnderdogMatches(text);
  const history = new Map(); // id -> { surfaces: {}, recent: [] }
  const get = (id) => {
    if (!history.has(id)) history.set(id, { surfaces: {}, recent: [] });
    return history.get(id);
  };
  const features = (id, surface) => {
    const h = get(id);
    const s = h.surfaces[surface] || { wins: 0, matches: 0 };
    const recent = h.recent.slice(0, 10);
    const last5 = recent.slice(0, 5);
    return {
      surface_matches: s.matches,
      surface_win_pct: s.matches ? (100 * s.wins) / s.matches : null,
      form5_matches: last5.length,
      form5_pct: last5.length ? (100 * last5.filter((r) => r === "W").length) / last5.length : null,
      form10_pct: recent.length ? (100 * recent.filter((r) => r === "W").length) / recent.length : null,
    };
  };
  const matching = (m, underdogId) => {
    const favId = underdogId === m.id1 ? m.id2 : m.id1;
    const u = features(underdogId, m.surface);
    const f = features(favId, m.surface);
    return {
      surface_ok:
        u.surface_matches >= PAPER_UNDERDOG_SURFACE_MIN_MATCHES &&
        u.surface_win_pct !== null &&
        u.surface_win_pct >= PAPER_UNDERDOG_SURFACE_MIN_PCT,
      form_ok:
        u.form5_matches >= PAPER_UNDERDOG_FORM_MIN_MATCHES &&
        u.form5_pct !== null &&
        u.form5_pct >= PAPER_UNDERDOG_FORM_MIN_PCT,
      fav_surface_ok:
        f.surface_matches >= PAPER_UNDERDOG_SURFACE_MIN_MATCHES &&
        f.surface_win_pct !== null &&
        f.surface_win_pct >= PAPER_UNDERDOG_SURFACE_MIN_PCT,
      fav_form_ok:
        f.form5_matches >= PAPER_UNDERDOG_FORM_MIN_MATCHES &&
        f.form5_pct !== null &&
        f.form5_pct >= PAPER_UNDERDOG_FORM_MIN_PCT,
      features: { underdog: u, favorite: f },
    };
  };

  const buckets = new Map();
  const add = (bucket, record) => {
    if (!buckets.has(bucket)) buckets.set(bucket, []);
    buckets.get(bucket).push(record);
  };
  let index = 0;
  while (index < matches.length) {
    let end = index;
    const day = matches[index].date;
    while (end < matches.length && matches[end].date === day) end += 1;
    // Score with history from earlier days only.
    for (let i = index; i < end; i += 1) {
      const m = matches[i];
      const prob1 = impliedProb(m.odds1, m.odds2);
      if (prob1 === null) continue;
      const p1Underdog = prob1 < 0.5;
      const underdogId = p1Underdog ? m.id1 : m.id2;
      const underdogWon = p1Underdog ? m.p1Won : !m.p1Won;
      const odds = p1Underdog ? m.odds1 : m.odds2;
      const prob = p1Underdog ? prob1 : 1 - prob1;
      const flags = matching(m, underdogId);
      const record = {
        odds,
        prob,
        won: underdogWon,
        profit: underdogWon ? odds - 1 : -1,
        ...flags,
      };
      const band =
        prob < 0.2 ? "0-20c" : prob < 0.3 ? "20-30c" : prob < 0.4 ? "30-40c" : "40-50c";
      add(`all underdogs`, record);
      add(`underdog ${band}`, record);
      if (flags.surface_ok) add("underdog surface 55%+", record);
      if (flags.form_ok) add("underdog form 60%+", record);
      if (flags.surface_ok && flags.form_ok) add("underdog surface 55%+ AND form 60%+", record);
      if (flags.surface_ok || flags.form_ok) add("underdog surface 55%+ OR form 60%+", record);
      if (
        (flags.surface_ok || flags.form_ok) &&
        prob >= 0.25 &&
        prob < 0.45 &&
        !flags.fav_form_ok
      ) {
        add("underdog 25-45c, stat edge, favourite not hot", record);
      }
    }
    // Then apply the day's results to history.
    for (let i = index; i < end; i += 1) {
      const m = matches[i];
      for (const [id, won] of [
        [m.id1, m.p1Won],
        [m.id2, !m.p1Won],
      ]) {
        const h = get(id);
        if (!h.surfaces[m.surface]) h.surfaces[m.surface] = { wins: 0, matches: 0 };
        h.surfaces[m.surface].matches += 1;
        if (won) h.surfaces[m.surface].wins += 1;
        h.recent.unshift(won ? "W" : "L");
        if (h.recent.length > 10) h.recent.length = 10;
      }
    }
    index = end;
  }

  const results = [];
  for (const [name, list] of buckets) {
    const n = list.length;
    if (!n) continue;
    const wins = list.filter((r) => r.won).length;
    const pnl = list.reduce((sum, r) => sum + r.profit, 0);
    results.push({
      rule: name,
      n,
      wins,
      win_pct: round((100 * wins) / n, 1),
      avg_prob_pct: round((100 * list.reduce((s, r) => s + r.prob, 0)) / n, 1),
      profit_units: round(pnl, 1),
      roi_pct: round((100 * pnl) / n, 1),
    });
  }
  return results.sort((a, b) => b.n - a.n);
}

// Paper-only pre-match underdog candidate for one match group.
export function prematchUnderdogEntry(rows, nowMs) {
  const ref = prematchFavorite(rows, { allowDoubles: false });
  if (!ref) return null;
  if (isDoublesRows(rows)) return null;
  if (!(nowMs < ref.start_ms)) return null;
  if (rows.some((row) => row.live)) return null;
  if (rows.length !== 2) return null;
  const sorted = rows.slice().sort((a, b) => Number(a.mid) - Number(b.mid));
  const dog = sorted[0];
  const fav = sorted[1];
  const mid = Number(dog.mid);
  if (!(mid >= PAPER_UNDERDOG_MIN_MID && mid <= PAPER_UNDERDOG_MAX_MID)) return null;
  const ask = Number(dog.ask);
  if (!(ask > 0 && ask < 100)) return null;
  const sideInfo = dog.matchup && dog.matchup.me ? dog.matchup.me : null;
  if (!sideInfo) return null;
  const surface = sideInfo.surface_record || {};
  const form = sideInfo.form || {};
  const surfaceOk =
    Number(surface.matches) >= PAPER_UNDERDOG_SURFACE_MIN_MATCHES &&
    Number(surface.win_pct) >= PAPER_UNDERDOG_SURFACE_MIN_PCT;
  const formOk =
    Number(form.n) >= PAPER_UNDERDOG_FORM_MIN_MATCHES &&
    Number(form.win_pct) >= PAPER_UNDERDOG_FORM_MIN_PCT;
  if (!surfaceOk && !formOk) return null;
  const bid = Number(dog.bid);
  const modelProb = Number(dog.model_prob);
  const fee = round(feeCents(ask, 1) / 100, 4);
  return {
    rule: PAPER_UNDERDOG_RULE,
    market_ticker: dog.ticker,
    tour: dog.tour,
    event_title: ref.event_title,
    player: dog.player,
    side: "yes",
    pre_mid: round(mid, 2),
    pre_ask: round(ask, 2),
    start_time: ref.start_time,
    trigger_at: new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
    trigger_ts: Math.floor(nowMs / 1000),
    trigger_minute: null,
    trigger_bid: Number.isFinite(bid) ? round(bid, 2) : null,
    trigger_ask: round(ask, 2),
    trigger_mid: round(mid, 2),
    trigger_age: Number.isFinite(Number(dog.series_age)) ? Math.round(Number(dog.series_age)) : null,
    fee,
    model_prob: Number.isFinite(modelProb) ? round(modelProb, 6) : null,
    ev: Number.isFinite(modelProb) ? round(modelProb - ask / 100 - fee, 6) : null,
    stats_note: `${surfaceOk ? `surface ${surface.win_pct}%` : ""}${surfaceOk && formOk ? ", " : ""}${formOk ? `form ${form.win_pct}%` : ""}`,
  };
}
