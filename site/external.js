// Extra data beyond Kalshi, from free public sources. The engine reads one
// archive file per step, so the Worker call budget holds and the data arrives
// over a few minutes instead of all at once.
//
// Sources:
//  - TennisMyLife archive (see archive.js): fresh ATP tour, ATP Challenger,
//    ATP qualifying and WTA tour results with surface, ranking, ranking
//    points, country, height, hand, age, head-to-head, serve, return and set
//    statistics. Free for non-commercial research use.
//  - BBC Sport tennis feed and Google News tennis search feeds: injury,
//    withdrawal and general player headlines (display only, not a bet signal).
import { ENRICH_CALLS_PER_STEP, ENRICH_MIN_BUDGET, ENRICH_NEWS_DAYS, ENRICH_NEWS_TTL } from "./config.js";
import { key } from "./context.js";
import { all, logStatement, nowIso, setSetting, settingStatement } from "./db.js";
import { applySeason, fetchText, seasonJobs, TML_BASE } from "./archive.js";
import { outboundLeft } from "./kalshi.js";

const NEWS_FEEDS = [
  {
    name: "BBC Sport tennis feed",
    url: "https://feeds.bbci.co.uk/sport/tennis/rss.xml",
    licence: "BBC terms, headline links only",
  },
  {
    name: "Google News tennis injury search",
    url: "https://news.google.com/rss/search?q=tennis+injury+OR+withdrawal+OR+retires+OR+illness+OR+%22pulls+out%22&hl=en-US&gl=US&ceid=US:en",
    licence: "Google News RSS, headline links only",
  },
  {
    name: "Google News tennis player search",
    url: "https://news.google.com/rss/search?q=ATP+OR+WTA+tennis+when:3d&hl=en-US&gl=US&ceid=US:en",
    licence: "Google News RSS, headline links only",
  },
];

export const SOURCES = [
  {
    name: "TennisMyLife match database (ATP, ATP Challenger, WTA, ATP qualifying)",
    use: "surface, ranking, ranking points, country, height, hand, age, head-to-head, serve, return and set statistics",
    licence: "Free for non-commercial research use",
    url: "https://stats.tennismylife.org/tennis-match-database",
  },
  {
    name: "Valuebetennis daily CSV (ITF archive, backtests and CLV audit)",
    use: "2025-2026 ITF results, player IDs, dates, surfaces and scores imported into the archive for Elo, form, head-to-head and surface records; Pinnacle odds used offline for backtests and closing-line checks",
    licence: "CC BY 4.0",
    url: "https://www.valuebetennis.com/en/donnees.htm",
  },
  {
    name: "Jeff Sackmann archive mirror (historical ITF research only)",
    use: "2022-2026 ITF serve stats and rankings for offline backtests only; the mirror ends June 2026, so it is not used for live pricing",
    licence: "CC BY-NC-SA 4.0",
    url: "https://github.com/Aneeshers/tennis-sackmann-archive",
  },
  {
    name: "BBC Sport tennis feed",
    use: "injury and withdrawal flags, player headlines",
    licence: "BBC terms, headline links only",
    url: NEWS_FEEDS[0].url,
  },
  {
    name: "Google News tennis feeds",
    use: "injury, withdrawal and general player headlines",
    licence: "Google News RSS, headline links only",
    url: "https://news.google.com",
  },
  {
    name: "Tennis Abstract",
    use: "player serve/return stats, surface filters, head-to-head and Elo ratings for research",
    licence: "Public pages; reuse terms not confirmed",
    url: "https://tennisabstract.com/",
  },
  {
    name: "Jeff Sackmann ATP/WTA datasets",
    use: "historical match results and match statistics for offline backtests",
    licence: "CC BY-NC-SA 4.0 for the Match Charting Project",
    url: "https://github.com/JeffSackmann/tennis_MatchChartingProject",
  },
  {
    name: "Tennis-Data.co.uk",
    use: "historical bookmaker odds and results for offline backtests (private use only)",
    licence: "Private individuals only",
    url: "http://www.tennis-data.co.uk/data.php",
  },
  {
    name: "API-Tennis (paid option)",
    use: "fixtures, live scores, point-by-point stats and in-play odds on higher plans",
    licence: "API-Tennis terms",
    url: "https://api-tennis.com/",
  },
  {
    name: "Tennis Database API (paid option)",
    use: "Elo, pre-match prices, live scores and point-by-point data",
    licence: "Tennis Database API terms",
    url: "https://tennisdatabaseapi.com/",
  },
  {
    name: "The Odds API tennis (odds only)",
    use: "upcoming and in-play tennis odds from supported books",
    licence: "The Odds API terms",
    url: "https://the-odds-api.com/sports/tennis-odds.html",
  },
  {
    name: "Live Tennis API (optional)",
    use: "live match status and score line when LIVETENNIS_API_KEY is set",
    licence: "Live Tennis API terms",
    url: "https://livetennisapi.com",
  },
];

