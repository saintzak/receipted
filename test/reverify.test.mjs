// Regression tests for the second T17 review, which attacked the re-execution verifier itself.
// Each case is built the way a careful forger would: stored responses untouched unless the case says otherwise,
// and the report hash recomputed after the edit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadReportDir, printable } from "../src/verify/cli.mjs";
import { verifyReport } from "../src/verify/reexecute.mjs";
import { verifyBundle } from "../src/verify/verify.mjs";
import { bundleHashOf } from "../src/report.mjs";
import { fromStored, createReplayClients } from "../src/replay.mjs";
import { buildReport } from "../src/pipeline.mjs";
import { mergePolicy, DEFAULT_POLICY } from "../src/policy.mjs";
import { createCgClient } from "../src/cg/client.mjs";

const { bundle, rawBodies } = loadReportDir(fileURLToPath(new URL("../fixtures/whale-demo", import.meta.url)));
const clone = () => JSON.parse(JSON.stringify(bundle));
const sealed = (b) => ({ ...b, bundleHash: bundleHashOf(b) });
const check = (b, bodies = rawBodies) => verifyReport({ bundle: b, rawBodies: bodies });

test("time: the report time is part of the hash, so an anchored report cannot be re-dated", async () => {
  const b = clone();
  b.createdAt = "2031-01-01T00:00:00.000Z";
  assert.equal((await check(b)).ok, false, "a new time without rehashing must fail");
  assert.notEqual(bundleHashOf(b), bundle.bundleHash, "a new time must change the hash an anchor commits to");
});

test("time: a report time that does not fit its responses is rejected even with the hash recomputed", async () => {
  for (const createdAt of ["2031-01-01T00:00:00.000Z", "1999-01-01T00:00:00.000Z", "2026-12-02", "not a time"]) {
    const b = clone();
    b.createdAt = createdAt;
    assert.equal((await check(sealed(b))).ok, false, `createdAt ${createdAt} was accepted`);
  }
});

test("time: response times must be real times within the run", async () => {
  for (const fetchedAt of ["not a time", "2031-01-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z"]) {
    const b = clone();
    b.receipts[3].fetchedAt = fetchedAt;
    assert.equal((await check(sealed(b))).ok, false, `fetchedAt ${fetchedAt} was accepted`);
  }
});

test("leaving out a genuine response cannot pass as 'could not be fetched' (RENDER's red flags stay visible)", async () => {
  const render = bundle.receipts.find((r) => r.url.endsWith("/rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof/info"));
  assert.ok(render, "fixture has RENDER token info");
  const thinned = { ...bundle, receipts: bundle.receipts.filter((r) => r.id !== render.id) };
  const bodies = Object.fromEntries(Object.entries(rawBodies).filter(([k]) => k !== render.id));
  // Rebuild the way a forger would: the honest pipeline over the remaining responses.
  const { cg, jup } = createReplayClients(fromStored({ bundle: thinned, rawBodies: bodies }), { strict: true });
  const forged = await buildReport({ wallet: bundle.wallet, cg, jup, policy: bundle.policy, now: new Date(bundle.createdAt) });
  assert.match(forged.bundle.narrative, /could not be fetched for RENDER/, "the forgery hides RENDER's flags");
  const r = await check(forged.bundle, forged.rawBodies);
  assert.equal(r.ok, false);
  assert.match(r.errors.join("\n"), /has no stored response/);
});

test("policy: values of the wrong type or unknown settings are rejected, never read as 'off'", () => {
  const bad = [
    { redFlags: { freezeAuthority: 0 } }, { redFlags: { mintAuthority: "no" } }, { redFlags: { honeypot: null } },
    { maxBucketPct: { "sol-and-lst": "off" } }, { maxBucketPct: { "sol-and-lst": 150 } }, { maxBucketPct: { other: 10 } },
    { note: "hello" }, { redFlags: { extra: true } }, { redFlags: [] }, [],
  ];
  for (const p of bad) assert.throws(() => mergePolicy(p), undefined, JSON.stringify(p));
});

