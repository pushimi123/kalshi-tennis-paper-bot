// Storage for the site engine. The tables match app/db.py in shape, so the
// same rules and the same reports work on both runtimes.
//
// The site keeps its state in Neon Postgres when the Worker has a DATABASE_URL
// secret: queries go over Neon's HTTP SQL endpoint with plain fetch, so no npm
// package is needed. Without the secret the code falls back to the D1 binding
// (env.DB), which the local engine test uses as a node:sqlite stand-in.
import { LOG_KEEP, STARTING_BANKROLL } from "./config.js";
import { noteOutbound, outboundLeft } from "./kalshi.js";

// One statement per entry: D1 runs these as a batch, and D1 exec() does not take
// a schema that spans several lines.
export const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, kind TEXT NOT NULL, amount REAL NOT NULL, balance REAL NOT NULL, note TEXT, event_key TEXT)",
  "CREATE TABLE IF NOT EXISTS bets (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL, event_ticker TEXT NOT NULL, market_ticker TEXT NOT NULL, tour TEXT, event_title TEXT, player TEXT, side TEXT NOT NULL, price REAL NOT NULL, contracts REAL NOT NULL, cost REAL NOT NULL, fee REAL NOT NULL DEFAULT 0, model_prob REAL, edge REAL, status TEXT NOT NULL DEFAULT 'open', payout REAL, pnl REAL, settled_at TEXT, last_cents REAL, peak_cents REAL, model_version TEXT, is_live INTEGER NOT NULL DEFAULT 0, close_cents REAL, strategy TEXT, score_prob REAL, strength_tilt REAL, entry_no INTEGER NOT NULL DEFAULT 1)",
  // The unique index on (market_ticker, is_live, entry_no) is created in
  // ensureSchema after the entry_no column exists on older databases.
  "CREATE TABLE IF NOT EXISTS predictions (market_ticker TEXT PRIMARY KEY, event_ticker TEXT NOT NULL, tour TEXT, event_title TEXT, player TEXT, opponent TEXT, side_skill_diff REAL, model_prob REAL, market_price REAL, market_prob REAL, is_live INTEGER NOT NULL DEFAULT 0, close_time TEXT, updated_at TEXT, outcome REAL, resolved_at TEXT)",
  // Paper-mode log. One row per rule and match; records the pre-match
  // reference, the logged paper entry (trigger fields), the model probability
  // when known, and the 1-contract paper result. It is separate from bets and
  // the ledger. Rule live_addon_30m_pre90_d5_hold_v1 watches a 90c+ favorite and
  // logs the first live drop; rule prematch_fav_ask_50_74 logs a pre-match
  // favorite whose YES ask is 50-74c.
  "CREATE TABLE IF NOT EXISTS paper_addons (id INTEGER PRIMARY KEY AUTOINCREMENT, rule TEXT NOT NULL, event_ticker TEXT NOT NULL, market_ticker TEXT NOT NULL, tour TEXT, event_title TEXT, player TEXT, side TEXT NOT NULL DEFAULT 'yes', pre_mid REAL NOT NULL, pre_ask REAL, start_time TEXT, recorded_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'watching', trigger_at TEXT, trigger_ts INTEGER, trigger_minute INTEGER, trigger_bid REAL, trigger_ask REAL, trigger_mid REAL, trigger_age INTEGER, fee REAL, outcome REAL, win REAL, pnl REAL, model_prob REAL, ev REAL, settled_at TEXT, UNIQUE(rule, event_ticker))",
  "CREATE INDEX IF NOT EXISTS idx_paper_addons_status ON paper_addons(status)",
  // Paper-only live score snapshots (ATP Challenger). One row per live match
  // per cycle: score, serve stats and both live match prices. Separate from
  // bets and the ledger.
  "CREATE TABLE IF NOT EXISTS paper_live_snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, ts_unix INTEGER NOT NULL, event_ticker TEXT NOT NULL, tour TEXT, series TEXT, event_title TEXT, start_time TEXT, minute INTEGER, match_status TEXT, live_source TEXT, p1 TEXT, p2 TEXT, sets TEXT, games TEXT, points TEXT, tiebreak TEXT, server INTEGER, advantage INTEGER, stats_p1 TEXT, stats_p2 TEXT, p1_bid REAL, p1_ask REAL, p1_mid REAL, p1_last REAL, p2_bid REAL, p2_ask REAL, p2_mid REAL, p2_last REAL, price_age INTEGER, live_score TEXT, UNIQUE(event_ticker, ts_unix))",
  "CREATE INDEX IF NOT EXISTS idx_paper_live_snapshots_ts ON paper_live_snapshots(ts_unix)",
  // Per-match picks posted by the owner's coding chat. One row per match;
  // the bot reads fresh rows and deletes a row after it opens the bet.
  "CREATE TABLE IF NOT EXISTS chat_picks (event_ticker TEXT PRIMARY KEY, player TEXT NOT NULL, strategy TEXT, exit_policy TEXT, confidence REAL, reason TEXT, created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS elo (player_key TEXT NOT NULL, player TEXT NOT NULL, tour TEXT NOT NULL, rating REAL NOT NULL, matches INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (player_key, tour))",
  "CREATE TABLE IF NOT EXISTS settled_events (event_ticker TEXT PRIMARY KEY, winner TEXT, loser TEXT, settled_at TEXT)",
  "CREATE TABLE IF NOT EXISTS seed_series (ticker TEXT PRIMARY KEY, ts INTEGER NOT NULL, since TEXT)",
  "CREATE TABLE IF NOT EXISTS snapshots (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, cash REAL NOT NULL, equity REAL NOT NULL, open_exposure REAL NOT NULL, realized REAL NOT NULL)",
  "CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_bets_status ON bets(status)",
  "CREATE INDEX IF NOT EXISTS idx_log_id ON log(id DESC)",
  "CREATE TABLE IF NOT EXISTS series_cache (key TEXT PRIMARY KEY, ts INTEGER NOT NULL, body TEXT NOT NULL)",
  // Extra data beyond the Kalshi price.
  "CREATE TABLE IF NOT EXISTS player_surface (player_key TEXT NOT NULL, tour TEXT NOT NULL, surface TEXT NOT NULL, matches INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (player_key, tour, surface))",
  "CREATE TABLE IF NOT EXISTS player_meta (player_key TEXT NOT NULL, tour TEXT NOT NULL, player TEXT, rank INTEGER, hand TEXT, height INTEGER, age REAL, last_match TEXT, updated_at TEXT, PRIMARY KEY (player_key, tour))",
  "CREATE TABLE IF NOT EXISTS surface_names (name TEXT NOT NULL, tour TEXT NOT NULL, surface TEXT NOT NULL, updated_at TEXT, PRIMARY KEY (name, tour))",
  "CREATE TABLE IF NOT EXISTS player_recent (player_key TEXT NOT NULL, tour TEXT NOT NULL, day TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY (player_key, tour, day))",
  "CREATE TABLE IF NOT EXISTS h2h (a_key TEXT NOT NULL, b_key TEXT NOT NULL, tour TEXT NOT NULL, a_wins INTEGER NOT NULL DEFAULT 0, b_wins INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (a_key, b_key, tour))",
  "CREATE TABLE IF NOT EXISTS player_news (player_key TEXT NOT NULL, tour TEXT NOT NULL, kind TEXT NOT NULL, headline TEXT NOT NULL, link TEXT, ts TEXT NOT NULL, PRIMARY KEY (player_key, tour, headline))",
  // Per-season, per-surface match statistics from the archive, and per-season
  // head-to-head. The primary key includes the season (and surface), so a file
  // can be read again without doubling the counts.
  "CREATE TABLE IF NOT EXISTS player_stats (player_key TEXT NOT NULL, tour TEXT NOT NULL, season INTEGER NOT NULL, surface TEXT NOT NULL, matches INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0, aces INTEGER NOT NULL DEFAULT 0, df INTEGER NOT NULL DEFAULT 0, svpt INTEGER NOT NULL DEFAULT 0, first_in INTEGER NOT NULL DEFAULT 0, first_won INTEGER NOT NULL DEFAULT 0, second_won INTEGER NOT NULL DEFAULT 0, ret_won INTEGER NOT NULL DEFAULT 0, ret_pt INTEGER NOT NULL DEFAULT 0, sv_games INTEGER NOT NULL DEFAULT 0, bp_saved INTEGER NOT NULL DEFAULT 0, bp_faced INTEGER NOT NULL DEFAULT 0, minutes INTEGER NOT NULL DEFAULT 0, timed INTEGER NOT NULL DEFAULT 0, sets_played INTEGER NOT NULL DEFAULT 0, games INTEGER NOT NULL DEFAULT 0, straight INTEGER NOT NULL DEFAULT 0, deciders INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (player_key, tour, season, surface))",
  "CREATE TABLE IF NOT EXISTS h2h_season (a_key TEXT NOT NULL, b_key TEXT NOT NULL, tour TEXT NOT NULL, season INTEGER NOT NULL, a_wins INTEGER NOT NULL DEFAULT 0, b_wins INTEGER NOT NULL DEFAULT 0, updated_at TEXT, PRIMARY KEY (a_key, b_key, tour, season))",
];

