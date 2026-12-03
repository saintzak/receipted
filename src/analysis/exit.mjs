// Exit liquidity, measured: how much of a position can be sold into USDC through live Solana DEX routing
// (Jupiter quotes) while losing no more than `maxImpactPct` versus the Coingecko price.
// Mints are taken from Coingecko data (balances receipt), never typed from memory.
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; // from Coingecko balances (usd-coin), 2026-12-02
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const NATIVE_SOL = "11111111111111111111111111111111"; // how Coingecko wallet balances report native SOL

const toUnits = (raw, decimals) => Number(raw) / 10 ** decimals;

/** Loss versus the Coingecko reference price, in percent. Negative = the route pays more than the reference. */
export function impactPct({ inRaw, inDecimals, inPriceUsd, outRaw, outDecimals, outPriceUsd }) {
  const refUsd = toUnits(inRaw, inDecimals) * inPriceUsd;
  if (refUsd <= 0) throw new Error("reference value must be positive");
  const outUsd = toUnits(outRaw, outDecimals) * outPriceUsd;
  return (1 - outUsd / refUsd) * 100;
}

/**
 * Binary search for the largest amount whose measured impact is <= maxImpactPct.
 * 1) quote the full balance; if it passes, done ("full").
 * 2) otherwise step down by `descentFactor` until a size passes (never below `minProbeUsd`), then bisect
 *    until the failing size is within `resolution` (20%) of the passing one or the quote budget is used.
 * Returns the best passing probe and the smallest failing probe above it, so both can be shown as evidence.
 * `extraProbes` (optional) are additional sample amounts used only to detect non-monotonic routing.
 */
export async function searchExitCapacity({
  quote, balanceRaw, maxImpactPct, inDecimals, inPriceUsd, outDecimals, outPriceUsd,
  maxQuotes = 10, resolution = 0.2, descentFactor = 4, minProbeUsd = 50, extraProbes = [],
}) {
  const probes = [];
  const result = (status, extra = {}) => {
    const passing = probes.filter((p) => p.pass);
    const failing = probes.filter((p) => !p.pass);
    const minFail = failing.reduce((m, p) => (m === null || p.amountRaw < m.amountRaw ? p : m), null);
    const nonMonotonic = minFail !== null && passing.some((p) => p.amountRaw > minFail.amountRaw);
    const eligible = passing.filter((p) => minFail === null || p.amountRaw < minFail.amountRaw);
    const best = eligible.reduce((m, p) => (m === null || p.amountRaw > m.amountRaw ? p : m), null);
    const firstFail = best ? failing.filter((p) => p.amountRaw > best.amountRaw).reduce((m, p) => (m === null || p.amountRaw < m.amountRaw ? p : m), null) : minFail;
    return { status: status ?? (best === null ? "none" : best.amountRaw === balanceRaw ? "full" : "partial"), best, firstFail, probes, nonMonotonic, ...extra };
  };
  if (balanceRaw <= 0n) return result("none");

  const probe = async (amountRaw) => {
    const q = await quote(amountRaw);
    if (!q.ok) return { error: q.error, receiptId: q.receiptId };
    const imp = impactPct({ inRaw: amountRaw, inDecimals, inPriceUsd, outRaw: q.outRaw, outDecimals, outPriceUsd });
    const p = { amountRaw, outRaw: q.outRaw, receiptId: q.receiptId, impactPct: imp, pass: imp <= maxImpactPct };
    probes.push(p);
    return p;
  };

  const first = await probe(balanceRaw);
  if (first.error) return result("no-route", { error: first.error, errorReceiptId: first.receiptId });
  if (first.pass) return result("full");

  // Phase A: step down by `descentFactor` until a size passes (large wallets can often sell only a small slice).
  const usdOf = (raw) => (Number(raw) / 10 ** inDecimals) * inPriceUsd;
  let hi = balanceRaw;
  let lo = 0n;
  while (probes.length < maxQuotes) {
    const next = hi / BigInt(descentFactor);
    if (next <= 0n || usdOf(next) < minProbeUsd) break;
    const p = await probe(next);
    if (p.error) break; // the failing route is recorded as a receipt
    if (p.pass) { lo = next; break; }
    hi = next;
  }
  // Phase B: bisect between the passing and failing sizes until they are within `resolution` of each other.
  if (lo > 0n) {
    while (probes.length < maxQuotes && Number(hi) > Number(lo) * (1 + resolution)) {
      const mid = (lo + hi) / 2n;
      const p = await probe(mid);
      if (p.error) break;
      if (p.pass) lo = mid; else hi = mid;
    }
  }
  for (const a of extraProbes) if (a > 0n && a <= balanceRaw && !probes.some((p) => p.amountRaw === a)) await probe(a);
  return result(null);
}
