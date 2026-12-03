import { test } from "node:test";
import assert from "node:assert/strict";
import { impactPct, searchExitCapacity } from "../src/analysis/exit.mjs";
import { createJupClient } from "../src/jup/client.mjs";

// Hand-checkable synthetic quote curves (test data, not market data).
// Token: 6 decimals, price $2. Output: USDC 6 decimals, price $1.
// Linear impact: impact% = k * units, so selling u units returns 2u * (1 - k*u/100) USDC.
function linearQuote(kPctPerUnit, { calls = [] } = {}) {
  return async (amountRaw) => {
    calls.push(amountRaw);
    const units = Number(amountRaw) / 1e6;
    const out = 2 * units * (1 - (kPctPerUnit * units) / 100);
    return { ok: true, receiptId: `q${calls.length}`, outRaw: BigInt(Math.max(0, Math.floor(out * 1e6))) };
  };
}
const base = { inDecimals: 6, inPriceUsd: 2, outDecimals: 6, outPriceUsd: 1 };

test("impactPct: sell 1000 units at $2, receive 1960 USDC => 2%", () => {
  const v = impactPct({ inRaw: 1000_000000n, outRaw: 1960_000000n, ...base });
  assert.ok(Math.abs(v - 2) < 1e-9);
});

test("impactPct: negative when the DEX pays more than the Coingecko price", () => {
  assert.ok(impactPct({ inRaw: 100_000000n, outRaw: 202_000000n, ...base }) < 0);
});

test("full balance within limit: one quote, status full", async () => {
  const calls = [];
  const r = await searchExitCapacity({ quote: linearQuote(0.001, { calls }), balanceRaw: 1000_000000n, maxImpactPct: 2, ...base });
  assert.equal(r.status, "full");
  assert.equal(calls.length, 1);
  assert.equal(r.best.amountRaw, 1000_000000n);
});

test("linear curve: finds the largest passing amount within resolution and quote budget", async () => {
  // k = 0.01%/unit, limit 2% => true capacity 200 units of a 1000-unit balance.
  const calls = [];
  const r = await searchExitCapacity({ quote: linearQuote(0.01, { calls }), balanceRaw: 1000_000000n, maxImpactPct: 2, maxQuotes: 7, ...base });
  assert.equal(r.status, "partial");
  assert.ok(calls.length <= 7, `used ${calls.length} quotes`);
  const best = Number(r.best.amountRaw) / 1e6;
  assert.ok(best <= 200 + 1e-6, `best ${best} must pass the limit`);
  assert.ok(r.best.impactPct <= 2);
  assert.ok(r.firstFail && r.firstFail.impactPct > 2, "keeps the failing probe above it as evidence");
  assert.ok(r.firstFail.amountRaw > r.best.amountRaw);
  assert.ok(best >= 200 - 1000 * 0.08, `best ${best} should be near 200`);
});

test("nothing passes even at the smallest probe: status none, no best", async () => {
  const r = await searchExitCapacity({ quote: linearQuote(10, {}), balanceRaw: 1000_000000n, maxImpactPct: 0.5, maxQuotes: 5, ...base });
  assert.equal(r.status, "none");
  assert.equal(r.best, null);
  assert.ok(r.firstFail);
});

test("non-monotonic quotes are flagged and the answer stays below the smallest failing amount", async () => {
  // Passes at 1000 is never tried as the answer because 500 fails; 250 passes, 750 "passes" (anomaly).
  const table = new Map([[1000_000000n, 5], [500_000000n, 3], [250_000000n, 1], [375_000000n, 1.5], [437_500000n, 2.5], [406_250000n, 1.9], [421_875000n, 2.1]]);
  const quote = async (amountRaw) => {
    const imp = table.get(amountRaw) ?? (amountRaw === 750_000000n ? 1 : 9);
    const out = (Number(amountRaw) / 1e6) * 2 * (1 - imp / 100);
    return { ok: true, receiptId: "q", outRaw: BigInt(Math.round(out * 1e6)) };
  };
  const r = await searchExitCapacity({ quote, balanceRaw: 1000_000000n, maxImpactPct: 2, maxQuotes: 7, ...base, extraProbes: [750_000000n] });
  assert.equal(r.nonMonotonic, true);
  assert.ok(r.best.amountRaw < 500_000000n);
});

test("no route: status no-route, error kept", async () => {
  const r = await searchExitCapacity({ quote: async () => ({ ok: false, receiptId: "q1", error: "TOKEN_NOT_TRADABLE" }), balanceRaw: 10n, maxImpactPct: 2, ...base });
  assert.equal(r.status, "no-route");
  assert.match(r.error, /NOT_TRADABLE/);
});

test("zero balance: status none without calling the quote API", async () => {
  let n = 0;
  const r = await searchExitCapacity({ quote: async () => { n++; return { ok: true, outRaw: 0n }; }, balanceRaw: 0n, maxImpactPct: 2, ...base });
  assert.equal(n, 0);
  assert.equal(r.status, "none");
});

test("jupiter client: records receipt for success and for a no-route error, retries 429", async () => {
  let n = 0;
  const fetchImpl = async (url) => {
    n++;
    if (n === 1) return { status: 429, ok: false, text: async () => "{}" };
    if (url.includes("amount=1&")) return { status: 400, ok: false, text: async () => JSON.stringify({ error: "x not tradable", errorCode: "TOKEN_NOT_TRADABLE" }) };
    return { status: 200, ok: true, text: async () => JSON.stringify({ inAmount: "5", outAmount: "9", priceImpactPct: "0.01" }) };
  };
  const jup = createJupClient({ fetchImpl, sleep: async () => {}, minIntervalMs: 0 });
  const ok = await jup.quote({ inputMint: "A", outputMint: "B", amountRaw: 5n });
  assert.equal(ok.ok, true);
  assert.equal(ok.outRaw, 9n);
  const bad = await jup.quote({ inputMint: "A", outputMint: "B", amountRaw: 1n });
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "TOKEN_NOT_TRADABLE");
  assert.equal(jup.receipts.all().length, 2);
  assert.equal(jup.receipts.all()[0].source, "jupiter");
});

test("huge position, small capacity: geometric descent finds it within budget and +-20%", async () => {
  // k = 0.0001 %/unit, limit 2% => capacity 20,000 units of a 10,000,000-unit balance (0.2%).
  const calls = [];
  const r = await searchExitCapacity({ quote: linearQuote(0.0001, { calls }), balanceRaw: 10_000_000_000000n, maxImpactPct: 2, maxQuotes: 12, ...base });
  assert.equal(r.status, "partial");
  assert.ok(calls.length <= 12, `used ${calls.length}`);
  const best = Number(r.best.amountRaw) / 1e6;
  assert.ok(best <= 20000 && best >= 20000 / 1.2, `best ${best}`);
  assert.ok(Number(r.firstFail.amountRaw) / Number(r.best.amountRaw) <= 1.2 + 1e-9, "bracket narrowed to 20%");
});

test("stops descending below the minimum probe size and reports none", async () => {
  const calls = [];
  const r = await searchExitCapacity({ quote: linearQuote(100, { calls }), balanceRaw: 1000_000000n, maxImpactPct: 2, maxQuotes: 30, minProbeUsd: 50, ...base });
  assert.equal(r.status, "none");
  assert.ok(calls.every((a) => (Number(a) / 1e6) * 2 >= 50), "no probe under $50");
});
