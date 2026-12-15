"""Find every open tennis match market on Kalshi and read the Kalshi tennis data.

Kalshi lists tennis matches under many series (ATP, WTA, Challenger, ITF,
Laver Cup, United Cup, Six Kings, exhibitions, doubles). The bot reads the
tennis tag from the Kalshi sport filter endpoint and keeps the series that are
head-to-head match markets, instead of hard-coding two tickers.

It also reads the Kalshi tennis extras:
- milestones from GET /events?with_milestones=true (start time, round, status),
- live scores from GET /live_data/batch (status, sets, games, serve, advantage),
- order books from GET /markets/orderbooks (visible depth),
- candles from GET /markets/candlesticks (5-minute price swing),
- player identity from GET /structured_targets,
- recent trades from GET /markets/trades.
"""
import threading
import time
from datetime import datetime, timezone

from . import config
from .kalshi import KalshiError, player_name

CORE_SERIES = ("KXATPMATCH", "KXWTAMATCH")
TENNIS_WORDS = ("tennis", "atp", "wta", "itf", "challenger", "davis cup", "united cup", "laver cup", "six kings")
PROP_WORDS = (
    "set winner", "game winner", "total", "spread", "aces", "exact", "tiebreak", "retirement",
    "rank", "#1", "advance", "compete", "qualify", "nationality", "matchup", "tournament winner",
    "grand slam", "round of elimination", "to return", "return by", "win tournament", "winner without",
    "any set", "stage",
)
LIVE_STATUSES = {"live", "in_progress", "inprogress"}
DONE_STATUSES = {"finished", "closed", "ended", "completed", "final", "cancelled", "canceled"}
SERIES_TAG = "Tennis"

_SERIES_CACHE: dict = {"ts": 0.0, "items": [], "error": None}
_MARKET_CACHE: dict = {"ts": 0.0, "markets": [], "checked": 0, "errors": []}
_FILTER_CACHE: dict = {"ts": 0.0, "value": None, "error": None}
_EXTRAS_CACHE: dict = {"ts": 0.0, "value": {"by_event": {}, "by_ticker": {}}}
_LOCK = threading.Lock()

SERIES_TTL = 6 * 3600
FILTER_TTL = 6 * 3600
MARKET_TTL = 60
EXTRAS_TTL = 45


def _parse_ts(value) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def tennis_filters(client) -> dict:
    """Tennis competitions and scopes from GET /search/filters_by_sport (cached 6h)."""
    with _LOCK:
        if _FILTER_CACHE["value"] is not None and time.time() - _FILTER_CACHE["ts"] < FILTER_TTL:
            return _FILTER_CACHE["value"]
    try:
        page = client.sport_filters()
    except KalshiError as exc:
        with _LOCK:
            _FILTER_CACHE["error"] = str(exc)
            if _FILTER_CACHE["value"] is not None:
                return _FILTER_CACHE["value"]
        return {"competitions": [], "scopes": []}
    tennis = ((page.get("filters_by_sports") or {}).get("Tennis")) or {}
    value = {
        "competitions": sorted((tennis.get("competitions") or {}).keys()),
        "scopes": list(tennis.get("scopes") or []),
    }
    with _LOCK:
        _FILTER_CACHE.update(ts=time.time(), value=value, error=None)
    return value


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
    """Tennis head-to-head series, from the Tennis tag and sport filter (cached 6h)."""
    with _LOCK:
        if _SERIES_CACHE["items"] and time.time() - _SERIES_CACHE["ts"] < SERIES_TTL:
            return _SERIES_CACHE["items"]
    tennis_filters(client)
    try:
        series = client.series_list(category="Sports", tags=SERIES_TAG, limit=1000)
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


def _milestone_map(milestones: list[dict], events: list[dict]) -> dict:
    """Link each event to its milestone (primary events and the main game event)."""
    mapping: dict[str, dict] = {}
    for milestone in milestones or []:
        details = milestone.get("details") or {}
        main = details.get("main_game_event_ticker")
        if main:
            mapping[main] = milestone
        for ticker in milestone.get("primary_event_tickers") or []:
            mapping.setdefault(ticker, milestone)
        for ticker in milestone.get("related_event_tickers") or []:
            mapping.setdefault(ticker, milestone)
    for index, event in enumerate(events or []):
        if index < len(milestones or []) and event.get("event_ticker"):
            mapping.setdefault(event["event_ticker"], milestones[index])
    return mapping


