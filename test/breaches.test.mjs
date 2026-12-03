import { cgUrl } from "../src/cg/client.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReceiptStore } from "../src/receipts.mjs";
import { createJupClient } from "../src/jup/client.mjs";
import { runAgent } from "../src/agent.mjs";
import { verifyBundle } from "../src/verify/verify.mjs";
import { bundleHashOf } from "../src/report.mjs";
import { DEFAULT_POLICY } from "../src/policy.mjs";
import { USDC_MINT, WSOL_MINT } from "../src/analysis/exit.mjs";
import { factsFromInfo } from "../src/analysis/safety.mjs";
import { createFactStore } from "../src/facts.mjs";

// Offline run with hand-made balances (test data). Wallet total $100,000:
// SOL 50% (cap 35 -> breach), USDC 10% (min 20 -> breach), TOKA 40% sellable only partly.
const WALLET = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const TOKA = "TokAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BAL = { data: { attributes: { total_value_usd: "100000", total_holdings: 3, balances: [
  { symbol: "SOL", address: "11111111111111111111111111111111", coingecko_coin_id: "solana", decimals: 9, balance_raw: "500000000000", price_usd: "100", value_usd: "50000" },
  { symbol: "TOKA", address: TOKA, coingecko_coin_id: "toka", decimals: 6, balance_raw: "20000000000", price_usd: "2", value_usd: "40000" },
  { symbol: "USDC", address: USDC_MINT, coingecko_coin_id: "usd-coin", decimals: 6, balance_raw: "10000000000", price_usd: "1", value_usd: "10000" },
] } } };
const INFO_SOL = { data: { attributes: { gt_score: 90, mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown", holders: { count: 1000, distribution_percentage: { top_10: "30.5" } } } } };
const INFO_TOKA = { data: { attributes: { gt_score: 40, mint_authority: "yes", freeze_authority: "no", is_honeypot: "no", holders: { count: 50, distribution_percentage: { top_10: "85" } } } } };
// SOL: 0.0002 %/USD so about $10k passes 2%; TOKA: 0.00002 %/USD so about $40k... all of it passes -> use a steeper one to force partial.
const K = { [WSOL_MINT]: { k: 0.0002, dec: 9, price: 100 }, [TOKA]: { k: 0.0001, dec: 6, price: 2 } };

function fakeCg() {
  const receipts = createReceiptStore();
  const routes = [
    [/\/balances$/, BAL],
    [/\/coins\/markets$/, (p) => (p.category === "usd-stablecoin" ? [{ id: "usd-coin" }] : [{ id: "jito-staked-sol" }])],
    [/\/tokens\/EPjF.*\/info$/, { data: { attributes: {} } }],
    [/\/tokens\/EPjF/, { data: { attributes: { decimals: 6, price_usd: "1" } } }],
    [/\/tokens\/So1111.*\/info$/, INFO_SOL],
    [/\/tokens\/TokAaaa.*\/info$/, INFO_TOKA],
  ];
  return {
    receipts,
    async get(path, params = {}) {
      const hit = routes.find(([re]) => re.test(path));
      if (!hit) { receipts.add({ source: "coingecko", url: cgUrl(path, params), status: 404, rawBody: '{"error":"not found"}' }); throw new Error(`no fake route for ${path}`); }
      const body = typeof hit[1] === "function" ? hit[1](params) : hit[1];
      return { receiptId: receipts.add({ source: "coingecko", url: cgUrl(path, params), status: 200, rawBody: JSON.stringify(body) }), body };
    },
  };
}
function fakeJup(receipts) {
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const m = K[u.searchParams.get("inputMint")];
    const amount = BigInt(u.searchParams.get("amount"));
    const usd = (Number(amount) / 10 ** m.dec) * m.price;
    const out = BigInt(Math.floor(usd * (1 - (m.k * usd) / 100) * 1e6));
    return { status: 200, ok: true, text: async () => JSON.stringify({ inAmount: amount.toString(), outAmount: out.toString() }) };
  };
  return createJupClient({ fetchImpl, receipts, sleep: async () => {}, minIntervalMs: 0 });
}
async function run(policy = {}) {
  const dir = mkdtempSync(join(tmpdir(), "receipted-"));
  const cg = fakeCg();
  const res = await runAgent({ wallet: WALLET, cg, jup: fakeJup(cg.receipts), policy: { ...DEFAULT_POLICY, ...policy, redFlags: { ...DEFAULT_POLICY.redFlags, ...(policy.redFlags ?? {}) } }, outDir: dir, now: new Date() });
  const rawBodies = Object.fromEntries(cg.receipts.all().map((r) => [r.id, r.rawBody]));
  rmSync(dir, { recursive: true, force: true });
  return { ...res, rawBodies };
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const rehash = (b) => ({ ...b, bundleHash: bundleHashOf(b) });
const keys = (b) => b.breaches.map((x) => `${x.type}:${x.subject}`).sort();
const factVal = (b, id) => b.facts.find((f) => f.id === id).value;

test("expected breaches appear, report verifies", async () => {
  const { bundle, verification } = await run();
  assert.deepEqual(verification.errors, []);
  const k = keys(bundle);
  assert.ok(k.includes("OVERWEIGHT_ASSET:SOL"), k.join());
  assert.ok(k.includes("LOW_STABLES:usd-stables"));
  assert.ok(k.includes("RED_FLAG_MINT_AUTHORITY:TOKA"));
  assert.ok(k.includes("RED_FLAG_HOLDER_CONCENTRATION:TOKA"));
  assert.ok(k.includes("OVERWEIGHT_ASSET:TOKA"), "TOKA is 40%, above the 35% cap");
  assert.ok(!k.some((x) => x.endsWith(":USDC")), "stablecoins are not measured or flagged as single assets");
  assert.equal(bundle.safety.some((s) => s.symbol === "SOL"), false, "native SOL has no token-safety record");
});

test("proposal sizes match hand computation: SOL 15000 over, TOKA 5000 over, stables short 10000", async () => {
  const { bundle } = await run();
  const p = bundle.proposal;
  const sol = p.reduce.find((r) => r.symbol === "SOL");
  const toka = p.reduce.find((r) => r.symbol === "TOKA");
  assert.ok(Math.abs(factVal(bundle, sol.overFact) - 15000) < 1e-6);
  assert.ok(Math.abs(factVal(bundle, toka.overFact) - 5000) < 1e-6);
  assert.ok(Math.abs(factVal(bundle, p.raiseStables.shortfallFact) - 10000) < 1e-6);
  const per = factVal(bundle, sol.perSaleFact);
  assert.equal(factVal(bundle, sol.tranchesFact), Math.ceil(15000 / per));
  assert.ok(per < 15000, "SOL cannot be sold in one sale within the limit, so more than one sale");
});

test("tighter policy removes breaches that no longer apply, report still verifies", async () => {
  const { bundle, verification } = await run({ maxSingleAssetPct: 60, minStablePct: 5, redFlags: { mintAuthority: false, freezeAuthority: true, honeypot: true, top10PctAbove: 95 } });
  assert.deepEqual(verification.errors, []);
  const k = keys(bundle);
  assert.ok(!k.some((x) => x.startsWith("OVERWEIGHT_ASSET") || x.startsWith("LOW_STABLES") || x.startsWith("RED_FLAG")), k.join());
  assert.equal(bundle.proposal.reduce.length, 0);
});

test("verifier: hiding a breach is caught", async () => {
  const { bundle, rawBodies } = await run();
  const b = clone(bundle);
  b.breaches = b.breaches.filter((x) => !(x.type === "OVERWEIGHT_ASSET" && x.subject === "SOL"));
  const r = verifyBundle({ bundle: rehash(b), rawBodies });
  assert.ok(r.errors.some((e) => /omits OVERWEIGHT_ASSET:SOL/.test(e)), r.errors.join(" | "));
});

test("verifier: inventing a breach is caught", async () => {
  const { bundle, rawBodies } = await run();
  const b = clone(bundle);
  const toka = b.safety.find((s) => s.symbol === "TOKA");
  b.breaches.push({ id: "b99", type: "RED_FLAG_HONEYPOT", subject: "TOKA", evidence: { ...toka.honeypot, equals: "yes" } });
  const r = verifyBundle({ bundle: rehash(b), rawBodies });
  assert.ok(r.errors.some((e) => /contains RED_FLAG_HONEYPOT:TOKA/.test(e)), r.errors.join(" | "));
  assert.ok(r.errors.some((e) => /flag evidence does not hold/.test(e)), r.errors.join(" | "));
});

test("verifier: flipping a stored flag value is caught", async () => {
  const { bundle, rawBodies } = await run();
  const b = clone(bundle);
  b.safety.find((s) => s.symbol === "TOKA").mintAuthority.value = "no";
  const r = verifyBundle({ bundle: rehash(b), rawBodies });
  assert.ok(r.errors.some((e) => /mintAuthority no does not match/.test(e)), r.errors.join(" | "));
});

test("verifier: loosening a policy limit inside the bundle is caught", async () => {
  const { bundle, rawBodies } = await run();
  const b = clone(bundle);
  b.policy.maxSingleAssetPct = 60;
  const r = verifyBundle({ bundle: rehash(b), rawBodies });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /policy value/.test(e)), r.errors.join(" | "));
});

test("verifier: dropping an overweight asset from the proposal is caught", async () => {
  const { bundle, rawBodies } = await run();
  const b = clone(bundle);
  b.proposal.reduce = b.proposal.reduce.filter((x) => x.symbol !== "SOL");
  const r = verifyBundle({ bundle: rehash(b), rawBodies });
  assert.ok(r.errors.some((e) => /proposal omits a reduction for SOL/.test(e)), r.errors.join(" | "));
});

test("verifier: a sale count built from the wrong inputs is caught", async () => {
  const { bundle, rawBodies } = await run();
  const b = clone(bundle);
  const sol = b.proposal.reduce.find((x) => x.symbol === "SOL");
  const toka = b.proposal.reduce.find((x) => x.symbol === "TOKA");
  const f = b.facts.find((x) => x.id === sol.tranchesFact);
  f.derivation.inputs = [toka.overFact, sol.perSaleFact];
  f.value = Math.ceil(factVal(b, toka.overFact) / factVal(b, sol.perSaleFact));
  f.display = String(f.value);
  const r = verifyBundle({ bundle: rehash(b), rawBodies });
  assert.ok(r.errors.some((e) => /sale count is not excess/.test(e)), r.errors.join(" | "));
});

test("real recorded token info (TRUMP, PUMP, BNSOL): fields parse and BNSOL mint authority is yes", () => {
  const load = (n) => JSON.parse(readFileSync(new URL(`../research/probe/info_${n}.json`, import.meta.url), "utf8"));
  const store = createFactStore();
  const fetched = ["TRUMP", "PUMP", "BNSOL"].map((n, i) => ({ position: { symbol: n, address: n }, receiptId: `r${i + 1}`, body: load(n) }));
  const s = factsFromInfo({ store, fetched });
  assert.ok(Math.abs(store.get(s[0].top10Fact).value - 87.9592) < 1e-9);
  assert.ok(Math.abs(store.get(s[1].top10Fact).value - 59.6119) < 1e-9);
  assert.equal(s[2].mintAuthority.value, "yes");
  assert.equal(s[0].mintAuthority.value, "no");
  assert.equal(store.get(s[0].countFact).value, 693949);
});