export const round = (value, digits = 4) => Math.round(value * 10 ** digits) / 10 ** digits;

export function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

// --- SQL shared by both engines ---------------------------------------------
// The SQL in this module and its callers uses "?" placeholders and
// INSERT OR IGNORE, as both SQLite and the Postgres shim accept it.

function translatePlaceholders(text) {
  let out = "";
  let index = 0;
  let inQuote = false;
  for (const ch of text) {
    if (ch === "'") {
      inQuote = !inQuote;
      out += ch;
    } else if (ch === "?" && !inQuote) {
      index += 1;
      out += `$${index}`;
    } else out += ch;
  }
  return out;
}

export function toPostgres(text) {
  let out = translatePlaceholders(text);
  if (/^\s*INSERT\s+OR\s+REPLACE/i.test(out)) {
    throw new Error("INSERT OR REPLACE is not portable; use ON CONFLICT ... DO UPDATE");
  }
  if (/^\s*INSERT\s+OR\s+IGNORE\s+INTO/i.test(out)) {
    out = out.replace(/INSERT\s+OR\s+IGNORE\s+INTO/i, "INSERT INTO");
    if (!/ON\s+CONFLICT/i.test(out)) {
      out = `${out.trimEnd().replace(/;$/, "")} ON CONFLICT DO NOTHING`;
    }
  }
  return out;
}