def _event_markets(page: dict) -> list[dict]:
    events = page.get("events") or []
    milestones = page.get("milestones") or []
    by_event = _milestone_map(milestones, events)
    markets: list[dict] = []
    for event in events:
        milestone = by_event.get(event.get("event_ticker")) or {}
        details = milestone.get("details") or {}
        competition = (event.get("product_metadata") or {}).get("competition")
        for market in event.get("markets") or []:
            if market.get("status") != "active":
                continue
            item = dict(market)
            item["_competition"] = competition
            item["_milestone_id"] = milestone.get("id")
            item["_milestone_title"] = milestone.get("title") or ""
            item["_start_time"] = milestone.get("start_date")
            item["_milestone_status"] = details.get("status")
            item["_round"] = details.get("round")
            item["_tournament"] = details.get("tournament_name")
            item["_best_of"] = details.get("best_of")
            item["_competitor_id"] = (market.get("custom_strike") or {}).get("tennis_competitor")
            markets.append(item)
    return markets


def open_match_markets(client, ttl: int = MARKET_TTL) -> dict:
    """Every active tennis match market, with tour, series and milestone labels."""
    with _LOCK:
        if time.time() - _MARKET_CACHE["ts"] < ttl:
            return _MARKET_CACHE

    markets: list[dict] = []
    errors: list[str] = []
    checked = 0
    for series in match_series(client):
        ticker = series["ticker"]
        try:
            page = client.events_page(
                series_ticker=ticker,
                status="open",
                with_nested_markets=True,
                with_milestones=True,
            )
            found = _event_markets(page)
        except KalshiError as nested_exc:
            try:
                found = client.markets(series_ticker=ticker, status="open")
            except KalshiError as exc:
                errors.append(f"{ticker}: {nested_exc} / {exc}")
                continue
            found = [
                {**market, "_competitor_id": (market.get("custom_strike") or {}).get("tennis_competitor")}
                for market in found
            ]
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


def _name_sig(name: str) -> str:
    tokens = "".join(ch if ch.isalnum() or ch.isspace() else " " for ch in (name or "").casefold().replace(".", "")).split()
    if not tokens:
        return ""
    return f"{tokens[-1]}|{tokens[0][0] if tokens[0] else ''}"


def score_text(row: dict, player: str) -> str:
    """Score line from one player's side: sets, games, tiebreak, serve, advantage."""
    if not row:
        return ""
    score = row.get("score") or {}
    p1_is_me = _name_sig(row.get("p1") or "") == _name_sig(player or "")
    games = score.get("games")
    line = ""
    if isinstance(games, list) and len(games) >= 2 and isinstance(games[0], list) and isinstance(games[1], list):
        own, other = (games[0], games[1]) if p1_is_me else (games[1], games[0])
        length = max(len(own), len(other))
        line = " ".join(
            f"{(own[i] if i < len(own) else 0)}-{(other[i] if i < len(other) else 0)}" for i in range(length)
        )
    tiebreak = score.get("tiebreak")
    if isinstance(tiebreak, list) and len(tiebreak) >= 2:
        own, other = (tiebreak[0], tiebreak[1]) if p1_is_me else (tiebreak[1], tiebreak[0])
        line += f" (tb {own}-{other})"
    server = score.get("server")
    if server in (1, 2) and ((p1_is_me and server == 1) or (not p1_is_me and server == 2)):
        line += " · serve"
    advantage = row.get("advantage")
    if advantage in (1, 2) and ((p1_is_me and advantage == 1) or (not p1_is_me and advantage == 2)):
        line += " · adv"
    return line.strip()[:48]


