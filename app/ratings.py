"""Player strength: Kalshi tournament-winner prices, plus Elo from resolved matches.

Both produce a "skill" number in logit units, so the probability that A beats B
is sigmoid(skill_A - skill_B).
"""
import math
import time as clock
from datetime import datetime, timezone

from . import config, db
from .kalshi import KalshiError, mid_cents, player_name


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def key(name: str) -> str:
    return " ".join((name or "").casefold().replace(".", "").split())


def refresh_futures(client) -> int:
    """Turn open tournament-winner markets into centered player strength values."""
    rows = []
    tournaments = 0
    for series, tour in config.TENNIS_FUTURES_SERIES.items():
        try:
            markets = client.markets(series_ticker=series, status="open")
        except Exception:
            continue
        by_event: dict[str, list[dict]] = {}
        for market in markets:
            by_event.setdefault(market.get("event_ticker") or "", []).append(market)
        for markets_in_event in by_event.values():
            prices = {}
            for market in markets_in_event:
                name = player_name(market)
                price = mid_cents(market)
                if not name or not price or price <= 0 or price >= 100:
                    continue
                prices[key(name)] = (name, price / 100.0)
            total = sum(p for _, p in prices.values())
            if len(prices) < 3 or total <= 0:
                continue
            logits = {}
            for player_key, (name, prob) in prices.items():
                q = min(max(prob / total, 0.002), 0.995)
                logits[player_key] = (name, math.log(q / (1 - q)))
            mean = sum(value for _, value in logits.values()) / len(logits)
            for player_key, (name, value) in logits.items():
                rows.append((player_key, name, tour, value - mean))
            tournaments += 1

    if not rows:
        return 0
    totals: dict[tuple[str, str], list] = {}
    for player_key, name, tour, strength in rows:
        entry = totals.setdefault((player_key, tour), [name, []])
        entry[1].append(strength)
    stamp = now_iso()
    rows_to_write = [
        (player_key, name, tour, sum(values) / len(values), stamp)
        for (player_key, tour), (name, values) in totals.items()
    ]
    tours_with_data = {row[2] for row in rows_to_write}
    with db.db() as con:
        # Replace only tours that returned data, so a failed fetch keeps old ratings.
        for tour in tours_with_data:
            con.execute("DELETE FROM ratings WHERE tour = ?", (tour,))
        con.executemany(
            "INSERT INTO ratings(player_key, player, tour, strength, updated_at) VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(player_key, tour) DO UPDATE SET player = excluded.player, "
            "strength = excluded.strength, updated_at = excluded.updated_at",
            rows_to_write,
        )
    db.log(
        "info",
        f"Ratings from {tournaments} tournament markets: {len(totals)} players",
        stamp,
    )
    return len(totals)


def update_elo(winner: str, loser: str, tour: str) -> tuple[float, float]:
    """Standard Elo update. Returns the new ratings."""
    stamp = now_iso()
    with db.db() as con:
        rows = {
            row["player_key"]: row
            for row in con.execute(
                "SELECT * FROM elo WHERE player_key IN (?, ?) AND tour = ?",
                (key(winner), key(loser), tour),
            )
        }
        winner_row = rows.get(key(winner))
        loser_row = rows.get(key(loser))
        winner_rating = float(winner_row["rating"]) if winner_row else config.ELO_START
        loser_rating = float(loser_row["rating"]) if loser_row else config.ELO_START
        winner_matches = int(winner_row["matches"]) if winner_row else 0
        loser_matches = int(loser_row["matches"]) if loser_row else 0
        expected = 1.0 / (1.0 + 10 ** ((loser_rating - winner_rating) / 400.0))
        new_winner = winner_rating + config.ELO_K * (1 - expected)
        new_loser = loser_rating - config.ELO_K * (1 - expected)
        con.execute(
            "INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(player_key, tour) DO UPDATE SET player = excluded.player, rating = excluded.rating, "
            "matches = excluded.matches, updated_at = excluded.updated_at",
            (key(winner), winner, tour, new_winner, winner_matches + 1, stamp),
        )
        con.execute(
            "INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(player_key, tour) DO UPDATE SET player = excluded.player, rating = excluded.rating, "
            "matches = excluded.matches, updated_at = excluded.updated_at",
            (key(loser), loser, tour, new_loser, loser_matches + 1, stamp),
        )
    return new_winner, new_loser


def count_rated() -> int:
    """Players with a usable skill number: a futures rating or 5+ Elo matches."""
    with db.db() as con:
        row = con.execute(
            "SELECT COUNT(*) AS n FROM ("
            "  SELECT player_key, tour FROM ratings"
            "  UNION SELECT player_key, tour FROM elo WHERE matches >= ?"
            ")",
            (config.ELO_MIN_MATCHES,),
        ).fetchone()
    return row["n"] if row else 0