const pgSchema = (text) => text.replace("INTEGER PRIMARY KEY AUTOINCREMENT", "BIGSERIAL PRIMARY KEY");

// Postgres takes numbers, strings, booleans and null as JSON parameters. A
// missing value becomes NULL instead of an error.
function cleanParams(params) {
  return (params || []).map((value) => (value === undefined ? null : value));
}

// --- Neon Postgres over HTTP -------------------------------------------------
// One query is POST {query, params}; a batch is POST {queries: [...]} and runs
// as one transaction. Request bodies may not exceed 1 MiB, so batches are split.

const PG_BATCH_STATEMENTS = 800;
const PG_BATCH_BYTES = 850 * 1024;

// Outbound HTTP requests to Postgres in this invocation. Workers count each one
// against the subrequest limit, so the count is exposed for diagnostics.
let pgSends = 0;
const pgTrace = [];
export function resetPgSends() {
  pgSends = 0;
  pgTrace.length = 0;
}
export function pgSendCount() {
  return pgSends;
}
export function pgSendTrace() {
  return pgTrace.slice();
}

class PgStatement {
  constructor(db, text, args = []) {
    this.db = db;
    this.text = text;
    this.args = args;
  }

  bind(...args) {
    return new PgStatement(this.db, this.text, args);
  }

  async all() {
    const result = await this.db.request(this.text, this.args);
    return { results: result.rows || [], meta: { changes: Number(result.rowCount || 0) } };
  }

  async first() {
    const { results } = await this.all();
    return results.length ? results[0] : null;
  }

  async run() {
    const result = await this.db.request(this.text, this.args);
    return { results: result.rows || [], meta: { changes: Number(result.rowCount || 0) } };
  }
}

class PgDatabase {
  constructor(connectionString) {
    this.kind = "postgres";
    const url = new URL(connectionString);
    this.endpoint = `https://${url.hostname}/sql`;
    this.connectionString = connectionString;
  }

