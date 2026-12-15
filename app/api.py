"""FastAPI app: serves the dashboard and the paper-trading bot state."""
import csv
import io
import threading
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone

from fastapi import FastAPI
from fastapi.responses import FileResponse, PlainTextResponse

from . import config, db, discovery, engine as engine_mod, model, pricing, ratings
from .kalshi import KalshiClient, KalshiError, player_name

ROOT = config.ROOT

client = KalshiClient(config.KALSHI_BASE_URL, config.KALSHI_KEY_ID, config.KALSHI_PRIVATE_KEY_PATH)
engine = engine_mod.Engine(client)
runner = engine_mod.BotRunner(engine)

_account_cache: dict = {"ts": 0.0, "data": None}
_live_cache: dict = {"ts": 0.0, "data": None}


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _open_bets(con) -> list[dict]:
    rows = con.execute("SELECT * FROM bets WHERE status = 'open' ORDER BY created_at DESC").fetchall()
    marks = {
        row["market_ticker"]: row["market_price"]
        for row in con.execute("SELECT market_ticker, market_price FROM predictions")
    }
    out = []
    for bet in rows:
        price = marks.get(bet["market_ticker"])
        if price is None:
            price = bet["price"] * 100
        share = price / 100.0 if bet["side"] == "yes" else 1 - price / 100.0
        value = bet["contracts"] * share
        unrealized = round(value - bet["cost"] - bet["fee"], 4)
        out.append(
            {
                "id": bet["id"],
                "created_at": bet["created_at"],
                "event_ticker": bet["event_ticker"],
                "market_ticker": bet["market_ticker"],
                "tour": bet["tour"],
                "event_title": bet["event_title"],
                "player": bet["player"],
                "side": bet["side"],
                "price": bet["price"],
                "contracts": bet["contracts"],
                "cost": bet["cost"],
                "fee": bet["fee"],
                "model_prob": bet["model_prob"],
                "edge": bet["edge"],
                "mark": round(price, 1),
                "value": round(value, 4),
                "unrealized": unrealized,
                "return_pct": round(unrealized / (bet["cost"] + bet["fee"]), 4) if bet["cost"] else 0,
            }
        )
    return out


def _calibration(con) -> list[dict]:
    rows = con.execute(
        "SELECT model_prob, outcome FROM predictions WHERE outcome IS NOT NULL AND model_prob IS NOT NULL"
    ).fetchall()
    buckets = [{"label": f"{i * 10}-{i * 10 + 10}%", "lo": i / 10, "n": 0, "pred": 0.0, "wins": 0} for i in range(10)]
    for row in rows:
        index = min(int(float(row["model_prob"]) * 10), 9)
        bucket = buckets[max(index, 0)]
        bucket["n"] += 1
        bucket["pred"] += float(row["model_prob"])
        bucket["wins"] += int(row["outcome"])
    out = []
    for bucket in buckets:
        if not bucket["n"]:
            continue
        out.append(
            {
                "label": bucket["label"],
                "n": bucket["n"],
                "predicted": round(bucket["pred"] / bucket["n"], 4),
                "actual": round(bucket["wins"] / bucket["n"], 4),
            }
        )
    return out


def _brier(con) -> dict:
    row = con.execute(
        "SELECT AVG((model_prob - outcome) * (model_prob - outcome)) AS brier, COUNT(*) AS n "
        "FROM predictions WHERE outcome IS NOT NULL AND model_prob IS NOT NULL"
    ).fetchone()
    return {"brier": round(row["brier"], 4) if row["brier"] is not None else None, "samples": row["n"]}


def _real_account() -> dict | None:
    if not client.has_credentials():
        return None
    if time.time() - _account_cache["ts"] < 60 and _account_cache["data"] is not None:
        return _account_cache["data"]
    try:
        balance = client.balance()
        positions = client.positions()
        data = {
            "environment": config.KALSHI_ENV,
            "balance": round((balance.get("balance") or 0) / 100.0, 2),
            "portfolio_value": round((balance.get("portfolio_value") or 0) / 100.0, 2),
            "positions": len(positions),
            "updated_at": _iso_now(),
        }
    except (KalshiError, KeyError, TypeError) as exc:
        data = {"environment": config.KALSHI_ENV, "error": str(exc), "updated_at": _iso_now()}
    _account_cache.update(ts=time.time(), data=data)
    return data