// Headlines -> injury, withdrawal and general news flags for players in play.
// An injury story matches a player by full name or by a surname that is unique
// in the live player list. A general headline needs the player's full name.
export function newsFlags(xml, players) {
  const items = [...String(xml).matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((match) => match[1]);
  const text = (block, tag) => {
    const found = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"));
    if (!found) return "";
    return found[1]
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/<[^>]+>/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/\s+/g, " ")
      .trim();
  };
  const hurt =
    /\b(injur\w*|withdr\w*|pull(ed|s)? out|ruled out|out of|surgery|retir\w*|illness|fitness|doubt\w*|sidelined|crocked)\b/i;
  const flags = [];
  const seen = new Set();
  const surnames = new Map();
  for (const player of players) {
    const words = (player.name || "").split(/\s+/).filter(Boolean);
    const surname = words[words.length - 1];
    if (!surname || surname.length < 4) continue;
    const id = surname.toLowerCase();
    surnames.set(id, (surnames.get(id) || 0) + 1);
  }
  const push = (player, item) => {
    const id = `${key(player.name)}|${item.kind}|${item.headline}`;
    if (seen.has(id)) return;
    seen.add(id);
    flags.push(item);
  };
  for (const item of items) {
    const title = text(item, "title");
    const body = text(item, "description");
    const link = text(item, "link");
    if (!title) continue;
    const haystack = `${title} ${body}`.toLowerCase();
    const injury = hurt.test(haystack);
    for (const player of players) {
      const name = player.name || "";
      const words = name.split(/\s+/).filter(Boolean);
      const surname = (words[words.length - 1] || "").toLowerCase();
      const fullName = name.toLowerCase();
      if (injury && surname.length >= 4) {
        const named = haystack.includes(fullName);
        const unique = (surnames.get(surname) || 0) === 1;
        if (named || (unique && haystack.includes(surname))) {
          push(player, { player, headline: title, link, kind: "injury" });
        }
      } else if (!injury && words.length >= 2 && title.toLowerCase().includes(fullName)) {
        push(player, { player, headline: title, link, kind: "news" });
      }
    }
  }
  return flags;
}

async function refreshNews(env, data, stamp) {
  const players = [];
  const seen = new Set();
  for (const row of data?.matches || []) {
    if (!row.player) continue;
    const id = `${key(row.player)}|${row.tour}`;
    if (seen.has(id)) continue;
    seen.add(id);
    players.push({ name: row.player, tour: row.tour });
  }
  if (!players.length) return { flags: 0, feeds: 0 };
  const flags = [];
  let feeds = 0;
  for (const feed of NEWS_FEEDS) {
    // Keep room for the write batch and the summary after the last read.
    if (feeds > 0 && outboundLeft() < 3) break;
    let xml;
    try {
      xml = await fetchText(feed.url);
      feeds += 1;
    } catch (err) {
      data.errors.push(`news: ${err.message}`);
      continue;
    }
    for (const flag of newsFlags(xml, players)) {
      const id = `${key(flag.player.name)}|${flag.kind}|${flag.headline}`;
      if (flags.some((item) => `${key(item.player.name)}|${item.kind}|${item.headline}` === id)) continue;
      // A player gets at most four general headlines per read.
      if (flag.kind === "news" && flags.filter((item) => item.kind === "news" && item.player.name === flag.player.name).length >= 4) continue;
      flags.push(flag);
    }
  }
  const nowSec = Math.floor(Date.now() / 1000);
  // Inserts, the prune of old headlines and the counters in one round trip.
  const writes = [];
  for (const flag of flags) {
    writes.push(
      env.DB.prepare(
        "INSERT INTO player_news(player_key, tour, kind, headline, link, ts, player) VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(player_key, tour, headline) DO UPDATE SET kind = excluded.kind, link = excluded.link, ts = excluded.ts, player = excluded.player"
      ).bind(key(flag.player.name), flag.player.tour, flag.kind, flag.headline, flag.link, stamp, flag.player.name)
    );
  }
  writes.push(
    env.DB.prepare("DELETE FROM player_news WHERE ts < ?").bind(
      new Date(Date.now() - ENRICH_NEWS_DAYS * 86400000).toISOString()
    )
  );
  writes.push(settingStatement(env, "news_ts", String(nowSec)));
  writes.push(settingStatement(env, "news_flags", String(flags.filter((flag) => flag.kind === "injury").length)));
  if (flags.length) {
    writes.push(
      logStatement(
        env,
        "info",
        `News flags: ${flags.slice(0, 2).map((flag) => flag.headline).join(" · ")}`,
        stamp
      )
    );
  }
  await env.DB.batch(writes);
  return { flags: flags.length, feeds };
}

