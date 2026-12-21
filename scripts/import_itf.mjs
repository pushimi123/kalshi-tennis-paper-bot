// Offline ITF archive importer for the Valuebetennis daily CSV files.
//
// Source: https://valuebetennis.com/datasets/valuebetennis-matchs-YYYY.csv
// Licence: CC BY 4.0. One semicolon-separated CSV per season, updated daily.
// The files hold settled ATP/WTA singles matches with stable player IDs,
// tournament, surface, score and Pinnacle opening/closing odds.
//
// The Worker cannot download ~13 MB files on every request, so this script
// runs offline and writes compact rows to the same Neon tables the Worker
// already reads: elo, player_stats (season tier 3), h2h_season, player_recent
// and surface_names. Run it with:
//   node scripts/import_itf.mjs
// Environment:
//   DATABASE_URL (or .env.local)     Neon connection string
//   ITF_YEARS=2025,2026              seasons to download (default: last two)
//   ITF_LIVE_URL=...                 dashboard /api/live URL for current players
//   ITF_DRY_RUN=1                    parse and print counts, do not write
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const VALUEBETENNIS_BASE = "https://valuebetennis.com/datasets";
export const ITF_SEASON_TIER = 3;
export const ITF_ELO_K = 24;
export const ITF_ELO_START = 1500;
export const ITF_MIN_ELO_MATCHES = 3;
export const DEFAULT_LIVE_URL = "https://kalshi-tennis-board-zyqsta.freebuff.site/api/live";

export function siteKey(name) {
  return (name || "").toLowerCase().replace(/\./g, "").split(/\s+/).filter(Boolean).join(" ");
}

