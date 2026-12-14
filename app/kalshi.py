"""Small Kalshi Trade API client.

Public market data needs no key. Signed requests (portfolio, balance) use the
API key id plus a private key file (RSA-PSS or Ed25519).
"""
import base64
import json
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


class KalshiError(Exception):
    pass


class KalshiClient:
    def __init__(self, base_url: str, key_id: str = "", private_key_path: str = ""):
        self.base_url = base_url.rstrip("/")
        self.base_path = urllib.parse.urlparse(self.base_url).path
        self.key_id = key_id
        self.private_key_path = private_key_path
        self._private_key = None
        self._key_type = None

    # ------------------------------------------------------------------ auth
    def has_credentials(self) -> bool:
        return bool(self.key_id and self.private_key_path and Path(self.private_key_path).exists())

    def _load_key(self):
        if self._private_key is not None:
            return
        from cryptography.hazmat.primitives import serialization

        pem = Path(self.private_key_path).read_bytes()
        key = serialization.load_pem_private_key(pem, password=None)
        self._private_key = key
        self._key_type = "ed25519" if key.__class__.__name__.lower().startswith("ed25519") else "rsa"

    def _sign(self, timestamp: str, method: str, path: str) -> str:
        message = f"{timestamp}{method}{path}".encode()
        self._load_key()
        if self._key_type == "ed25519":
            signature = self._private_key.sign(message)
        else:
            from cryptography.hazmat.primitives import hashes
            from cryptography.hazmat.primitives.asymmetric import padding

            signature = self._private_key.sign(
                message,
                padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=hashes.SHA256().digest_size),
                hashes.SHA256(),
            )
        return base64.b64encode(signature).decode()

    # --------------------------------------------------------------- request
    def request(self, method: str, path: str, params: dict | None = None, signed: bool = False, timeout: int = 25) -> dict:
        url = self.base_url + path
        if params:
            url += "?" + urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
        headers = {"Accept": "application/json", "User-Agent": "tennis-paper-bot/1.0"}
        if signed:
            if not self.has_credentials():
                raise KalshiError("Kalshi API key is not configured")
            timestamp = str(int(time.time() * 1000))
            headers.update(
                {
                    "KALSHI-ACCESS-KEY": self.key_id,
                    "KALSHI-ACCESS-TIMESTAMP": timestamp,
                    "KALSHI-ACCESS-SIGNATURE": self._sign(timestamp, method, self.base_path + path.split("?")[0]),
                }
            )
        request = urllib.request.Request(url, headers=headers, method=method)
        try:
            for attempt in range(3):
                try:
                    with urllib.request.urlopen(request, timeout=timeout) as response:
                        return json.loads(response.read().decode())
                except urllib.error.HTTPError as exc:
                    if exc.code == 429 and attempt < 2:
                        time.sleep(1.5 * (attempt + 1))
                        continue
                    raise
        except urllib.error.HTTPError as exc:
            body = exc.read()[:400].decode(errors="replace")
            raise KalshiError(f"{method} {path} -> HTTP {exc.code}: {body}") from exc
        except urllib.error.URLError as exc:
            raise KalshiError(f"{method} {path} -> {exc.reason}") from exc

    def _paginate(self, path: str, params: dict, limit: int = 200, max_pages: int = 10) -> list[dict]:
        items: list[dict] = []
        cursor = None
        for _ in range(max_pages):
            page = self.request("GET", path, {**params, "limit": limit, "cursor": cursor})
            items.extend(page.get("items") or page.get("markets") or page.get("events") or [])
            cursor = page.get("cursor")
            if not cursor:
                break
        return items

    # ------------------------------------------------------------ market data
    def markets(self, series_ticker: str | None = None, event_ticker: str | None = None, status: str | None = None,
                limit: int = 200, max_pages: int = 10) -> list[dict]:
        return self._paginate("/markets", {"series_ticker": series_ticker, "event_ticker": event_ticker, "status": status},
                              limit=limit, max_pages=max_pages)

    def market(self, ticker: str) -> dict:
        return self.request("GET", f"/markets/{urllib.parse.quote(ticker)}").get("market", {})

    def orderbook(self, ticker: str, depth: int = 10) -> dict:
        return self.request("GET", f"/markets/{urllib.parse.quote(ticker)}/orderbook", {"depth": depth}).get("orderbook", {})

    def event(self, event_ticker: str) -> dict:
        return self.request("GET", f"/events/{urllib.parse.quote(event_ticker)}").get("event", {})

    def events(self, series_ticker: str | None = None, status: str | None = None) -> list[dict]:
        return self._paginate("/events", {"series_ticker": series_ticker, "status": status})

    # -------------------------------------------------------------- portfolio
    def balance(self) -> dict:
        return self.request("GET", "/portfolio/balance", signed=True)

    def positions(self) -> list[dict]:
        return self._paginate("/portfolio/positions", {}, limit=100, max_pages=3)

    def fills(self, limit: int = 100) -> list[dict]:
        page = self.request("GET", "/portfolio/fills", {"limit": limit}, signed=True)
        return page.get("fills", [])


# --------------------------------------------------------------------- helpers
def dollars(value) -> float | None:
    """Kalshi returns money as decimal strings in dollars. Return dollars or None."""
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def price_cents(market: dict, field: str) -> float | None:
    value = dollars(market.get(f"{field}_dollars"))
    return None if value is None else round(value * 100, 2)


def mid_cents(market: dict) -> float | None:
    """Middle price. Delegates to app.pricing so every caller reads one formula."""
    from .pricing import quote

    return quote(market)["mid"]


def volume(market: dict) -> float:
    for field in ("volume_fp", "volume_24h_fp", "open_interest_fp"):
        try:
            return float(market.get(field) or 0)
        except (TypeError, ValueError):
            continue
    return 0.0


def player_name(market: dict) -> str | None:
    """Name of the player who makes this market resolve YES."""
    for field in ("yes_sub_title", "no_sub_title", "title"):
        value = (market.get(field) or "").strip()
        if not value:
            continue
        for suffix in (" wins", " win"):
            if value.lower().endswith(suffix):
                value = value[: -len(suffix)].strip()
        if value.lower() in {"yes", "no", ""}:
            continue
        return value
    return None


def event_players(event: dict) -> list[str]:
    title = (event.get("title") or "").replace(" vs ", " vs ").strip()
    if " vs " in title:
        parts = [p.strip() for p in title.split(" vs ")]
        if all(parts):
            return parts[:2]
    return []


def fee_cents(price_cents_value: float, contracts: float) -> float:
    """Kalshi general trading fee: 7% of price * (1 - price) per contract, rounded up to a cent."""
    import math

    p = price_cents_value / 100.0
    fee = 0.07 * p * (1 - p) * contracts * 100
    return float(math.ceil(round(fee, 6)))
