// Settlement: read the Kalshi result for a finished event, pay the paper bets
// and record the outcome of every stored prediction.
import { ELO_K, ELO_START, MAX_SETTLE_EVENTS, STARTING_BANKROLL } from "./config.js";
import { logStatement, many, round } from "./db.js";
import { playerKey, playerName } from "./pricing.js";

// Compute the Elo change for one finished event and add its writes to the
// event's batch. The seen check and the rating read share one round trip.
async function updateElo(env, eventTicker, markets, stamp, extraWrites = []) {
  const winners = markets
    .filter((market) => (market.result || "").toLowerCase() === "yes")
    .map(playerName)
    .filter(Boolean);
  const losers = markets
    .filter((market) => (market.result || "").toLowerCase() === "no")
    .map(playerName)
    .filter(Boolean);
  if (winners.length !== 1 || losers.length !== 1) {
    if (extraWrites.length) await env.DB.batch(extraWrites);
    return;
  }
  const tour = eventTicker.startsWith("KXWTA") ? "WTA" : "ATP";
  const [seenRows, eloRows] = await many(env, [
    ["SELECT 1 AS hit FROM settled_events WHERE event_ticker = ?", [eventTicker]],
    [
      "SELECT player_key, rating, matches FROM elo WHERE tour = ? AND player_key IN (?, ?)",
      [tour, playerKey(winners[0]), playerKey(losers[0])],
    ],
  ]);
  if (seenRows.length) {
    if (extraWrites.length) await env.DB.batch(extraWrites);
    return;
  }
  const byKey = new Map(eloRows.map((row) => [row.player_key, row]));
  const winnerRow = byKey.get(playerKey(winners[0]));
  const loserRow = byKey.get(playerKey(losers[0]));
  const winnerRating = winnerRow ? Number(winnerRow.rating) : ELO_START;
  const loserRating = loserRow ? Number(loserRow.rating) : ELO_START;
  const expected = 1 / (1 + 10 ** ((loserRating - winnerRating) / 400));
  const eloWrite = (name, rating, matches) =>
    env.DB.prepare(
      "INSERT INTO elo(player_key, player, tour, rating, matches, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(player_key, tour) DO UPDATE SET rating = excluded.rating, matches = excluded.matches, updated_at = excluded.updated_at"
    ).bind(playerKey(name), name, tour, rating, matches, stamp);
  // Dated result for the fatigue and form signals (one match day per player).
  const day = stamp.slice(0, 10);
  // All writes for the event in one round trip: any settled bets and ledger
  // rows, prediction outcomes, both ratings, the result marker, the dated
  // results and the log line.
  await env.DB.batch([
    ...extraWrites,
    eloWrite(winners[0], winnerRating + ELO_K * (1 - expected), (winnerRow ? Number(winnerRow.matches) : 0) + 1),
    eloWrite(losers[0], loserRating - ELO_K * (1 - expected), (loserRow ? Number(loserRow.matches) : 0) + 1),
    env.DB.prepare(
      "INSERT INTO settled_events(event_ticker, winner, loser, settled_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(event_ticker) DO UPDATE SET winner = excluded.winner, loser = excluded.loser, settled_at = excluded.settled_at"
    ).bind(eventTicker, winners[0], losers[0], stamp),
    ...[[winners[0], "W"], [losers[0], "L"]].map(([name, result]) =>
      env.DB.prepare("INSERT OR IGNORE INTO player_recent(player_key, tour, day, result) VALUES (?, ?, ?, ?)").bind(
        playerKey(name),
        tour,
        day,
        result
      )
    ),
    logStatement(env, "info", `Elo updated: ${winners[0]} beat ${losers[0]} (${tour})`, stamp),
  ]);
}

export async function settle(env, kalshi, data, stamp, prefetched = null) {
  // runCycle already read these rows in its opening round trip.
  let openBets;
  let due;
  let balanceRows;
  if (prefetched) {
    ({ openBets, due, balanceRows } = prefetched);
  } else {
    [openBets, due, balanceRows] = await many(env, [
      ["SELECT * FROM bets WHERE status = 'open'", []],
      [
        "SELECT DISTINCT event_ticker FROM predictions WHERE outcome IS NULL AND close_time IS NOT NULL AND close_time < ? LIMIT 12",
        [stamp],
      ],
      ["SELECT balance FROM ledger ORDER BY id DESC LIMIT 1", []],
    ]);
  }
  let balance = balanceRows.length ? Number(balanceRows[0].balance) : STARTING_BANKROLL;
  const events = [...new Set([...openBets.map((bet) => bet.event_ticker), ...due.map((row) => row.event_ticker)])]
    .filter(Boolean)
    .slice(0, MAX_SETTLE_EVENTS);

  let settled = 0;
  for (const eventTicker of events) {
    if (kalshi.budgetLeft() < 3) break;
    let markets;
    try {
      const page = await kalshi.getJson("/markets", { event_ticker: eventTicker, limit: 200 });
      markets = page.markets || [];
    } catch (err) {
      data.errors.push(`settle ${eventTicker}: ${err.message}`);
      continue;
    }
    const results = new Map(markets.map((market) => [market.ticker, (market.result || "").toLowerCase()]));
    const writes = [];
    for (const bet of openBets) {
      if (bet.event_ticker !== eventTicker) continue;
      const result = results.get(bet.market_ticker);
      if (result !== "yes" && result !== "no") continue;
      const payout = result === bet.side ? Number(bet.contracts) : 0;
      const pnl = round(payout - bet.cost - bet.fee, 4);
      balance = round(balance + payout, 4);
      writes.push(
        env.DB.prepare("UPDATE bets SET status = 'settled', payout = ?, pnl = ?, settled_at = ? WHERE id = ?").bind(
          payout,
          pnl,
          stamp,
          bet.id
        )
      );
      writes.push(
        env.DB.prepare("INSERT INTO ledger(ts, kind, amount, balance, note) VALUES (?, 'settle', ?, ?, ?)").bind(
          stamp,
          payout,
          balance,
          `Bet #${bet.id} ${result.toUpperCase()} ${payout ? "won" : "lost"} ${bet.player}`
        )
      );
      writes.push(
        logStatement(
          env,
          "settle",
          `SETTLED ${bet.event_title} | ${bet.side.toUpperCase()} ${bet.player} -> ${result.toUpperCase()} | P&L ${
            pnl >= 0 ? "+" : ""
          }${pnl.toFixed(2)} | balance $${balance.toFixed(2)}`,
          stamp
        )
      );
      settled += 1;
    }
    for (const market of markets) {
      const result = results.get(market.ticker);
      if (result !== "yes" && result !== "no") continue;
      writes.push(
        env.DB.prepare(
          "UPDATE predictions SET outcome = ?, resolved_at = ? WHERE market_ticker = ? AND outcome IS NULL"
        ).bind(result === "yes" ? 1 : 0, stamp, market.ticker)
      );
    }
    await updateElo(env, eventTicker, markets, stamp, writes);
  }
  return settled;
}
