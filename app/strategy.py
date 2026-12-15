"""Bet selection: model probability against the live Kalshi price, quarter Kelly sizing.

``evaluate_market`` takes a priced row from ``app.pricing.event_rows`` so the
engine and the dashboard always read the same bid, ask and mid.
"""
from datetime import datetime, timezone

from . import config
from .kalshi import fee_cents


def minutes_to_close(row: dict) -> float | None:
    close = row.get("close_time")
    if not close:
        return None
    try:
        close_dt = datetime.fromisoformat(close.replace("Z", "+00:00"))
    except ValueError:
        return None
    return (close_dt - datetime.now(timezone.utc)).total_seconds() / 60.0


def evaluate_market(row: dict, model_prob: float, equity: float) -> dict | None:
    """Return the best side for one priced market row, or None when no trade qualifies."""
    if row.get("status") != "active":
        return None
    minutes = minutes_to_close(row)
    # Pre-match bets open at any time before the match. A market past its
    # expected end is out of the pre-match window.
    if minutes is None or minutes < 0:
        return None
    if (row.get("volume") or 0) < config.MIN_VOLUME_CONTRACTS:
        return None

    options = []
    if row.get("ask"):
        options.append(("yes", model_prob, row["ask"]))
    if row.get("no_ask"):
        options.append(("no", 1.0 - model_prob, row["no_ask"]))
    best = None
    for side, prob, ask in options:
        price = ask / 100.0
        if not (config.MIN_PRICE <= price <= config.MAX_PRICE):
            continue
        edge = prob - price
        if edge < config.MIN_EDGE:
            continue
        if best is None or edge > best["edge"]:
            kelly = (prob - price) / (1.0 - price)
            stake = equity * min(max(kelly, 0.0) * config.KELLY_FRACTION, config.MAX_STAKE_FRACTION)
            stake = min(stake, equity)
            contracts = int(stake / price) if price > 0 else 1
            while contracts > 0:
                cost = round(contracts * price, 4)
                fee = fee_cents(ask, contracts) / 100.0
                if cost + fee <= equity and cost >= config.MIN_STAKE:
                    break
                contracts -= 1
            if contracts <= 0:
                continue
            best = {
                "side": side,
                "price": price,
                "price_cents": ask,
                "contracts": contracts,
                "cost": round(contracts * price, 4),
                "fee": round(fee_cents(ask, contracts) / 100.0, 4),
                "model_prob": prob,
                "edge": round(edge, 4),
                "kelly": round(kelly, 4),
                "close": row.get("mid"),
            }
    return best
