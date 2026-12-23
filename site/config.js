// Rules and constants for the paper-bet engine. These match app/config.py.

export const STARTING_BANKROLL = 20.0;

// Market-anchored rules (backtest 2026): no proven edge over closing odds.
// Bet favorites priced 70c to 90c. The model stays close to the Kalshi
// de-vigged price, so the fee can make the net edge slightly negative. Allow
// up to 2c negative after fee to build a larger paper sample. ITF singles are
// allowed only when both players have enough ITF archive matches; doubles are
// blocked.
export const MIN_EDGE = -0.02;
export const MIN_PRICE = 0.70;
export const MAX_PRICE = 0.90;
export const MIN_MODEL_PROB = 0.60;
export const SKIP_PRICE_MIN = 0.4;
export const SKIP_PRICE_MAX = 0.55;
// Base paper stake is 1 contract. The most confident bets stake 2 contracts
// (CONVICT_CONTRACTS) when the model probability is at least
// CONVICT_MIN_MODEL_PROB and the net edge after fee is not negative
// (CONVICT_MIN_EDGE). No Kelly sizing and no percent-of-equity cap.
export const FLAT_CONTRACTS = 1;
export const CONVICT_CONTRACTS = 2;
export const CONVICT_MIN_MODEL_PROB = 0.85;
export const CONVICT_MIN_EDGE = 0.0;
export const KELLY_FRACTION = 0.0;
export const MAX_STAKE_FRACTION = 0.0;
export const MIN_STAKE = 0.0;
export const MAX_OPEN_BETS = 100;
// ITF singles need recent ITF match history for both players before the model
// will price or bet the match. The archive uses season tier 3 for ITF.
export const ITF_SEASON_TIER = 3;
export const ITF_MIN_ARCHIVE_MATCHES = 8;
// Pre-match bets open at any time before the match starts. The live window
// (LIVE_*) takes over near the expected end of the match.
export const MIN_VOLUME_CONTRACTS = 1;

// Holds to settlement. No stop loss, take profit, trailing stop or early sale.
export const HOLD_TO_SETTLEMENT = true;
export const TAKE_PROFIT_RETURN = null;
export const TAKE_PROFIT_MIN = null;
export const STOP_LOSS_RETURN = null;
export const HOLD_EDGE = null;
export const TRAILING_START = null;
export const TRAILING_GIVEBACK = null;

// The model probability starts from the de-vigged market price and allows
// only a tiny (2c max) stats tilt. The old 12c shift created fake edges.
export const SKILL_PRIOR_VAR = 1.0; // prior variance of the skill weight
export const SKILL_MIN_SAMPLES = 60; // resolved outcomes before a fit is used
export const SKILL_WEIGHT_MAX = 1.0;
export const MAX_MODEL_SHIFT = 0.02; // model stays within 2c of the market
export const MARKET_TOLERANCE = 0.001; // model may not oppose the market side
// Bets placed with this model version follow the market-anchored rules. Only
// open bets with no version at all are closed as legacy fake-edge bets.
export const MODEL_VERSION = "market-anchored-live-v4";

export const BETA_DEFAULT = 1.0;
export const ELO_K = 24;
export const ELO_START = 1500;
export const ELO_MIN_MATCHES = 5;
export const ELO_BLEND = 0.65;

