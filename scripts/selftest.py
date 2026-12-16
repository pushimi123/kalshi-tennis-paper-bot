"""End-to-end check of the pipeline with a fake Kalshi client and a throwaway database.

Run: .venv/bin/python scripts/selftest.py
It seeds ratings, places a paper bet, settles it, and checks the ledger and Elo.
"""
import os
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

os.environ["DATA_DIR"] = tempfile.mkdtemp(prefix="tennis-selftest-")
# The self-test always uses its own SQLite file, never the shared Postgres.
os.environ["DATABASE_URL"] = ""
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app import db, engine, ratings  # noqa: E402
from app.kalshi import KalshiClient  # noqa: E402


def iso(offset_hours: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(hours=offset_hours)).strftime("%Y-%m-%dT%H:%M:%SZ")


def future_market(player: str, price: float) -> dict:
    return {
        "ticker": f"KXATP-27TEST-{player[:3].upper()}",
        "event_ticker": "KXATP-27TEST",
        "status": "active",
        "yes_sub_title": player,
        "yes_bid_dollars": f"{max(price - 0.01, 0):.4f}",
        "yes_ask_dollars": f"{price:.4f}",
        "volume_fp": "1000",
        "close_time": iso(200 * 24),
    }


def match_market(player: str, opponent: str, price: float, settled: bool) -> dict:
    ticker = f"KXATPMATCH-26DEC13TEST-{player[:3].upper()}"
    market = {
        "ticker": ticker,
        "event_ticker": "KXATPMATCH-26DEC13TEST",
        "status": "finalized" if settled else "active",
        "yes_sub_title": player,
        "no_sub_title": player,
        "title": f"{player} wins",
        "yes_bid_dollars": f"{max(price - 0.02, 0):.4f}",
        "yes_ask_dollars": f"{price:.4f}",
        "no_bid_dollars": f"{max(0.98 - price, 0):.4f}",
        "no_ask_dollars": f"{min(0.98 - price, 1):.4f}",
        "last_price_dollars": f"{price:.4f}",
        "volume_fp": "250",
        "open_interest_fp": "500",
        "close_time": iso(-1) if settled else iso(6),
        "result": "",
    }
    if settled:
        market["result"] = "yes" if player == WINNER else "no"
    return market


WINNER = "Carlos Alcaraz"


class FakeClient(KalshiClient):
    def __init__(self):
        super().__init__("https://example.invalid")
        self.state = "open"

    def markets(self, series_ticker=None, event_ticker=None, status=None, limit=200, max_pages=10):
        if series_ticker == "KXATP":
            return [future_market(name, price) for name, price in
                    (("Carlos Alcaraz", 0.30), ("Ben Shelton", 0.12), ("Novak Djokovic", 0.08))]
        if series_ticker == "KXWTA":
            return [future_market(name, price) for name, price in
                    (("Aryna Sabalenka", 0.25), ("Iga Swiatek", 0.18), ("Coco Gauff", 0.10))]
        if event_ticker == "KXATPMATCH-26DEC13TEST":
            return [
                match_market("Carlos Alcaraz", "Ben Shelton", 0.65, self.state == "settled"),
                match_market("Ben Shelton", "Carlos Alcaraz", 0.35, self.state == "settled"),
            ]
        if status == "open" and self.state == "open":
            return [
                match_market("Carlos Alcaraz", "Ben Shelton", 0.65, False),
                match_market("Ben Shelton", "Carlos Alcaraz", 0.35, False),
            ]
        return []

    def event(self, event_ticker):
        return {"event_ticker": event_ticker, "title": "Carlos Alcaraz vs Ben Shelton"}

    def balance(self):
        raise NotImplementedError

    def positions(self):
        raise NotImplementedError


def check(condition: bool, message: str):
    print(("PASS " if condition else "FAIL ") + message)
    if not condition:
        raise SystemExit(1)


def main():
    db.init()
    client = FakeClient()
    bot = engine.Engine(client)
    bot._last_futures_refresh = 0

    bot.cycle()
    with db.db() as con:
        bets = [dict(r) for r in con.execute("SELECT * FROM bets")]
        preds = con.execute("SELECT COUNT(*) AS n FROM predictions").fetchone()["n"]
        rated = con.execute("SELECT COUNT(*) AS n FROM ratings").fetchone()["n"]
    check(rated >= 5, f"ratings seeded ({rated} players)")
    check(preds == 2, f"both sides of the match priced ({preds} predictions)")
    check(len(bets) == 1, f"exactly one bet placed (got {len(bets)})")
    bet = bets[0]
    check(bet["market_ticker"] in ("KXATPMATCH-26DEC13TEST-CAR", "KXATPMATCH-26DEC13TEST-BEN"),
          f"bet is on the match market: {bet['market_ticker']}")
    check(bet["model_prob"] >= 0.65 - 1e-9, f"bet is high conviction ({bet['model_prob']:.2f})")
    check(bet["edge"] >= 0.05 - 1e-9, f"bet edge clears the threshold ({bet['edge']:.2f})")
    check(bet["contracts"] >= 1, f"stake is at least one contract ({bet['contracts']})")
    check(abs(db.cash_balance() - (20 - bet["cost"] - bet["fee"])) < 1e-6, f"cash debited correctly (${db.cash_balance():.2f})")

    client.state = "settled"
    bot.settle(engine.now_iso())
    with db.db() as con:
        settled = dict(con.execute("SELECT * FROM bets WHERE id = ?", (bet["id"],)).fetchone())
        elo = con.execute("SELECT COUNT(*) AS n FROM elo").fetchone()["n"]
        resolved = con.execute("SELECT COUNT(*) AS n FROM predictions WHERE outcome IS NOT NULL").fetchone()["n"]
    check(settled["status"] == "settled", "bet settled")
    check(settled["pnl"] > 0, f"winning bet has positive P&L (${settled['pnl']:.2f})")
    check(settled["payout"] > 0, "payout booked for the winning side")
    check(abs(db.cash_balance() - (20 - bet["cost"] - bet["fee"] + settled["payout"])) < 1e-6,
          f"payout credited (${db.cash_balance():.2f})")
    check(elo == 2, f"Elo updated for both players ({elo} rows)")
    check(resolved == 2, f"predictions resolved for calibration ({resolved})")

    # A second cycle must not place a duplicate bet on the same match.
    bot.cycle()
    with db.db() as con:
        total = con.execute("SELECT COUNT(*) AS n FROM bets").fetchone()["n"]
    check(total == 1, "no duplicate bet on the same match")

    print(f"\nAll checks passed. Log:")
    with db.db() as con:
        for row in con.execute("SELECT ts, level, message FROM log ORDER BY id"):
            print(f"  [{row['level']}] {row['message']}")


if __name__ == "__main__":
    main()
