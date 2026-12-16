// Rules and constants for the paper-bet engine. These match app/config.py.

export const STARTING_BANKROLL = 20.0;

// Edge is net of the trading fee: model probability minus price minus fee.
export const MIN_EDGE = 0.05;
export const MIN_PRICE = 0.1;
export const MAX_PRICE = 0.85;
// Conviction filter: only bet when the model gives the chosen side at least
// 65%. Bets on coin-flip prices (40c to 55c) are skipped. In the ledger the
// 65%+ bets won and the low-probability bets lost.
export const MIN_MODEL_PROB = 0.65;
export const SKIP_PRICE_MIN = 0.4;
export const SKIP_PRICE_MAX = 0.55;
// High-conviction stake: half Kelly, capped at 8% of equity per bet.
export const KELLY_FRACTION = 0.5;
export const MAX_STAKE_FRACTION = 0.08;
export const MIN_STAKE = 0.5;
export const MAX_OPEN_BETS = 25;
// Pre-match bets open at any time before the match starts. The live window
// (LIVE_*) takes over near the expected end of the match.
export const MIN_VOLUME_CONTRACTS = 1;

// Exit rules: a paper position is sold before the result when it hits a stop,
// when it is well in profit and the model no longer sees an edge, or when the
// price momentum and the edge have both gone.
export const TAKE_PROFIT_RETURN = 0.25; // +25% of the money at risk
export const TAKE_PROFIT_MIN = 0.05; // momentum take profit needs at least +5%
export const STOP_LOSS_RETURN = 0.6; // -60% of the money at risk
export const HOLD_EDGE = 0.05; // still 5c of edge: hold, do not sell
// Hard trailing stop: once the position was up TRAILING_START, sell when it
// gives back TRAILING_GIVEBACK of return from its peak.
export const TRAILING_START = 0.2;
export const TRAILING_GIVEBACK = 0.1;

// The model probability starts from the market price and adds a small skill
// tilt. The tilt is fitted on resolved predictions and shrunk toward zero, so
// a small or noisy sample cannot create a large made-up edge.
export const SKILL_PRIOR_VAR = 1.0; // prior variance of the skill weight
export const SKILL_MIN_SAMPLES = 60; // resolved outcomes before a fit is used
export const SKILL_WEIGHT_MAX = 2.0;
export const MAX_MODEL_SHIFT = 0.12; // model stays within 12c of the market
// Bets placed with this model version follow the calibrated rules. Older open
// bets have no version and are closed as legacy fake-edge bets.
export const MODEL_VERSION = "calibrated-market-skill";

export const BETA_DEFAULT = 1.0;
export const ELO_K = 24;
export const ELO_START = 1500;
export const ELO_MIN_MATCHES = 5;
export const ELO_BLEND = 0.65;

// Extra data beyond the Kalshi price. Each signal moves the player strength by
// a small number of logit units, and every weight is capped.
export const CONTEXT_SURFACE_MIN_MATCHES = 8; // surface record needed before it counts
export const CONTEXT_SURFACE_WEIGHT = 0.5;
export const CONTEXT_SURFACE_CAP = 0.35;
export const CONTEXT_FATIGUE_FREE = 4; // matches in 14 days with no penalty
export const CONTEXT_FATIGUE_PER_MATCH = 0.12;
export const CONTEXT_FATIGUE_CAP = 0.36;
export const CONTEXT_INJURY_PENALTY = 0.35;
export const CONTEXT_INJURY_DAYS = 21;
export const CONTEXT_H2H_MIN = 3;
export const CONTEXT_H2H_WEIGHT = 0.25;
export const CONTEXT_H2H_CAP = 0.2;
export const CONTEXT_FATIGUE_DAYS = 14;
export const CONTEXT_FORM_LIMIT = 10;
export const CONTEXT_HISTORY_DAYS = 120; // recent results kept for form and fatigue
// Form signal: last-10 win rate (dated results) against the player's long-run
// win rate. Needs a few recent results before it counts.
export const CONTEXT_FORM_SIGNAL_MIN = 5;
export const CONTEXT_FORM_SIGNAL_WEIGHT = 0.3;
export const CONTEXT_FORM_SIGNAL_CAP = 0.15;
// Serve signal: serve points won on this surface against the player's overall
// serve points won. Needs a real surface sample before it counts.
export const CONTEXT_SERVE_MIN_MATCHES = 8;
export const CONTEXT_SERVE_MIN_POINTS = 100;
export const CONTEXT_SERVE_WEIGHT = 0.25;
export const CONTEXT_SERVE_CAP = 0.15;