// Extra data beyond the Kalshi price. Backtest 2026: raw last-10 form, serve
// and return (overall and by surface) and rank help; surface win-rate delta
// adds near zero; fatigue is weak; injury news is display only.
export const CONTEXT_SURFACE_MIN_MATCHES = 8; // surface sample before it counts
export const CONTEXT_FATIGUE_FREE = 4; // matches in 14 days with no penalty
export const CONTEXT_FATIGUE_PER_MATCH = 0.03; // reduced from 0.12 (backtest)
export const CONTEXT_FATIGUE_CAP = 0.12;
export const CONTEXT_INJURY_DAYS = 21; // display window only
export const CONTEXT_H2H_MIN = 3;
export const CONTEXT_H2H_WEIGHT = 0.5;
export const CONTEXT_H2H_CAP = 0.2;
export const CONTEXT_FATIGUE_DAYS = 14;
export const CONTEXT_FORM_LIMIT = 10;
export const CONTEXT_HISTORY_DAYS = 120; // recent results kept for form and fatigue
// Raw last-10 form: win rate against a 50% baseline (no career-rate shrink).
export const CONTEXT_FORM_SIGNAL_MIN = 5;
export const CONTEXT_FORM_SIGNAL_WEIGHT = 2.5;
export const CONTEXT_FORM_SIGNAL_CAP = 0.75;
// Rank, serve and return strengths. Baselines cancel in the player difference.
export const CONTEXT_RANK_WEIGHT = 0.5;
export const CONTEXT_RANK_MAX = 2000;
export const CONTEXT_RANK_BASELINE = 100;
export const CONTEXT_RANK_CAP = 0.8;
export const CONTEXT_SERVE_MIN_MATCHES = 8;
export const CONTEXT_SERVE_MIN_POINTS = 100;
export const CONTEXT_SERVE_WEIGHT = 1.5;
export const CONTEXT_SERVE_CAP = 0.6;
export const CONTEXT_RETURN_WEIGHT = 1.0;
export const CONTEXT_RETURN_CAP = 0.5;
export const CONTEXT_SURFACE_SERVE_WEIGHT = 0.8;
export const CONTEXT_SURFACE_SERVE_CAP = 0.3;
export const CONTEXT_SURFACE_RETURN_WEIGHT = 0.6;
export const CONTEXT_SURFACE_RETURN_CAP = 0.3;
// Live paper sample: buy YES when a live favorite reaches 70c mid, with ask at
// or below 95c, spread no wider than 12c, and net edge after fee no worse than
// -3c, at 1 contract only. Wide quotes are skipped.
export const LIVE_HIGH_FAV_MID = 70;
export const LIVE_HIGH_FAV_MAX_ASK = 95;
export const LIVE_HIGH_FAV_MAX_SPREAD = 12;
// A match counts as started when Kalshi start_time passed at least this long.
// This is the fallback when Kalshi live_data or a score feed has no score.
export const LIVE_STARTED_MIN_MINUTES = 5;

// Extra-data refresh. One season file per step, so the Worker call budget holds.
export const ENRICH_ARCHIVE_YEARS = 3; // current year and the two before it
export const ENRICH_CALLS_PER_STEP = 2;
export const ENRICH_MIN_BUDGET = 6;
export const ENRICH_NEWS_TTL = 1800; // seconds between tennis news reads
export const ENRICH_NEWS_DAYS = 21;