def _live_feed() -> dict:
    """Read Kalshi tennis markets directly. Nothing here is stored or invented.

    Prices come from app.pricing, the same function the bet engine uses.
    """
    if _live_cache["data"] is not None and time.time() - _live_cache["ts"] < 5:
        return _live_cache["data"]

    data = {
        "fetched_at": _iso_now(),
        "source": "Kalshi Trade API v2",
        "endpoint": config.KALSHI_BASE_URL,
        "counts": {},
        "matches": [],
        "futures": [],
        "errors": [],
    }
    try:
        beta, _ = model.load_beta()
        book = ratings.SkillBook.load()

        feed = discovery.open_match_markets(client)
        events = discovery.group_events(feed["markets"])
        matches = []
        for event in events:
            for row in pricing.event_rows(event["markets"], event["tour"], event["title"], book, beta):
                row["series"] = event.get("series")
                matches.append(row)
        # Kalshi live data, book depth, price swing, player identity and trades.
        extras = discovery.market_extras(client, feed["markets"])
        for row in matches:
            extra = extras["by_ticker"].get(row["ticker"])
            if extra:
                row.update(extra)
        live_counts = discovery.annotate_live(matches, extras["by_event"])
        matches.sort(key=lambda r: (r.get("close_time") or "", r.get("event_title") or ""))
        data["matches"] = matches
        data["errors"].extend(feed["errors"])
        data["errors"].extend(extras.get("errors") or [])
        filters = discovery.tennis_filters(client)
        data["counts"].update(
            match_markets=len(feed["markets"]),
            match_events=len(events),
            series_checked=feed["checked"],
            match_series=len(discovery.match_series(client)),
            live_markets=live_counts["live_markets"],
            live_events=live_counts["live_events"],
            live_score_events=live_counts["score_events"],
            live_feed="kalshi" if extras["by_event"] else "off",
            book_markets=sum(1 for r in matches if r.get("ask_depth") is not None),
            swing_markets=sum(1 for r in matches if r.get("swing_5m") is not None),
            milestone_events=sum(1 for r in matches if r.get("milestone_id")),
            tennis_competitions=len(filters.get("competitions") or []),
        )

        futures = []
        for series, tour in (("KXATP", "ATP"), ("KXWTA", "WTA")):
            events = client.events(series_ticker=series, status="open")
            titles = {e["event_ticker"]: e.get("title") or e["event_ticker"] for e in events}
            markets = client.markets(series_ticker=series, status="open")
            data["counts"][series] = len(markets)
            by_event: dict[str, list[dict]] = {}
            for market in markets:
                by_event.setdefault(market.get("event_ticker") or "", []).append(market)
            for event_ticker, group in by_event.items():
                rows = [{**pricing.quote(m), "ticker": m.get("ticker"), "player": player_name(m)} for m in group]
                rows.sort(key=lambda r: (-(r["mid"] or 0), -r["volume"]))
                for row in rows:
                    row.update(
                        tour=tour,
                        event_title=titles.get(event_ticker, event_ticker),
                        event_total=len(rows),
                    )
                    futures.append(row)
        data["futures"] = futures
        data["counts"]["futures_markets"] = len(futures)
    except KalshiError as exc:
        data["errors"].append(str(exc))
    except Exception as exc:  # never let the dashboard break on a parse problem
        data["errors"].append(f"{type(exc).__name__}: {exc}")

    _live_cache.update(ts=time.time(), data=data)
    return data


