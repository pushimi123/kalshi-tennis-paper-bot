# Tennis paper-trading bot (Kalshi)

A bot that prices Kalshi ATP and WTA match markets, places **simulated** bets from a
**$20 paper bankroll**, settles them from the Kalshi result, and shows a live dashboard.

No real money is used and no orders are sent. The Kalshi API is read-only here.

The bot is **in-play only**. Pre-match bets are off. The **live dip swing** rule
is the main strategy, and it uses the main paper bets ledger. The live
high-favorite and live score rules are paper loggers only: they log rows but
never place a bet or change the ledger.

## Live site

- Dashboard: <https://kalshi-tennis-board-zyqsta.freebuff.site/>
- Live price board: <https://kalshi-tennis-board-zyqsta.freebuff.site/board.html>
- Live JSON: <https://kalshi-tennis-board-zyqsta.freebuff.site/api/live>
- One engine step: <https://kalshi-tennis-board-zyqsta.freebuff.site/api/tick>

The site runs the same paper-bet engine as this repo, in a Worker with Neon Postgres
storage (the same database as the local bot). See **The engine on the site** below.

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

## Database: Lakebase Postgres (Neon)

The app keeps its state in Lakebase Postgres when `DATABASE_URL` is set. Without
it, it uses the local SQLite file `data/bot.db`.

- `neon.ts` holds the branch policy. `neon deploy` applies it and writes the
  branch variables (`DATABASE_URL`, `DATABASE_URL_UNPOOLED`, ...) into
  `.env.local`. The app reads `.env.local` at start-up; real environment
  variables win. Freebuff rewrites `.env.local` from the project secrets, so if
  `DATABASE_URL` is missing there, run `npx neon@latest deploy` again before
  `npm start`; without it the app falls back to SQLite.
- `app/db.py` uses `psycopg` when `DATABASE_URL` is set and SQLite otherwise.
  The same SQL runs on both; tables are created at start-up.
- `scripts/selftest.py` does not set `DATABASE_URL`, so the self-test stays on
  SQLite and needs no database.

Set it up on a new machine:

```bash
npx neon@latest deploy              # needs NEON_API_KEY or neon login
.venv/bin/python -c "from app import db; db.init()"
npm run build                       # syntax check and import check
npm start                           # http://localhost:3000
```

The published site under `site/` runs its own Worker and uses this same Postgres
database when the site has a `DATABASE_URL` secret (Sites → Secrets). Without
the secret it falls back to its D1 binding.

## How it decides

0. **Market discovery**: the bot reads the Kalshi series list and watches every tennis
   head-to-head series (ATP, WTA, Challenger, ITF, Laver Cup, United Cup, Six Kings,
   exhibitions, doubles), not just two fixed tickers.
1. **Player strength** comes from two sources, both in logit units:
   - Kalshi tournament-winner markets (KXATP / KXWTA), normalized to a field and centered.
   - An Elo rating built from settled Kalshi results. Elo becomes the main input after 5
     matches. A player with 1 to 4 matches keeps a **provisional** rating: the same skill
     gap, shrunk toward zero in proportion to the matches seen, so a lucky result cannot
     dominate and more of the field can be priced.
   - **Extra data** (surface, form, fatigue, head-to-head, injury news) shifts each
     player by a small capped amount in logit units. See the next section.
2. **Win probability** starts from the market price (the two midpoints of a match are
   normalized to add up to 100%, so the bid-ask spread is removed) and adds a small
   skill tilt: `sigmoid(logit(market_prob) + weight * (skill_a - skill_b))`.
   `weight` is fitted on resolved predictions with Newton's method and shrunk toward
   zero with a normal prior, so a small or noisy sample cannot create a large made-up
   edge. The model probability stays within 2c of the market price. Until 60 outcomes
   have resolved, the weight is 0 (the model equals the market).
3. **In-play only.** New bets open only during live matches. Pre-match bets are
   off (`PREMATCH_BETS_ENABLED = false`). The main strategy is the live dip swing
   rule (see **Main in-play strategy: live dip swing** below): on a live confirmed
   match, buy the side that fell 25c or more in 45 minutes, at 3-30c, with a
   spread of 5c or less. ATP, WTA, Challenger and ITF singles are included. The fee is 0.07 × p × (1−p) per contract, rounded up to a
   whole cent per order, and the fee is charged on entry and exit.
4. **Stake and limits.** The dip swing uses 1 contract per full $20 of equity,
   capped at the high-water bankroll mark so a drawdown cannot raise the stake.
   It allows max 25 open swing trades and checks a unique market ticker so one
   market takes one swing trade. Old
   model versions keep settling in the ledger and hold to settlement. `CLV`
   (closing line value) is still recorded for historical pre-match bets.
5. **Paper loggers.** The live high-favorite rule (YES at 70c+ mid, ask at most
   95c, spread at most 12c, net edge after fee at least -3c, fresh price) now
   writes a row to `paper_addons` with rule `live_high_fav_paper_v1`; it places no
   bet and does not touch the ledger (`LIVE_HIGH_FAV_BETS_ENABLED = false`). The
   live score win model also stays paper-only. See **Live (in-play) betting**
   below.
6. **Settlement** uses the market result from Kalshi. Every prediction is stored with
   the market price, so the model Brier score, the market Brier score and the
   calibration can be compared later.
7. **Exits.** The live dip swing rule is the main strategy. It buys a sharp
   45-minute price drop and takes profit at +40c, otherwise sells after a
   90-minute hold (see **Main in-play strategy: live dip swing** below). Old
   model bets hold to settlement: no stop loss, take profit, trailing stop or
   early sale. Legacy bets with no model version are closed early too (see item
   8).
8. **Model recalibration and legacy bets.** The bot stores the de-vigged market
   probability with every prediction. When the fitted skill weight changes, it
   rewrites `model_prob` and `market_prob` of stored predictions, so the calibration
   and Brier stats reflect the calibrated model, not earlier coin-flip values. Each
   new bet is tagged with the model version. Open bets without that tag are old
   fake-edge bets: the bot closes them at the live exit price, or voids them and
   returns the stake when no live price exists.

## Live (in-play) betting

Kalshi keeps a tennis match market active while the match is played, and the price
moves with the score. The bot is now in-play only.