// Live (in-play) betting. Kalshi keeps a tennis match market active while the
// match is played, and the price moves with the score. The match is in the
// live window from LIVE_WINDOW_MINUTES before its expected end until
// LIVE_GRACE_MINUTES after it. Live bets use only the high-favorite rule above,
// flat 1 contract, a non-negative edge after fee, and a fresh price (<=120 s).
// Research: in-play tennis prices are hard to beat, so live stake stays tiny.
export const LIVE_WINDOW_MINUTES = 210;
export const LIVE_GRACE_MINUTES = 30;
export const LIVE_MAX_MINUTES_AFTER = 360;
export const LIVE_MIN_EDGE = -0.03; // minimum net edge after fee for a live bet
// In-play only: stop pre-match bets and stop live high-favorite bets on the
// main ledger. The live dip swing rule below is the main strategy. Live
// high-favorite and live score rules run as paper loggers only.
export const PREMATCH_BETS_ENABLED = false;
export const LIVE_HIGH_FAV_BETS_ENABLED = false;
// Master switch for all tennis and BTC betting. When false, every open bet is
// cancelled with its stake returned, no new bet opens, and no new paper watcher
// rows are created or triggered. The live snapshot logger keeps collecting data.
// Now on for the heavy-favourite live dip rule only; all old tennis and BTC
// rules are off.
export const BETS_ENABLED = true;
export const PAPER_WATCHERS_ENABLED = false;
// Old rules are kept in the code but disabled. Only the two live dip rules
// (HEAVY_DIP_ENABLED and MODERATE_DIP_ENABLED) open bets.
export const ANALYST_BETS_ENABLED = false;
export const BTC15M_BETS_ENABLED = false;
export const HEAVY_DIP_ENABLED = true;
export const MODERATE_DIP_ENABLED = true;
export const LIVE_MAX_STAKE_FRACTION = 0.0;
export const LIVE_MAX_OPEN = 25;
// Pre-match bets leave this much cash free so live bets can still open.
export const LIVE_CASH_RESERVE = 5.0;
export const LIVE_MIN_VOLUME_CONTRACTS = 5;
export const LIVE_SERIES_TTL = 45; // seconds between refreshes for a live series
export const LIVE_MAX_PRICE_AGE_SECONDS = 120; // live bets need a confirmed score and a price no older than this
export const LIVE_PREDICT_SECONDS = 300; // store a live prediction every 5 min
export const LIVE_FEED_TTL = 900; // score feed cache; free plan allows 100 calls/day
// Paper-mode moderate-dip logger. Logging only: it never places a bet or
// changes the ledger. Track pre-match favourites whose pre-start mid is 90c or
// more. After the match is more than 30 minutes old, log the first live quote
// where the ask is at least 5c below the pre-match mid, the live mid stays at
// least 50c, the spread is 5c or less and the ask is 5-95c. Backtest on 69-day
// Kalshi candles (14,669 matches): 663 triggers, 86.6% win, +2.9% ROI after
// fee. The old 70-79c add-on is paused: its band lost -3.8% ROI on the same
// history (1,451 triggers).
export const PAPER_ADDON_RULE = "live_addon_30m_pre90_d5_hold_v1";
export const PAPER_ADDON_PAUSED_RULES = ["live_addon_30m_70_79_d10"];
export const PAPER_ADDON_BAND_MIN = 90;
export const PAPER_ADDON_BAND_MAX = 100;
export const PAPER_ADDON_AFTER_MINUTES = 30;
export const PAPER_ADDON_DROP_CENTS = 5;
export const PAPER_ADDON_MIN_LIVE_MID = 50;
export const PAPER_ADDON_MAX_SPREAD = 5;
export const PAPER_ADDON_MIN_ASK = 5;
export const PAPER_ADDON_MAX_ASK = 95;
// Paper-only pre-match logger for the 50-74c ask band. Logging only: it never
// places a bet or changes the ledger. When a pre-match singles favorite's real
// YES ask is from 50c up to (but not including) 75c, it logs one hypothetical
// 1-contract YES buy at that ask. Rows settle with the match result. The same
// rule runs on doubles under the *_doubles name.
export const PAPER_PREMATCH_RULE = "prematch_fav_ask_50_74";
export const PAPER_PREMATCH_DOUBLES_RULE = "prematch_fav_ask_50_74_doubles";
export const PAPER_PREMATCH_ASK_MIN = 50;
export const PAPER_PREMATCH_ASK_MAX = 75;
// Paper-only Gulin logger: pre-match favorites that drop in-play and hold to
// settlement. Logging only: it never places a bet or changes the ledger. It
// freezes the pre-match favorite (higher mid, at least 50c) before the start,
// then logs one hypothetical 1-contract YES buy at the first confirmed live
// quote where the favorite's ask is at least 20c below its pre-match mid, the
// ask is at most 60c, and the spread is 5c or less. The row settles with the
// match result. The same rule runs on doubles under the *_doubles name.
export const PAPER_GULIN_RULE = "live_fav_drop20_hold_v1";
export const PAPER_GULIN_DOUBLES_RULE = "live_fav_drop20_hold_doubles_v1";
export const PAPER_GULIN_MIN_PRE_MID = 50;
export const PAPER_GULIN_DROP_CENTS = 20;
export const PAPER_GULIN_MIN_ASK = 3;
export const PAPER_GULIN_MAX_ASK = 60;
export const PAPER_GULIN_MAX_SPREAD = 5;
// Paper-only Set 1 logger for ATP Challenger. Logging only: it never places a
// bet or changes the ledger. The set-winner feed is fetched separately from the
// main match feed, so it cannot reach the bet loop. One row per match logs a
// hypothetical 1-contract paper buy at the first pre-match quote with a
// two-sided market, spread 5c or less and quote age 120s or less. The fair
// chance is the match-moneyline de-vig converted to a Set 1 chance. The second
// rule logs the favorite side when the Set 1 underdog mid is 20-34.9c.
export const PAPER_SET1_RULE = "set1_challenger_spread5";
export const PAPER_SET1_UNDERDOG_RULE = "set1_challenger_underdog_20_34";
export const PAPER_SET1_SERIES = [
  { ticker: "KXATPCHALLENGERSETWINNER", match: "KXATPCHALLENGERMATCH", best_of: 3, tour: "ATP" },
];
export const PAPER_SET1_MAX_SPREAD = 5;
export const PAPER_SET1_MAX_AGE_SECONDS = 120;
export const PAPER_SET1_UNDERDOG_MIN = 20;
export const PAPER_SET1_UNDERDOG_MAX = 35;
export const PAPER_SET1_SERIES_TTL = 90;
// Paper-only pre-match underdog logger. Logging only: never places a bet or
// changes the ledger. Logs the first pre-match quote of a singles underdog
// priced 20-45c when the underdog has a strong surface record (55%+ with 5+
// matches) or strong recent form (60%+ in the last 5+ matches). One contract,
// yes side, at the real ask plus the real fee. Holds to settlement.
export const PAPER_UNDERDOG_RULE = "prematch_underdog_stats_v1";
export const PAPER_UNDERDOG_MIN_MID = 20;
export const PAPER_UNDERDOG_MAX_MID = 45;
export const PAPER_UNDERDOG_SURFACE_MIN_PCT = 55;
export const PAPER_UNDERDOG_SURFACE_MIN_MATCHES = 5;
export const PAPER_UNDERDOG_FORM_MIN_PCT = 60;
export const PAPER_UNDERDOG_FORM_MIN_MATCHES = 5;
// Paper-only live score model logger. Logging only: never places a bet or
// changes the ledger. Builds a live win chance from the score and each
// player's serve/return stats, then logs one paper entry when the model edge
// after the real fee is at least 2c on either side, with a fresh live quote
// and a spread of 8c or less. One contract, paper only.
export const PAPER_LIVE_HIGH_FAV_RULE = "live_high_fav_paper_v1";
export const PAPER_LIVE_SCORE_RULE = "live_score_winprob_v1";
export const PAPER_LIVE_SCORE_MIN_EDGE = 0.02;
export const PAPER_LIVE_SCORE_MIN_PRICE = 5;
export const PAPER_LIVE_SCORE_MAX_PRICE = 95;
export const PAPER_LIVE_SCORE_MAX_SPREAD = 8;
// Exit policy test constants (paper analysis only).
export const EXIT_TAKE_PROFIT_CENTS = 15;
export const EXIT_MODEL_DROP = 0.12;
export const EXIT_CONVICTION_PROB = 0.8;
export const EXIT_MAX_SPREAD = 8;
// Live serve stats are blended with the pre-match serve rate with this many
// serve points of prior weight, so a short live sample cannot dominate.
export const LIVE_SERVE_PRIOR_POINTS = 30;

