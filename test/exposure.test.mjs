import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createReceiptStore } from "../src/receipts.mjs";
import { createFactStore, factsFromBalances } from "../src/facts.mjs";
import { buildExposure, fetchCategoryPages } from "../src/analysis/exposure.mjs";
import { buildTemplateNarrative } from "../src/narrative.mjs";
import { assembleBundle } from "../src/report.mjs";
import { verifyBundle } from "../src/verify/verify.mjs";

// Hand-made test data (not market data): totals chosen so shares are easy to compute by hand.
const BAL = {
  data: { attributes: { total_value_usd: "1000", total_holdings: 5, balances: [
    { symbol: "SOL", address: "11111111111111111111111111111111", coingecko_coin_id: "solana", value_usd: "400" },
    { symbol: "USDC", address: "A1", coingecko_coin_id: "usd-coin", value_usd: "250" },
    { symbol: "JITOSOL", address: "A2", coingecko_coin_id: "jito-staked-sol", value_usd: "150" },
    { symbol: "BONK", address: "A3", coingecko_coin_id: "bonk", value_usd: "100" },
    { symbol: "XYZ", address: "A4", coingecko_coin_id: null, value_usd: "100" },
  ] } },
};
const STABLE_PAGE = [{ id: "tether" }, { id: "usd-coin" }];
const LST_PAGE = [{ id: "staked-ether" }, { id: "jito-staked-sol" }];

