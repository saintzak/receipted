import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPolicy, DEFAULT_POLICY } from "../src/policy.mjs";

function withPolicy(obj, fn) {
  const dir = mkdtempSync(join(tmpdir(), "policy-"));
  const p = join(dir, "policy.json");
  writeFileSync(p, JSON.stringify(obj));
  try { return fn(p); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("missing policy.json gives the defaults", () => {
  assert.deepEqual(loadPolicy(join(tmpdir(), "does-not-exist.json")), { ...DEFAULT_POLICY, maxBucketPct: { ...DEFAULT_POLICY.maxBucketPct } });
});
test("user values override defaults and bucket caps merge", () => {
  withPolicy({ exitSlippagePct: 1, maxBucketPct: { "usd-stables": 10 } }, (p) => {
    const pol = loadPolicy(p);
    assert.equal(pol.exitSlippagePct, 1);
    assert.equal(pol.maxBucketPct["sol-and-lst"], 60);
    assert.equal(pol.maxBucketPct["usd-stables"], 10);
  });
});
test("nonsense values are rejected", () => {
  withPolicy({ exitSlippagePct: 0 }, (p) => assert.throws(() => loadPolicy(p), /exitSlippagePct/));
  withPolicy({ exitSlippagePct: "2" }, (p) => assert.throws(() => loadPolicy(p), /exitSlippagePct/));
  withPolicy({ maxPositionsToMeasure: 2.5 }, (p) => assert.throws(() => loadPolicy(p), /maxPositionsToMeasure/));
  withPolicy({ minStablePct: -1 }, (p) => assert.throws(() => loadPolicy(p), /minStablePct/));
});