// Paper-only live snapshot logger for ATP Challenger. Logging only: it writes
// to its own table and never places a bet or changes the ledger. One row per
// live match per cycle saves the score (sets, games, points, tiebreak, server,
// advantage), serve stats for both players and both live match prices. Used to
// test the break-back and momentum-swing ideas on paper.
export const PAPER_LIVE_SNAPSHOT_SERIES = [
  "KXATPMATCH",
  "KXWTAMATCH",
  "KXATPCHALLENGERMATCH",
  "KXWTACHALLENGERMATCH",
  "KXITFMATCH",
  "KXITFWMATCH",
];
export const PAPER_LIVE_SNAPSHOT_KEEP_DAYS = 30;
// Main in-play strategy: strong-favourite dip (uses the main paper bets book
// and ledger). It is the only rule that opens new bets; pre-match and live
// high-favorite bets are off.
// Freeze the pre-match favourite when its YES mid is 89c or more. If that same
// side is still the favourite live (mid above 50c), has fallen at least 15c
// from the pre-match mid, and its live YES ask is 45-60c with a spread of 5c
// or less, buy the smallest whole number of YES contracts whose price plus
// fee is at least $1 (2 contracts at 48-60c; 3 at 45-47c). Exit: take profit
// at +40c, else hold to settlement. No stop loss, no time exit. Live confirmed
// fresh quotes only, one trade per match, max 25 open swing trades. Per-contract
// 69-day backtest (Oct-Dec 2026, 1-minute quotes): n=282, 62.8% win, +$10.58
// quoted, +$4.13 after worse fills; not yet proven, so this is a forward paper
// test.
export const PAPER_SWING_RULE = "live_fav_dip_pre89_entry45_60_tp40_v5";
// Older swing rules are cancelled when this version runs. The list keeps the
// old rows visible and lets the engine find open legacy bets to cancel.
export const PAPER_SWING_LEGACY_RULES = [
  "live_swing_drop25_10m_hold60_v1",
  "live_swing_drop20_entry30_10m_hold60_v2",
  "live_swing_drop20_entry30_45m_hold60_v3",
  "live_swing_drop25_entry30_45m_hold90_v4",
];
export function isPaperSwingRule(version) {
  const value = String(version || "");
  return value === PAPER_SWING_RULE || PAPER_SWING_LEGACY_RULES.includes(value);
}
export function isLegacySwingRule(version) {
  return PAPER_SWING_LEGACY_RULES.includes(String(version || ""));
}
// ATP, WTA, Challenger singles and ITF singles (Men and Women). ITF doubles
// are excluded: the backtest was too thin after worse fills.
export const PAPER_SWING_SERIES = [
  "KXATPCHALLENGERMATCH",
  "KXWTACHALLENGERMATCH",
  "KXATPMATCH",
  "KXWTAMATCH",
  "KXITFMATCH",
  "KXITFWMATCH",
];
export const PAPER_SWING_LOOKBACK_MINUTES = 45; // candle display window on the board
export const PAPER_SWING_MIN_PRE_MID = 89;
export const PAPER_SWING_MIN_DROP_CENTS = 15;
export const PAPER_SWING_MIN_LIVE_MID = 50;
export const PAPER_SWING_MIN_ENTRY_CENTS = 45;
export const PAPER_SWING_MAX_ENTRY_CENTS = 60;
export const PAPER_SWING_MAX_SPREAD = 5;
export const PAPER_SWING_MIN_COST_CENTS = 100;
export const PAPER_SWING_MAX_OPEN = 25;
export const PAPER_SWING_TAKE_PROFIT_CENTS = 40; // sell when the exit bid is entry + 40c
export const PAPER_SWING_MAX_SIGNAL_AGE_SECONDS = 300; // candle data must be newer than 5 min
// Heavy-favourite live dip (main paper bets book and ledger). After 69 days of
// tennis candles, Oct-Dec 2026 (14,334 singles matches): freeze the pre-match
// favourite when its YES mid is 96c or more. From 10 to 75 minutes after the
// start, buy YES at the live ask when the same favourite has a live mid at
// least 6c below the pre-match mid, the live mid stays 50c or more, the spread
// is 5c or less and the ask is 5-95c. A match can get up to 2 entries: a
// second entry needs the live mid at least 5c below the first entry's live
// mid, inside the same 10-75 minute window and with the same filters. Hold to
// settlement. Up to 10% of available cash per bet in whole contracts, with a
// price plus fee floor of $1 (usually 4 near 90c at $36 cash). Max 25 open dip
// bets across both dip rules.
// Backtest (up to 2 entries per match): n=146, win 98.6%, entry 87.7c,
// +11.13% ROI after fee, t=10.01; +2c worse fill +8.90%; all 4 date folds
// positive. Single entry only: n=105, win 99.0%, entry 89.8c, +9.03% ROI,
// t=8.68. Only 2 losses in 146 trades, so forward paper only.
export const HEAVY_DIP_RULE = "live_heavy_fav_dip_pre96_d6_10_75m_2e5c_hold_v3";
export const HEAVY_DIP_LEGACY_RULES = ["live_heavy_fav_dip_pre96_d6_10_75m_hold_v2"];
export const HEAVY_DIP_SERIES = [
  "KXATPCHALLENGERMATCH",
  "KXWTACHALLENGERMATCH",
  "KXATPMATCH",
  "KXWTAMATCH",
  "KXITFMATCH",
  "KXITFWMATCH",
];
export const HEAVY_DIP_MIN_PRE_MID = 96;
export const HEAVY_DIP_MIN_DROP_CENTS = 6;
export const HEAVY_DIP_MIN_AFTER_MINUTES = 10;
export const HEAVY_DIP_MAX_AFTER_MINUTES = 75;
export const HEAVY_DIP_MIN_LIVE_MID = 50;
export const HEAVY_DIP_MAX_SPREAD = 5;
export const HEAVY_DIP_MIN_ASK = 5;
export const HEAVY_DIP_MAX_ASK = 95;
export const HEAVY_DIP_MIN_COST_CENTS = 100;
// Stake target is this share of available cash before each bet. Whole contracts
// must stay within the target, but the $1 floor can exceed it at low cash.
export const DIP_STAKE_FRACTION = 0.10;
export const HEAVY_DIP_MAX_OPEN = 25;
export const HEAVY_DIP_MAX_ENTRIES = 2; // first entry plus one re-entry per match
export const HEAVY_DIP_REENTRY_DROP_CENTS = 5; // live mid must fall 5c below the last entry
export const HEAVY_DIP_LOOKBACK_MINUTES = 75;
// Moderate-favourite live dip (main paper bets book and ledger). A second,
// lower-confidence band to get more bets after the heavy rule. Freeze the
// pre-match favourite when its YES mid is 90c up to (but not including) 92c.
// From 10 to 75 minutes after the start, buy YES at the live ask when the
// same favourite has a live mid at least 8c below the pre-match mid, mid 50c
// or more, spread 5c or less and ask 5-95c. Up to 2 entries per match like the
// heavy rule: a second entry needs the live mid at least 5c below the first
// entry's live mid. Hold to settlement. Same 10%-of-cash stake sizing (with
// the $1 floor) as the heavy rule; max 25 open dip bets total.
// Backtest (up to 2 entries per match): n=323, win 85.1%, entry 78.5c,
// +6.62% ROI after fee, t=2.68; +2c worse fill +4.13%; all 4 date folds
// positive. Single entry only: n=199, win 87.4%, +6.19% ROI, t=2.16. Oct and
// ITF Women were weak, so this is a lower-confidence forward paper test.
export const MODERATE_DIP_RULE = "live_moderate_fav_dip_pre90_92_d8_10_75m_2e5c_hold_v2";
export const MODERATE_DIP_LEGACY_RULES = ["live_moderate_fav_dip_pre90_92_d8_10_75m_hold_v1"];
export const MODERATE_DIP_SERIES = HEAVY_DIP_SERIES;
export const MODERATE_DIP_MIN_PRE_MID = 90;
export const MODERATE_DIP_MAX_PRE_MID = 92;
export const MODERATE_DIP_MIN_DROP_CENTS = 8;
export const MODERATE_DIP_MIN_AFTER_MINUTES = 10;
export const MODERATE_DIP_MAX_AFTER_MINUTES = 75;
export const MODERATE_DIP_MIN_LIVE_MID = 50;
export const MODERATE_DIP_MAX_SPREAD = 5;
export const MODERATE_DIP_MIN_ASK = 5;
export const MODERATE_DIP_MAX_ASK = 95;
export const MODERATE_DIP_MIN_COST_CENTS = 100;
export const MODERATE_DIP_MAX_ENTRIES = 2;
export const MODERATE_DIP_REENTRY_DROP_CENTS = 5;
// Live "game rollover" moneyline rule, triggered by the scenario from a
// FanDuel post by DigNew6526. The scenario only decides when to buy. The bet
// is a real main-ledger YES buy on the favourite to win the match (Kalshi
// moneyline). Every eligible singles match gets a watcher with its frozen
// pre-match favourite. The pre-match favourite must be 65c or more. The
// October 2026 point-by-point backtest showed the 75-85c band wins only
// 77-91% at this entry, so 65-85c is a forward paper test. Live, buy that
// favourite ONLY when they are serving and down one point in the game (0-15,
// 15-30 or 30-40 from their view). A heavy favourite (85c or more) may also
// be taken at 0-30. The favourite must have
// won at least 3 more games than the opponent in the match, and if serve stats
// exist they must show 60%+ service points won (easy holds). Buy YES at the
// live ask, 50-94c, spread 5c or less, smallest whole contract count whose
// price plus fee reaches $1. One live bet per match; hold to settlement.
export const ROLLOVER_RULE = "live_fav_serve_down_game_rollover_v1";
export const ROLLOVER_SERIES = [
  "KXATPCHALLENGERMATCH",
  "KXWTACHALLENGERMATCH",
  "KXATPMATCH",
  "KXWTAMATCH",
  "KXITFMATCH",
  "KXITFWMATCH",
];
export const ROLLOVER_MIN_PRE_MID = 65; // favourite floor; 65-85c is a forward test
export const ROLLOVER_HEAVY_PRE_MID = 85; // allows the 0-30 trigger
export const ROLLOVER_MIN_GAME_DIFF = 3; // favourite up 3+ games in the match
export const ROLLOVER_MIN_SERVE_PCT = 0.6; // easy service games proxy
export const ROLLOVER_MIN_SERVE_POINTS = 12;
export const ROLLOVER_MIN_COST_CENTS = 100; // minimum $1 per bet
export const ROLLOVER_MIN_ENTRY_CENTS = 50;
export const ROLLOVER_MAX_ENTRY_CENTS = 94;
export const ROLLOVER_MAX_SPREAD = 5;
// Per-match in-play analyst (main paper bets book). Before entry the bot
// analyses every live singles match with all data (live score, serve, form,
// win rate, surface, rank, head-to-head, fatigue, pre-match favourite, live
// prices) and picks the best strategy for that match: favourite_dip_swing,
// favourite_hold, leader_hold or comeback_value. The live market mid is the
// base chance and the data tilt may move it by at most ANALYST_MAX_MODEL_SHIFT
// (3c). Calibration on 5,212 live states (94 paper matches, 18-22 Dec 2026):
// market Brier 0.1049 / log loss 0.3428, score model 0.1392 / 0.4540, and
// cheap sides the score model called 45%+ won 3.8% of the time. No forced
// fallback bet: wait when there is no positive edge. Ask 5-95c, spread 10c or
// less, smallest whole contract count whose price plus fee reaches $1.
export const ANALYST_RULE = "live_match_analyst_v1";
export const ANALYST_MAX_MODEL_SHIFT = 0.03;
export const ANALYST_AI_RULE = "live_match_analyst_ai_v1";
export const ANALYST_AI_DEFAULT_URL = "https://api.openai.com/v1/chat/completions";
export const ANALYST_AI_DEFAULT_MODEL = "gpt-4o-mini";
export const ANALYST_AI_MAX_CALLS = 3;
// Chat analyst: picks posted by the owner's coding chat into chat_picks. A fresh
// pick is used before the AI model and the statistical analyst.
export const CHAT_ANALYST_RULE = "live_match_analyst_chat_v1";
export const CHAT_PICK_TTL_MIN = 15;
// Kept for the analyst limits and older ledger rows.
export const EVERY_MATCH_RULE = "live_every_match_choice_v2";
export const EVERY_MATCH_MIN_PRICE = 5;
export const EVERY_MATCH_MAX_PRICE = 95;
export const EVERY_MATCH_MAX_SPREAD = 10;
export const EVERY_MATCH_MIN_EDGE = 0;
export const EVERY_MATCH_FALLBACK_MINUTES = 20;
export const EVERY_MATCH_MIN_COST_CENTS = 100;
// Older low-conviction live bets used closer exits: take profit at +15% and a
// trail from +12% with a 7-point giveback. New high-conviction bets (65% or
// more) hold to settlement; these levels only apply to old open bets.
export const LIVE_TAKE_PROFIT_RETURN = null;
export const LIVE_TRAILING_START = null;
export const LIVE_TRAILING_GIVEBACK = null;

