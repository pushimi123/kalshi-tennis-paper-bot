// Extra data beyond Kalshi, from free public sources. The engine reads one
// archive file per step, so the Worker call budget holds and the data arrives
// over a few minutes instead of all at once.
//
// Sources:
//  - Tennis match archive (see archive.js): surface, ranking, height, hand,
//    age, head-to-head. CC BY-NC-SA 4.0, non-commercial use.
//  - BBC Sport tennis feed: headlines that flag an injury or a withdrawal.
import { ENRICH_CALLS_PER_STEP, ENRICH_MIN_BUDGET, ENRICH_NEWS_DAYS, ENRICH_NEWS_TTL } from "./config.js";
import { key } from "./context.js";
import { all, logStatement, many, nowIso, setSetting, settingStatement } from "./db.js";
import { applySeason, ARCHIVE, fetchText, seasonJobs } from "./archive.js";

const NEWS_URL = "https://feeds.bbci.co.uk/sport/tennis/rss.xml";

export const SOURCES = [
  {
    name: "Tennis match archive (mirror of Jeff Sackmann's data)",
    use: "surface, ranking, height, hand, age, head-to-head",
    licence: "CC BY-NC-SA 4.0",
    url: "https://github.com/Aneeshers/tennis-sackmann-archive",
  },
  {
    name: "BBC Sport tennis feed",
    use: "injury and withdrawal flags",
    licence: "BBC terms, headline links only",
    url: NEWS_URL,
  },
];

// Headlines -> injury and withdrawal flags for players in the live feed.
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
  const surnames = new Map();
  for (const player of players) {
    const words = (player.name || "").split(/\s+/).filter(Boolean);
    const surname = words[words.length - 1];
    if (!surname || surname.length < 4) continue;
    const id = surname.toLowerCase();
    surnames.set(id, (surnames.get(id) || 0) + 1);
  }
  for (const item of items) {
    const title = text(item, "title");
    const body = text(item, "description");
    const link = text(item, "link");
    if (!title || !hurt.test(`${title} ${body}`)) continue;
    const haystack = `${title} ${body}`.toLowerCase();
    for (const player of players) {
      const name = player.name || "";
      const words = name.split(/\s+/).filter(Boolean);
      const surname = (words[words.length - 1] || "").toLowerCase();
      if (!surname || surname.length < 4) continue;
      const named = haystack.includes(name.toLowerCase());
      const unique = (surnames.get(surname) || 0) === 1;
      if (named || (unique && haystack.includes(surname))) {
        flags.push({ player, headline: title, link, kind: "injury" });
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
  if (!players.length) return 0;
  let xml;
  try {
    xml = await fetchText(NEWS_URL);
  } catch (err) {
    data.errors.push(`news: ${err.message}`);
    return 0;
  }
  const flags = newsFlags(xml, players);
  const nowSec = Math.floor(Date.now() / 1000);
  // Inserts, the prune of old headlines and the counters in one round trip.
  const writes = [];
  for (const flag of flags) {
    writes.push(
      env.DB.prepare(
        "INSERT INTO player_news(player_key, tour, kind, headline, link, ts) VALUES (?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(player_key, tour, headline) DO UPDATE SET kind = excluded.kind, link = excluded.link, ts = excluded.ts"
      ).bind(key(flag.player.name), flag.player.tour, flag.kind, flag.headline, flag.link, stamp)
    );
  }
  writes.push(
    env.DB.prepare("DELETE FROM player_news WHERE ts < ?").bind(
      new Date(Date.now() - ENRICH_NEWS_DAYS * 86400000).toISOString()
    )
  );
  writes.push(settingStatement(env, "news_ts", String(nowSec)));
  writes.push(settingStatement(env, "news_flags", String(flags.length)));
  if (flags.length) {
    writes.push(
      logStatement(env, "info", `News flags: ${flags.slice(0, 2).map((flag) => flag.headline).join(" · ")}`, stamp)
    );
  }
  await env.DB.batch(writes);
  return flags.length;
}

// One enrichment step: the news feed when it is due, then one archive file.
export async function enrichStep(env, data, kalshi) {
  if (!env || !env.DB) return null;
  const stamp = nowIso();
  const now = Math.floor(Date.now() / 1000);
  const budget = kalshi && typeof kalshi.budgetLeft === "function" ? kalshi.budgetLeft() : 40;
  if (budget < ENRICH_MIN_BUDGET) return null;
  const summary = { calls: 0, news: 0, season: null, errors: [] };
  const errors = data?.errors || summary.errors;

  // One read of every setting the enrichment looks at.
  const settings = {};
  for (const row of await all(env, "SELECT key, value FROM settings")) settings[row.key] = row.value;

  if (now - Number(settings.news_ts || "0") >= ENRICH_NEWS_TTL) {
    summary.news = await refreshNews(env, data, stamp);
    summary.calls += 1;
  }

  // Each archive file is applied once. Re-reading a file adds its counts again,
  // so a finished file is skipped for good. If an older run already applied a
  // file (it has a timestamp), mark it done without reading it again.
  for (const job of seasonJobs()) {
    if (summary.calls >= ENRICH_CALLS_PER_STEP) break;
    const setting = `season_${job.name}_ts`;
    const doneKey = `season_${job.name}_done`;
    if (settings[doneKey]) continue;
    if (settings[setting]) {
      await setSetting(env, doneKey, "1");
      continue;
    }
    try {
      const text = await fetchText(`${ARCHIVE}/${job.file}`);
      summary.calls += 1;
      const result = await applySeason(env, job.tour, Number(job.name.split("_")[1]), text, stamp);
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

  if (summary.calls) {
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

let countCache = { ts: 0, value: null };

// Counts for the dashboard. Cached for a minute.
export async function enrichSummary(env) {
  if (!env || !env.DB) return { available: false, sources: SOURCES };
  if (countCache.value && Date.now() - countCache.ts < 60000) return countCache.value;
  // One round trip on Postgres: six counts and the two settings rows.
  const [names, profiled, rated, pairs, news, recent, settingRows] = await many(env, [
    ["SELECT COUNT(*) AS n FROM surface_names", []],
    ["SELECT COUNT(*) AS n FROM player_meta", []],
    [
      "SELECT COUNT(*) AS n FROM (SELECT player_key FROM player_surface GROUP BY player_key, tour HAVING SUM(matches) >= 8) AS surface_players",
      [],
    ],
    ["SELECT COUNT(*) AS n FROM h2h", []],
    ["SELECT COUNT(*) AS n FROM player_news", []],
    ["SELECT COUNT(DISTINCT player_key) AS n FROM player_recent", []],
    ["SELECT key, value FROM settings WHERE key IN ('enrich_summary', 'enrich_last')", []],
  ]);
  const settings = {};
  for (const row of settingRows) settings[row.key] = row.value;
  let summary = null;
  try {
    summary = settings.enrich_summary ? JSON.parse(settings.enrich_summary) : null;
  } catch {
    summary = null;
  }
  const value = {
    available: true,
    tournaments: names.length ? Number(names[0].n) : 0,
    profiled_players: profiled.length ? Number(profiled[0].n) : 0,
    surface_players: rated.length ? Number(rated[0].n) : 0,
    h2h_pairs: pairs.length ? Number(pairs[0].n) : 0,
    news_flags: news.length ? Number(news[0].n) : 0,
    players_with_results: recent.length ? Number(recent[0].n) : 0,
    last_update: settings.enrich_last || null,
    summary,
    sources: SOURCES,
  };
  countCache = { ts: Date.now(), value };
  return value;
}
