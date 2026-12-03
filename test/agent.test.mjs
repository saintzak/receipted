import { cgUrl } from "../src/cg/client.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReceiptStore } from "../src/receipts.mjs";
import { createJupClient } from "../src/jup/client.mjs";
import { runAgent } from "../src/agent.mjs";
import { verifyBundle } from "../src/verify/verify.mjs";
import { bundleHashOf } from "../src/report.mjs";
import { DEFAULT_POLICY } from "../src/policy.mjs";
import { USDC_MINT, WSOL_MINT } from "../src/analysis/exit.mjs";

// Offline end-to-end run with hand-made responses (test data, not market data).
const WALLET = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const TOKA = "TokAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BAL = { data: { attributes: { total_value_usd: "150000", total_holdings: 3, balances: [
  { symbol: "SOL", address: "11111111111111111111111111111111", coingecko_coin_id: "solana", decimals: 9, balance_raw: "1000000000000", price_usd: "100", value_usd: "100000" },
  { symbol: "USDC", address: USDC_MINT, coingecko_coin_id: "usd-coin", decimals: 6, balance_raw: "30000000000", price_usd: "1", value_usd: "30000" },
  { symbol: "TOKA", address: TOKA, coingecko_coin_id: "toka", decimals: 6, balance_raw: "10000000000", price_usd: "2", value_usd: "20000" },
] } } };
// Linear loss per USD sold: SOL 0.0001%/$ (2% at $20k), TOKA 0.00001%/$ (whole $20k at 0.2%).
const K = { [WSOL_MINT]: { k: 0.0001, dec: 9, price: 100 }, [TOKA]: { k: 0.00001, dec: 6, price: 2 } };

function fakeCg() {
  const receipts = createReceiptStore();
  const routes = [
    [/\/balances$/, BAL],
    [/\/coins\/markets$/, (p) => (p.category === "usd-stablecoin" ? [{ id: "usd-coin" }] : [{ id: "jito-staked-sol" }])],
    [/\/tokens\/EPjF.*\/info$/, { data: { attributes: {} } }],
    [/\/tokens\/EPjF/, { data: { attributes: { decimals: 6, price_usd: "1" } } }],
    [/\/tokens\/So1111.*\/info$/, { data: { attributes: { gt_score: 90, mint_authority: "no", freeze_authority: "no", is_honeypot: "unknown", holders: { count: 1000, distribution_percentage: { top_10: "30.5" } } } } }],
    [/\/tokens\/TokAaaa.*\/info$/, { data: { attributes: { gt_score: 40, mint_authority: "yes", freeze_authority: "no", is_honeypot: "no", holders: { count: 50, distribution_percentage: { top_10: "85" } } } } }],
  ];
  return {
    receipts,
    async get(path, params = {}) {
      const hit = routes.find(([re]) => re.test(path));
      if (!hit) { receipts.add({ source: "coingecko", url: cgUrl(path, params), status: 404, rawBody: '{"error":"not found"}' }); throw new Error(`no fake route for ${path}`); }
      const body = typeof hit[1] === "function" ? hit[1](params) : hit[1];
      const rawBody = JSON.stringify(body);
      return { receiptId: receipts.add({ source: "coingecko", url: cgUrl(path, params), status: 200, rawBody }), body };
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

async function run() {
  const dir = mkdtempSync(join(tmpdir(), "receipted-"));
  const cg = fakeCg();
  const res = await runAgent({ wallet: WALLET, cg, jup: fakeJup(cg.receipts), policy: { ...DEFAULT_POLICY }, outDir: dir, now: new Date() });
  const rawBodies = Object.fromEntries(cg.receipts.all().map((r) => [r.id, r.rawBody]));
  rmSync(dir, { recursive: true, force: true });
  return { ...res, rawBodies };
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const rehash = (b) => ({ ...b, bundleHash: bundleHashOf(b) });

test("offline end-to-end: PASS, SOL partial near $20k, TOKA full, USDC not measured", async () => {
  const { bundle, verification, text } = await run();
  assert.deepEqual(verification.errors, []);
  const sol = bundle.exits.find((x) => x.symbol === "SOL");
  const toka = bundle.exits.find((x) => x.symbol === "TOKA");
  assert.equal(bundle.exits.some((x) => x.symbol === "USDC"), false);
  assert.equal(toka.status, "full");
  assert.equal(sol.status, "partial");
  const usd = bundle.facts.find((f) => f.id === sol.best.usdFact).value;
  assert.ok(usd <= 20000 && usd >= 20000 / 1.2, `SOL sellable ${usd}`);
  assert.match(text, /SOL: \$\d/);
});

test("rule 8: claiming a larger sellable amount than the limit allows is caught", async () => {
  const { bundle, rawBodies } = await run();
  const b = clone(bundle);
  const sol = b.exits.find((x) => x.symbol === "SOL");
  sol.best = sol.firstFail; // pretend the failing size was fine
  const r = verifyBundle({ bundle: rehash(b), rawBodies });
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /loses more than the limit/.test(e)), r.errors.join(" | "));
});

test("rule 8: hiding the failing probe of a partial result is caught", async () => {
  const { bundle, rawBodies } = await run();
  const b = clone(bundle);
  b.exits.find((x) => x.symbol === "SOL").firstFail = null;
  const r = verifyBundle({ bundle: rehash(b), rawBodies });
  assert.ok(r.errors.some((e) => /needs both/.test(e)), r.errors.join(" | "));
});

test("rule 8: upgrading a partial result to full is caught", async () => {
  const { bundle, rawBodies } = await run();
  const b = clone(bundle);
  b.exits.find((x) => x.symbol === "SOL").status = "full";
  const r = verifyBundle({ bundle: rehash(b), rawBodies });
  assert.ok(r.errors.some((e) => /whole balance was not quoted/.test(e)), r.errors.join(" | "));
});

test("policy fact: loosening the limit in the bundle policy is caught", async () => {
  const { bundle, rawBodies } = await run();
  const b = clone(bundle);
  b.policy.exitSlippagePct = 10;
  const r = verifyBundle({ bundle: rehash(b), rawBodies });
  assert.ok(r.errors.some((e) => /policy value/.test(e)), r.errors.join(" | "));
});

test("tampering with a stored Jupiter quote is caught by the receipt hash", async () => {
  const { bundle, rawBodies } = await run();
  const jupId = bundle.receipts.find((r) => r.source === "jupiter").id;
  const raw = { ...rawBodies, [jupId]: rawBodies[jupId].replace(/"outAmount":"\d+"/, '"outAmount":"1"') };
  const r = verifyBundle({ bundle, rawBodies: raw });
  assert.ok(r.errors.some((e) => /hash/.test(e)), r.errors.join(" | "));
});