- **Live window.** A match is live from `LIVE_WINDOW_MINUTES` (210 min, 3.5 h) before
  its expected end until `LIVE_GRACE_MINUTES` (30 min) after it. Kalshi's expected
  expiration is close to the real end of a match (on recent settled tennis markets
  the median was 17 min before settlement), so this covers most of the in-play
  phase. New pre-match bets are off.
- **Main strategy: live dip swing.** The bot opens live dip swing trades on the
  main paper bets ledger. It uses a confirmed live source, a fresh price and a
  spread of 5c or less. See the section below for the entry, exit and limits.
- **Paper-only live high-favorite rule.** The old live favorite rule still logs
  to `paper_addons` but places no bet and does not touch the ledger. It logs YES
  when the live price reaches 70c mid, the ask is at most 95c, the spread is at
  most 12c, the net edge after the Kalshi fee is at least -3c (`LIVE_MIN_EDGE`),
  volume is at least 5 contracts, and the price is fresh. The paper row uses 1
  contract at the ask plus fee. Rule name: `live_high_fav_paper_v1`.
- **Paper-only live score rule.** The live score win model logs a paper row when
  its score-based win chance has at least 2c edge after fee on either side, with
  a spread of 8c or less. Rule name: `live_score_winprob_v1`. It never places a
  bet.
- **Old model bets.** Open bets from earlier model versions still settle. New
  pre-match and live high-favorite model bets are blocked (`PREMATCH_BETS_ENABLED`
  and `LIVE_HIGH_FAV_BETS_ENABLED` are false).
- **Live scores from Kalshi.** Kalshi milestones and live data give the real match
  status and score, with no extra key. `GET /events?with_milestones=true` gives one
  milestone per match (start time, round, tournament, status).
  `GET /live_data/batch` then gives the live state: sets, games, tiebreak, server,
  advantage and match status. The Worker marks those matches live and shows the score
  line on the dashboard and board. A match whose start time is still in the future is
  not live. Without live data, the clock window marks live matches on the board. A new
  live bet needs a confirmed live source and a series price no older than
  `LIVE_MAX_PRICE_AGE_SECONDS` (120 s). A live source is Kalshi live data or
  milestone status, the score feed, or a known `start_time` that passed at least
  `LIVE_STARTED_MIN_MINUTES` (5 min) ago while the market is still in its live
  window. The clock window alone, with no start time and no score, does not open
  live bets. Kalshi live data is sparse for Challenger and ITF, so the start-time
  check makes live betting work without a score key. The optional
  `LIVETENNIS_API_KEY` secret (Live Tennis API, free plan: 100 calls a day) stays
  as a fallback score source; the Worker reads it once every `LIVE_FEED_TTL`
  (900 s) seconds only when it is set.
- **New live markets.** The per-match analyst starts on every live singles market
  as soon as a confirmed live source and a fresh price exist (5 minutes after the
  start time for the start-time source). If Kalshi has no live score yet (common in
  ITF and Challenger), it uses the two live mid prices as the market prior, tilted
  by the same match data (form, rank, surface, head-to-head, fatigue).
- **Live predictions.** The prediction table has an `is_live` flag and refreshes live
  match rows every 5 minutes (`LIVE_PREDICT_SECONDS`). The dashboard reports the live
  Brier score and the live sample count. Each live bet has `is_live = 1` and shows a
  LIVE badge.

### Main in-play strategy: live dip swing

In-play Kalshi tennis prices can jump 20-40c in a few minutes on one break or set.
A backtest on settled ATP, WTA, Challenger and ITF singles matches with usable
1-minute Kalshi candles (Oct 11 to Dec 18, 2026) found a mean-reversion rule that
held up across months, series and both halves of the sample. A later sweep on
the same data, now with ITF Men and Women added (5,255 and 5,422 matches), put
a 25c move threshold and a 90-minute hold above the earlier 20c / 60-minute
rule for every group. This rule is now the bot's main strategy and uses the main
paper bets ledger.

- **Rule (`PAPER_SWING_RULE = "live_swing_drop25_entry30_45m_hold90_v4"`).** On a
  live confirmed match with a fresh price and spread of 5c or less, watch the YES
  mid over the last 45 minutes (`swing_10m`, the field name is kept for
  compatibility). The 45-minute lookback replaced 10 minutes after a 1-minute
  cycle backtest: $150 vs $113 over 69 days, positive in both halves, all
  months and with worse fills. If YES mid falls 25c or more, buy
  YES at the ask. If YES mid rises 25c or more, buy NO at the NO ask
  (`100 - YES bid`). Entry price must be 3c to 30c. With the 25c threshold the
  backtest made 72.5% winners on ITF Women, 70.8% on ITF Men and 80.4% on the
  four ATP/WTA/Challenger series, each positive in both halves.
- **Exit system.**
  - **Take profit.** Sell at the bid as soon as the exit bid is entry + 40c
    (`PAPER_SWING_TAKE_PROFIT_CENTS`), with a valid quote (spread 5c or less).
  - **Time exit.** Otherwise sell at the bid after 90 minutes, with a valid quote.
  - **Settlement fallback.** If the quote is wide or missing, wait and try again
    next cycle. If the match settles first, the bet settles normally.
  - **No stop loss.** On the earlier 25c / 50c rule, a backtest of stop losses
    at -15c, -20c and -25c cut the average net from +12.15c to +2.82c, +5.49c
    and +7.28c. These trades often bounce after a further drop, so a stop loss
    locks in the loss.
- **Scope.** Singles in `KXATPCHALLENGERMATCH`, `KXWTACHALLENGERMATCH`,
  `KXATPMATCH`, `KXWTAMATCH`, `KXITFMATCH` and `KXITFWMATCH`. ITF doubles are
  not traded: the backtest was too thin after worse fills. Size is 1 contract
  per full $20 of equity (2 at
  $40, 3 at $60). The high-water mark saved in `bot_state` caps growth: after a
  drawdown the size can fall or hold, but it only rises when equity makes a new
  high, so a bad streak cannot raise the stake. One candidate per match per cycle
  (the cheaper side if both sides signal), and max 25 open swing trades. A match
  that already has a model bet can still take a swing trade, but a market that
  already has a swing trade is skipped. The swing candle
  data must be fresh (`PAPER_SWING_MAX_SIGNAL_AGE_SECONDS`, 300 s). Uses the
  main paper bets book and ledger, so it shows on the dashboard; each bet is
  tagged with `model_version = PAPER_SWING_RULE`. Open v1, v2 and v3 swing bets
  still use the same swing exit rule with their 60-minute hold. The fee is
  charged on entry and exit, and the bot opens only this rule during live
  matches.
