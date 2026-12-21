"""Runtime configuration. All values can be overridden with environment variables."""
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _load_env_file() -> None:
    """Read .env.local (written by `neon env pull`) or .env without overriding real env vars."""
    for name in (".env.local", ".env"):
        path = ROOT / name
        if not path.is_file():
            continue
        for line in path.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            value = value.strip().strip('"').strip("'")
            if key:
                os.environ.setdefault(key, value)


_load_env_file()
DATA_DIR = Path(os.getenv("DATA_DIR", ROOT / "data"))
DATA_DIR.mkdir(parents=True, exist_ok=True)


def _float(name: str, default: float) -> float:
    try:
        return float(os.getenv(name, default))
    except ValueError:
        return default


def _int(name: str, default: int) -> int:
    try:
        return int(os.getenv(name, default))
    except ValueError:
        return default


# --- account / storage -------------------------------------------------------
STARTING_BANKROLL = _float("STARTING_BANKROLL", 20.0)
DB_PATH = str(DATA_DIR / "bot.db")
# Lakebase Postgres (Neon) connection string. When set, the app uses Postgres instead of SQLite.
DATABASE_URL = os.getenv("DATABASE_URL", "").strip()

# --- Kalshi ------------------------------------------------------------------
KALSHI_ENV = os.getenv("KALSHI_ENV", "prod").lower()
if KALSHI_ENV == "demo":
    KALSHI_BASE_URL = "https://external-api.demo.kalshi.co/trade-api/v2"
else:
    KALSHI_BASE_URL = "https://external-api.kalshi.com/trade-api/v2"
KALSHI_KEY_ID = os.getenv("KALSHI_KEY_ID", "").strip()
KALSHI_PRIVATE_KEY_PATH = os.getenv("KALSHI_PRIVATE_KEY_PATH", "").strip()

TENNIS_MATCH_SERIES = ["KXATPMATCH", "KXWTAMATCH"]
# series ticker -> tour label used by the model
TENNIS_FUTURES_SERIES = {"KXATP": "ATP", "KXWTA": "WTA"}

# --- loop timing -------------------------------------------------------------
POLL_SECONDS = _int("POLL_SECONDS", 60)
FUTURES_REFRESH_SECONDS = _int("FUTURES_REFRESH_SECONDS", 1800)
SNAPSHOT_SECONDS = _int("SNAPSHOT_SECONDS", 120)

# --- betting rules (paper money) --------------------------------------------
MIN_EDGE = _float("MIN_EDGE", 0.05)          # net edge after fee
MIN_PRICE = _float("MIN_PRICE", 0.10)        # 10c
MAX_PRICE = _float("MAX_PRICE", 0.85)        # 85c
# Conviction filter: model probability 65% or more on the chosen side, and skip
# coin-flip prices from 40c to 55c.
MIN_MODEL_PROB = _float("MIN_MODEL_PROB", 0.65)
SKIP_PRICE_MIN = _float("SKIP_PRICE_MIN", 0.40)
SKIP_PRICE_MAX = _float("SKIP_PRICE_MAX", 0.55)
# High-conviction stake: half Kelly, capped at 8% of equity per bet.
KELLY_FRACTION = _float("KELLY_FRACTION", 0.50)
MAX_STAKE_FRACTION = _float("MAX_STAKE_FRACTION", 0.08)  # of equity, per bet
MIN_STAKE = _float("MIN_STAKE", 0.50)
MAX_OPEN_BETS = _int("MAX_OPEN_BETS", 25)
MIN_VOLUME_CONTRACTS = _float("MIN_VOLUME_CONTRACTS", 1.0)
# Live window for the dashboard status (same defaults as the site).
LIVE_WINDOW_MINUTES = _int("LIVE_WINDOW_MINUTES", 210)
LIVE_GRACE_MINUTES = _int("LIVE_GRACE_MINUTES", 30)
LIVE_MAX_MINUTES_AFTER = _int("LIVE_MAX_MINUTES_AFTER", 360)
BETA_DEFAULT = _float("BETA_DEFAULT", 1.0)
FEE_RATE = 0.07

# --- model -------------------------------------------------------------------
ELO_K = 24.0
ELO_START = 1500.0
ELO_MIN_MATCHES = 5
ELO_BLEND = 0.65  # weight of the Elo skill when both Elo and futures ratings exist
