// The tennis match archive: fresh TennisMyLife season CSVs (ATP tour, ATP
// Challenger, ATP qualifying and WTA tour) plus return/serve stats, ranking,
// country, height, hand, age, head-to-head and per-surface records.
//
// Source: https://stats.tennismylife.org/tennis-match-database (free for
// non-commercial research). TennisMyLife has no ITF matches; the Sackmann
// mirror is kept for pre-2026 ITF research only. TML files use the same
// column layout as Sackmann, so one parser reads both.
import { ENRICH_ARCHIVE_YEARS } from "./config.js";
import { key } from "./context.js";
import { nowIso, postgresBatchSendCount } from "./db.js";
import { noteOutbound, outboundLeft } from "./kalshi.js";

export const TML_BASE = "https://stats.tennismylife.org/data";
export const ARCHIVE = "https://raw.githubusercontent.com/Aneeshers/tennis-sackmann-archive/main";
const FETCH_TIMEOUT_MS = 20000;

export async function fetchText(url) {
  if (outboundLeft() < 1) throw new Error("Too many subrequests: fetch skipped");
  noteOutbound(1);
  const res = await fetch(url, {
    headers: {
      Accept: "text/csv, application/xml, text/xml, */*",
      "User-Agent": "kalshi-tennis-board/1.4 (+paper trading research)",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

// Each TML file is a separate job. tier 0 = main tour, 1 = Challenger,
// 2 = qualifying. The tier is encoded in the season key so the rows do not
// overwrite or double-count each other in player_stats / h2h_season.
export function seasonKey(year, tier = 0) {
  return Number(year) * 10 + Number(tier || 0);
}

export function seasonJobs(now = new Date()) {
  const year = now.getUTCFullYear();
  const years = [];
  for (let offset = 0; offset < ENRICH_ARCHIVE_YEARS; offset += 1) years.push(year - offset);
  const jobs = [];
  for (const y of years) {
    jobs.push({ name: `tml_atp_${y}`, tour: "ATP", year: y, tier: 0, file: `${y}.csv` });
    jobs.push({ name: `tml_challenger_${y}`, tour: "ATP", year: y, tier: 1, file: `${y}_challenger.csv` });
    jobs.push({ name: `tml_wta_${y}`, tour: "WTA", year: y, tier: 0, file: `${y}_wta.csv` });
    jobs.push({ name: `tml_atp_quali_${y}`, tour: "ATP", year: y, tier: 2, file: `atp_quali/${y}_atp_quali.csv` });
  }
  return jobs;
}

// A small CSV reader: quoted fields, doubled quotes, CRLF.
export function parseCsv(text) {
  const rows = [];
  let field = "";
  let row = [];
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (char !== "\r") field += char;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const toObjects = (rows) => {
  if (rows.length < 2) return [];
  const head = rows[0].map((name) => name.trim().toLowerCase());
  const out = [];
  for (const row of rows.slice(1)) {
    if (!row.length || (row.length === 1 && !row[0])) continue;
    const item = {};
    for (let i = 0; i < head.length; i += 1) item[head[i]] = row[i] === undefined ? "" : row[i];
    out.push(item);
  }
  return out;
};

const number = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const count = (value) => number(value) || 0;

const dayOf = (value) => {
  const text = String(value || "");
  if (/^\d{8}$/.test(text)) return `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(text)) return text.slice(0, 10);
  return null;
};

// Parse a score like "6-4 5-7 7-6(4)" into set and game counts, a straight-set
// win flag and a deciding-set flag. A retirement or walkover is not counted as
// a straight-set win or a decider.
export function parseScore(score, bestOf) {
  const tokens = String(score || "").trim().split(/\s+/).filter(Boolean);
  let games = 0;
  let sets = 0;
  let wSets = 0;
  let lSets = 0;
  let complete = true;
  for (const token of tokens) {
    const found = token.match(/^(\d+)-(\d+)/);
    if (!found) {
      if (/ret|w\/o|wo|def|abd|walkover/i.test(token)) complete = false;
      continue;
    }
    const a = Number(found[1]);
    const b = Number(found[2]);
    games += a + b;
    sets += 1;
    if (a > b) wSets += 1;
    else if (b > a) lSets += 1;
  }
  const target = Number(bestOf) || (sets >= 4 ? 5 : 3);
  const need = Math.ceil(target / 2);
  return {
    games,
    sets,
    straight: complete && lSets === 0 && wSets >= need,
    decider: complete && sets === target,
  };
}

async function writeAll(env, statements) {
  // D1 takes small batches. The Postgres shim splits one batch into HTTP
  // transactions by size, so send the whole list through one call.
  const chunk = env.DB.kind === "postgres" ? statements.length : 40;
  for (let start = 0; start < statements.length; start += chunk) {
    await env.DB.batch(statements.slice(start, start + chunk));
  }
}

// One season file -> per-surface records and statistics, player profiles,
// head-to-head and the tournament surface table. Every write is keyed by the
// season (or overwrites the profile row), so the caller can apply a file more
// than once without doubling any count.
export async function applySeason(env, tour, year, text, stamp = nowIso(), options = {}) {
  const rows = toObjects(parseCsv(text));
  const season = seasonKey(year, options.tier || 0);
  if (!rows.length) return { matches: 0, players: 0, pairs: 0, tournaments: 0, tour, year, season };

  const players = new Map();
  const pairs = new Map();
  const tournaments = new Map();

  const addPlayer = (name, surface, won, row, side, prefix, oppPrefix, parsed) => {
    const id = key(name);
    if (!id) return;
    if (!players.has(id)) players.set(id, { name, surfaces: new Map(), meta: {} });
    const player = players.get(id);
    if (!player.surfaces.has(surface)) {
      player.surfaces.set(surface, {
        matches: 0, wins: 0, aces: 0, df: 0, svpt: 0, first_in: 0, first_won: 0, second_won: 0,
        ret_won: 0, ret_pt: 0,
        sv_games: 0, bp_saved: 0, bp_faced: 0, minutes: 0, timed: 0, sets: 0, games: 0, straight: 0, deciders: 0,
      });
    }
    const rec = player.surfaces.get(surface);
    rec.matches += 1;
    rec.wins += won ? 1 : 0;
    rec.aces += count(row[`${prefix}_ace`]);
    rec.df += count(row[`${prefix}_df`]);
    rec.svpt += count(row[`${prefix}_svpt`]);
    rec.first_in += count(row[`${prefix}_1stin`]);
    rec.first_won += count(row[`${prefix}_1stwon`]);
    rec.second_won += count(row[`${prefix}_2ndwon`]);
    const oppPt = count(row[`${oppPrefix}_svpt`]);
    const oppWon = count(row[`${oppPrefix}_1stwon`]) + count(row[`${oppPrefix}_2ndwon`]);
    rec.ret_pt += oppPt;
    rec.ret_won += Math.max(0, oppPt - oppWon);
    rec.sv_games += count(row[`${prefix}_svgms`]);
    rec.bp_saved += count(row[`${prefix}_bpsaved`]);
    rec.bp_faced += count(row[`${prefix}_bpfaced`]);
    const minutes = number(row.minutes);
    if (minutes !== null && minutes > 0) {
      rec.minutes += minutes;
      rec.timed += 1;
    }
    rec.sets += parsed.sets;
    rec.games += parsed.games;
    rec.straight += parsed.straight ? 1 : 0;
    rec.deciders += parsed.decider ? 1 : 0;
    const day = dayOf(row.tourney_date);
    if (day && day >= (player.last || "")) {
      player.last = day;
      player.meta = {
        rank: number(row[`${side}_rank`]),
        rank_points: number(row[`${side}_rank_points`]),
        country: row[`${side}_ioc`] || null,
        hand: row[`${side}_hand`] || null,
        height: number(row[`${side}_ht`]) === null ? null : Math.round(number(row[`${side}_ht`])),
        age: number(row[`${side}_age`]),
      };
    }
  };

  for (const row of rows) {
    const surface = (row.surface || "").trim() || "Unknown";
    const winner = row.winner_name;
    const loser = row.loser_name;
    if (!winner || !loser) continue;
    if (row.tourney_name && row.surface) tournaments.set(row.tourney_name, surface);
    const parsed = parseScore(row.score, row.best_of);
    addPlayer(winner, surface, true, row, "winner", "w", "l", parsed);
    addPlayer(loser, surface, false, row, "loser", "l", "w", parsed);
    const a = key(winner);
    const b = key(loser);
    if (a && b) {
      const first = a <= b ? a : b;
      const second = a <= b ? b : a;
      const id = `${first}|${second}`;
      if (!pairs.has(id)) pairs.set(id, { first, second, a_wins: 0, b_wins: 0 });
      const pair = pairs.get(id);
      if (a === first) pair.a_wins += 1;
      else pair.b_wins += 1;
    }
  }

  const statements = [];
  for (const [id, player] of players) {
    for (const [surface, record] of player.surfaces) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO player_stats(player_key, tour, season, surface, matches, wins, aces, df, svpt, first_in, first_won,
             second_won, ret_won, ret_pt, sv_games, bp_saved, bp_faced, minutes, timed, sets_played, games, straight, deciders, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(player_key, tour, season, surface) DO UPDATE SET
             matches = excluded.matches, wins = excluded.wins, aces = excluded.aces, df = excluded.df,
             svpt = excluded.svpt, first_in = excluded.first_in, first_won = excluded.first_won,
             second_won = excluded.second_won, ret_won = excluded.ret_won, ret_pt = excluded.ret_pt,
             sv_games = excluded.sv_games, bp_saved = excluded.bp_saved,
             bp_faced = excluded.bp_faced, minutes = excluded.minutes, timed = excluded.timed,
             sets_played = excluded.sets_played, games = excluded.games, straight = excluded.straight,
             deciders = excluded.deciders, updated_at = excluded.updated_at`
        ).bind(
          id, tour, season, surface, record.matches, record.wins, record.aces, record.df, record.svpt,
          record.first_in, record.first_won, record.second_won, record.ret_won, record.ret_pt,
          record.sv_games, record.bp_saved,
          record.bp_faced, record.minutes, record.timed, record.sets, record.games, record.straight,
          record.deciders, stamp
        )
      );
    }
    statements.push(
      env.DB.prepare(
        `INSERT INTO player_meta(player_key, tour, player, rank, hand, height, age, last_match, country, rank_points, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(player_key, tour) DO UPDATE SET
           player = excluded.player, rank = excluded.rank, hand = excluded.hand, height = excluded.height,
           age = excluded.age, last_match = excluded.last_match, country = excluded.country,
           rank_points = excluded.rank_points, updated_at = excluded.updated_at
         WHERE excluded.last_match >= player_meta.last_match`
      ).bind(
        id,
        tour,
        player.name,
        player.meta.rank ?? null,
        player.meta.hand ?? null,
        player.meta.height ?? null,
        player.meta.age ?? null,
        player.last || null,
        player.meta.country ?? null,
        player.meta.rank_points ?? null,
        stamp
      )
    );
  }
  for (const pair of pairs.values()) {
    if (pair.a_wins + pair.b_wins < 2) continue; // one meeting says little
    statements.push(
      env.DB.prepare(
        `INSERT INTO h2h_season(a_key, b_key, tour, season, a_wins, b_wins, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(a_key, b_key, tour, season) DO UPDATE SET
           a_wins = excluded.a_wins, b_wins = excluded.b_wins, updated_at = excluded.updated_at`
      ).bind(pair.first, pair.second, tour, season, pair.a_wins, pair.b_wins, stamp)
    );
  }
  for (const [name, surface] of tournaments) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO surface_names(name, tour, surface, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(name, tour) DO UPDATE SET surface = excluded.surface, updated_at = excluded.updated_at`
      ).bind(name.toLowerCase().trim(), tour, surface, stamp)
    );
  }
  const sends = postgresBatchSendCount(env, statements);
  if (sends && typeof options.budgetLeft === "function" && options.budgetLeft() < sends) {
    const err = new Error("Too many subrequests: archive write skipped");
    err.code = "OUTBOUND_LIMIT";
    throw err;
  }
  await writeAll(env, statements);
  return { matches: rows.length, players: players.size, pairs: pairs.size, tournaments: tournaments.size, tour, year, season, sends };
}