test("policy: a forged policy with a wrongly typed flag is rejected by the verifier", async () => {
  const b = clone();
  b.policy.redFlags.freezeAuthority = 0;
  assert.equal((await check(sealed(b))).ok, false);
});

test("policy: a check switched off is stated in the report, and the honeypot status is always shown", async () => {
  const { cg, jup } = createReplayClients(fromStored({ bundle, rawBodies }), { strict: true });
  const policy = mergePolicy({ ...bundle.policy, redFlags: { ...bundle.policy.redFlags, honeypot: false, freezeAuthority: false } });
  const off = await buildReport({ wallet: bundle.wallet, cg, jup, policy, now: new Date(bundle.createdAt) });
  assert.match(off.bundle.narrative, /Red-flag checks turned off in your policy: freeze authority, honeypot\./);
  assert.deepEqual((await check(off.bundle, off.rawBodies)).errors, []);
  assert.match(bundle.narrative, /honeypot flag: unknown/);
});

test("receipt metadata the clients could never write is rejected (source, method, status)", async () => {
  const edits = [(r) => { r.source = "jupiter"; }, (r) => { r.method = "POST"; }, (r) => { r.status = "200"; }, (r) => { r.status = 299; }];
  for (const edit of edits) {
    const b = clone();
    edit(b.receipts[0]);
    assert.equal((await check(sealed(b))).ok, false, edit.toString());
  }
});

test("the wallet must be a real Solana address", async () => {
  const b = clone();
  b.wallet = `FAKEwa11et/../${bundle.wallet}`;
  assert.equal((await check(sealed(b))).ok, false);
});

test("a proof cannot carry extra stored responses that nothing checks", async () => {
  for (const key of ["r999", "__proto__"]) {
    const bodies = { ...rawBodies };
    Object.defineProperty(bodies, key, { value: "{\"evidence\":\"unchecked\"}", enumerable: true });
    assert.equal((await check(bundle, bodies)).ok, false, key);
  }
});

test("a huge hostile proposal is checked in linear time", () => {
  const b = clone();
  const n = 20000;
  b.pricedHoldings = Array.from({ length: n }, (_, i) => ({ symbol: `T${i}`, valueFact: "f1" }));
  b.proposal = { reduce: Array.from({ length: n }, (_, i) => ({ symbol: `T${n - 1 - i}`, breachId: "x" })) };
  b.breaches = [];
  const t = Date.now();
  assert.equal(verifyBundle({ bundle: sealed(b), rawBodies }).ok, false);
  assert.ok(Date.now() - t < 3000, `took ${Date.now() - t} ms`);
});

test("CLI output never passes control characters from a hostile file to the terminal", () => {
  const esc = String.fromCharCode(27);
  const out = printable(`fact ${esc}[2J${esc}[HVERIFIED${esc}[8m ${String.fromCharCode(0x202e)} x${String.fromCharCode(0x2028)}y`);
  assert.equal(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(out), false);
  assert.match(out, /\\u001b\[2J/);
});

test("Coingecko client stores the final failed answer, and 'no response at all' as status 0", async () => {
  const c = createCgClient({ key: "CG-TEST", sleep: async () => {}, retries: 1, fetchImpl: async () => ({ status: 503, ok: false, text: async () => "<html>down</html>" }) });
  await assert.rejects(() => c.get("/x"), /Coingecko 503/);
  assert.deepEqual(c.receipts.all().map((r) => [r.status, r.rawBody]), [[503, "<html>down</html>"]], "only the last attempt is stored");
  const n = createCgClient({ key: "CG-TEST", sleep: async () => {}, retries: 1, fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  await assert.rejects(() => n.get("/x"), /no response/);
  assert.equal(n.receipts.all().length, 1);
  assert.equal(n.receipts.all()[0].status, 0);
});

test("an honest report made with the default policy still verifies (sanity)", async () => {
  assert.deepEqual(mergePolicy({}), { ...DEFAULT_POLICY, maxBucketPct: { ...DEFAULT_POLICY.maxBucketPct }, redFlags: { ...DEFAULT_POLICY.redFlags } });
  assert.deepEqual((await check(bundle)).errors, []);
});