def kalshi_live_row(entry: dict, names_by_id: dict, milestone: dict | None) -> dict | None:
    """One Kalshi live_data entry -> compact live row."""
    if not entry:
        return None
    details = entry.get("details") or {}
    ms_details = (milestone or {}).get("details") or {}
    c1 = details.get("competitor1_id") or ms_details.get("first_competitor_id")
    c2 = details.get("competitor2_id") or ms_details.get("second_competitor_id")
    parts = str((milestone or {}).get("title") or "").split(" vs ")
    p1 = names_by_id.get(c1) or (parts[0].strip() if parts and parts[0].strip() else None)
    p2 = names_by_id.get(c2) or (parts[1].strip() if len(parts) > 1 and parts[1].strip() else None)
    if not p1 or not p2:
        return None
    rounds1 = details.get("competitor1_round_scores") or []
    rounds2 = details.get("competitor2_round_scores") or []
    games1 = [int(item.get("score") or 0) for item in rounds1 if isinstance(item, dict)]
    games2 = [int(item.get("score") or 0) for item in rounds2 if isinstance(item, dict)]
    last1 = rounds1[-1] if rounds1 and isinstance(rounds1[-1], dict) else {}
    last2 = rounds2[-1] if rounds2 and isinstance(rounds2[-1], dict) else {}
    has_tb = "tiebreak_score" in last1 or "tiebreak_score" in last2
    tiebreak = [int(last1.get("tiebreak_score") or 0), int(last2.get("tiebreak_score") or 0)] if has_tb else None
    server = 1 if details.get("server") and details.get("server") == c1 else 2 if details.get("server") and details.get("server") == c2 else None
    advantage = 1 if details.get("advantage") and details.get("advantage") == c1 else 2 if details.get("advantage") and details.get("advantage") == c2 else None
    score = {"games": [games1, games2], "tiebreak": tiebreak, "server": server} if (games1 or games2) else None
    return {
        "id": entry.get("milestone_id") or (milestone or {}).get("id"),
        "status": details.get("status") or ms_details.get("status"),
        "match_status": details.get("match_status"),
        "p1": p1,
        "p2": p2,
        "score": score,
        "advantage": advantage,
        "round": ms_details.get("round"),
        "tournament": ms_details.get("tournament_name"),
        "best_of": ms_details.get("best_of"),
    }


def _depth(levels) -> float:
    parsed = []
    for item in levels or []:
        try:
            parsed.append((float(item[0]), float(item[1])))
        except (TypeError, ValueError, IndexError):
            continue
    if not parsed:
        return 0.0
    best = max(price for price, _ in parsed)
    return round(sum(size for price, size in parsed if price >= best - 0.05 - 1e-9), 2)


