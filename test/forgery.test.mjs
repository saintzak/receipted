// Every forgery found in the T17 independent review, as a regression test. Each edit is made the way a careful
// forger would: the report hash is recomputed afterwards, and the stored responses are left untouched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadReportDir } from "../src/verify/cli.mjs";
import { verifyReport } from "../src/verify/reexecute.mjs";
import { bundleHashOf } from "../src/report.mjs";
import { FORMATTERS } from "../src/facts.mjs";

const { bundle, rawBodies } = loadReportDir(fileURLToPath(new URL("../fixtures/whale-demo", import.meta.url)));
const clone = () => JSON.parse(JSON.stringify(bundle));
const sealed = (b) => ({ ...b, bundleHash: bundleHashOf(b) });
const exitOf = (b, s) => b.exits.find((x) => x.symbol === s);
const addFact = (b, f) => { b.facts.push(f); return f.id; };

async function rejected(name, edit) {
  const b = clone();
  edit(b);
  const r = await verifyReport({ bundle: sealed(b), rawBodies });
  assert.equal(r.ok, false, `${name} was accepted`);
  return r.errors;
}

test("sanity: the recorded report passes the full check, including re-execution", async () => {
  assert.deepEqual((await verifyReport({ bundle, rawBodies })).errors, []);
});

const FORGERIES = {
  // hiding things
  "drop the SOL overweight breach by removing SOL from the holdings list": (b) => { b.pricedHoldings = b.pricedHoldings.filter((h) => h.symbol !== "SOL"); b.breaches = b.breaches.filter((x) => x.subject !== "SOL" || x.type !== "OVERWEIGHT_ASSET"); b.proposal.reduce = []; },
  "null out the breaches, proposal, exposure and exits sections": (b) => { b.breaches = null; b.proposal = null; b.exposure = null; b.exits = null; },
  "count SOL as a stablecoin through extraCoinIds": (b) => { b.exposure.buckets.find((x) => x.key === "usd-stables").extraCoinIds = ["solana"]; },
  "remove RENDER's mint and freeze flags": (b) => { const s = b.safety.find((x) => x.symbol === "RENDER"); s.mintAuthority = null; s.freezeAuthority = null; b.breaches = b.breaches.filter((x) => x.subject !== "RENDER" || !x.type.startsWith("RED_FLAG_M") && !x.type.startsWith("RED_FLAG_F")); },
  "delete TRUMP's exit and its breach": (b) => { b.exits = b.exits.filter((x) => x.symbol !== "TRUMP"); b.breaches = b.breaches.filter((x) => x.subject !== "TRUMP" || x.type !== "ILLIQUID_POSITION"); },
  "mark SOL as no-route": (b) => { Object.assign(exitOf(b, "SOL"), { status: "no-route", best: null, firstFail: null, ratioFact: null, error: "COULD_NOT_FIND_ANY_ROUTE" }); },
  "cut the policy breaches section out of the narrative": (b) => { b.narrative = b.narrative.split("\nPolicy breaches:")[0]; },
  "delete one breach line from the narrative": (b) => { b.narrative = b.narrative.split("\n").filter((l) => !l.includes("single-asset cap")).join("\n"); },
  // relabelling
  "swap the RENDER and PUMP exit symbols": (b) => { exitOf(b, "RENDER").symbol = "PUMP_"; exitOf(b, "PUMP").symbol = "RENDER"; exitOf(b, "PUMP_").symbol = "PUMP"; },
  "relabel a fact": (b) => { b.facts[0].label = "Sellable within the loss limit"; },
  "point the hero at the wallet total": (b) => { b.headline.exitableFact = b.totalFact; },
  "point the hero share at another percentage": (b) => { b.headline.shareFact = b.pricedHoldings[0].shareFact; },
  "change the headline's position list": (b) => { b.headline.symbols = ["SOL"]; },
  "point an exit-curve dot at another fact": (b) => { exitOf(b, "SOL").curve[0].usdFact = b.totalFact; },
  "claim SOL sells in full by pointing best.usdFact at its value": (b) => { const x = exitOf(b, "SOL"); x.best.usdFact = x.valueFact; },
  "swap one narrative placeholder for another fact": (b) => { const ids = [...b.narrative.matchAll(/\{\{(f\d+)\}\}/g)].map((m) => m[1]); b.narrative = b.narrative.replace(`{{${ids[2]}}}`, `{{${ids[3]}}}`); },
  "relabel the wallet": (b) => { b.wallet = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1"; },
  "change the icon of a token": (b) => { const k = Object.keys(b.icons)[0]; b.icons[k] = "https://coin-images.coingecko.com/coins/images/1/large/bitcoin.png"; },
  // inventing numbers
  "policy fact with a forged scale carrying $500M": (b) => { const id = addFact(b, { id: "f9001", label: "x", unit: "usd", value: 500e6, display: "$500.00M", derivation: { kind: "policy", key: "maxSingleAssetPct", scale: 500e6 / 35 } }); b.headline.exitableFact = id; },
  "policy fact reading a prototype property": (b) => { addFact(b, { id: "f9002", label: "x", unit: "count", value: 6, display: "6", derivation: { kind: "policy", key: "constructor.name.length" } }); },
  "entity '900' lets the narrative say $900M": (b) => { b.entities.push("900"); b.narrative += "\nYou can exit $900M."; },
  "full-width digits in the narrative": (b) => { b.narrative += "\nYou can exit $９００M."; },
  "Arabic-Indic digits in the narrative": (b) => { b.narrative += "\nYou can exit ٩٠٠M."; },
  "a sentence of advice added to the narrative": (b) => { b.narrative += "\nSell everything now."; },
  "duplicate fact id placed first": (b) => { const f = b.facts.find((x) => x.id === "f1"); b.facts.unshift({ ...f, value: f.value * 3, display: FORMATTERS[f.unit](f.value * 3) }); },
  "a field fact pointing at null reads as zero": (b) => { addFact(b, { id: "f9003", label: "x", unit: "usd", value: 0, display: "$0.00", derivation: { kind: "field", receipt: "r1", pointer: "/data/attributes/balances/9/coingecko_coin_id" } }); },
  "raw amount rounded by float": (b) => { const f = b.facts.find((x) => x.unit === "raw" && x.display.length > 16); f.display = String(Number(f.display)); },
  "an extra policy setting": (b) => { b.policy.secret = 1; },
  "remove a stored response from the list": (b) => { b.receipts = b.receipts.slice(0, -1); },
};

for (const [name, edit] of Object.entries(FORGERIES)) {
  test(`forgery rejected: ${name}`, async () => { await rejected(name, edit); });
}

test("a malformed report is INVALID, never a crash", async () => {
  for (const b of [null, 5, "x", {}, { facts: "x", receipts: [] }, { facts: [null], receipts: [null], narrative: 5 }]) {
    const r = await verifyReport({ bundle: b, rawBodies });
    assert.equal(r.ok, false);
  }
  assert.equal((await verifyReport({ bundle, rawBodies: null })).ok, false);
  assert.equal((await verifyReport({ bundle, rawBodies: { ...rawBodies, r1: { not: "text" } } })).ok, false);
});
