import { createReceiptStore } from "../receipts.mjs";

export const JUP_BASE = "https://lite-api.jup.ag/swap/v1";
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
export function quoteUrl({ inputMint, outputMint, amountRaw, slippageBps = 50 }, baseUrl = JUP_BASE) {
  return `${baseUrl}/quote?${new URLSearchParams({ inputMint, outputMint, amount: amountRaw.toString(), slippageBps: String(slippageBps) })}`;
}
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Jupiter quote client (read-only: quotes only, never builds or sends a swap).
 * Every response, including "no route" errors, is stored as a receipt so a reader can see why an exit failed.
 * Calls are spaced by `minIntervalMs` to stay polite with the public endpoint (its limits are not documented to us).
 */
export function createJupClient({
  baseUrl = JUP_BASE,
  fetchImpl = fetch,
  sleep = defaultSleep,
  retries = 3,
  timeoutMs = 20000,
  minIntervalMs = 300,
  receipts = createReceiptStore(),
} = {}) {
  let lastCall = 0;

  async function quote({ inputMint, outputMint, amountRaw, slippageBps = 50 }) {
    if (typeof amountRaw !== "bigint" || amountRaw <= 0n) throw new Error("quote amount must be a positive BigInt");
    const url = quoteUrl({ inputMint, outputMint, amountRaw, slippageBps }, baseUrl);
    for (let attempt = 0; attempt <= retries; attempt++) {
      const wait = lastCall + minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastCall = Date.now();
      let r;
      try {
        r = await fetchImpl(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
      } catch (e) {
        if (attempt < retries) { await sleep(500 * 2 ** attempt); continue; }
        throw new Error(`Jupiter quote failed: ${e?.cause?.code ?? e.message}`);
      }
      const rawBody = await r.text();
      if (RETRYABLE.has(r.status) && attempt < retries) { await sleep(500 * 2 ** attempt); continue; }
      let body = null;
      try { body = JSON.parse(rawBody); } catch { /* handled below */ }
      const receiptId = receipts.add({ source: "jupiter", url, status: r.status, rawBody });
      if (r.ok && body?.outAmount != null) {
        return { ok: true, receiptId, inRaw: BigInt(body.inAmount), outRaw: BigInt(body.outAmount), body };
      }
      return { ok: false, receiptId, error: body?.errorCode ?? body?.error ?? `HTTP ${r.status}` };
    }
    throw new Error("Jupiter quote failed after retries");
  }

  return { quote, receipts };
}