def market_extras(client, markets: list[dict], ttl: int = EXTRAS_TTL) -> dict:
    """Kalshi live data, depth, price swing, player identity and trade tape."""
    now = time.time()
    with _LOCK:
        if now - _EXTRAS_CACHE["ts"] < ttl:
            return _EXTRAS_CACHE["value"]

    by_event: dict[str, dict] = {}
    by_ticker: dict[str, dict] = {}
    errors: list[str] = []

    milestone_info: dict[str, dict] = {}
    milestone_to_event: dict[str, str] = {}
    names_by_id: dict[str, str] = {}
    live_events: set[str] = set()
    for market in markets:
        ticker = market.get("ticker")
        event_ticker = market.get("event_ticker")
        milestone_id = market.get("_milestone_id")
        if milestone_id and milestone_id not in milestone_info:
            milestone_info[milestone_id] = {
                "id": milestone_id,
                "title": market.get("_milestone_title") or "",
                "details": {
                    "status": market.get("_milestone_status"),
                    "round": market.get("_round"),
                    "tournament_name": market.get("_tournament"),
                    "best_of": market.get("_best_of"),
                },
            }
        if milestone_id and event_ticker:
            milestone_to_event[milestone_id] = event_ticker
        name = player_name(market)
        competitor_id = market.get("_competitor_id") or (market.get("custom_strike") or {}).get("tennis_competitor")
        if competitor_id and name:
            names_by_id[competitor_id] = name
        status = str(market.get("_milestone_status") or "").lower()
        end = _parse_ts(market.get("expected_expiration_time") or market.get("close_time"))
        start = _parse_ts(market.get("_start_time"))
        minutes = (end.timestamp() - now) / 60.0 if end else None
        started = start is None or now >= start.timestamp() - 300
        if status in LIVE_STATUSES or (
            minutes is not None and minutes <= config.LIVE_WINDOW_MINUTES and minutes >= -config.LIVE_MAX_MINUTES_AFTER and started
        ):
            if event_ticker:
                live_events.add(event_ticker)

    candidates = []
    for market in markets:
        event_ticker = market.get("event_ticker")
        milestone_id = market.get("_milestone_id")
        if event_ticker not in live_events or not milestone_id:
            continue
        end = _parse_ts(market.get("expected_expiration_time") or market.get("close_time"))
        gap = abs(end.timestamp() - now) if end else 0.0
        priority = 0 if str(market.get("_milestone_status") or "").lower() in LIVE_STATUSES else 1
        candidates.append((priority, gap, milestone_id))
    candidates.sort()
    milestone_ids: list[str] = []
    for _, _, milestone_id in candidates:
        if milestone_id not in milestone_ids:
            milestone_ids.append(milestone_id)
        if len(milestone_ids) >= 100:
            break

    if milestone_ids:
        try:
            entries = client.live_data_batch(milestone_ids)
            for entry in entries:
                row = kalshi_live_row(entry, names_by_id, milestone_info.get(entry.get("milestone_id")))
                if not row:
                    continue
                event_ticker = milestone_to_event.get(entry.get("milestone_id"))
                if event_ticker:
                    by_event[event_ticker] = row
        except KalshiError as exc:
            errors.append(f"live data: {exc}")

    live_tickers = []
    for market in markets:
        ticker = market.get("ticker")
        if market.get("event_ticker") in live_events and ticker and ticker not in live_tickers:
            live_tickers.append(ticker)
    live_tickers = live_tickers[:100]

    if live_tickers:
        try:
            for entry in client.orderbooks(live_tickers):
                book = entry.get("orderbook_fp") or {}
                by_ticker.setdefault(entry.get("ticker"), {}).update(
                    bid_depth=_depth(book.get("yes_dollars")),
                    ask_depth=_depth(book.get("no_dollars")),
                )
        except KalshiError as exc:
            errors.append(f"orderbooks: {exc}")
        try:
            start_ts = int(now) - 300
            end_ts = int(now)
            for entry in client.candlesticks(live_tickers, start_ts, end_ts, 1):
                first = last = high = low = None
                for candle in entry.get("candlesticks") or []:
                    bid = float(((candle.get("yes_bid") or {}).get("close_dollars")) or 0)
                    ask = float(((candle.get("yes_ask") or {}).get("close_dollars")) or 0)
                    mid = ((bid + ask) / 2.0) * 100.0 if bid > 0 and ask > 0 else None
                    if mid is None:
                        price = (candle.get("price") or {}).get("close_dollars") or (candle.get("price") or {}).get("previous_dollars")
                        try:
                            value = float(price) * 100.0
                            if value > 0:
                                mid = value
                        except (TypeError, ValueError):
                            mid = None
                    if mid is None:
                        continue
                    if first is None:
                        first = mid
                    last = mid
                    high = mid if high is None else max(high, mid)
                    low = mid if low is None else min(low, mid)
                if first is not None and last is not None:
                    by_ticker.setdefault(entry.get("market_ticker"), {}).update(
                        swing_5m=round(last - first, 1),
                        swing_high=round(high, 1),
                        swing_low=round(low, 1),
                    )
        except KalshiError as exc:
            errors.append(f"candlesticks: {exc}")

        target_ids = []
        for market in markets:
            competitor_id = market.get("_competitor_id") or (market.get("custom_strike") or {}).get("tennis_competitor")
            if market.get("event_ticker") in live_events and competitor_id and competitor_id not in target_ids:
                target_ids.append(competitor_id)
        target_map: dict[str, dict] = {}
        if target_ids:
            try:
                for target in client.structured_targets(ids=target_ids[:100]):
                    details = target.get("details") or {}
                    target_map[target.get("id")] = {
                        "country": details.get("country_code") or details.get("country"),
                        "abbr": details.get("abbreviation"),
                    }
            except KalshiError as exc:
                errors.append(f"structured targets: {exc}")
        for market in markets:
            competitor_id = market.get("_competitor_id") or (market.get("custom_strike") or {}).get("tennis_competitor")
            target = target_map.get(competitor_id)
            if target:
                by_ticker.setdefault(market.get("ticker"), {}).update(
                    country=target.get("country"), player_abbr=target.get("abbr")
                )

        ticker = live_tickers[int(now // 60) % len(live_tickers)]
        try:
            trades = client.trades(ticker, limit=200, min_ts=int(now) - 300)
            buy = total = 0.0
            last_price = None
            last_time = None
            for trade in trades:
                try:
                    size = float(trade.get("count_fp") or 0)
                except (TypeError, ValueError):
                    size = 0.0
                total += size
                side = str(trade.get("taker_outcome_side") or trade.get("taker_side") or "").lower()
                if side == "yes":
                    buy += size
                try:
                    price = float(trade.get("yes_price_dollars")) * 100.0
                except (TypeError, ValueError):
                    price = None
                created = trade.get("created_time")
                if created and (last_time is None or str(created) > last_time):
                    last_time = str(created)
                    last_price = round(price, 1) if price is not None else None
            by_ticker.setdefault(ticker, {}).update(
                trades_5m=len(trades),
                trade_volume_5m=round(total, 2),
                trade_buy_share=round(buy / total, 2) if total > 0 else None,
                last_trade_price=last_price,
                last_trade_time=last_time,
            )
        except KalshiError as exc:
            errors.append(f"trades: {exc}")

    value = {"ts": now, "by_event": by_event, "by_ticker": by_ticker, "errors": errors}
    with _LOCK:
        _EXTRAS_CACHE.update(ts=now, value=value)
    return value


def annotate_live(rows: list[dict], by_event: dict, now: float | None = None) -> dict:
    """Mark rows live and attach the Kalshi score line. The clock window is the fallback."""
    now = time.time() if now is None else now
    groups: dict[str, list[dict]] = {}
    for row in rows:
        row["live"] = False
        row["live_source"] = None
        row["live_score"] = None
        row["match_status"] = None
        groups.setdefault(row.get("event_ticker") or row.get("ticker"), []).append(row)
    live_events = 0
    score_events = 0
    for event_ticker, group in groups.items():
        live_row = by_event.get(event_ticker)
        status = str((live_row or {}).get("status") or "").lower()
        kalshi_live = status in LIVE_STATUSES
        kalshi_done = status in DONE_STATUSES
        milestone_status = next(
            (str(row.get("milestone_status") or "").lower() for row in group if row.get("milestone_status")), ""
        )
        milestone_live = milestone_status in LIVE_STATUSES
        milestone_done = milestone_status in DONE_STATUSES
        if live_row and kalshi_live:
            score_events += 1
        any_live = False
        for row in group:
            end = _parse_ts(row.get("close_time"))
            start = _parse_ts(row.get("start_time"))
            minutes = round((end.timestamp() - now) / 60.0, 1) if end else None
            starts_in = round((start.timestamp() - now) / 60.0, 1) if start else None
            started = starts_in is None or starts_in <= 5
            live = False
            source = None
            if not (kalshi_done or (milestone_done and not kalshi_live)):
                if kalshi_live or milestone_live:
                    live = True
                    source = "kalshi" if kalshi_live else "milestone"
                elif minutes is not None and config.LIVE_WINDOW_MINUTES >= minutes >= -config.LIVE_GRACE_MINUTES and started:
                    live = True
                    source = "window"
            row["live"] = live
            row["live_source"] = source
            row["live_score"] = score_text(live_row, row.get("player")) if live and kalshi_live and live_row else None
            row["match_status"] = (live_row or {}).get("match_status") if live and kalshi_live else None
            row["minutes_to_end"] = minutes
            row["starts_in"] = starts_in
            if live:
                any_live = True
        if any_live:
            live_events += 1
    return {
        "live_markets": sum(1 for row in rows if row.get("live")),
        "live_events": live_events,
        "score_events": score_events,
        "live_series": len({row.get("series") for row in rows if row.get("live") and row.get("series")}),
    }
