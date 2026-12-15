"""Storage: bets, ledger, predictions, ratings, snapshots, log.

Uses Lakebase Postgres (Neon) when DATABASE_URL is set. Without it, falls back
to the local SQLite file in DATA_DIR so the self-test runs with no database.
"""
import sqlite3
from contextlib import contextmanager

from . import config

SCHEMA_STATEMENTS = [
    """CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        kind TEXT NOT NULL,
        amount REAL NOT NULL,
        balance REAL NOT NULL,
        note TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS bets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL,
        event_ticker TEXT NOT NULL,
        market_ticker TEXT NOT NULL UNIQUE,
        tour TEXT,
        event_title TEXT,
        player TEXT,
        side TEXT NOT NULL,
        price REAL NOT NULL,
        contracts REAL NOT NULL,
        cost REAL NOT NULL,
        fee REAL NOT NULL DEFAULT 0,
        model_prob REAL,
        edge REAL,
        status TEXT NOT NULL DEFAULT 'open',
        payout REAL,
        pnl REAL,
        settled_at TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS predictions (
        market_ticker TEXT PRIMARY KEY,
        event_ticker TEXT NOT NULL,
        tour TEXT,
        event_title TEXT,
        player TEXT,
        opponent TEXT,
        side_skill_diff REAL,
        model_prob REAL,
        market_price REAL,
        close_time TEXT,
        updated_at TEXT,
        outcome INTEGER,
        resolved_at TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS ratings (
        player_key TEXT NOT NULL,
        player TEXT NOT NULL,
        tour TEXT NOT NULL,
        strength REAL NOT NULL,
        updated_at TEXT,
        PRIMARY KEY (player_key, tour)
    )""",
    """CREATE TABLE IF NOT EXISTS elo (
        player_key TEXT NOT NULL,
        player TEXT NOT NULL,
        tour TEXT NOT NULL,
        rating REAL NOT NULL,
        matches INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT,
        PRIMARY KEY (player_key, tour)
    )""",
    """CREATE TABLE IF NOT EXISTS settled_events (
        event_ticker TEXT PRIMARY KEY,
        winner TEXT,
        loser TEXT,
        settled_at TEXT
    )""",
    """CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        cash REAL NOT NULL,
        equity REAL NOT NULL,
        open_exposure REAL NOT NULL,
        realized REAL NOT NULL
    )""",
    """CREATE TABLE IF NOT EXISTS log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        level TEXT NOT NULL,
        message TEXT NOT NULL
    )""",
    "CREATE INDEX IF NOT EXISTS idx_bets_status ON bets(status)",
    "CREATE INDEX IF NOT EXISTS idx_log_ts ON log(id DESC)",
]

DEFAULT_SETTINGS = {"paused": "0"}


def using_postgres() -> bool:
    return bool(config.DATABASE_URL)


def _postgres_schema(statement: str) -> str:
    return statement.replace("INTEGER PRIMARY KEY AUTOINCREMENT", "BIGSERIAL PRIMARY KEY")


def translate_sql(sql: str) -> str:
    """Turn the SQLite-style SQL used in this app into Postgres SQL."""
    out = []
    in_quote = False
    for ch in sql:
        if ch == "'":
            in_quote = not in_quote
            out.append(ch)
        elif ch == "?" and not in_quote:
            out.append("%s")
        else:
            out.append(ch)
    text = "".join(out)
    if text.lstrip().upper().startswith("INSERT OR IGNORE INTO"):
        text = text.replace("INSERT OR IGNORE INTO", "INSERT INTO", 1)
        if "ON CONFLICT" not in text.upper():
            text = text.rstrip().rstrip(";") + " ON CONFLICT DO NOTHING"
    if "INSERT OR REPLACE" in text.upper():
        raise ValueError("INSERT OR REPLACE is not portable; use ON CONFLICT ... DO UPDATE")
    return text


