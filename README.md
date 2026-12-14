# Tennis paper-trading bot (Kalshi)

A bot that prices Kalshi ATP and WTA match markets, places **simulated** bets from a
**$20 paper bankroll**, settles them from the Kalshi result, and shows a live dashboard.

No real money is used and no orders are sent. The Kalshi API is read-only here.

## Run it

```bash
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
bash run.sh         # http://localhost:3000
```

The bot starts with the web server and runs a cycle every `POLL_SECONDS` (60s by default):
it refreshes prices, prices each match, places paper bets, settles finished ones, and
writes a bankroll snapshot. The process must stay up to keep trading; see **Run 24/7**.

Self-check of the whole pipeline (fake market, throwaway database):

```bash
.venv/bin/python scripts/selftest.py
```

## How it decides

0. **Market discovery**: the bot reads the Kalshi series list and watches every tennis
   head-to-head series (ATP, WTA, Challenger, ITF, Laver Cup, United Cup, Six Kings,
   exhibitions, doubles), not just two fixed tickers.
1. **Player strength** comes from two sources, both in logit units:
   - Kalshi tournament-winner markets (KXATP / KXWTA), normalized to a field and centered.
   - An Elo rating. On the first cycle the bot replays every settled tennis match Kalshi
     keeps (about 25,000 markets) to seed Elo, then updates it after each new result.
   Elo becomes the main input after 5 observed matches per player.
2. **Win probability** = `sigmoid(beta * (skill_a - skill_b))`. `beta` starts at 1.0 and is
   refit by Newton's method once 40 predictions have resolved.
3. **Edge** = model probability − ask price. The bot buys YES or NO only when the edge is
   at least `MIN_EDGE` (7c), the price is between 10c and 85c, and the market has volume.
4. **Stake** is quarter Kelly, capped at 5% of equity per bet. At most 5 open bets.
5. **Settlement** uses the market result from Kalshi. Every prediction is stored, so
   calibration and Brier score can be checked later.

## Honest limits

- **No result is guaranteed.** The model can be wrong; the bot is built to record and
  measure that, not to promise wins.
- **No live tennis scores.** Sports data APIs were blocked from the server, so the bot
  cannot tell when a match has started. It only takes positions at least 4 hours before
  the market closes (`MIN_MINUTES_TO_CLOSE`), which is before most matches end.
- **Kalshi lists no tennis match markets in some weeks.** When that happens the live
  card says zero and the bot places no bets. It polls every 60 s until markets appear.
- **A player with no Kalshi history has no rating.** The model leaves that market
  unpriced (`—`) and never bets on it.
- Paper fills use the live ask price plus the Kalshi fee formula (7% × p × (1−p), rounded
  up to a cent). Real fills can be worse.

## Dashboard

- Equity curve, cash, realized and unrealized P&L, win rate.
- Open bets marked to the current price.
- "Model vs market" table for every tennis market the bot prices.
- Calibration bars (predicted vs observed) and Brier score.
- Pause / resume, activity log, CSV export of bets and predictions.
- **Live Kalshi data** card: current bid, ask, mid, last price, volume, open interest and
  model probability for every active tennis match market, plus the tournament markets.
  `GET /api/live` returns the same JSON (5-second cache).
- The card and the engine call the same function (`app/pricing.py`) to read prices and
  to make model probabilities, so the two can never show different numbers for one market.

## Run 24/7

The server must stay running. On a Linux host with systemd:

```ini
# /etc/systemd/system/tennis-bot.service
[Unit]
Description=Tennis paper bot
After=network-online.target

[Service]
WorkingDirectory=/opt/tennis-bot
ExecStart=/opt/tennis-bot/.venv/bin/uvicorn app.api:app --host 0.0.0.0 --port 3000
Restart=always
RestartSec=5
Environment=STARTING_BANKROLL=20

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now tennis-bot
```

State lives in `data/bot.db` (SQLite). Back that file up to keep the history.

## Optional: link your Kalshi account (read-only)

Set `KALSHI_KEY_ID` and `KALSHI_PRIVATE_KEY_PATH` (PEM file) to show your real balance and
position count on the dashboard. The key is only used for signed GET requests. Keep the
key file out of git.

## Settings

All are environment variables; defaults in `app/config.py`.

| Variable | Default | Meaning |
| - | - | - |
| `STARTING_BANKROLL` | 20 | Paper bankroll in dollars |
| `PORT` | 3000 | Web port |
| `KALSHI_ENV` | prod | `prod` or `demo` |
| `POLL_SECONDS` | 60 | Cycle interval |
| `MIN_EDGE` | 0.07 | Minimum model edge to bet |
| `MIN_PRICE` / `MAX_PRICE` | 0.10 / 0.85 | Allowed price range |
| `KELLY_FRACTION` | 0.25 | Fraction of full Kelly |
| `MAX_STAKE_FRACTION` | 0.05 | Max equity share per bet |
| `MAX_OPEN_BETS` | 5 | Concurrent open bets |
| `MIN_MINUTES_TO_CLOSE` | 240 | Pre-match safety window |
| `BETA_DEFAULT` | 1.0 | Starting model scale |