function build({ bal = BAL, stable = STABLE_PAGE, lst = LST_PAGE } = {}) {
  const receipts = createReceiptStore();
  const raw = (o) => JSON.stringify(o);
  const rb = receipts.add({ source: "coingecko", url: "u/balances", status: 200, rawBody: raw(bal) });
  const rs = receipts.add({ source: "coingecko", url: "u/stable", status: 200, rawBody: raw(stable) });
  const rl = receipts.add({ source: "coingecko", url: "u/lst", status: 200, rawBody: raw(lst) });
  const store = createFactStore();
  const summary = factsFromBalances({ store, receiptId: rb, body: bal });
  const exposure = buildExposure({
    store, summary, rawBodyOf: (id) => receipts.get(id).rawBody,
    categoryPages: { "usd-stablecoin": [{ receiptId: rs, body: stable }], "liquid-staking-tokens": [{ receiptId: rl, body: lst }] },
  });
  const narrative = buildTemplateNarrative({ wallet: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", summary, exposure });
  const bundle = assembleBundle({ wallet: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", store, receipts, narrative, summary, exposure });
  const rawBodies = Object.fromEntries(receipts.all().map((r) => [r.id, r.rawBody]));
  return { store, exposure, bundle, rawBodies };
}
const bucket = (e, key) => e.buckets.find((b) => b.key === key);
const clone = (o) => JSON.parse(JSON.stringify(o));

test("USD stablecoins bucket: 250 of 1000 = 25%", () => {
  const { store, exposure } = build();
  const b = bucket(exposure, "usd-stables");
  assert.equal(store.get(b.valueFact).value, 250);
  assert.ok(Math.abs(store.get(b.shareFact).value - 25) < 1e-9);
  assert.deepEqual(b.members.map((m) => m.symbol), ["USDC"]);
});

test("SOL and LST bucket: SOL 400 + JITOSOL 150 = 550 = 55%", () => {
  const { store, exposure } = build();
  const b = bucket(exposure, "sol-and-lst");
  assert.equal(store.get(b.valueFact).value, 550);
  assert.ok(Math.abs(store.get(b.shareFact).value - 55) < 1e-9);
  assert.deepEqual(b.members.map((m) => m.symbol).sort(), ["JITOSOL", "SOL"]);
});

test("empty bucket is 0 and still a verifiable fact", () => {
  const { store, exposure, bundle, rawBodies } = build({ stable: [{ id: "tether" }] });
  assert.equal(store.get(bucket(exposure, "usd-stables").valueFact).value, 0);
  assert.equal(verifyBundle({ bundle, rawBodies }).ok, true);
});

test("bundle with exposure verifies", () => {
  const { bundle, rawBodies } = build();
  const r = verifyBundle({ bundle, rawBodies });
  assert.deepEqual(r.errors, []);
});

test("verifier: dropping a member from a bucket is caught (completeness)", () => {
  const { bundle, rawBodies } = build();
  const b = clone(bundle);
  const bk = b.exposure.buckets.find((x) => x.key === "usd-stables");
  bk.members = [];
  fail(verifyBundle({ bundle: b, rawBodies }), /omits|members/i);
});

test("verifier: adding a non-member to a bucket is caught (evidence)", () => {
  const { bundle, rawBodies } = build();
  const b = clone(bundle);
  const bonk = b.pricedHoldings.find((h) => h.symbol === "BONK");
  b.exposure.buckets.find((x) => x.key === "usd-stables").members.push({ symbol: "BONK", valueFact: bonk.valueFact, coinIdEvidence: { ...bonk.coinIdEvidence, equals: "bonk" }, categoryEvidence: { receipt: "r2", pointer: "/0/id", equals: "bonk" } });
  fail(verifyBundle({ bundle: b, rawBodies }), /evidence|members/i);
});

test("fetchCategoryPages pages until a short page and records receipts", async () => {
  const calls = [];
  const cg = { get: async (path, params) => { calls.push(params.page); const n = params.page === "1" ? 250 : 3; return { receiptId: `r${params.page}`, body: Array.from({ length: n }, (_, i) => ({ id: `c${params.page}-${i}` })) }; } };
  const pages = await fetchCategoryPages(cg, "liquid-staking-tokens");
  assert.deepEqual(calls, ["1", "2"]);
  assert.equal(pages.length, 2);
});

test("real recorded data: probe wallet USD1 is a USD stablecoin, BNSOL is liquid staking", () => {
  // Real Coingecko responses recorded 2026-12-02.
  const bal = JSON.parse(readFileSync(new URL("../research/probe/balances.json", import.meta.url), "utf8"));
  const stable = JSON.parse(readFileSync(new URL("../research/probe/markets_wallet_usd-stablecoin.json", import.meta.url), "utf8"));
  const lst = JSON.parse(readFileSync(new URL("../research/probe/markets_wallet_liquid-staking-tokens.json", import.meta.url), "utf8"));
  const { store, exposure, bundle, rawBodies } = build({ bal, stable, lst });
  assert.ok(bucket(exposure, "usd-stables").members.some((m) => m.symbol === "USD1"));
  assert.ok(bucket(exposure, "sol-and-lst").members.some((m) => m.symbol === "BNSOL"));
  const expectedStable = bal.data.attributes.balances.filter((h) => h.value_usd != null && stable.some((s) => s.id === h.coingecko_coin_id)).reduce((a, h) => a + Number(h.value_usd), 0);
  assert.ok(Math.abs(store.get(bucket(exposure, "usd-stables").valueFact).value - expectedStable) < 1e-6);
  assert.equal(verifyBundle({ bundle, rawBodies }).ok, true);
});

function fail(res, re) {
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => re.test(e)), `errors: ${res.errors.join(" | ")}`);
}

test("verifier: a consistently rewritten bucket that hides a member is still caught (completeness only)", async () => {
  const { bundleHashOf } = await import("../src/report.mjs");
  const { bundle, rawBodies } = build();
  const b = clone(bundle);
  const bk = b.exposure.buckets.find((x) => x.key === "usd-stables");
  bk.members = [];
  const vf = b.facts.find((f) => f.id === bk.valueFact);
  Object.assign(vf, { value: 0, display: "$0.00" });
  vf.derivation.inputs = [];
  Object.assign(b.facts.find((f) => f.id === bk.shareFact), { value: 0, display: "0.0%" });
  b.bundleHash = bundleHashOf(b);
  const r = verifyBundle({ bundle: b, rawBodies });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors.filter((e) => !/omits USDC/.test(e)), [], `only the completeness rule should fire: ${r.errors.join(" | ")}`);
});