export function asciiKey(name) {
  return String(name || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function seasonKey(year, tier = ITF_SEASON_TIER) {
  return Number(year) * 10 + Number(tier || 0);
}

export function surfaceFromValuebetennis(value) {
  const text = String(value || "").toLowerCase().trim();
  if (text === "dur" || text === "dur intérieur" || text === "dur interieur") return "Hard";
  if (text === "terre battue" || text === "clay") return "Clay";
  if (text === "gazon" || text === "grass") return "Grass";
  if (text === "moquette intérieur" || text === "moquette interieur" || text === "carpet") return "Carpet";
  return null;
}

// Small delimited reader with quoted fields and doubled quotes.
export function parseDelimited(text, delimiter = ";") {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  const source = String(text || "").replace(/^\uFEFF/, "");
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += char;
    } else if (char === '"') quoted = true;
    else if (char === delimiter) {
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

export function parseValuebetennisCsv(text) {
  const rows = parseDelimited(text, ";");
  if (rows.length < 2) return [];
  const head = rows[0].map((name) => name.trim().toLowerCase());
  const out = [];
  for (const row of rows.slice(1)) {
    if (!row.length || (row.length === 1 && !row[0])) continue;
    const item = {};
    for (let i = 0; i < head.length; i += 1) item[head[i]] = row[i] === undefined ? "" : row[i].trim();
    out.push(item);
  }
  return out;
}

export function liveItfPlayers(live) {
  const players = [];
  const seen = new Set();
  for (const match of live?.matches || []) {
    const ticker = String(match.ticker || "");
    const series = String(match.series || ticker.split("-")[0]);
    if (series !== "KXITFMATCH" && series !== "KXITFWMATCH") continue;
    const name = match.player;
    const tour = String(match.tour || "").toUpperCase();
    if (!name || (tour !== "ATP" && tour !== "WTA")) continue;
    const key = `${tour}|${siteKey(name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    players.push({ name, tour });
  }
  return players;
}

export function buildItfArchive(seasons, options = {}) {
  const livePlayers = options.livePlayers || [];
  const now = options.now || new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const eloK = Number(options.eloK || ITF_ELO_K);
  const eloStart = Number(options.eloStart || ITF_ELO_START);
  const minEloMatches = Number(options.minEloMatches || ITF_MIN_ELO_MATCHES);
  const years = seasons.map((item) => Number(item.year)).filter(Number.isFinite);
  const latestYear = years.length ? Math.max(...years) : new Date().getUTCFullYear();

  // Live Kalshi names are the target keys. Valuebetennis sometimes writes
  // accents or punctuation differently, so map its ASCII name to the Kalshi key.
  const aliases = new Map();
  const liveKeys = new Set();
  for (const player of livePlayers) {
    const tour = String(player.tour || "").toUpperCase();
    const key = siteKey(player.name);
    if (!key) continue;
    aliases.set(`${tour}|${asciiKey(player.name)}`, key);
    liveKeys.add(`${tour}|${key}`);
  }
  const keyFor = (tour, name) => aliases.get(`${tour}|${asciiKey(name)}`) || siteKey(name);

  const matches = [];
  for (const season of seasons) {
    const rows = parseValuebetennisCsv(season.text || "");
    for (const row of rows) {
      if (row.categorie !== "ITF") continue;
      const genre = String(row.genre || "").toLowerCase();
      if (genre !== "atp" && genre !== "wta") continue;
      const date = String(row.date || "").slice(0, 19);
      if (!/^\d{4}-\d{2}-\d{2}/.test(date)) continue;
      if (!row.joueur1 || !row.joueur2 || !row.vainqueur_id) continue;
      matches.push({
        id: row.match_id || "",
        date,
        day: date.slice(0, 10),
        year: Number(date.slice(0, 4)),
        tour: genre === "atp" ? "ATP" : "WTA",
        name1: row.joueur1,
        name2: row.joueur2,
        id1: String(row.joueur1_id || row.joueur1),
        id2: String(row.joueur2_id || row.joueur2),
        winnerId: String(row.vainqueur_id),
        tournament: String(row.tournoi || "").trim(),
        surface: surfaceFromValuebetennis(row.surface),
        sourceTour: row.tour || "",
      });
    }
  }
  matches.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : String(a.id).localeCompare(String(b.id))));

  const eloByPlayer = new Map();
  const stats = new Map();
  const h2h = new Map();
  const recent = new Map();
  const tournaments = new Map();

  const makeResult = (entry, won) => {
    if (!entry.playerKey) return;
    const key = `${entry.tour}|${entry.playerKey}`;
    if (!recent.has(key)) recent.set(key, []);
    recent.get(key).push({ day: entry.day, result: won ? "W" : "L", order: entry.order });
  };

  let order = 0;
  for (const match of matches) {
    order += 1;
    const tour = match.tour;
    const p1Key = keyFor(tour, match.name1);
    const p2Key = keyFor(tour, match.name2);
    const id1 = `${tour}|${match.id1}`;
    const id2 = `${tour}|${match.id2}`;
    const p1 = eloByPlayer.get(id1) || { tour, name: match.name1, playerKey: p1Key, rating: eloStart, matches: 0 };
    const p2 = eloByPlayer.get(id2) || { tour, name: match.name2, playerKey: p2Key, rating: eloStart, matches: 0 };
    p1.name = match.name1;
    p1.playerKey = p1Key;
    p2.name = match.name2;
    p2.playerKey = p2Key;
    const winner = match.winnerId === match.id1 ? p1 : match.winnerId === match.id2 ? p2 : null;
    const loser = winner === p1 ? p2 : winner === p2 ? p1 : null;
    if (winner && loser) {
      const expected = 1 / (1 + 10 ** ((loser.rating - winner.rating) / 400));
      winner.rating += eloK * (1 - expected);
      loser.rating -= eloK * (1 - expected);
      winner.matches += 1;
      loser.matches += 1;
    }
    eloByPlayer.set(id1, p1);
    eloByPlayer.set(id2, p2);

    // Per-season and per-surface records for the latest season only, so the
    // Worker context stays small. Older seasons still feed Elo and head-to-head.
    if (match.year === latestYear) {
      const addStat = (playerKeyName, won) => {
        if (!playerKeyName) return;
        const surface = match.surface || "Unknown";
        const key = `${tour}|${playerKeyName}|${surface}`;
        const item = stats.get(key) || { playerKey: playerKeyName, tour, surface, matches: 0, wins: 0 };
        item.matches += 1;
        item.wins += won ? 1 : 0;
        stats.set(key, item);
      };
      addStat(p1Key, winner === p1);
      addStat(p2Key, winner === p2);
    }

    const pair = [p1Key, p2Key].filter(Boolean).sort();
    if (pair.length === 2 && pair[0] !== pair[1]) {
      for (const [a, b, aWon] of [
        [pair[0], pair[1], winner && winner.playerKey === pair[0]],
        [pair[1], pair[0], winner && winner.playerKey === pair[1]],
      ]) {
        const key = `${tour}|${a}|${b}`;
        const item = h2h.get(key) || { aKey: a, bKey: b, tour, aWins: 0, bWins: 0 };
        if (aWon) item.aWins += 1;
        else item.bWins += 1;
        h2h.set(key, item);
        break;
      }
    }

    makeResult({ tour, playerKey: p1Key, day: match.day, order }, winner === p1);
    makeResult({ tour, playerKey: p2Key, day: match.day, order }, winner === p2);

    if (match.surface && match.tournament) {
      const key = `${tour}|${match.tournament.toLowerCase()}`;
      tournaments.set(key, { name: match.tournament.toLowerCase(), tour, surface: match.surface });
    }
  }

  // Elo rows: one per player key/tour, keeping the most experienced entry.
  const eloByKey = new Map();
  for (const entry of eloByPlayer.values()) {
    if (entry.matches < minEloMatches || !entry.playerKey) continue;
    const key = `${entry.tour}|${entry.playerKey}`;
    const existing = eloByKey.get(key);
    if (!existing || entry.matches > existing.matches) {
      eloByKey.set(key, {
        playerKey: entry.playerKey,
        player: entry.name,
        tour: entry.tour,
        rating: Math.round(entry.rating * 100) / 100,
        matches: entry.matches,
      });
    }
  }

  const statRows = [...stats.values()].map((row) => ({
    playerKey: row.playerKey,
    tour: row.tour,
    season: seasonKey(latestYear, ITF_SEASON_TIER),
    surface: row.surface,
    matches: row.matches,
    wins: row.wins,
  }));
  const h2hRows = [...h2h.values()]
    .filter((row) => row.aWins + row.bWins >= 2)
    .map((row) => ({ ...row, season: seasonKey(latestYear, ITF_SEASON_TIER) }));
  const eloRows = [...eloByKey.values()];
  const surfaceRows = [...tournaments.values()];

  const recentRows = [];
  const seenRecent = new Set();
  for (const key of liveKeys) {
    const [tour, playerKeyName] = key.split("|");
    const list = (recent.get(key) || []).slice().sort((a, b) => (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
    const last = list.slice(-10);
    for (const item of last) {
      const unique = `${playerKeyName}|${tour}|${item.day}|${item.result}`;
      if (seenRecent.has(unique)) continue;
      seenRecent.add(unique);
      recentRows.push({ playerKey: playerKeyName, tour, day: item.day, result: item.result });
    }
  }

  return {
    summary: {
      years: [...new Set(years)].sort(),
      stats_year: latestYear,
      season: seasonKey(latestYear, ITF_SEASON_TIER),
      matches: matches.length,
      players: eloByPlayer.size,
      elo_rows: eloRows.length,
      stat_rows: statRows.length,
      h2h_rows: h2hRows.length,
      recent_rows: recentRows.length,
      surface_rows: surfaceRows.length,
      live_players: livePlayers.length,
      generated_at: now,
    },
    eloRows,
    statRows,
    h2hRows,
    recentRows,
    surfaceRows,
  };
}

async function fetchText(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": "kalshi-tennis-board/1.4 (+paper trading research)", Accept: "text/csv,*/*" },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.text();
}

function chunkRows(rows, size) {
  const out = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

function multiRowQuery(table, columns, conflict, rows, chunkSize = 100) {
  const queries = [];
  for (const chunk of chunkRows(rows, chunkSize)) {
    const params = [];
    const placeholders = chunk.map((row) => {
      const cells = row.map((value) => {
        params.push(value === undefined ? null : value);
        return `$${params.length}`;
      });
      return `(${cells.join(", ")})`;
    });
    queries.push({
      query: `INSERT INTO ${table}(${columns.join(", ")}) VALUES ${placeholders.join(", ")} ${conflict}`,
      params,
    });
  }
  return queries;
}

async function sendQueries(connectionString, queries) {
  const url = new URL(connectionString);
  const endpoint = `https://${url.hostname}/sql`;
  let batch = [];
  let bytes = 0;
  const flush = async () => {
    if (!batch.length) return;
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", "Neon-Connection-String": connectionString },
      body: JSON.stringify({ queries: batch }),
      redirect: "manual",
      signal: AbortSignal.timeout(120000),
    });
    if (res.status >= 300 && res.status < 400) throw new Error("Neon redirect refused");
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Neon HTTP ${res.status}: ${String(text).slice(0, 300)}`);
    }
    batch = [];
    bytes = 0;
  };
  for (const query of queries) {
    const size = JSON.stringify(query).length;
    if (batch.length && (batch.length >= 500 || bytes + size > 700 * 1024)) await flush();
    batch.push(query);
    bytes += size;
  }
  await flush();
}

export function buildWriteQueries(archive, now = archive.summary.generated_at) {
  const queries = [];
  queries.push(
    ...multiRowQuery(
      "elo",
      ["player_key", "player", "tour", "rating", "matches", "updated_at"],
      "ON CONFLICT(player_key, tour) DO UPDATE SET player = excluded.player, rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at",
      archive.eloRows.map((row) => [row.playerKey, row.player, row.tour, row.rating, row.matches, now])
    )
  );
  queries.push(
    ...multiRowQuery(
      "player_stats",
      ["player_key", "tour", "season", "surface", "matches", "wins", "updated_at"],
      "ON CONFLICT(player_key, tour, season, surface) DO UPDATE SET matches = excluded.matches, wins = excluded.wins, updated_at = excluded.updated_at",
      archive.statRows.map((row) => [row.playerKey, row.tour, row.season, row.surface, row.matches, row.wins, now])
    )
  );
  queries.push(
    ...multiRowQuery(
      "h2h_season",
      ["a_key", "b_key", "tour", "season", "a_wins", "b_wins", "updated_at"],
      "ON CONFLICT(a_key, b_key, tour, season) DO UPDATE SET a_wins = excluded.a_wins, b_wins = excluded.b_wins, updated_at = excluded.updated_at",
      archive.h2hRows.map((row) => [row.aKey, row.bKey, row.tour, row.season, row.aWins, row.bWins, now])
    )
  );
  queries.push(
    ...multiRowQuery(
      "player_recent",
      ["player_key", "tour", "day", "result"],
      "ON CONFLICT DO NOTHING",
      archive.recentRows.map((row) => [row.playerKey, row.tour, row.day, row.result]),
      200
    )
  );
  queries.push(
    ...multiRowQuery(
      "surface_names",
      ["name", "tour", "surface", "updated_at"],
      "ON CONFLICT(name, tour) DO UPDATE SET surface = excluded.surface, updated_at = excluded.updated_at",
      archive.surfaceRows.map((row) => [row.name, row.tour, row.surface, now])
    )
  );
  queries.push({
    query:
      "INSERT INTO settings(key, value) VALUES ('itf_archive_last', $1), ('itf_archive_summary', $2) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    params: [now, JSON.stringify(archive.summary)],
  });
  return queries;
}

function readDotEnvDatabaseUrl(text) {
  const match = String(text || "").match(/^DATABASE_URL=(.+)$/m);
  if (!match) return "";
  return match[1].trim().replace(/^["']|["']$/g, "");
}

async function main() {
  const dryRun = process.env.ITF_DRY_RUN === "1" || process.argv.includes("--dry-run");
  let connectionString = process.env.DATABASE_URL || "";
  if (!connectionString) {
    try {
      connectionString = readDotEnvDatabaseUrl(await readFile(".env.local", "utf8"));
    } catch {
      // No local env file; dry runs can continue without a database.
    }
  }
  if (!connectionString && !dryRun) throw new Error("DATABASE_URL is not set");

  const currentYear = new Date().getUTCFullYear();
  const years = String(process.env.ITF_YEARS || `${currentYear - 1},${currentYear}`)
    .split(",")
    .map((value) => Number(value.trim()))
    .filter(Number.isFinite);
  const seasons = [];
  for (const year of years) {
    const url = `${VALUEBETENNIS_BASE}/valuebetennis-matchs-${year}.csv`;
    console.log(`ITF: downloading ${year} from ${url}`);
    const text = await fetchText(url);
    seasons.push({ year, text });
  }

  let live = null;
  const liveUrl = process.env.ITF_LIVE_URL || DEFAULT_LIVE_URL;
  if (liveUrl !== "off") {
    try {
      const res = await fetch(liveUrl, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30000) });
      if (res.ok) live = await res.json();
    } catch (err) {
      console.log(`ITF: live player list unavailable (${err.message}); recent form stays empty`);
    }
  }
  const players = liveItfPlayers(live);
  const archive = buildItfArchive(seasons, { livePlayers: players });
  console.log("ITF archive built:", JSON.stringify(archive.summary));
  if (dryRun) return;
  const queries = buildWriteQueries(archive);
  console.log(`ITF: writing ${queries.length} SQL statements to Neon`);
  await sendQueries(connectionString, queries);
  console.log("ITF: archive write complete");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("ITF import failed:", err.message);
    process.exit(1);
  });
}