// One enrichment step: the news feeds when they are due, then one archive file.
export async function enrichStep(env, data, kalshi) {
  if (!env || !env.DB) return null;
  const stamp = nowIso();
  const now = Math.floor(Date.now() / 1000);
  const remaining = () =>
    kalshi && typeof kalshi.budgetLeft === "function"
      ? Math.max(0, Math.floor(Number(kalshi.budgetLeft()) || 0))
      : outboundLeft();
  if (remaining() < ENRICH_MIN_BUDGET) return null;
  const summary = { calls: 0, news: 0, season: null, errors: [] };
  const errors = data?.errors || summary.errors;

  // One read of every setting the enrichment looks at.
  const settings = {};
  for (const row of await all(env, "SELECT key, value FROM settings")) settings[row.key] = row.value;

  // News needs up to three fetches, a write batch and one request kept for the summary.
  if (now - Number(settings.news_ts || "0") >= ENRICH_NEWS_TTL && remaining() >= 5) {
    const result = await refreshNews(env, data, stamp);
    summary.news = result.flags;
    if (result.feeds) summary.calls += 1;
  }

  // Each archive file is applied once per version. The season key and the
  // overwrite upserts make a repeated read safe: the counts do not double.
  for (const job of seasonJobs()) {
    if (summary.calls >= ENRICH_CALLS_PER_STEP) break;
    const setting = `season3_${job.name}_ts`;
    const doneKey = `season3_${job.name}_done`;
    if (settings[doneKey]) continue;
    if (settings[setting]) {
      if (remaining() < 2) break;
      await setSetting(env, doneKey, "1");
      continue;
    }
    // Keep room for the file fetch, the write batches, the done row and the summary.
    if (remaining() < 4) break;
    try {
      const text = await fetchText(`${TML_BASE}/${job.file}`);
      summary.calls += 1;
      const result = await applySeason(env, job.tour, job.year, text, stamp, {
        tier: job.tier,
        budgetLeft: () => Math.max(0, remaining() - 2),
      });
      await env.DB.batch([
        settingStatement(env, doneKey, "1"),
        settingStatement(env, setting, String(now)),
        settingStatement(env, `season_${job.name}_rows`, String(result.matches)),
        logStatement(
          env,
          "info",
          `Extra data: ${job.name} archive read, ${result.matches} matches, ${result.players} players, ${result.tournaments} tournaments`,
          stamp
        ),
      ]);
      summary.season = { ...result, file: job.name };
      break; // one archive file per step
    } catch (err) {
      errors.push(`archive ${job.name}: ${err.message}`);
      summary.errors.push(`${job.name}: ${err.message}`);
      break;
    }
  }

  if (summary.calls && remaining() >= 1) {
    await env.DB.batch([
      settingStatement(env, "enrich_last", stamp),
      settingStatement(
        env,
        "enrich_summary",
        JSON.stringify({ when: stamp, news: summary.news, season: summary.season ? summary.season.file : null })
      ),
    ]);
  }
  return summary;
}