- **Earlier backtest result (v2 rule, live-compatible).** Drop 20c or more with entry 30c or
  less makes 888 entries in the filter table. The live bot skips a market ticker
  it has already traded, which removes 30 repeat entries. The live-compatible
  set is 858 trades over 68 days (12.6 trades a day), 60.4% winners, +11.85c
  average net after fees (95% range for the mean 10.11c to 13.60c), standard
  deviation 26.07c, ROI 49.3%, total +$101.70 with 1 contract. The filter table
  (which allows repeats after 60 minutes) gives 888 trades, 60.5% winners,
  +12.16c average, total +$107.97, positive in both halves (+11.91c / +12.57c)
  and all months (+12.07c / +11.35c / +14.23c). The earlier 25c drop / 50c entry
  rule made 809 entries, +10.60c average, total +$85.75.
- **Forward projection if the edge holds.** With the same trade rate and edge,
  the 858-trade sample averages $1.47 per day, $44 per 30 days, $132 per 90
  days and $538 per year at 1 contract. The middle 90% of 20,000 day-resampled
  runs is $34 to $55 for 30 days, $114 to $151 for 90 days and $502 to $575 for
  one year. Each +1c of real average edge adds about $3.78 per month. The sample
  had 3 losing days out of 69 entry days (worst -$0.59), a worst drawdown of
  $1.54 and a peak of 5 open trades using $1.41 of cash, so the 25-open limit
  and the $20 bankroll do not bind. These numbers assume the next trades match
  the sample rate and edge; a lower fill quality or fewer signals lowers them.
  The day-resample range covers normal trade luck, not a change in the edge.
- **Cycle speed and fill sensitivity.** `node site/backtest_sensitivity.mjs`
  reruns the live-compatible v2 rule on a global cycle clock and with worse
  fills. The baseline assumes quote fills (buy at the ask, sell at the bid) and
  5-minute sampling. On a 5-7 minute mixed cycle the sample makes 771 trades
  (down from 858), +12.08c average net, total +$93.16, or $40.50 per 30 days
  (-8.4%); a 6-minute cycle gives 768 trades and $92.57 (-9.0%), and a 7-minute
  cycle gives 693 trades and $87.30 (-14.2%). A 5-minute cycle with a random
  phase gives $100.45 (-1.2%). A 1-minute cycle, the fastest the 1-minute
  candles allow, makes 1,371 trades at a lower +8.27c average, total $113.44
  (+11.5%), and a 2-minute cycle is close at $112.83 (+10.9%). Slower cycles
  lose trades but the trades they keep have about the same or slightly better
  edge. Worse fills hurt more: entry +1c cuts profit 8.5%, entry +2c cuts it
  16.3%, exit -2c cuts it 14.4%, and entry +2c with exit -2c cuts it 30.7%
  ($70.46 total, $30.63 per 30 days). Entry +5c and exit -5c cuts profit 76.5%.
  The combined case of a 5-7 minute cycle plus entry +2c and exit -2c gives 771
  trades, total $64.77, $28.16 per 30 days (-36.3%). Day-resampled 90% ranges
  (5,000 runs): baseline 90 days $114 to $152; 5-7 minute cycle $106 to $137;
  5-7 minute cycle with +2c / -2c fills $71 to $98. Production now aims for
  a 1-minute cycle: the GitHub pinger starts a tick 5 s after each minute
  rollover, `/api/enrich` runs in its own job, and the candle cache lasts 45 s
  so every cycle reads a new 1-minute candle. That puts the expected rate near
  the 1-minute case (+11.5%), before fill slippage. Worse fills cannot be fixed
  by speed: in real trading use limit orders, and compare each forward paper
  fill with the quote.
- **Entry-filter tests.** `node site/backtest_swing_filters.mjs` tests slices
  of the 809 base entries and entry-rule changes, using the TP40 / hold60 exits.
  Entry price: entries at 25c or less made +16.73c (226 trades), 30c or less
  +14.87c (343), 40c or less +12.97c (585); the 40-45c band was flat +0.29c
  (118) and 45-50c made +9.19c (124). A 40c entry cap raised the average to
  +12.81c (665 trades, total +$85.19, about the same total as baseline); a 60c
  cap added trades but cut the average to +8.16c (903 trades, total +$73.65).
  Time window: 90-180m before close made +15.34c (387 trades, 73.4% winners)
  and 90-120m +19.79c (250, 83.2%); 60-90m was weak +6.07c (404), and opening
  the window from 30m before close added many trades but lost the edge (+0.53c,
  1,642 trades). Tour: ATP +10.48c (648) and WTA +11.10c (161); Main +10.50c
  (138) and Challenger +10.62c (671), so tour is not a useful filter. Drop
  size: 25-30c +10.76c (664), 30-35c +8.07c (100), 35-40c +15.73c (30, small),
  and drop 30c+ +11.65c (355); drop 20c+ added trades but cut the average to
  +6.50c (1,491 trades, total +$96.88). Combined filters: drop 20c+ with entry
  30c or less gave 888 trades, 60.5% winners, +12.16c average, total +$107.97,
  ROI 50.7%, positive in both halves (+11.91c / +12.57c) and all months
  (+12.07c / +11.35c / +14.23c), ATP +12.52c and WTA +11.03c. This filter
  table allows another entry on the same ticker after 60 minutes; the live bot
  skips those 30 repeats, so the live-compatible result is 858 trades,
  +11.85c average, total +$101.70 (see above). Drop 20c+,
  entry 30c or less and 75m+ before close gave 621 trades, +17.00c average,
  total +$105.58, ROI 70.5% (+17.00c in both halves). Drop 25c+ and entry 30c
  or less gave 436 trades, +15.45c average, total +$67.36. The live rule now
  uses the drop 20c+ and entry 30c or less filter (`PAPER_SWING_RULE` v2).
  These results come from the same 68-day sample, and the smaller slices are
  noisy.
