// Read-only Kalshi Trade API client with a hard call budget.
// One Worker invocation may make about 20 outbound requests, and Kalshi calls,
// Neon HTTP sends, the score feed and archive files all count the same. This
// module keeps one shared outbound budget, so Kalshi calls always leave room
// for the writes that still must happen in the same request.
export const BASE = "https://external-api.kalshi.com/trade-api/v2";
export const MAX_CALLS = 14; // Kalshi calls in one step
export const MAX_SUBREQUESTS = 19; // total outbound requests, one spare under the ~20 limit
const PACE_MS = 300;
const FETCH_TIMEOUT_MS = 10000;

let callsMade = 0;
let nonKalshi = 0;
let outboundReserve = 0;
const callTrace = [];

export function kalshiTrace() {
  return callTrace.slice();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function resetCalls() {
  callsMade = 0;
  nonKalshi = 0;
  outboundReserve = 0;
  callTrace.length = 0;
}

// Count an outbound request that is not a Kalshi call: a Neon HTTP send, the
// score feed or an archive file.
export function noteOutbound(count = 1) {
  nonKalshi += Math.max(0, Number(count) || 0);
}

// Reserve outbound requests that must still happen after the Kalshi calls: the
// step write transaction, a possible size split, a fallback lock release and
// any database read the route runs after the feed.
export function setOutboundReserve(count) {
  outboundReserve = Math.max(0, Number(count) || 0);
}

export function kalshiCalls() {
  return callsMade;
}

// Outbound requests left under the hard cap, including the reserve kept for
// writes that must still happen. Non-Kalshi callers use this for their own
// budget checks; Kalshi calls use budgetLeft(), which also keeps the reserve.
export function outboundLeft() {
  return Math.max(0, MAX_SUBREQUESTS - nonKalshi - callsMade);
}

// Kalshi calls still allowed. Both the per-step cap and the shared outbound
// budget apply.
export function budgetLeft() {
  const callCap = MAX_CALLS - callsMade;
  const totalCap = outboundLeft() - outboundReserve;
  return Math.max(0, Math.min(callCap, totalCap));
}

export async function getJson(path, params) {
  if (callsMade >= MAX_CALLS || budgetLeft() <= 0) throw new Error(`Too many subrequests: ${path} skipped`);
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
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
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