def seed_elo_from_history(client, series: list[dict], stale_seconds: int = 24 * 3600) -> int:
    """Build Elo from every tennis match Kalshi has already settled.

    Real results only. This lets the model price Challenger and ITF players that
    never appear in the tournament-winner markets.
    """
    last = float(db.get_setting("elo_seed_ts", "0") or 0)
    if clock.time() - last < stale_seconds:
        return 0

    events: dict[str, dict] = {}
    for item in series:
        ticker = item["ticker"]
        if "doubles" in (item.get("title") or "").lower():
            continue  # player pairs are not single players; keep the ratings clean
        try:
            markets = client.markets(series_ticker=ticker, limit=1000, max_pages=10)
        except KalshiError:
            continue
        try:
            # Continue into the archived history before the historical cutoff.
            seen = {m.get("ticker") for m in markets}
            for market in client.historical_markets(series_ticker=ticker, limit=1000, max_pages=3):
                if market.get("ticker") not in seen:
                    markets.append(market)
                    seen.add(market.get("ticker"))
        except KalshiError:
            pass
        tour = item.get("tour") or ("WTA" if "wta" in ticker.lower() else "ATP")
        for market in markets:
            result = (market.get("result") or "").lower()
            if result not in ("yes", "no"):
                continue
            name = player_name(market)
            if not name:
                continue
            event = events.setdefault(
                market.get("event_ticker") or market["ticker"],
                {"close_time": market.get("close_time") or "", "tour": tour, "rows": []},
            )
            event["rows"].append((name, result))

    ratings: dict[tuple[str, str], list] = {}
    played = 0
    for _, event in sorted(events.items(), key=lambda item: item[1]["close_time"]):
        rows = event["rows"]
        if len(rows) != 2 or rows[0][1] == rows[1][1]:
            continue
        (name_a, result_a), (name_b, result_b) = rows
        winner, loser = (name_a, name_b) if result_a == "yes" else (name_b, name_a)
        for name in (winner, loser):
            ratings.setdefault((key(name), event["tour"]), [name, config.ELO_START, 0])
        winner_row = ratings[(key(winner), event["tour"])]
        loser_row = ratings[(key(loser), event["tour"])]
        expected = 1.0 / (1.0 + 10 ** ((loser_row[1] - winner_row[1]) / 400.0))
        winner_row[1] += config.ELO_K * (1 - expected)
        loser_row[1] -= config.ELO_K * (1 - expected)
        winner_row[2] += 1
        loser_row[2] += 1
        played += 1

    if not ratings:
        db.set_setting("elo_seed_ts", str(int(clock.time())))
        return 0

    stamp = now_iso()
    with db.db() as con:
        con.execute("DELETE FROM elo")
        con.executemany(
            "INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?) "
            "ON CONFLICT(player_key, tour) DO UPDATE SET player = excluded.player, rating = excluded.rating, "
            "matches = excluded.matches, updated_at = excluded.updated_at",
            [(player_key, row[0], tour, row[1], row[2], stamp) for (player_key, tour), row in ratings.items()],
        )
    db.set_setting("elo_seed_ts", str(int(clock.time())))
    db.log("info", f"Elo seeded from {played} settled Kalshi matches: {len(ratings)} players", stamp)
    return len(ratings)


class SkillBook:
    """Loads both strength sources once per cycle."""

    def __init__(self):
        self.futures: dict[tuple[str, str], float] = {}
        self.elo: dict[tuple[str, str], tuple[float, int]] = {}

    @classmethod
    def load(cls) -> "SkillBook":
        book = cls()
        with db.db() as con:
            for row in con.execute("SELECT player_key, tour, strength FROM ratings"):
                book.futures[(row["player_key"], row["tour"])] = float(row["strength"])
            for row in con.execute("SELECT player_key, tour, rating, matches FROM elo"):
                book.elo[(row["player_key"], row["tour"])] = (float(row["rating"]), int(row["matches"]))
        return book

    def skill(self, name: str, tour: str) -> float | None:
        player_key = key(name)
        elo = self.elo.get((player_key, tour))
        futures = self.futures.get((player_key, tour))
        elo_skill = None
        if elo and elo[1] >= config.ELO_MIN_MATCHES:
            elo_skill = (elo[0] - config.ELO_START) * math.log(10) / 400.0
        if elo_skill is not None and futures is not None:
            return config.ELO_BLEND * elo_skill + (1 - config.ELO_BLEND) * futures
        if elo_skill is not None:
            return elo_skill
        return futures

    def source(self, name: str, tour: str) -> str:
        player_key = key(name)
        elo = self.elo.get((player_key, tour))
        has_elo = bool(elo and elo[1] >= config.ELO_MIN_MATCHES)
        has_futures = (player_key, tour) in self.futures
        if has_elo and has_futures:
            return "elo+futures"
        if has_elo:
            return "elo"
        if has_futures:
            return "futures"
        return "none"
