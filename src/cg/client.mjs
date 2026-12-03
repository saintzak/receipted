import { createReceiptStore } from "../receipts.mjs";

export const CG_BASE = "https://pro-api.coingecko.com/api/v3";
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
/** Body stored (status 0) when no answer arrived at all; replay treats it as a failed request. */
export const NETWORK_ERROR_BODY = JSON.stringify({ error: "no response (network error or timeout)" });
/** The exact URL a request uses; replay mode matches recorded receipts by it. */
export function cgUrl(path, params = {}, baseUrl = CG_BASE) {
  const qs = new URLSearchParams(params).toString();
  return `${baseUrl}${path}${qs ? `?${qs}` : ""}`;
}
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The error message for a failed answer; shared by live and replay so both fail the same way. */
export function cgErrorMessage(path, status, rawBody) {
  if (status === 0) return `Coingecko request failed on ${path}: no response`;
  let apiMessage = "";
  try {
    const j = JSON.parse(rawBody);
    apiMessage = j?.status?.error_message ?? j?.error ?? "";
  } catch { /* body is not JSON */ }
  if (typeof apiMessage !== "string") apiMessage = "";
  if (status === 401 || status === 403) {
    return `Coingecko ${status} on ${path}: key rejected or endpoint not in your plan (wallet and holder endpoints need Analyst or higher). ${apiMessage}`.trim();
  }
  return `Coingecko ${status} on ${path}${apiMessage ? `: ${apiMessage}` : ""}`;
}

/**
 * Minimal Coingecko Pro client. Adds the key header and retries 429/5xx/network errors with backoff.
 * Every final answer is stored as a receipt (raw body + sha256), failures included, so a report that says
 * "could not be fetched" shows why and a verifier can tell a real failure from a response that was left out.
 * Only the last attempt is stored, which keeps a run reproducible from its receipts. The key never enters a receipt.
 */
export function createCgClient({
  key,
  baseUrl = CG_BASE,
  fetchImpl = fetch,
  sleep = defaultSleep,
  retries = 3,
  timeoutMs = 20000,
  receipts = createReceiptStore(),
} = {}) {
  if (!key) throw new Error("COINGECKO_API_KEY is missing. Copy .env.example to .env and set it.");

  async function attempt(url) {
    try {
      const r = await fetchImpl(url, {
        headers: { "x-cg-pro-api-key": key, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: r.status, ok: r.ok, rawBody: await r.text() };
    } catch (e) {
      return { status: 0, ok: false, rawBody: NETWORK_ERROR_BODY, cause: e };
    }
  }

  async function get(path, params = {}) {
    const url = cgUrl(path, params, baseUrl);
    for (let n = 0; ; n++) {
      const r = await attempt(url);
      const retryable = r.status === 0 || RETRYABLE.has(r.status);
      if (!r.ok && retryable && n < retries) {
        await sleep(500 * 2 ** n);
        continue;
      }
      const receiptId = receipts.add({ source: "coingecko", url, status: r.status, rawBody: r.rawBody });
      if (!r.ok) throw new Error(cgErrorMessage(path, r.status, r.rawBody), { cause: r.cause });
      return { receiptId, body: JSON.parse(r.rawBody) };
    }
  }

  return { get, receipts };
}
