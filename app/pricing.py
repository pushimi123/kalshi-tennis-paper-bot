"""One price path for the dashboard and the bet engine.

Both the live card and the engine call ``quote()`` and ``event_rows()``, so the
numbers they show can never come from two different formulas.
"""
from . import model
from .kalshi import player_name, price_cents, volume


def quote(market: dict) -> dict:
    """Read one Kalshi market object into the numbers we use everywhere."""
    bid = price_cents(market, "yes_bid")
    ask = price_cents(market, "yes_ask")
    no_ask = price_cents(market, "no_ask")
    last = price_cents(market, "last_price")
    if bid is not None and ask is not None and ask > 0:
        mid = round((bid + ask) / 2, 2)
    elif last is not None and last > 0:
        mid = last
    elif ask is not None:
        mid = ask
    else:
        mid = bid
    try:
        open_interest = round(float(market.get("open_interest_fp") or 0), 2)
    except (TypeError, ValueError):
        open_interest = 0.0
    return {
        "status": market.get("status"),
        "bid": bid,
        "ask": ask,
        "no_ask": no_ask,
        "last": last,
        "mid": mid,
        "volume": round(volume(market), 2),
        "open_interest": open_interest,
        # Active markets carry the outer deadline in close_time (often a week out)
        # and the expected match end in expected_expiration_time. Use the expected
        # end, so the pre-match window and the settlement sweep see the real time.
        "close_time": market.get("expected_expiration_time") or market.get("close_time"),
        # Kalshi event milestones, competitor ID and top-of-book size.
        "start_time": market.get("_start_time") or market.get("occurrence_datetime"),
        "milestone_id": market.get("_milestone_id"),
        "milestone_status": market.get("_milestone_status"),
        "round": market.get("_round"),
        "competition": market.get("_competition"),
        "milestone_tournament": market.get("_tournament"),
        "competitor_id": market.get("_competitor_id") or (market.get("custom_strike") or {}).get("tennis_competitor"),
        "bid_size": round(float(market.get("yes_bid_size_fp") or 0), 2),
        "ask_size": round(float(market.get("yes_ask_size_fp") or 0), 2),
    }


def event_rows(markets: list[dict], tour: str, title: str, book, beta: float) -> list[dict]:
    """Price every market in one event. This is the only place a model probability is made."""
    names = {m["ticker"]: player_name(m) for m in markets if player_name(m)}
    rows = []
    for market in markets:
        player = names.get(market["ticker"])
        opponent = next((name for ticker, name in names.items() if name != player), None)
        row = {
            **quote(market),
            "ticker": market["ticker"],
            "event_ticker": market.get("event_ticker"),
            "tour": tour,
            "event_title": title,
            "player": player,
            "opponent": opponent,
            "model_prob": None,
            "skill_diff": None,
        }
        if player and opponent:
            skill_a = book.skill(player, tour)
            skill_b = book.skill(opponent, tour)
            if skill_a is not None and skill_b is not None:
                row["skill_diff"] = round(skill_a - skill_b, 6)
                row["model_prob"] = round(model.predict(skill_a, skill_b, beta), 6)
        rows.append(row)
    return rows