def build_state() -> dict:
    with db.db() as con:
        open_bets = _open_bets(con)
        closed = [dict(row) for row in con.execute(
            "SELECT * FROM bets WHERE status = 'settled' ORDER BY settled_at DESC LIMIT 200"
        )]
        total_bets = con.execute("SELECT COUNT(*) AS n FROM bets").fetchone()["n"]
        settled_bets = con.execute("SELECT COUNT(*) AS n FROM bets WHERE status = 'settled'").fetchone()["n"]
        wins = con.execute(
            "SELECT COUNT(*) AS n FROM bets WHERE status = 'settled' AND payout > cost + fee"
        ).fetchone()["n"]
        snapshots = [
            dict(row)
            for row in con.execute("SELECT ts, equity FROM snapshots ORDER BY id ASC LIMIT 5000")
        ]
        calibration = _calibration(con)
        brier = _brier(con)
        watchlist = [
            dict(row)
            for row in con.execute(
                """SELECT market_ticker, event_title, tour, player, model_prob, market_price, close_time, updated_at
                   FROM predictions
                   WHERE outcome IS NULL AND model_prob IS NOT NULL AND market_price IS NOT NULL
                   ORDER BY (model_prob - market_price / 100.0) DESC LIMIT 40"""
            )
        ]
        tracked = con.execute("SELECT COUNT(*) AS n FROM predictions").fetchone()["n"]
        logs = [dict(row) for row in con.execute("SELECT ts, level, message FROM log ORDER BY id DESC LIMIT 80")]
        beta_row = con.execute("SELECT value FROM settings WHERE key = 'beta'").fetchone()

    cash = db.cash_balance()
    exposure = round(sum(b["cost"] + b["fee"] for b in open_bets), 4)
    open_value = round(sum(b["value"] for b in open_bets), 4)
    equity = round(cash + open_value, 4)
    realized = round(db.realized_pnl(), 4)
    win_rate = round(wins / settled_bets, 4) if settled_bets else None
    if not snapshots:
        snapshots = [{"ts": _iso_now(), "equity": config.STARTING_BANKROLL}]

    for item in watchlist:
        item["edge"] = round(float(item["model_prob"]) - float(item["market_price"]) / 100.0, 4)

    return {
        "now": _iso_now(),
        "paper": True,
        "paused": db.get_setting("paused", "0") == "1",
        "bot": {
            **engine_mod.STATUS,
            "poll_seconds": config.POLL_SECONDS,
            "beta": float(beta_row["value"]) if beta_row else config.BETA_DEFAULT,
        },
        "bankroll": {
            "starting": config.STARTING_BANKROLL,
            "cash": round(cash, 4),
            "equity": equity,
            "realized": realized,
            "unrealized": round(open_value - exposure, 4),
            "exposure": exposure,
            "open_bets": len(open_bets),
            "total_bets": total_bets,
            "settled_bets": settled_bets,
            "wins": wins,
            "win_rate": win_rate,
            "roi": round((equity - config.STARTING_BANKROLL) / config.STARTING_BANKROLL, 4),
        },
        "open_bets": open_bets,
        "history": [
            {
                "id": b["id"],
                "settled_at": b["settled_at"],
                "event_title": b["event_title"],
                "tour": b["tour"],
                "player": b["player"],
                "side": b["side"],
                "price": b["price"],
                "contracts": b["contracts"],
                "model_prob": b["model_prob"],
                "edge": b["edge"],
                "payout": b["payout"],
                "pnl": b["pnl"],
            }
            for b in closed
        ],
        "watchlist": watchlist,
        "calibration": calibration,
        "learning": {
            **brier,
            "tracked_markets": tracked,
            "rated_players": engine_mod.STATUS.get("rated_players", 0),
            "beta": float(beta_row["value"]) if beta_row else config.BETA_DEFAULT,
        },
        "equity_curve": snapshots,
        "log": logs,
        "params": {
            "min_edge": config.MIN_EDGE,
            "min_price": config.MIN_PRICE,
            "max_price": config.MAX_PRICE,
            "kelly_fraction": config.KELLY_FRACTION,
            "max_stake_fraction": config.MAX_STAKE_FRACTION,
            "max_open_bets": config.MAX_OPEN_BETS,
        },
        "account": _real_account(),
        "kalshi_env": config.KALSHI_ENV,
    }


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init()
    db.log("info", f"Bot starting. Kalshi env={config.KALSHI_ENV}, start bankroll=${config.STARTING_BANKROLL:.2f}", _iso_now())
    runner.start()
    yield
    runner.stop()


app = FastAPI(title="Tennis Paper Bot", lifespan=lifespan)


@app.get("/")
def index():
    return FileResponse(ROOT / "web" / "index.html")


@app.get("/app.js")
def app_js():
    return FileResponse(ROOT / "web" / "app.js", media_type="application/javascript")


@app.get("/style.css")
def style_css():
    return FileResponse(ROOT / "web" / "style.css", media_type="text/css")


@app.get("/api/state")
def state():
    return build_state()


@app.get("/api/live")
def live():
    return _live_feed()


@app.get("/api/health")
def health():
    status = engine_mod.STATUS
    fresh = status.get("last_cycle") is not None
    return {"ok": fresh, "last_cycle": status.get("last_cycle"), "cycles": status.get("cycles"),
            "last_error": status.get("last_error"), "paused": db.get_setting("paused", "0") == "1"}


@app.post("/api/pause")
def pause(paused: int = 1):
    db.set_setting("paused", "1" if paused else "0")
    db.log("info", "Bot paused by user" if paused else "Bot resumed by user", _iso_now())
    return {"paused": bool(paused)}


@app.get("/api/export/bets.csv")
def export_bets():
    buffer = io.StringIO()
    with db.db() as con:
        rows = [dict(r) for r in con.execute("SELECT * FROM bets ORDER BY id")]
    writer = csv.DictWriter(buffer, fieldnames=list(rows[0].keys()) if rows else ["id"])
    writer.writeheader()
    writer.writerows(rows)
    return PlainTextResponse(buffer.getvalue(), media_type="text/csv",
                             headers={"Content-Disposition": "attachment; filename=bets.csv"})


@app.get("/api/export/predictions.csv")
def export_predictions():
    buffer = io.StringIO()
    with db.db() as con:
        rows = [dict(r) for r in con.execute("SELECT * FROM predictions ORDER BY updated_at DESC LIMIT 20000")]
    writer = csv.DictWriter(buffer, fieldnames=list(rows[0].keys()) if rows else ["market_ticker"])
    writer.writeheader()
    writer.writerows(rows)
    return PlainTextResponse(buffer.getvalue(), media_type="text/csv",
                             headers={"Content-Disposition": "attachment; filename=predictions.csv"})