// Extra-data refresh. One season file per step, so the Worker call budget holds.
export const ENRICH_ARCHIVE_YEARS = 3; // current year and the two before it
export const ENRICH_CALLS_PER_STEP = 2;
export const ENRICH_MIN_BUDGET = 6;
export const ENRICH_NEWS_TTL = 1800; // seconds between tennis news reads
export const ENRICH_NEWS_DAYS = 21;

// Live (in-play) betting. Kalshi keeps a tennis match market active while the
// match is played, and the price moves with the score. The match is in the
// live window from LIVE_WINDOW_MINUTES before its expected end until
// LIVE_GRACE_MINUTES after it. Live bets use the same conviction filter (model
// probability 65% or more, no 40c to 55c coin flips), need a larger edge, keep
// a smaller stake cap and have their own open-bet limit. Live prices move fast
// and fast traders take most of each move, so live stake stays at 4%.
export const LIVE_WINDOW_MINUTES = 210;
export const LIVE_GRACE_MINUTES = 30;
export const LIVE_MAX_MINUTES_AFTER = 360;
export const LIVE_MIN_EDGE = 0.06;
export const LIVE_MAX_STAKE_FRACTION = 0.04;
export const LIVE_MAX_OPEN = 12;
export const LIVE_MIN_VOLUME_CONTRACTS = 5;
export const LIVE_SERIES_TTL = 45; // seconds between refreshes for a live series
export const LIVE_MAX_PRICE_AGE_SECONDS = 120; // live bets need a confirmed score and a price no older than this
export const LIVE_PREDICT_SECONDS = 300; // store a live prediction every 5 min
export const LIVE_FEED_TTL = 900; // score feed cache; free plan allows 100 calls/day
// Older low-conviction live bets used closer exits: take profit at +15% and a
// trail from +12% with a 7-point giveback. New high-conviction bets (65% or
// more) hold to settlement; these levels only apply to old open bets.
export const LIVE_TAKE_PROFIT_RETURN = 0.15; // +15% of the money at risk
export const LIVE_TRAILING_START = 0.12; // trail arms at +12%
export const LIVE_TRAILING_GIVEBACK = 0.07; // sell after giving back 7 points

// Kalshi live extras. Milestones and live data give the real match status and
// score. Order books give the visible depth, candles give the price swing and
// structured targets give the player identity.
export const KALSHI_LIVE_TTL = 45; // seconds between Kalshi live score reads
export const KALSHI_BOOK_TTL = 45; // seconds between order book reads
export const KALSHI_DEPTH_CENTS = 5; // depth counted within this many cents of the best price
export const KALSHI_CANDLE_MINUTES = 5; // price swing window in minutes
export const KALSHI_CANDLE_TTL = 60; // seconds between candlestick reads
export const KALSHI_TRADES_TTL = 60; // seconds between trade tape reads
export const KALSHI_TARGETS_TTL = 6 * 3600; // seconds between player identity reads

export const BOT_POLL_SECONDS = 60;
export const CYCLE_SECONDS = 55; // one trading step per minute
export const CYCLE_LOCK_SECONDS = 180; // lease for the atomic cycle lock (released at step end)
export const PREDICT_SECONDS = 3600; // check the prediction table every 60 min (only changed rows are written)
export const SNAPSHOT_SECONDS = 600;
export const LOG_KEEP = 200;
// History seed: a few series per step, each with a few pages of settled markets,
// so full pricing coverage arrives in minutes instead of hours.
export const SEED_PAGES = 3; // pages of 1000 settled markets per series
export const SEED_SERIES_PER_STEP = 2;
export const SEED_TTL = 7 * 24 * 3600; // reseed a series once a week
export const TICK_SECONDS = 300; // external pinger period