  async send(body) {
    if (outboundLeft() < 1) throw new Error("Too many subrequests: database send skipped");
    pgSends += 1;
    noteOutbound(1);
    const size = JSON.stringify(body).length;
    const label = body.queries
      ? `txn(${body.queries.length},${Math.round(size / 1024)}k) ${body.queries[0].query.slice(0, 26)}`
      : `one(${Math.round(size / 1024)}k) ${body.query.slice(0, 40)}`;
    pgTrace.push(label);
    const response = await fetch(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Neon-Connection-String": this.connectionString,
      },
      body: JSON.stringify(body),
      // A redirect must not forward the connection string header: refuse it.
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
    });
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`Postgres HTTP ${response.status}: redirect refused`);
    }
    if (!response.ok) {
      const raw = await response.text();
      let detail = raw;
      try {
        const parsed = JSON.parse(raw);
        detail = [parsed.message, parsed.code, parsed.detail, parsed.hint].filter(Boolean).join(" | ");
      } catch {
        // Keep the raw body when it is not JSON.
      }
      const err = new Error(`Postgres HTTP ${response.status}: ${String(detail).slice(0, 300)}`);
      err.status = response.status;
      throw err;
    }
    return response.json();
  }

  prepare(text) {
    return new PgStatement(this, text);
  }

  async request(text, params = []) {
    return this.send({ query: toPostgres(text), params: cleanParams(params) });
  }

  // Run the statements as one or more transactions, in order. The result list
  // matches the input order; each entry carries meta.changes like D1.
  async batch(statements) {
    const output = [];
    let entries = [];
    let bytes = 0;
    const flush = async () => {
      if (!entries.length) return;
      const answer = await this.send({ queries: entries });
      for (const item of answer.results || []) {
        output.push({ results: item.rows || [], meta: { changes: Number(item.rowCount || 0) } });
      }
      entries = [];
      bytes = 0;
    };
    for (const statement of statements) {
      const entry = { query: toPostgres(statement.text), params: cleanParams(statement.args) };
      const size = JSON.stringify(entry).length;
      if (entries.length && (entries.length >= PG_BATCH_STATEMENTS || bytes + size > PG_BATCH_BYTES)) {
        await flush();
      }
      entries.push(entry);
      bytes += size;
    }
    await flush();
    return output;
  }
}

// Count the Postgres HTTP sends for one batch under the same split rules as
// PgDatabase.batch. Callers use it to check the outbound budget before they
// start a multi-batch write.
export function postgresBatchSendCount(env, statements = []) {
  if (!env || !env.DB || env.DB.kind !== "postgres") return 0;
  let sends = 0;
  let count = 0;
  let bytes = 0;
  for (const statement of statements) {
    const entry = { query: toPostgres(statement.text), params: cleanParams(statement.args) };
    const size = JSON.stringify(entry).length;
    if (count && (count >= PG_BATCH_STATEMENTS || bytes + size > PG_BATCH_BYTES)) {
      sends += 1;
      count = 0;
      bytes = 0;
    }
    count += 1;
    bytes += size;
  }
  if (count) sends += 1;
  return sends;
}

const pgInstances = new Map();

export function pgDb(connectionString) {
  if (!pgInstances.has(connectionString)) pgInstances.set(connectionString, new PgDatabase(connectionString));
  return pgInstances.get(connectionString);
}

// The env a request runs with: Postgres when the site has a DATABASE_URL
// secret, otherwise the D1 binding.
export function withDatabase(env) {
  const db = env.DATABASE_URL ? pgDb(env.DATABASE_URL) : env.DB;
  return { ...env, DB: db };
}

// --- helpers shared by the engine -------------------------------------------

export const sql = (env, text, args = []) => env.DB.prepare(text).bind(...args);

export async function all(env, text, args = []) {
  const result = await sql(env, text, args).all();
  return result.results || [];
}

export async function one(env, text, args = []) {
  return await sql(env, text, args).first();
}

export async function run(env, text, args = []) {
  return await sql(env, text, args).run();
}

// Several SELECTs in one round trip on Postgres; one by one on D1 and the
// SQLite test stand-in (whose batch does not return rows).
export async function many(env, queries) {
  if (!env || !env.DB || !queries.length) return [];
  if (env.DB.kind !== "postgres") {
    const output = [];
    for (const [text, args] of queries) output.push(await all(env, text, args || []));
    return output;
  }
  const prepared = queries.map(([text, args]) => env.DB.prepare(text).bind(...(args || [])));
  const results = await env.DB.batch(prepared);
  return results.map((item) => item.results || []);
}

let schemaDb = null;

