import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createFactStore, factsFromBalances } from "../src/facts.mjs";
import { buildTemplateNarrative, render } from "../src/narrative.mjs";
import { isSolanaAddress } from "../src/agent.mjs";

// Real Coingecko response recorded 2026-12-02 (key stripped). Not synthetic.
const body = JSON.parse(readFileSync(new URL("../research/probe/balances.json", import.meta.url), "utf8"));

test("field facts point at the exact JSON location and match the raw value", () => {
  const store = createFactStore();
  const s = factsFromBalances({ store, receiptId: "r1", body, maxHoldings: 3 });
  const f = store.get(s.holdings[0].valueFact);
  const idx = Number(f.derivation.pointer.split("/")[4]);
  assert.equal(f.value, Number(body.data.attributes.balances[idx].value_usd));
  assert.equal(s.holdings.length, 3);
});

test("share is a calc fact computed from value and total", () => {
  const store = createFactStore();
  const s = factsFromBalances({ store, receiptId: "r1", body, maxHoldings: 1 });
  const share = store.get(s.holdings[0].shareFact);
  const v = store.get(s.holdings[0].valueFact).value;
  const t = store.get(s.total).value;
  assert.equal(share.derivation.kind, "calc");
  assert.ok(Math.abs(share.value - (v / t) * 100) < 1e-9);
});

test("narrative uses placeholders only; render substitutes display strings", () => {
  const store = createFactStore();
  const s = factsFromBalances({ store, receiptId: "r1", body, maxHoldings: 2 });
  const n = buildTemplateNarrative({ wallet: "W", summary: s });
  assert.ok(/\{\{f\d+\}\}/.test(n));
  assert.ok(!/\$\d/.test(n), "no raw dollar amounts in the template");
  assert.ok(/\$\d/.test(render(n, store.get)));
});

test("unexpected response shape throws a clear error", () => {
  assert.throws(() => factsFromBalances({ store: createFactStore(), receiptId: "r1", body: {} }), /Unexpected balances response/);
});

test("address validation", () => {
  assert.equal(isSolanaAddress("9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"), true);
  assert.equal(isSolanaAddress("0xabc"), false);
  assert.equal(isSolanaAddress(""), false);
  assert.equal(isSolanaAddress(undefined), false);
});
