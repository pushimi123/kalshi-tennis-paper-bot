"""Find every open tennis match market on Kalshi.

Kalshi lists tennis matches under many series (ATP, WTA, Challenger, ITF,
Laver Cup, United Cup, Six Kings, exhibitions, doubles). The bot reads the
series list from the API and keeps the ones that are head-to-head match
markets, instead of hard-coding two tickers.
"""
import threading
import time

from .kalshi import KalshiError, player_name

CORE_SERIES = ("KXATPMATCH", "KXWTAMATCH")
TENNIS_WORDS = ("tennis", "atp", "wta", "itf", "challenger", "davis cup", "united cup", "laver cup", "six kings")
PROP_WORDS = (
    "set winner", "game winner", "total", "spread", "aces", "exact", "tiebreak", "retirement",
    "rank", "#1", "advance", "compete", "qualify", "nationality", "matchup", "tournament winner",
    "grand slam", "round of elimination", "to return", "return by", "win tournament", "winner without",
    "any set", "stage",
)

_SERIES_CACHE: dict = {"ts": 0.0, "items": [], "error": None}
_MARKET_CACHE: dict = {"ts": 0.0, "markets": [], "checked": 0, "errors": []}
_LOCK = threading.Lock()

SERIES_TTL = 6 * 3600
MARKET_TTL = 60


def _is_match_series(series: dict) -> bool:
    ticker = (series.get("ticker") or "").lower()
    title = (series.get("title") or "").lower()
    text = f"{ticker} {title}"
    if "table tennis" in text or "matchup" in title:
        return False
    if "match" not in title:
        return False
    if not any(word in text for word in TENNIS_WORDS):
        return False
    return not any(word in title for word in PROP_WORDS)


def tour_for(series: dict) -> str:
    text = f"{series.get('ticker') or ''} {series.get('title') or ''}".lower()
    if "women" in text or "wta" in text:
        return "WTA"
    return "ATP"


def match_series(client) -> list[dict]:
    """Tennis head-to-head series, from the live Kalshi series list (cached 6h)."""
    with _LOCK:
        if _SERIES_CACHE["items"] and time.time() - _SERIES_CACHE["ts"] < SERIES_TTL:
            return _SERIES_CACHE["items"]
    try:
        series = client.request("GET", "/series", {"category": "Sports", "limit": 1000}).get("series", [])
    except KalshiError as exc:
        with _LOCK:
            _SERIES_CACHE["error"] = str(exc)
            if _SERIES_CACHE["items"]:
                return _SERIES_CACHE["items"]
        return [{"ticker": ticker, "title": ticker} for ticker in CORE_SERIES]
    found = {}
    for item in series:
        if item.get("ticker") and _is_match_series(item):
            found[item["ticker"]] = item
    for ticker in CORE_SERIES:
        found.setdefault(ticker, {"ticker": ticker, "title": ticker})
    items = sorted(found.values(), key=lambda s: s["ticker"])
    with _LOCK:
        _SERIES_CACHE.update(ts=time.time(), items=items, error=None)
    return items


def open_match_markets(client, ttl: int = MARKET_TTL) -> dict:
    """Every active tennis match market, with tour and series labels attached."""
    with _LOCK:
        if time.time() - _MARKET_CACHE["ts"] < ttl:
            return _MARKET_CACHE

    markets: list[dict] = []
    errors: list[str] = []
    checked = 0
    for series in match_series(client):
        ticker = series["ticker"]
        try:
            found = client.markets(series_ticker=ticker, status="open")
        except KalshiError as exc:
            errors.append(f"{ticker}: {exc}")
            continue
        checked += 1
        tour = tour_for(series)
        for market in found:
            if market.get("status") != "active":
                continue
            market = dict(market)
            market["_tour"] = tour
            market["_series"] = ticker
            market["_series_title"] = series.get("title") or ticker
            markets.append(market)

    result = {"ts": time.time(), "markets": markets, "checked": checked, "errors": errors}
    with _LOCK:
        _MARKET_CACHE.update(result)
    return _MARKET_CACHE


def group_events(markets: list[dict]) -> list[dict]:
    """Group markets into events and drop the same event listed twice under two series."""
    grouped: dict[str, dict] = {}
    for market in markets:
        event_ticker = market.get("event_ticker") or market["ticker"]
        group = grouped.setdefault(
            event_ticker,
            {
                "event_ticker": event_ticker,
                "tour": market.get("_tour") or "ATP",
                "series": market.get("_series"),
                "markets": [],
            },
        )
        group["markets"].append(market)

    events = []
    seen: dict[tuple, dict] = {}
    for group in grouped.values():
        names = sorted({player_name(m) for m in group["markets"] if player_name(m)})
        if len(names) < 2:
            continue
        titles = [m.get("_series_title") or "" for m in group["markets"]]
        name_key = tuple(names)
        first_market = group["markets"][0]
        close = first_market.get("expected_expiration_time") or first_market.get("close_time")
        duplicate_key = (name_key, close)
        if duplicate_key in seen:
            kept = seen[duplicate_key]
            volume = sum(float(m.get("volume_fp") or 0) for m in group["markets"])
            if volume > kept["_volume"]:
                events.remove(kept)
                seen[duplicate_key] = {**group, "title": " vs ".join(names[:2]), "_volume": volume}
                events.append(seen[duplicate_key])
            continue
        entry = {**group, "title": " vs ".join(names[:2]), "_volume": sum(
            float(m.get("volume_fp") or 0) for m in group["markets"]
        ), "_series_title": titles[0] if titles else ""}
        seen[duplicate_key] = entry
        events.append(entry)
    events.sort(
        key=lambda e: e["markets"][0].get("expected_expiration_time") or e["markets"][0].get("close_time") or ""
    )
    return events