class PgCursor:
    """Small cursor wrapper so callers can treat Postgres rows like sqlite3.Row."""

    def __init__(self, cursor):
        self._cursor = cursor

    @property
    def rowcount(self) -> int:
        return self._cursor.rowcount

    @property
    def lastrowid(self):
        return getattr(self._cursor, "lastrowid", None)

    def fetchone(self):
        return self._cursor.fetchone()

    def fetchall(self):
        return self._cursor.fetchall()

    def __iter__(self):
        return iter(self._cursor)


class PgConn:
    def __init__(self, conn):
        self._conn = conn

    def execute(self, sql: str, params=()):
        cursor = self._conn.cursor()
        cursor.execute(translate_sql(sql), tuple(params) or None)
        return PgCursor(cursor)

    def executemany(self, sql: str, seq):
        cursor = self._conn.cursor()
        cursor.executemany(translate_sql(sql), [tuple(row) for row in seq])
        return PgCursor(cursor)

    def executescript(self, script: str):
        cursor = self._conn.cursor()
        for statement in script.split(";\n"):
            statement = statement.strip()
            if statement:
                cursor.execute(statement)
        return PgCursor(cursor)


@contextmanager
def _sqlite_session():
    con = sqlite3.connect(config.DB_PATH, timeout=30)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA busy_timeout=10000")
    try:
        yield con
        con.commit()
    finally:
        con.close()


@contextmanager
def _postgres_session():
    import psycopg
    from psycopg.rows import dict_row

    con = psycopg.connect(config.DATABASE_URL, row_factory=dict_row, prepare_threshold=None)
    try:
        yield PgConn(con)
        con.commit()
    except Exception:
        con.rollback()
        raise
    finally:
        con.close()


@contextmanager
def db():
    if using_postgres():
        with _postgres_session() as con:
            yield con
    else:
        with _sqlite_session() as con:
            yield con


def init():
    from datetime import datetime, timezone

    with db() as con:
        for statement in SCHEMA_STATEMENTS:
            if using_postgres():
                con.execute(_postgres_schema(statement))
            else:
                con.execute(statement)
        for key, value in DEFAULT_SETTINGS.items():
            con.execute("INSERT OR IGNORE INTO settings(key, value) VALUES (?, ?)", (key, value))
        has_snapshot = con.execute("SELECT 1 FROM snapshots LIMIT 1").fetchone()
        if not has_snapshot:
            stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
            con.execute(
                "INSERT INTO snapshots(ts, cash, equity, open_exposure, realized) VALUES (?, ?, ?, 0, 0)",
                (stamp, config.STARTING_BANKROLL, config.STARTING_BANKROLL),
            )


def get_setting(key: str, default: str = "") -> str:
    with db() as con:
        row = con.execute("SELECT value FROM settings WHERE key = ?", (key,)).fetchone()
    return row["value"] if row else default


def set_setting(key: str, value: str):
    with db() as con:
        con.execute(
            "INSERT INTO settings(key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )


def log(level: str, message: str, ts: str):
    with db() as con:
        con.execute("INSERT INTO log(ts, level, message) VALUES (?, ?, ?)", (ts, level, message[:2000]))


def cash_balance() -> float:
    with db() as con:
        row = con.execute("SELECT balance FROM ledger ORDER BY id DESC LIMIT 1").fetchone()
    return float(row["balance"]) if row else config.STARTING_BANKROLL


def record_ledger(ts: str, kind: str, amount: float, note: str) -> float:
    balance = round(cash_balance() + amount, 4)
    with db() as con:
        con.execute(
            "INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, ?, ?, ?, ?)",
            (ts, kind, round(amount, 4), balance, note),
        )
    return balance


def realized_pnl() -> float:
    """Profit from settled bets only. Open bets are cash flow, not profit."""
    with db() as con:
        row = con.execute("SELECT COALESCE(SUM(pnl), 0) AS s FROM bets WHERE status = 'settled'").fetchone()
    return float(row["s"])
