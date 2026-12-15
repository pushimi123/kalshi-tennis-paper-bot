// Group the cached Kalshi markets into match events for the board and the engine.
import { playerName, quote } from "./pricing.js";

export function groupEvents(markets) {
  const byEvent = new Map();
  for (const market of markets) {
    const key = market.event_ticker || market.ticker;
    if (!byEvent.has(key)) byEvent.set(key, []);
    byEvent.get(key).push(market);
  }
  const events = [];
  const seen = new Map();
  for (const [, group] of byEvent) {
    const names = [...new Set(group.map(playerName).filter(Boolean))].sort();
    if (names.length < 2) continue;
    const key = `${names.join("|")}|${group[0].close_time || ""}`;
    const title = names.slice(0, 2).join(" vs ");
    const rows = group.map((market) => ({
      ...quote(market),
      tour: market._tour,
      series: market._series,
      series_age: market._age,
      event_title: title,
    }));
    const entry = {
      title,
      tour: group[0]._tour,
      series: group[0]._series,
      close_time: rows[0].close_time || group[0].close_time || null,
      rows,
      volume: rows.reduce((sum, row) => sum + row.volume, 0),
    };
    if (seen.has(key)) {
      const kept = seen.get(key);
      if (entry.volume > kept.volume) {
        events.splice(events.indexOf(kept), 1);
        seen.set(key, entry);
        events.push(entry);
      }
      continue;
    }
    seen.set(key, entry);
    events.push(entry);
  }
  events.sort((a, b) => String(a.close_time || "").localeCompare(String(b.close_time || "")));
  return events;
}