export async function ensureSchema(env) {
  if (!env || !env.DB || schemaDb === env.DB) return;
  const isPg = env.DB.kind === "postgres";
  const statements = SCHEMA.map((text) => env.DB.prepare(isPg ? pgSchema(text) : text));
  statements.push(env.DB.prepare("INSERT OR IGNORE INTO settings(key, value) VALUES ('paused', '0')"));
  if (isPg) {
    // The seed walks older history with a page cursor; add the column on old
    // databases. Postgres has ADD COLUMN IF NOT EXISTS, so this stays in the
    // same transaction and costs no extra request.
    statements.push(env.DB.prepare("ALTER TABLE seed_series ADD COLUMN IF NOT EXISTS cursor TEXT"));
    statements.push(env.DB.prepare("ALTER TABLE bets ADD COLUMN IF NOT EXISTS last_cents REAL"));
    statements.push(env.DB.prepare("ALTER TABLE bets ADD COLUMN IF NOT EXISTS peak_cents REAL"));
    statements.push(env.DB.prepare("ALTER TABLE bets ADD COLUMN IF NOT EXISTS model_version TEXT"));
    statements.push(env.DB.prepare("ALTER TABLE predictions ADD COLUMN IF NOT EXISTS market_prob REAL"));
    statements.push(env.DB.prepare("ALTER TABLE bets ADD COLUMN IF NOT EXISTS is_live INTEGER NOT NULL DEFAULT 0"));
    statements.push(env.DB.prepare("ALTER TABLE bets ADD COLUMN IF NOT EXISTS close_cents REAL"));
    statements.push(env.DB.prepare("ALTER TABLE bets ADD COLUMN IF NOT EXISTS strategy TEXT"));
    statements.push(env.DB.prepare("ALTER TABLE bets ADD COLUMN IF NOT EXISTS score_prob REAL"));
    statements.push(env.DB.prepare("ALTER TABLE bets ADD COLUMN IF NOT EXISTS strength_tilt REAL"));
    // A match can hold one pre-match bet and several live dip entries, so the
    // market ticker is unique per live flag and entry number, not on its own.
    statements.push(env.DB.prepare("ALTER TABLE bets DROP CONSTRAINT IF EXISTS bets_market_ticker_key"));
    statements.push(env.DB.prepare("ALTER TABLE bets ADD COLUMN IF NOT EXISTS entry_no INTEGER NOT NULL DEFAULT 1"));
    statements.push(env.DB.prepare("DROP INDEX IF EXISTS idx_bets_market_live"));
    statements.push(env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_bets_market_live_entry ON bets(market_ticker, is_live, entry_no)"));
    statements.push(env.DB.prepare("ALTER TABLE predictions ADD COLUMN IF NOT EXISTS is_live INTEGER NOT NULL DEFAULT 0"));
    // A partial (scalar) settlement gives a fractional outcome from 0 to 1, so
    // the old integer column must become a decimal one.
    statements.push(env.DB.prepare("ALTER TABLE predictions ALTER COLUMN outcome TYPE DOUBLE PRECISION"));
    // One ledger row per event: bet placement and each closing credit have a
    // stable key, so a retried or overlapping write cannot add a second row.
    statements.push(env.DB.prepare("ALTER TABLE ledger ADD COLUMN IF NOT EXISTS event_key TEXT"));
    statements.push(env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_event_key ON ledger(event_key)"));
    statements.push(env.DB.prepare("ALTER TABLE player_meta ADD COLUMN IF NOT EXISTS country TEXT"));
    statements.push(env.DB.prepare("ALTER TABLE player_meta ADD COLUMN IF NOT EXISTS rank_points INTEGER"));
    statements.push(env.DB.prepare("ALTER TABLE player_news ADD COLUMN IF NOT EXISTS player TEXT"));
    statements.push(env.DB.prepare("ALTER TABLE player_stats ADD COLUMN IF NOT EXISTS ret_won INTEGER NOT NULL DEFAULT 0"));
    statements.push(env.DB.prepare("ALTER TABLE player_stats ADD COLUMN IF NOT EXISTS ret_pt INTEGER NOT NULL DEFAULT 0"));
    statements.push(env.DB.prepare("ALTER TABLE paper_addons ADD COLUMN IF NOT EXISTS model_prob REAL"));
    statements.push(env.DB.prepare("ALTER TABLE paper_addons ADD COLUMN IF NOT EXISTS ev REAL"));
  }
  await env.DB.batch(statements);
  if (!isPg) {
    for (const text of [
      "ALTER TABLE seed_series ADD COLUMN cursor TEXT",
      "ALTER TABLE bets ADD COLUMN last_cents REAL",
      "ALTER TABLE bets ADD COLUMN peak_cents REAL",
      "ALTER TABLE bets ADD COLUMN model_version TEXT",
      "ALTER TABLE predictions ADD COLUMN market_prob REAL",
      "ALTER TABLE bets ADD COLUMN is_live INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE bets ADD COLUMN close_cents REAL",
      "ALTER TABLE bets ADD COLUMN strategy TEXT",
      "ALTER TABLE bets ADD COLUMN score_prob REAL",
      "ALTER TABLE bets ADD COLUMN strength_tilt REAL",
      "ALTER TABLE bets ADD COLUMN entry_no INTEGER NOT NULL DEFAULT 1",
      "ALTER TABLE predictions ADD COLUMN is_live INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE ledger ADD COLUMN event_key TEXT",
      "ALTER TABLE player_meta ADD COLUMN country TEXT",
      "ALTER TABLE player_meta ADD COLUMN rank_points INTEGER",
      "ALTER TABLE player_news ADD COLUMN player TEXT",
      "ALTER TABLE player_stats ADD COLUMN ret_won INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE player_stats ADD COLUMN ret_pt INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE paper_addons ADD COLUMN model_prob REAL",
      "ALTER TABLE paper_addons ADD COLUMN ev REAL",
    ]) {
      try {
        await env.DB.prepare(text).run();
      } catch {
        // The column is already there.
      }
    }
  }
  if (!isPg) {
    try {
      await env.DB.prepare("DROP INDEX IF EXISTS idx_bets_market_live").run();
    } catch {
      // The old index is already gone.
    }
    try {
      await env.DB.prepare(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_bets_market_live_entry ON bets(market_ticker, is_live, entry_no)"
      ).run();
    } catch {
      // The index is already there.
    }
    try {
      await env.DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_event_key ON ledger(event_key)").run();
    } catch {
      // The index is already there.
    }
  }
  schemaDb = env.DB;
}

// Bot status lives in one settings row (JSON), so one cycle writes one row
// instead of twenty. Old single-key rows are still read as a fallback.
export async function getBotState(env) {
  const row = await one(env, "SELECT value FROM settings WHERE key = 'bot_state'");
  if (!row) return {};
  try {
    return JSON.parse(row.value) || {};
  } catch {
    return {};
  }
}

export async function setBotState(env, state) {
  await run(
    env,
    "INSERT INTO settings(key, value) VALUES ('bot_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    [JSON.stringify(state)]
  );
}

// Flatten settings rows with the JSON bot state on top of the old keys.
export function botSettings(settings) {
  const merged = { ...settings };
  if (settings && settings.bot_state) {
    try {
      for (const [key, value] of Object.entries(JSON.parse(settings.bot_state))) {
        merged[key] = value === null || value === undefined ? "" : String(value);
      }
    } catch {
      // Keep the legacy keys when the JSON is bad.
    }
  }
  return merged;
}

export async function getSetting(env, key, fallback = "") {
  const row = await one(env, "SELECT value FROM settings WHERE key = ?", [key]);
  return row ? row.value : fallback;
}

// A settings upsert as a prepared statement, so callers can join it to a batch.
export function settingStatement(env, key, value) {
  return env.DB.prepare(
    "INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(key, String(value));
}

export async function setSetting(env, key, value) {
  await settingStatement(env, key, value).run();
}

// --- atomic cycle lock ------------------------------------------------------
// One settings row holds the lease end in Unix seconds. The UPDATE checks the
// old value in the same statement; the INSERT handles the first run. Both are
// atomic in SQLite and Postgres, so only one request can hold the cycle.
export async function acquireCycleLock(env, nowSeconds, leaseSeconds) {
  const now = Math.floor(Number(nowSeconds) || 0);
  const until = String(now + Math.max(1, Math.floor(Number(leaseSeconds) || 0)));
  const updated = await run(
    env,
    "UPDATE settings SET value = ? WHERE key = 'cycle_lock' AND CAST(value AS INTEGER) <= ?",
    [until, now]
  );
  if (Number(updated.meta && updated.meta.changes) > 0) return until;
  const inserted = await run(
    env,
    "INSERT OR IGNORE INTO settings(key, value) VALUES ('cycle_lock', ?)",
    [until]
  );
  if (Number(inserted.meta && inserted.meta.changes) > 0) return until;
  return null;
}

// Release only our own lease. A stale owner cannot clear a newer lock.
export function releaseCycleLockStatement(env, token) {
  return env.DB.prepare("UPDATE settings SET value = '0' WHERE key = 'cycle_lock' AND value = ?").bind(String(token));
}

export async function releaseCycleLock(env, token) {
  if (token === null || token === undefined) return false;
  const result = await releaseCycleLockStatement(env, token).run();
  return Number(result.meta && result.meta.changes) > 0;
}

// One ledger insert with a stable event key. A duplicate key is ignored, so a
// retried write cannot change the cash balance a second time.
export function ledgerStatement(env, { ts, kind, amount, balance, note, eventKey }) {
  return env.DB.prepare(
    "INSERT OR IGNORE INTO ledger(ts, kind, amount, balance, note, event_key) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(ts, kind, amount, balance, note, eventKey);
}

// A log line as a prepared statement. On Postgres the insert and the prune are
// one statement, so it costs one round trip even when it joins a batch.
export function logStatement(env, level, message, stamp) {
  const cut = String(message).slice(0, 2000);
  if (env.DB.kind === "postgres") {
    return env.DB.prepare(
      "WITH inserted AS (INSERT INTO log(ts, level, message) VALUES (?, ?, ?)) DELETE FROM log WHERE id NOT IN (SELECT id FROM log ORDER BY id DESC LIMIT ?)"
    ).bind(stamp, level, cut, LOG_KEEP);
  }
  return env.DB.prepare("INSERT INTO log(ts, level, message) VALUES (?, ?, ?)").bind(stamp, level, cut);
}

export async function log(env, level, message, stamp) {
  if (env.DB.kind === "postgres") {
    await logStatement(env, level, message, stamp).run();
    return;
  }
  await run(env, "INSERT INTO log(ts, level, message) VALUES (?, ?, ?)", [stamp, level, String(message).slice(0, 2000)]);
  await run(env, "DELETE FROM log WHERE id NOT IN (SELECT id FROM log ORDER BY id DESC LIMIT ?)", [LOG_KEEP]);
}

export async function cashBalance(env) {
  const row = await one(env, "SELECT balance FROM ledger ORDER BY id DESC LIMIT 1");
  return row ? Number(row.balance) : STARTING_BANKROLL;
}

export async function realizedPnl(env) {
  const row = await one(env, "SELECT COALESCE(SUM(pnl), 0) AS s FROM bets WHERE status IN ('settled', 'sold')");
  return row ? Number(row.s) : 0;
}

// --- paper bankroll reconciliation -----------------------------------------
// Rebuild the ledger from the bets table. Opening adjustment rows (for
// example the cash carried over from D1) keep their amounts; every bet gets
// one debit and every closed bet gets one credit. Duplicate rows disappear and
// the cash balance matches the actual bets again.
const CLOSED_STATUSES = new Set(["settled", "sold", "void"]);
const BET_LEDGER_KINDS = new Set(["bet", "close", "sell", "settle"]);

// Stable ledger key for a bet debit. A pre-match bet and a live bet can share
// one market ticker, and a match can hold more than one live entry, so live
// bets use a separate key per entry number. Entry 1 keeps the old key shape.
export function betEventKey(marketTicker, isLive, entryNo = 1) {
  if (Number(isLive || 0) !== 1) return `bet:${marketTicker}`;
  const n = Number(entryNo) || 1;
  return n > 1 ? `bet:${marketTicker}:live:${n}` : `bet:${marketTicker}:live`;
}

export function rebuildLedger({ ledgerRows = [], bets = [], startingBankroll = STARTING_BANKROLL } = {}) {
  const openingRows = ledgerRows
    .filter((row) => !BET_LEDGER_KINDS.has(String(row.kind || "")))
    .slice()
    .sort((a, b) => Number(a.id) - Number(b.id));
  let balance = round(Number(startingBankroll) || 0, 4);
  const rows = [];
  const usedKeys = new Set();
  for (const row of openingRows) {
    const id = Number(row.id);
    let key = row.event_key || `opening:${id}`;
    while (usedKeys.has(key)) key = `${key}:${id}`;
    const amount = round(Number(row.amount) || 0, 4);
    balance = round(balance + amount, 4);
    rows.push({
      ts: row.ts || "",
      kind: row.kind,
      amount,
      balance,
      note: row.note || null,
      event_key: key,
    });
    usedKeys.add(key);
  }

  const creditNote = new Map();
  for (const row of ledgerRows) {
    if (!BET_LEDGER_KINDS.has(String(row.kind || "")) || row.kind === "bet") continue;
    const match = /#(\d+)/.exec(String(row.note || ""));
    if (!match) continue;
    const id = Number(match[1]);
    if (!creditNote.has(id)) creditNote.set(id, row.note);
  }

  const events = [];
  for (const bet of bets) {
    const id = Number(bet.id);
    const stake = round(Number(bet.cost || 0) + Number(bet.fee || 0), 4);
    events.push({
      ts: bet.created_at || "",
      betId: id,
      order: 0,
      kind: "bet",
      amount: round(-stake, 4),
      note: `${String(bet.side || "").toUpperCase()} ${Number(bet.contracts)}x ${bet.player || ""} @ ${Number(bet.price || 0).toFixed(2)}`,
      event_key: betEventKey(bet.market_ticker, bet.is_live, bet.entry_no),
    });
    if (!CLOSED_STATUSES.has(String(bet.status || ""))) continue;
    const payout = round(Number(bet.payout || 0), 4);
    const kind = bet.status === "settled" ? "settle" : bet.status === "sold" ? "sell" : "close";
    let note = creditNote.get(id);
    if (!note) {
      if (bet.status === "sold") note = `Sold #${id} ${String(bet.side || "").toUpperCase()} ${bet.player || ""}`;
      else if (bet.status === "void") note = `Voided legacy bet #${id}: stake returned`;
      else note = `Bet #${id} settled ${String(bet.side || "").toUpperCase()} ${bet.player || ""} payout $${payout.toFixed(2)}`;
    }
    events.push({
      ts: bet.settled_at || bet.created_at || "",
      betId: id,
      order: 1,
      kind,
      amount: payout,
      note,
      event_key: `close:${id}`,
    });
  }
  events.sort((a, b) => String(a.ts).localeCompare(String(b.ts)) || a.betId - b.betId || a.order - b.order);
  for (const event of events) {
    if (usedKeys.has(event.event_key)) continue;
    balance = round(balance + event.amount, 4);
    rows.push({
      ts: event.ts,
      kind: event.kind,
      amount: event.amount,
      balance,
      note: event.note,
      event_key: event.event_key,
    });
    usedKeys.add(event.event_key);
  }
  const lastOld = ledgerRows.length ? Number(ledgerRows[ledgerRows.length - 1].balance) : null;
  return {
    rows,
    finalCash: balance,
    oldRows: ledgerRows.length,
    newRows: rows.length,
    oldBalance: Number.isFinite(lastOld) ? round(lastOld, 4) : null,
  };
}

// Apply the rebuilt ledger and remove duplicate bankroll snapshots. Run it in
// dry mode first: reconcileDatabase(env) returns the plan without writing.
export async function reconcileDatabase(env, { apply = false, stamp = nowIso() } = {}) {
  await ensureSchema(env);
  const ledgerRows = await all(env, "SELECT id, ts, kind, amount, balance, note, event_key FROM ledger ORDER BY id");
  const bets = await all(env, "SELECT * FROM bets ORDER BY id");
  const plan = rebuildLedger({ ledgerRows, bets });
  if (!apply) return plan;
  const statements = [env.DB.prepare("DELETE FROM ledger")];
  for (const row of plan.rows) {
    statements.push(
      env.DB.prepare(
        "INSERT INTO ledger(ts, kind, amount, balance, note, event_key) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(row.ts, row.kind, row.amount, row.balance, row.note, row.event_key)
    );
  }
  statements.push(
    env.DB.prepare("DELETE FROM snapshots WHERE id NOT IN (SELECT MIN(id) FROM snapshots GROUP BY ts)")
  );
  statements.push(settingStatement(env, "ledger_reconciled_at", stamp));
  const chunk = env.DB.kind === "postgres" ? 800 : 100;
  for (let start = 0; start < statements.length; start += chunk) {
    await env.DB.batch(statements.slice(start, start + chunk));
  }
  return { ...plan, applied: true, reconciled_at: stamp };
}