- **Exit backtest.** On the earlier 25c / 50c rule, 809 entries with 5-minute
  exit checks and settlement fallback: hold 60 minutes = 59.1% winners, +9.79c
  average net, standard deviation 30.2c, total +$79.17; take profit at +40c =
  61.3% winners, +10.60c average, standard deviation 28.6c, total +$85.75. Take profit at +40c was
  positive in both halves, all months and all four series. Holding every trade
  to settlement = 43.9% winners, +9.67c average, standard deviation 49.5c, total
  +$78.21. A trailing stop gave +7.74c to +8.55c. Cheap entries under 20c did
  slightly better held to settlement (+21.8c vs +19.7c average) but with a lower
  win rate (38% vs 64%) on a small sample (115 trades), so the rule stays simple
  for now.
- **Risk.** This is still a paper test. One bad retirement or late swing can wipe
  out several wins (worst trade in the live-compatible v2 sample -$0.32), the
  live price can move before the next cycle, and the bot only sees signals when
  a cycle runs (about every 5-7 minutes in production). No stop loss is
  deliberate: the backtest shows a stop loss cuts the edge. Do not raise size
  until a forward sample shows the same edge after real fills.

## Kalshi API endpoints for tennis

The bot reads every public Kalshi Trade API v2 endpoint that carries tennis data:

| Endpoint | What it gives | Where it is used |
| --- | --- | --- |
| `GET /search/filters_by_sport` | Tennis competitions and scopes | Series discovery |
| `GET /series?category=Sports&tags=Tennis` | Every tennis series (about 150) | Series discovery (cached 6 h) |
| `GET /events?with_nested_markets=true&with_milestones=true` | Matches, markets, milestones, start time, round, tournament, competition, competitor ID | Match and futures refresh, settlement, live status |
| `GET /markets` | Markets, prices, volume, open interest, result | Prices, settlement, elo seed |
| `GET /markets/{ticker}` and `GET /markets/{ticker}/orderbook` | Single market and order book | Local Python client |
| `GET /markets/orderbooks` | Visible depth for up to 100 live markets in one call | Board depth column; live bet size cap |
| `GET /markets/candlesticks` | 1-minute candles for up to 100 live markets | 5-minute price swing on the board |
| `GET /markets/trades` | Recent public trades | Trade tape on the live market, rotates every minute |
| `GET /milestones` | Tennis milestones by event or type (`tennis_tournament_singles`) | Attached through events; also available in the Python client |
| `GET /live_data/batch` | Real match status, sets, games, tiebreak, server, advantage | Live status and score line |
| `GET /structured_targets` | Player country and short name from the competitor ID | Player label on the board |
| `GET /historical/markets` | Archived settled matches before the historical cutoff | Elo history seed after the live pages end |

The site Worker runs one request per engine step, so it does not open a WebSocket or
FIX session. Signed portfolio endpoints (`/portfolio/balance`, `/portfolio/positions`,
`/portfolio/fills`) stay optional in the local Python bot.

## Extra data beyond Kalshi

The Kalshi price is the market. The bot also reads free public data for every match.
Six small, capped signals adjust player strength, and the dashboard compares both
players side by side from the same data:

| Signal | Where it comes from | How the model uses it |
| --- | --- | --- |
| Court surface | Tournament name in the Kalshi rules text, then a known-tournament list and the imported tournament table | A player's win rate on this surface against his overall win rate, shrunk by sample size, at most ±0.35 logit |
| Form and fatigue | Dated results in the database, from the Kalshi history seed and every settlement | Last 10 results give a small form shift (form rate against career rate, at most ±0.15 logit, needs 5 results). Matches in the last 14 days: each match above 4 costs 0.12 logit, up to 0.36 |
| Surface serve | Match archive serve statistics for this surface against the player's career rate | Serve points won on this surface against the career rate, shrunk, at most ±0.15 logit (needs 8 matches and 100 serve points on the surface) |
| Injury or withdrawal | BBC Sport and Google News tennis headlines | A named player in an injury or withdrawal story loses 0.35 logit for 21 days |
| Head-to-head | Match archive (season keyed, summed) | Three meetings or more move strength toward the better record, at most ±0.2 logit |
| Ranking and profile | Match archive player profiles | Rank, ranking points, country, height, hand and age are shown in the match comparison |

Each priced match also carries a **match data** comparison for both players:
ranking, ranking points, country, age, height, hand, career and surface win-loss
records, last 10 results and streak, rest days, matches in the last 14 days, serve
numbers (serve points won, first serve in, first serve won, second serve won, ace and
double-fault rate, break points saved, games and minutes per match, straight-set win
rate, deciding-set rate), injury and news headlines, the head-to-head record, and the
live score when the match is in play. The archive stores these numbers in
`player_stats` per player, tour, season and surface, and head-to-head in
`h2h_season`; the season is part of the key, so a file can be read again without
doubling any count.

A player with no extra data is priced by Elo alone, exactly as before. The dashboard
shows the real coverage: how many live singles markets have a known surface, and how
many priced markets an extra signal moved.

Sources, shown on the dashboard too:

