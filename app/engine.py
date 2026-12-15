"""The bot loop: discover tennis markets, price them, paper-trade, settle, snapshot."""
import threading
import time
import traceback
from datetime import datetime, timezone

from . import config, db, discovery, model, pricing, ratings, strategy
from .kalshi import KalshiClient, KalshiError, player_name

STATUS = {
    "last_cycle": None,
    "cycles": 0,
    "open_markets": 0,
    "open_events": 0,
    "series_checked": 0,
    "rated_players": 0,
    "beta": config.BETA_DEFAULT,
    "last_error": None,
    "last_error_ts": None,
    "started_at": None,
}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Engine:
    def __init__(self, client: KalshiClient):
        self.client = client
        self._last_futures_refresh = 0.0
        self._last_snapshot = 0.0
        self._last_error_logged = 0.0

    # ------------------------------------------------------------------ cycle
    def cycle(self):
        stamp = now_iso()
        STATUS["last_cycle"] = stamp
        STATUS["cycles"] += 1
        try:
            self._cycle(stamp)
            STATUS["last_error"] = None
        except Exception as exc:  # keep the bot alive on any API or data problem
            STATUS["last_error"] = f"{type(exc).__name__}: {exc}"
            STATUS["last_error_ts"] = now_iso()
            if time.time() - self._last_error_logged > 300:
                self._last_error_logged = time.time()
                db.log("error", STATUS["last_error"] + "\n" + traceback.format_exc(limit=3), now_iso())
            raise

    def _cycle(self, stamp: str):
        if db.get_setting("paused", "0") == "1":
            return

        # 1. refresh player strength from tournament-winner markets
        if time.time() - self._last_futures_refresh > config.FUTURES_REFRESH_SECONDS:
            try:
                count = ratings.refresh_futures(self.client)
                if count:
                    self._last_futures_refresh = time.time()
                    STATUS["rated_players"] = count
            except KalshiError as exc:
                db.log("warn", f"Futures refresh failed: {exc}", stamp)

        # learn player strength from settled Kalshi matches (once a day)
        try:
            series = [{**item, "tour": discovery.tour_for(item)} for item in discovery.match_series(self.client)]
            seeded = ratings.seed_elo_from_history(self.client, series)
            if seeded:
                STATUS["rated_players"] = ratings.count_rated()
        except KalshiError as exc:
            db.log("warn", f"Elo history seed failed: {exc}", stamp)
        STATUS["rated_players"] = ratings.count_rated()

        beta, samples = model.load_beta()
        STATUS["beta"] = beta
        last_fit = int(db.get_setting("beta_fit_n", "0") or 0)
        if samples >= 40 and samples - last_fit >= 25:
            fitted = model.fit_beta()
            if fitted:
                beta = fitted
                STATUS["beta"] = beta
                db.log("info", f"Model refit: beta={beta:.3f} on {samples} outcomes", stamp)

        # 2. settle finished bets before opening new ones
        self.settle(stamp)

        # 3. discover every open tennis match market Kalshi lists right now
        feed = discovery.open_match_markets(self.client)
        markets = feed["markets"]
        events = discovery.group_events(markets)
        STATUS["open_markets"] = len(markets)
        STATUS["open_events"] = len(events)
        STATUS["series_checked"] = feed["checked"]

        book = ratings.SkillBook.load()
        quotes = {m["ticker"]: pricing.quote(m) for m in markets}
        price_map = {ticker: q["mid"] for ticker, q in quotes.items() if q["mid"] is not None}

        # 4. predict and record every open market
        with db.db() as con:
            existing_events = {
                row["event_ticker"]
                for row in con.execute("SELECT DISTINCT event_ticker FROM bets")
            }
            open_bets = con.execute("SELECT COUNT(*) AS n FROM bets WHERE status = 'open'").fetchone()["n"]

        equity = self._equity(price_map)
        for event in events:
            event_ticker = event["event_ticker"]
            title = event["title"]
            tour = event["tour"]
            predictions = pricing.event_rows(event["markets"], tour, title, book, beta)

            with db.db() as con:
                for pred in predictions:
                    con.execute(
                        """INSERT INTO predictions(market_ticker, event_ticker, tour, event_title, player, opponent,
                                side_skill_diff, model_prob, market_price, close_time, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                           ON CONFLICT(market_ticker) DO UPDATE SET
                                event_title = excluded.event_title,
                                player = excluded.player,
                                opponent = excluded.opponent,
                                side_skill_diff = excluded.side_skill_diff,
                                model_prob = excluded.model_prob,
                                market_price = excluded.market_price,
                                close_time = excluded.close_time,
                                updated_at = excluded.updated_at""",
                        (
                            pred["ticker"],
                            event_ticker,
                            tour,
                            title,
                            pred["player"],
                            pred["opponent"],
                            pred["skill_diff"],
                            pred["model_prob"],
                            pred["mid"],
                            pred["close_time"],
                            stamp,
                        ),
                    )

            # 5. paper-trade at most one side per event, only if we have an edge
            if event_ticker in existing_events or open_bets >= config.MAX_OPEN_BETS:
                continue
            best = None
            for pred in predictions:
                if pred["model_prob"] is None:
                    continue
                candidate = strategy.evaluate_market(pred, pred["model_prob"], equity)
                if candidate and (best is None or candidate["edge"] > best["edge"]):
                    best = {**candidate, "pred": pred}
            if not best:
                continue
            if best["cost"] + best["fee"] > db.cash_balance():
                continue
            if self._place_bet(stamp, event_ticker, title, tour, best):
                existing_events.add(event_ticker)
                open_bets += 1
                equity = self._equity(price_map)

        # 6. snapshot the bankroll
        if time.time() - self._last_snapshot > config.SNAPSHOT_SECONDS:
            self._last_snapshot = time.time()
            self._snapshot(stamp)

    # ------------------------------------------------------------- placement
    def _place_bet(self, stamp: str, event_ticker: str, title: str, tour: str, signal: dict) -> bool:
        ticker = signal["pred"]["ticker"]
        debit = round(signal["cost"] + signal["fee"], 4)
        try:
            with db.db() as con:
                cur = con.execute(
                    """INSERT OR IGNORE INTO bets(created_at, event_ticker, market_ticker, tour, event_title, player,
                            side, price, contracts, cost, fee, model_prob, edge, status)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')""",
                    (
                        stamp,
                        event_ticker,
                        ticker,
                        tour,
                        title,
                        signal["pred"]["player"],
                        signal["side"],
                        signal["price"],
                        signal["contracts"],
                        signal["cost"],
                        signal["fee"],
                        signal["model_prob"],
                        signal["edge"],
                    ),
                )
                if cur.rowcount == 0:
                    return False
        except Exception as exc:
            db.log("warn", f"Could not store bet on {ticker}: {exc}", stamp)
            return False
        balance = db.record_ledger(
            stamp,
            "bet",
            -debit,
            f"{signal['side'].upper()} {signal['contracts']}x {signal['pred']['player']} @ {signal['price']:.2f}",
        )
        db.log(
            "bet",
            f"BET {title}: {signal['side'].upper()} {signal['contracts']}x {signal['pred']['player']} "
            f"@ {int(signal['price_cents'])}c | model {signal['model_prob']:.1%} vs {signal['price']:.1%} "
            f"(edge {signal['edge']:+.1%}) | balance ${balance:.2f}",
            stamp,
        )
        return True

    # ------------------------------------------------------------ settlement
    def settle(self, stamp: str):
        now = stamp.replace("+00:00", "Z")
        with db.db() as con:
            open_bets = [dict(row) for row in con.execute("SELECT * FROM bets WHERE status = 'open'")]
            due = [
                row["event_ticker"]
                for row in con.execute(
                    "SELECT DISTINCT event_ticker FROM predictions "
                    "WHERE outcome IS NULL AND close_time IS NOT NULL AND close_time < ?",
                    (now,),
                )
            ]
        event_tickers = set(due) | {bet["event_ticker"] for bet in open_bets}
        for event_ticker in event_tickers:
            try:
                markets = self.client.markets(event_ticker=event_ticker)
            except KalshiError as exc:
                db.log("warn", f"Settlement check failed for {event_ticker}: {exc}", stamp)
                continue
            results = {m["ticker"]: (m.get("result") or "").lower() for m in markets}
            for bet in open_bets:
                if bet["event_ticker"] != event_ticker:
                    continue
                result = results.get(bet["market_ticker"])
                if result not in ("yes", "no"):
                    continue
                payout = round(bet["contracts"] if result == bet["side"] else 0.0, 4)
                pnl = round(payout - bet["cost"] - bet["fee"], 4)
                with db.db() as con:
                    con.execute(
                        "UPDATE bets SET status = 'settled', payout = ?, pnl = ?, settled_at = ? WHERE id = ?",
                        (payout, pnl, stamp, bet["id"]),
                    )
                balance = db.record_ledger(
                    stamp,
                    "settle",
                    payout,
                    f"Bet #{bet['id']} {result.upper()} {'won' if payout else 'lost'} {bet['player']}",
                )
                db.log(
                    "settle",
                    f"SETTLED {bet['event_title']} | {bet['side'].upper()} {bet['player']} -> {result.upper()} "
                    f"| P&L {pnl:+.2f} | balance ${balance:.2f}",
                    stamp,
                )
            for market in markets:
                result = results.get(market["ticker"])
                if result in ("yes", "no"):
                    with db.db() as con:
                        con.execute(
                            "UPDATE predictions SET outcome = ?, resolved_at = ? WHERE market_ticker = ? AND outcome IS NULL",
                            (1 if result == "yes" else 0, stamp, market["ticker"]),
                        )
            self._elo_from_event(event_ticker, markets, stamp)

    def _elo_from_event(self, event_ticker: str, markets: list[dict], stamp: str):
        with db.db() as con:
            if con.execute("SELECT 1 FROM settled_events WHERE event_ticker = ?", (event_ticker,)).fetchone():
                return
        winners = [player_name(m) for m in markets if (m.get("result") or "").lower() == "yes"]
        losers = [player_name(m) for m in markets if (m.get("result") or "").lower() == "no"]
        if len(winners) != 1 or len(losers) != 1 or not winners[0] or not losers[0]:
            return
        tour = self._tour_for(event_ticker)
        ratings.update_elo(winners[0], losers[0], tour)
        with db.db() as con:
            con.execute(
                "INSERT INTO settled_events(event_ticker, winner, loser, settled_at) VALUES (?, ?, ?, ?) "
                "ON CONFLICT(event_ticker) DO UPDATE SET winner = excluded.winner, loser = excluded.loser, "
                "settled_at = excluded.settled_at",
                (event_ticker, winners[0], losers[0], stamp),
            )
        db.log("info", f"Elo updated: {winners[0]} beat {losers[0]} ({tour})", stamp)

    # -------------------------------------------------------------- helpers
    @staticmethod
    def _tour_for(event_ticker: str) -> str:
        return "WTA" if event_ticker.startswith("KXWTA") else "ATP"

    def _equity(self, price_map: dict[str, float | None]) -> float:
        with db.db() as con:
            rows = con.execute("SELECT * FROM bets WHERE status = 'open'").fetchall()
        value = 0.0
        for bet in rows:
            price = price_map.get(bet["market_ticker"])
            if price is None:
                price = self._last_mark(bet)
            share = price / 100.0 if bet["side"] == "yes" else 1 - price / 100.0
            value += bet["contracts"] * share
        return round(db.cash_balance() + value, 4)

    def _last_mark(self, bet) -> float:
        with db.db() as con:
            row = con.execute(
                "SELECT market_price FROM predictions WHERE market_ticker = ?", (bet["market_ticker"],)
            ).fetchone()
        if row and row["market_price"]:
            return float(row["market_price"])
        return bet["price"] * 100

    def _snapshot(self, stamp: str):
        equity = self._equity({})
        with db.db() as con:
            rows = con.execute("SELECT cost, fee FROM bets WHERE status = 'open'").fetchall()
        exposure = round(sum(r["cost"] + r["fee"] for r in rows), 4)
        with db.db() as con:
            con.execute(
                "INSERT INTO snapshots(ts, cash, equity, open_exposure, realized) VALUES (?, ?, ?, ?, ?)",
                (stamp, round(db.cash_balance(), 4), equity, exposure, round(db.realized_pnl(), 4)),
            )


class BotRunner:
    """Background thread that runs the engine forever."""

    def __init__(self, engine: Engine):
        self.engine = engine
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self._run, name="tennis-bot", daemon=True)

    def start(self):
        STATUS["started_at"] = now_iso()
        self.thread.start()

    def _run(self):
        while not self.stop_event.is_set():
            started = time.time()
            try:
                self.engine.cycle()
            except Exception:
                pass  # already logged by the engine
            elapsed = time.time() - started
            self.stop_event.wait(max(5.0, config.POLL_SECONDS - elapsed))

    def stop(self):
        self.stop_event.set()