// Kalshi live extras. Milestones and live data give the real match status and
// score. Order books give the visible depth, candles give the price swing and
// structured targets give the player identity.
export const KALSHI_LIVE_TTL = 45; // seconds between Kalshi live score reads
export const KALSHI_BOOK_TTL = 45; // seconds between order book reads
export const KALSHI_DEPTH_CENTS = 5; // depth counted within this many cents of the best price
export const KALSHI_CANDLE_MINUTES = 5; // price swing window in minutes
export const KALSHI_CANDLE_WINDOW_MINUTES = 50; // candle lookback; holds a full 45-minute swing plus the reference close
export const KALSHI_CANDLE_TTL = 45; // seconds between candlestick reads; fresh 1-minute candle each cycle
export const KALSHI_TRADES_TTL = 60; // seconds between trade tape reads
export const KALSHI_TARGETS_TTL = 6 * 3600; // seconds between player identity reads

// BTC 15-minute paper analyst (KXBTC15M, main paper bets book). One market per
// 15-minute window: YES when the 60-second average of CF Benchmarks BRTI
// before the close is at least the 60-second average before the open (the
// strike). Full backtest: 6,017 settled windows from 19 Oct to 21 Dec 2026
// with 1-minute Kalshi quotes and Coinbase candles. The spot vs strike model
// did not beat the market mid (Brier 0.1660 vs 0.1634; the old 3c rule lost
// 1.79% after fees). Every-window favourite betting lost 2.04% ROI after fees
// (t=-3.02). A late high-probability favourite rule did beat the fee:
// in the last 2-3 minutes buy YES when the market mid is at least 92c and the
// ask is at most 95c. 352 of 6,017 windows, 96.6% wins, +2.57% ROI after fees
// (t=2.52); all three date thirds positive and +1.51% with a 1c worse fill.
// With 10% bankroll sizing from $20: final $38.45 (+$18.45), worst drawdown
// -$11.40 from a $44.11 peak, test half ROI +1.69% (t=0.98). Price 5-95c,
// spread 4c or less, 2-3 minutes left, whole contracts worth at least $1, one
// bet per window, max 4 open. The live tick runs near :05 each minute, so the
// 1.5-3.1 minute window catches the 3-minute and 2-minute checks with a small
// timing margin. Stake target is 10% of available cash, with a minimum stake
// of 250 cents (€2.50) in whole contracts, so bet size grows with the
// bankroll. With the 250c minimum from $20 the same backtest ended at $46.08
// (+$26.08, +2.30% ROI) with a worst drawdown of $12.02. This is still a
// forward paper test.
export const BTC15M_SERIES = "KXBTC15M";
export const BTC15M_RULE = "btc15m_late_favorite_v2";
export const BTC15M_STRATEGY = "btc_late_fav_yes";
export const BTC15M_MIN_PRICE = 5;
export const BTC15M_MAX_PRICE = 95;
export const BTC15M_MAX_SPREAD = 4;
export const BTC15M_MIN_MID = 92;
export const BTC15M_MIN_MINUTES_LEFT = 1.5;
export const BTC15M_MAX_MINUTES_LEFT = 3.1;
export const BTC15M_MIN_COST_CENTS = 250; // minimum stake €2.50 per bet
export const BTC15M_STAKE_FRACTION = 0.1;
export const BTC15M_MAX_OPEN = 4;
export const BTC15M_MAX_AGE_SECONDS = 120;

export const BOT_POLL_SECONDS = 60;
export const CYCLE_SECONDS = 50; // one trading step per minute; allows a few seconds of pinger jitter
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
