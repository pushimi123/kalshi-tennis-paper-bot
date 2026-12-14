// Rules and constants for the paper-bet engine. These match app/config.py.

export const STARTING_BANKROLL = 20.0;

export const MIN_EDGE = 0.07;
export const MIN_PRICE = 0.1;
export const MAX_PRICE = 0.85;
export const KELLY_FRACTION = 0.25;
export const MAX_STAKE_FRACTION = 0.05;
export const MIN_STAKE = 0.5;
export const MAX_OPEN_BETS = 5;
export const MIN_MINUTES_TO_CLOSE = 240;
export const MIN_VOLUME_CONTRACTS = 1;

// Exit rules: a paper position is sold before the result when it hits a stop,
// or when it is well in profit and the model no longer sees an edge.
export const TAKE_PROFIT_RETURN = 0.25; // +25% of the money at risk
export const STOP_LOSS_RETURN = 0.4; // -40% of the money at risk
export const HOLD_EDGE = 0.05; // still 5c of edge: hold, do not sell

export const BETA_DEFAULT = 1.0;
export const ELO_K = 24;
export const ELO_START = 1500;
export const ELO_MIN_MATCHES = 5;
export const ELO_BLEND = 0.65;

export const BOT_POLL_SECONDS = 60;
export const CYCLE_SECONDS = 55; // one trading step per minute
export const PREDICT_SECONDS = 600; // rewrite the prediction table at most every 10 min
export const SNAPSHOT_SECONDS = 600;
export const MAX_SETTLE_EVENTS = 3;
export const LOG_KEEP = 200;
// History seed: a few series per step, each with a few pages of settled markets,
// so full pricing coverage arrives in minutes instead of hours.
export const SEED_PAGES = 3; // pages of 1000 settled markets per series
export const SEED_SERIES_PER_STEP = 2;
export const SEED_MIN_BUDGET = 3; // calls that must be left before the seed starts
export const SEED_TTL = 7 * 24 * 3600; // reseed a series once a week
export const MAX_REFRESH_PER_CALL = 6; // series price refreshes per step
export const TICK_SECONDS = 300; // external pinger period
