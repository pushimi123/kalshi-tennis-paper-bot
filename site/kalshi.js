// Read-only Kalshi Trade API client with a hard call budget.
// One Worker invocation may make about 20 outbound requests, so every caller
// checks budgetLeft() before it spends another one.
export const BASE = "https://external-api.kalshi.com/trade-api/v2";
export const MAX_CALLS = 14;
const PACE_MS = 300;

let callsMade = 0;
const callTrace = [];

export function kalshiTrace() {
  return callTrace.slice();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function resetCalls() {
  callsMade = 0;
  callTrace.length = 0;
}

export function budgetLeft() {
  return MAX_CALLS - callsMade;
}

export async function getJson(path, params) {
  if (callsMade >= MAX_CALLS) throw new Error(`Too many subrequests: ${path} skipped`);
  const url = new URL(BASE + path);
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, String(item));
    } else url.searchParams.set(key, String(value));
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (callsMade > 0) await sleep(PACE_MS);
    callsMade += 1;
    callTrace.push(`${path} ${url.searchParams.get("series_ticker") || url.searchParams.get("event_ticker") || ""}`);
    const res = await fetch(url.toString(), {
      headers: { Accept: "application/json", "User-Agent": "kalshi-tennis-board/1.2" },
    });
    if (res.status === 429 && attempt === 0) {
      await res.body?.cancel();
      await sleep(900);
      continue;
    }
    if (!res.ok) {
      const body = (await res.text()).slice(0, 200);
      throw new Error(`${path} -> HTTP ${res.status}: ${body}`);
    }
    return res.json();
  }
  throw new Error(`${path} -> HTTP 429 after retries`);
}