- [Tennis match archive](https://github.com/Aneeshers/tennis-sackmann-archive), an
  archival mirror of Jeff Sackmann's ATP/WTA data, CC BY-NC-SA 4.0. Paper trading is
  non-commercial use. The mirror's 2026 results stop in May 2026, so the surface record
  is a long-run record, not a count of this season's matches.
- [BBC Sport tennis feed](https://feeds.bbci.co.uk/sport/tennis/rss.xml), headlines and
  links only.
- Google News tennis RSS searches (injury and withdrawal search, plus ATP/WTA headlines
  from the last 3 days), headline links only.
- [Live Tennis API](https://livetennisapi.com) (optional), live match status and score
  line when `LIVETENNIS_API_KEY` is set.

The engine reads one archive file per step (`/api/enrich`), so the Worker's outbound
call budget holds. Six files cover both tours for this year and the two before it.
Each file is applied once per version (`season2_*` settings); the keyed upserts make
a repeated read safe: counts are replaced, not added. `/api/enrich` reserves enough of
the 19 outbound requests for the extra-data reads and writes; if a step runs out of
room, it defers the news or archive work to the next step instead of going over the
cap.

## Honest limits

- **No result is guaranteed.** The model can be wrong; the bot is built to record and
  measure that, not to promise wins.
- **Live status comes from Kalshi live data, with a clock fallback for display.**
  Kalshi milestones give the start time, and `GET /live_data/batch` gives the real
  match status and score. If live data is missing, the clock window still marks a
  match live on the board, but the bot does not open a new live bet without a
  confirmed source and a fresh price. The optional `LIVETENNIS_API_KEY` is a last
  fallback score source.
- **Kalshi lists no tennis match markets in some weeks.** When that happens the live
  card says zero and the bot places no bets. It polls every 60 s until markets appear.
- **Surface is unknown for many lower-tier events.** The archive and the known list do
  not name every ITF and Challenger venue, so those matches get no surface adjustment.
  The dashboard shows the count instead of guessing.
- **In-play prices can be stale and thin.** Live series are refreshed every minute, but
  the Kalshi price can move before the next read. The live edge rule (6c) and smaller
  stake cap (4%) allow for that. Without a score feed, the bot cannot see a retirement
  or an injury inside the match; those flags still come from news.
- **In-play swing results are from a backtest.** The 25c drop / 30c entry /
  90-minute hold rule looked positive in 69 days of 1-minute Kalshi quotes
  across ATP, WTA, Challenger and ITF singles, but fills are simulated
  at the bid/ask with the fee formula, and a live cycle can miss a signal or
  exit late.
  The rule is one contract and paper only; it can lose money and has no stop loss.
  The bot is now in-play only, so all new bets come from this rule; live
  high-favorite and live score entries are logged on paper only.
- **Some markets stay unpriced.** A player with no settled Kalshi match, or a doubles
  pair, cannot be priced: the model leaves it `—` and never bets on it. Paper loggers
  still record singles and doubles. The dashboard
  shows how many live singles markets are priced, how many wait for a rating, and how
  many doubles are left out. In December 2026 that was about 81% of singles markets.
- Paper fills use the live ask price plus the Kalshi fee formula (7% × p × (1−p), rounded
  up to a cent). Real fills can be worse.

## BTC 15-minute paper bets (KXBTC15M)

Kalshi lists one Bitcoin up/down market every 15 minutes in the `KXBTC15M`
series. The strike is the 60-second average of the CF Benchmarks BRTI before
the window opens; the market pays YES when the same 60-second average before
the close is at least the strike (a tie counts as YES). Trading runs around the
clock. The taker fee is the same quadratic formula (7% × p × (1−p) per
contract, rounded up to a cent), about 2c at 50c and 1c at 90c.

Research (full sample: 6,017 settled windows, 19 Oct-21 Dec 2026, 1-minute
Kalshi quotes and Coinbase BTC-USD candles):

- The market is liquid and close to fair. Buying YES at the ask at a random
  minute and holding to settlement lost about 2-5c per contract after the
  spread and fee.
- The spot vs strike model with realised volatility was slightly worse than
  the market mid (Brier 0.1660 vs 0.1634). The old rule (buy the best model
  edge of at least 3c) placed 5,045 bets and lost 1.79% after fees; it lost
  6.87% on the last 40% of the sample. Lowering the threshold to 0-2c did not
  make it profitable.
- Late entry worked better than entry at the open. In the last 2-3 minutes,
  buying YES when the market mid was at least 92c and the ask was at most 95c
  gave 352 bets, 96.6% wins, +$17.02 on $662.98 staked (+2.57% ROI after
  fees), t=2.52. The first third (Oct 19-Nov 9) made +3.54%, the second
  (Nov 9-30) +2.45% and the third (Nov 30-Dec 21) +1.71%. A 1c worse fill
  still gave +1.51%. Losses are rare (12 of 352) but large compared with the
  gain on a win: about -$1.89 against +$0.12 at a 94c ask. The sample is only
  nine weeks, so this is a forward paper test, not a proven edge.

The bot runs this as a forward paper test (`btc15m_late_favorite_v2`): one bet
per window, max 4 open; entry only around the last 2-3 minutes (1.5-3.1 minutes
left so the minute tick catches both checks); ask 5-95c, market mid at least
92c, spread 4c or less; whole contracts worth at least $1. The stake target is
10% of available cash (about $2 at $20, $10 at $100), so bet size grows with
the bankroll. The side is always YES and every bet holds to settlement. `model_prob` and
`score_prob` both hold the market mid chance of YES at entry. Settlement uses
the normal open-bet sweep, and the result feeds the BTC learning stats. The
source is the Kalshi open market; the bot no longer reads Coinbase spot or
candles for entry.

## Dashboard

The dashboard is `web/index.html` locally and `site/public/index.html` on the site;
the live price board is `site/public/board.html`.

- Equity curve, cash, realized and unrealized P&L, win rate.
- Open bets marked to the current price, plus closed bets, including ones sold early.
  Live bets carry a LIVE badge; the live card and board show live matches and the
  score line when the score feed is on.
- Rating coverage: how many live singles match markets are priced, how many still wait
  for a rating, how many doubles are left out, and how many series the Elo seed finished.
- "Model vs market" table for every tennis market the bot prices.
- **Match data** card: both players for every priced match, live matches first, with
  ranking, ranking points, country, age, height, hand, surface and career win-loss,
  last 10 results, rest days, 14-day match count, serve numbers, head-to-head, live
  score, model price and the signals that moved the model.
- **Player news** card: newest headlines that name a player in the data, with the
  source link and an injury or withdrawal tag.
- **Extra data** card: tournaments with a known surface, player profiles, surface
  records, player-season stat lines, head-to-head pairs, injury flags, and the priced
  markets an extra signal moved, with the size and direction of each shift. Sources
  and licences are printed under the table.
- Calibration bars (model probability vs observed rate, with the market price in the
  tooltip), model Brier score, market Brier score and the fitted skill weight (raw,
  t-stat and sample size).
- Analyst bet learning: calibration of settled analyst bets (tilted model chance vs
  score-only chance vs real win rate), strategy results (settled count, average score
  chance, average model chance, real win rate, profit and ROI) and tilt buckets
  (≤ -5c, -5c to 0, 0, 0 to +5c, +5c or more), so the bot shows which strategy and
  which strength tilt work best. Sold bets (early take-profit exits) count for profit
  only, not for the win chance check. `/api/state` returns `analyst_calibration`,
  `strategy_stats`, `tilt_buckets` and `learning.analyst_samples`,
  `learning.analyst_brier`, `learning.analyst_score_brier`.
- BTC 15-minute learning: calibration of settled KXBTC15M bets (market chance
  at entry against the real win rate), results per strategy (`btc_late_fav_yes`,
  plus old `btc_spot_edge_yes` / `btc_spot_edge_no` rows) with profit and ROI.
  BTC bets are kept apart from the tennis analyst stats. `/api/state` returns
  `btc_stats`, `btc_calibration` and `learning.btc_samples`, `learning.btc_brier`,
  `learning.btc_market_brier`.
- Pause / resume, activity log, CSV export of bets and predictions.
- **Live Kalshi data** card: current bid, ask, mid, last price, volume, open interest and
  model probability for every active tennis match market, plus the tournament markets.
  `GET /api/live` returns a compact JSON feed for the board and card. Add `?full=1`
  for the full rows with the two-player matchup object.
- The card and the engine call the same function (`app/pricing.py` locally,
  `site/pricing.js` on the site) to read prices and to make model probabilities, so the
  two can never show different numbers for one market.

## Deploy the site

The site lives in `site/` and is a Cloudflare Worker plus static files. It keeps
its state in Neon Postgres when the site has a `DATABASE_URL` secret (Sites →
Secrets). Without the secret it uses its D1 binding `DB`, which preview and
production still have. The Worker talks to Postgres over Neon's HTTP SQL endpoint,
so it needs no npm package.

```
site/manifest.json       Worker entrypoint, module list and assets folder
site/worker.js           routes: Kalshi reads, live feed, state, tick, CSV export
site/kalshi.js           read-only Kalshi client with the call budget
site/feed.js             series discovery and per-series snapshots in the database
site/config.js           rules and constants, the same values as app/config.py
site/db.js               tables and storage: Neon Postgres over HTTP, D1 fallback
site/pricing.js          the one price reader plus futures strength
site/model.js            Elo, provisional skill, market-prior win probability, skill fit and the bet rule
site/livefeed.js         live window, optional live score feed and player matching
site/live.js             the one-request engine step: load, price, settle, seed, trade, write
site/feed.js             group cached markets into match events
site/trading.js          exit mark and decision: every current bet holds to settlement
site/state.js            dashboard state, CSV export, health
site/test_engine.mjs     runs the engine against real Kalshi data on node:sqlite
site/public/             index.html (dashboard), board.html, dash-*.js, board.js, CSS
site/site-id.txt         the site id (not in git)
.github/workflows/       tick.yml: 1-minute pinger for /api/tick, separate 5-minute enrich loop
```

Steps:

1. Deploy the site from the Freebuff Sites panel with manifest path
   `site/manifest.json`. Add the `DATABASE_URL` secret to production under
   Sites → Secrets so the Worker uses Neon Postgres. Preview and production still
   have a D1 database named `DB` as a fallback. The engine creates its tables on
   the first request.
2. Deploy to preview first and open
   `https://kalshi-tennis-board-zyqsta-preview.freebuff.site/`. A cold site prices
   `0` markets at first; the engine fills in the series snapshots and the Elo history
   a few series per step.
3. When the preview is good, deploy to production and publish it.
4. Check `…/api/health`: `ok` is true when a cycle ran in the last 5 minutes, and it
   reports how many markets are priced and how many still wait for a rating.

To test the engine without deploying, run it against the real Kalshi API. The test
uses `node:sqlite` in place of D1, so it needs Node 22 or newer and no install:

```bash
node site/test_engine.mjs
node site/test_priority0.mjs
```

## The engine on the site

The Python bot needs a process and a file. A Site has neither: it runs a Worker for
a request and nothing in between. So the `site/` modules are a port of
`app/engine.py`, `app/pricing.py`, `app/strategy.py` and `app/ratings.py` that keep
their state in Neon Postgres (or D1 without the secret) and run one **step** per
request, at most once a minute. One request holds an atomic database lease for the
step. Each bet debit and each closing credit has a unique event key in the ledger,
so a retry cannot add a duplicate ledger row.

1. Read futures markets (KXATP, KXWTA) and turn the prices into player strength.
2. Settle open paper bets and stored predictions. An active market carries the outer
   deadline in `close_time` (often a week out) and the expected match end in
   `expected_expiration_time`; the price reader uses the expected end for the live
   window. Settlement does not wait for that time: each step reads the newest
   settled markets of three series. Series with open bets have their own rotation and
   go first, with Kalshi calls reserved for them, and every result found settles,
   including matches that ended early.
3. Seed Elo from settled tennis results: two series per step, three pages of 1,000
   settled markets each, taken from the calls the price refresh leaves free. Series
   with unrated open matches go first, and each series keeps its page cursor so the
   next step reads deeper history.
4. Close legacy bets that have no calibrated model version (sell at the live bid or
   void and return the stake). Recalibrate stored predictions if the fit changed.
5. Track each open bet's last and peak exit price. All versioned bets hold to
   settlement; only legacy bets with no model version are closed early (step 4).
6. Fit the skill weight on resolved predictions and price every open match with the
   same `quote()` and model as the board, then place paper bets: pre-match favorites
   priced 70c to 90c, model probability of 60% or more, net edge of -2c or more
   after the Kalshi fee, flat 1 contract, at most 40 open bets, one pre-match bet
   plus one live bet per match, any time before the match starts or while it is
   live. Live matches go first and
   pre-match bets leave $5 cash free for live bets. Record the closing line value
   of each pre-match bet.
7. Write a bankroll snapshot and the activity log.
8. Read the extra data when it is due: the tennis news feeds every 30 minutes, one
   archive file per step. Each archive file is applied once per version, with
   season-keyed upserts that replace the old rows instead of adding to them.

Same rules, same prices, same $20 paper bankroll as the local bot. What is
different on the site, and why:

- **Paper-only logs.** Two logging-only rules sit beside the bets and never change
  bets, stakes or the ledger. `live_addon_30m_70_79_d10` freezes the pre-match
  70-79c favorite and logs a hypothetical 1-contract YES buy at the first live ask
  after 30 minutes that is 10c below the pre-match mid while the live mid is at
  least 50c. `prematch_fav_ask_50_74` logs a hypothetical 1-contract YES buy at
  the real ask when a pre-match singles favorite's YES ask is 50-74c.
  `prematch_fav_ask_50_74_doubles` runs the same rule on doubles pairs. These
  settle with the match result in `paper_addons`, write a line to the activity
  log, and add no ledger row. `set1_challenger_spread5` is a paper-only Set 1 logger for ATP
  Challenger. It reads the set-winner feed separately from the match feed and
  logs one 1-contract paper row per match at the first pre-match quote with a
  two-sided market, spread 5c or less and quote age 120s or less. The fair chance
  comes from the match moneyline de-vig, converted to a Set 1 chance. The row
  stores the pick (player and YES/NO), fair chance, real ask, real fee, EV after
  fee and later the outcome and paper P&L. `set1_challenger_underdog_20_34` also
  logs the favorite YES side when the Set 1 underdog mid is 20-34.9c. The set
  feed never enters the bet loop, so it cannot change bets, stakes or the ledger.
  Download all paper rows at `/api/export/paper_addons.csv`.
  `live_fav_drop20_hold_v1` is a paper-only Gulin logger. It freezes the
  pre-match favorite (higher mid, at least 50c) before the start, then logs a
  hypothetical 1-contract YES buy at the first confirmed live quote where the
  ask is at least 20c below the pre-match mid, at most 60c, with spread 5c or
  less. The row holds to settlement, writes one activity log line, and adds no
  ledger row. It tests the Gulin pattern on all singles matches.
  `live_fav_drop20_hold_doubles_v1` runs the same Gulin rule on doubles pairs with
  the same filters, so the pattern can be tested on doubles on paper first.
  `paper_live_snapshots` is a paper-only live snapshot logger for ATP, WTA,
  Challenger and ITF singles. Once per cycle it saves one row per live match
  in its own table: the score (sets, games, points, tiebreak, server,
  advantage), serve stats for both players and both live match prices (bid,
  ask, mid, last). It keeps 30 days of rows and never places a bet or changes
  the ledger. Use it to test the break-back and momentum-swing ideas on paper.
  Download it at `/api/export/paper_live_snapshots.csv`.
  `prematch_underdog_stats_v1` is a paper-only pre-match underdog logger. It
  logs one contract YES on a singles underdog priced 20-45c when the underdog
  has a surface win rate of 55%+ (5+ matches) or recent form of 60%+ in the
  last 5+ matches. It holds to settlement and never touches the ledger.
  `live_score_winprob_v1` is a paper-only live model logger. It turns the live
  score and each player's serve rates into a point -> game -> set -> match win
  chance, blends live serve stats with the pre-match rate, then logs the best
  side when the edge after the real fee is at least 2c with a fresh live quote
  and spread of 8c or less. It holds to settlement, logs one line, and never
  places a bet or touches the ledger.
- **Underdog backtest.** `node site/backtest_underdogs.mjs [csv]` runs the
  Valuebetennis season file with Pinnacle closing odds. It builds surface and
  form records from earlier days only. On the 2026 file all underdog filters
  lost at closing odds: all underdogs -10.1% ROI over 48,065 bets, and the best
  filter (25-45c, stat edge, favourite not hot) still lost -4.8% over 3,950
  bets. The paper underdog logger is a forward test, not a proven edge.
- **Long-run odds backtest.** `node site/backtest_history.mjs` runs the old
  pre-match rules on 2002-2019 Bet365 odds (ATP and WTA), 2004-2019 Pinnacle
  odds, and 2021-2026 Valuebetennis odds (about 610,000 match sides). All
  sources lost: favourite 70-90% ROI was -3.4% (n=29,108), -0.3% (n=25,410),
  -3.1% (n=68,837) and -3.6% (n=87,444); underdog 20-45% ROI was -10.2%
  (n=52,324), -5.1% (n=44,309), -7.9% (n=130,534) and -9.0% (n=161,796).
  Every underdog year lost. Pinnacle favourite 70-90% was near break-even
  before fees (-0.3%) but still negative, so it is not a proven edge. Free match
  odds start in 2000 for ATP and 2007 for WTA; no historical in-play odds exist
  for the 1990s. A separate score check on 205,988 matches from 1990-2026 found
  the higher-ranked player came back after losing set one 29.0% of the time
  (1990s 29.4%, 2000s 28.7%, 2010s 29.3%, 2020s 28.1%). That is stable, but it
  is not a profit test without live prices.
- **Exit policy tests.** `site/exits.js` compares hold-to-settlement with take
  profit at +15c, exit when the live model drops 12 points, and hold only while
  the model gives 80%+. It uses the bid for sells and charges both fees, so the
  comparison is honest. `node site/backtest_exits.mjs` runs it on the 1-minute
  Kalshi candle file (4,034 settled matches with candles, 3,938 live favorite
  entries). Hold was least bad at -2.20c per contract; take profit was -3.29c,
  model exit -3.77c, and hold only at 80%+ -3.72c. The same ranking held in
  both halves of the sample. Entry at the high-favorite ask has negative edge,
  so early exits do not fix a weak entry. Current bets still hold to
  settlement; early exits are tested on paper first.

- **Storage: Neon Postgres.** With the `DATABASE_URL` secret, every query goes to
  Neon over its HTTP SQL endpoint. A batch of writes is one HTTP transaction, so a
  step stays well inside the Worker request limit. Neon has no row-write limit
  (Free plan: 1 GB storage, 100 CU-hours of compute and 5 GB of transfer a month).
  The database is the same one the local bot uses, so the site and the local bot
  share bets, predictions and ratings; run only one of them at a time.
  Without the secret, the engine falls back to D1. The Workers Free plan allows
  100,000 rows written per day there, so the engine still keeps its counters in one
  JSON settings row, checks the prediction table every 60 minutes, and writes only
  rows whose price, model probability or match details changed.
- **One step per request, driven from outside.** Sites has no cron and no daemon.
  `.github/workflows/tick.yml` keeps a loop that calls `GET /api/tick` at :05 past
  every minute, and a second job calls `GET /api/enrich` for one extra-data file
  every 5 minutes. A page view or the dashboard poll also runs a step. GitHub can
  delay a scheduled job and turns
  the schedule off after 60 days without repo activity; open the Actions tab and
  re-enable it if that happens.
- **One Worker invocation has a budget of about 20 outbound requests, and Kalshi
  calls, Neon HTTP sends, the score feed and archive files count the same.** The
  engine tracks all of them together and caps one request at 19 outbound
  requests: at most 14 Kalshi calls (futures, live series price refreshes,
  settlement, seed) with the rest reserved for the Neon reads and writes of the
  step and the route. Stale live series refresh first and use the remaining call
  budget; quiet series rotate inside the refresh limit. Database sends, score and archive
  reads also stop at the same 19-request cap. A cycle locks with a database lease and releases the lock
  in its final write transaction, so a retried or overlapping request cannot
  double-write bets or ledger rows. The `/api/state` and `/api/tick` responses
  carry `x-db-sends` and `x-kalshi-calls` headers, and a 502 body carries both
  counts, to show what was used.
- **Legacy closes are paper too.** Only open bets with no model version are closed
  early: the bot sells them at the live bid (paying the same fee formula) or voids
  them and returns the stake. Current versioned bets hold to settlement.
- **The Elo history seed is incremental.** The local bot replays about 25,000 settled
  markets at start-up. The site reads 2 series per step, 3 pages of 1,000 settled
  markets each, and then walks into older pages. Some ITF series hold only a short
  history, so a few players keep a provisional rating from one to four matches.
- **No real account link.** `KALSHI_KEY_ID` and `KALSHI_PRIVATE_KEY_PATH` are not used
  on the site; the account card stays hidden.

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

### The published site

Sites has no cron, so the published engine is driven from outside:

- `.github/workflows/tick.yml` starts `GET /api/tick` at :05 past every minute, so a
  fresh 1-minute candle is ready and cycles are about 60 s apart. `GET /api/enrich`
  runs in a separate job every 5 minutes and never delays a trading cycle. GitHub can
  delay a schedule, and it turns the schedule off after 60 days of repo inactivity;
  open the Actions tab and re-enable it if that happens.
- The dashboard polls `/api/state` every 60 seconds and the live card polls `/api/live`
  every 60 seconds (every 5 minutes while the tab is hidden). The Worker shares one
  in-flight feed between both routes and caches it for 45 seconds, so one load does
  not build the feed twice. Each poll runs an engine step when the 50-second gate is open.
- To cut Neon transfer, cached series rows keep only the fields the engine reads, the
  model cache lasts 5 minutes, `/api/live` leaves out the full matchup rows,
  `/api/state` trims its matchup, history, log and equity curve limits, and the
  dashboard polls at the slower rate above.

`/api/tick` returns the health object plus the priced, unrated and open market counts,
so a pinger log shows coverage growing.

## Optional: link your Kalshi account (read-only)

Set `KALSHI_KEY_ID` and `KALSHI_PRIVATE_KEY_PATH` (PEM file) to show your real balance and
position count on the dashboard. The key is only used for signed GET requests. Keep the
key file out of git.

## Settings

All are environment variables; defaults in `app/config.py` and `site/config.js`.

| Variable | Default | Meaning |
| - | - | - |
| `STARTING_BANKROLL` | 20 | Paper bankroll in dollars |
| `PORT` | 3000 | Web port |
| `KALSHI_ENV` | prod | `prod` or `demo` |
| `BOT_POLL_SECONDS` | 60 | Dashboard poll interval |
| `MIN_EDGE` | -0.02 | Minimum net edge (after fee) to bet |
| `MIN_PRICE` / `MAX_PRICE` | 0.70 / 0.90 | Allowed pre-match price range |
| `MIN_MODEL_PROB` | 0.60 | Minimum model probability on the chosen side |
| `FLAT_CONTRACTS` | 1 | Flat contracts per bet |
| `KELLY_FRACTION` | 0.00 | No Kelly sizing |
| `MAX_STAKE_FRACTION` | 0.00 | No percent-of-equity sizing |
| `MAX_OPEN_BETS` | 40 | Concurrent open bets |
| `LIVE_MIN_EDGE` | -0.03 | Minimum net edge (after fee) for a live bet |
| `LIVE_HIGH_FAV_MID` / `LIVE_HIGH_FAV_MAX_ASK` | 70 / 95 | Live favorite mid and maximum ask in cents |
| `LIVE_HIGH_FAV_MAX_SPREAD` | 12 | Maximum live bid-ask spread in cents |
| `LIVE_STARTED_MIN_MINUTES` | 5 | Minutes past start_time before the start-time source counts as live |
| `LIVE_MAX_STAKE_FRACTION` | 0.00 | No percent sizing; live stake is flat 1 contract |
| `LIVE_MAX_OPEN` | 25 | Concurrent live bets |
| `LIVE_CASH_RESERVE` | 5.00 | Cash kept free for live bets when placing pre-match bets |
| `LIVE_WINDOW_MINUTES` / `LIVE_GRACE_MINUTES` | 210 / 30 | Live window before and after the expected match end |
| `LIVE_SERIES_TTL` | 45 | Price cache for a series with a live match (seconds) |
| `LIVE_PREDICT_SECONDS` | 300 | Store live predictions every 5 minutes |
| `LIVETENNIS_API_KEY` | (empty) | Optional Live Tennis API key for live status and scores |
| `LIVE_FEED_TTL` | 900 | Seconds between live score feed reads |
| `HOLD_TO_SETTLEMENT` | true | Hold every current bet to settlement |
| `TAKE_PROFIT_RETURN` / `TAKE_PROFIT_MIN` | null / null | Disabled |
| `TRAILING_START` / `TRAILING_GIVEBACK` | null / null | Disabled |
| `STOP_LOSS_RETURN` / `HOLD_EDGE` | null / null | Disabled |
| `SKILL_PRIOR_VAR` | 1.0 | Prior variance that shrinks the skill weight toward zero |
| `SKILL_MIN_SAMPLES` | 60 | Resolved outcomes needed before a skill fit is used |
| `MAX_MODEL_SHIFT` | 0.02 | Maximum distance between model and market price |
