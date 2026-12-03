import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createReceiptStore } from "../src/receipts.mjs";
import { createFactStore, factsFromBalances } from "../src/facts.mjs";
import { buildTemplateNarrative } from "../src/narrative.mjs";
import { assembleBundle } from "../src/report.mjs";
import { verifyBundle } from "../src/verify/verify.mjs";

// Real Coingecko response recorded 2026-12-02 (key stripped).
const RAW = readFileSync(new URL("../research/probe/balances.json", import.meta.url), "utf8");
const WALLET = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

// Test-only variant of the real response with two unpriced tokens, to exercise the count fact.
const RAW_UNPRICED = (() => {
  const j = JSON.parse(RAW);
  j.data.attributes.balances[5].value_usd = null;
  j.data.attributes.balances[7].value_usd = null;
  return JSON.stringify(j);
})();

function fresh(mutateNarrative = (n) => n, raw = RAW) {
  const receipts = createReceiptStore();
  const id = receipts.add({ source: "coingecko", url: "https://x/balances", status: 200, rawBody: raw });
  const store = createFactStore();
  const summary = factsFromBalances({ store, receiptId: id, body: JSON.parse(raw), maxHoldings: 3 });
  const narrative = mutateNarrative(buildTemplateNarrative({ wallet: WALLET, summary }));
  const bundle = assembleBundle({ wallet: WALLET, store, receipts, narrative, summary });
  const rawBodies = Object.fromEntries(receipts.all().map((r) => [r.id, r.rawBody]));
  return { bundle, rawBodies, id };
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const fail = (res, re) => { assert.equal(res.ok, false); assert.ok(res.errors.some((e) => re.test(e)), `errors: ${res.errors.join(" | ")}`); };

test("clean bundle passes", () => {
  const { bundle, rawBodies } = fresh();
  const r = verifyBundle({ bundle, rawBodies });
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test("tampered raw body (value changed) fails hash check", () => {
  const { bundle, rawBodies, id } = fresh();
  rawBodies[id] = rawBodies[id].replace(/"total_value_usd":"[^"]+"/, '"total_value_usd":"1"');
  fail(verifyBundle({ bundle, rawBodies }), /hash/i);
});

test("tampered fact value fails pointer match", () => {
  const { bundle, rawBodies } = fresh();
  const b = clone(bundle);
  b.facts.find((f) => f.derivation.kind === "field").value += 1000;
  fail(verifyBundle({ bundle: b, rawBodies }), /does not match|mismatch/i);
});

test("tampered display string fails formatter check", () => {
  const { bundle, rawBodies } = fresh();
  const b = clone(bundle);
  b.facts.find((f) => f.unit === "usd").display = "$999.00B";
  fail(verifyBundle({ bundle: b, rawBodies }), /display/i);
});

test("stray number in narrative fails", () => {
  const { bundle, rawBodies } = fresh((n) => n + "\nExpect a 40% rebound next week.");
  fail(verifyBundle({ bundle, rawBodies }), /number outside/i);
});

test("number spelled next to allowed entity still fails", () => {
  const { bundle, rawBodies } = fresh((n) => n.replace("USD1:", "USD1 (up 5):"));
  fail(verifyBundle({ bundle, rawBodies }), /number outside/i);
});

test("entity names with digits (wallet, USD1) are allowed", () => {
  const { bundle, rawBodies } = fresh();
  assert.ok(bundle.narrative.includes(WALLET));
  assert.equal(verifyBundle({ bundle, rawBodies }).ok, true);
});

test("unknown fact reference fails", () => {
  const { bundle, rawBodies } = fresh((n) => n + "\nExtra {{f999}}.");
  fail(verifyBundle({ bundle, rawBodies }), /unknown fact/i);
});

test("calc fact mismatch fails", () => {
  const { bundle, rawBodies } = fresh();
  const b = clone(bundle);
  b.facts.find((f) => f.derivation.kind === "calc").value = 99.9;
  fail(verifyBundle({ bundle: b, rawBodies }), /calc/i);
});

test("missing receipt body fails", () => {
  const { bundle, rawBodies, id } = fresh();
  delete rawBodies[id];
  fail(verifyBundle({ bundle, rawBodies }), /receipt .* missing/i);
});

test("pointer to nonexistent path fails", () => {
  const { bundle, rawBodies } = fresh();
  const b = clone(bundle);
  b.facts.find((f) => f.derivation.kind === "field").derivation.pointer = "/data/attributes/nope";
  fail(verifyBundle({ bundle: b, rawBodies }), /pointer/i);
});

test("bundleHash mismatch fails", () => {
  const { bundle, rawBodies } = fresh();
  const b = clone(bundle);
  b.narrative += " ";
  fail(verifyBundle({ bundle: b, rawBodies }), /bundle hash/i);
});

test("count fact (unpriced tokens) is re-derived from the raw body", () => {
  const { bundle, rawBodies } = fresh((n) => n, RAW_UNPRICED);
  const cf = bundle.facts.find((f) => f.derivation.kind === "count");
  assert.ok(cf, "count fact must exist when unpriced tokens are present");
  assert.equal(cf.value, 2);
  assert.equal(verifyBundle({ bundle, rawBodies }).ok, true);
  const b = clone(bundle);
  b.facts.find((f) => f.id === cf.id).value = 1;
  b.facts.find((f) => f.id === cf.id).display = "1";
  fail(verifyBundle({ bundle: b, rawBodies }), /count 1 does not match/i);
});
