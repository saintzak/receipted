import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgent } from "../src/agent.mjs";
import { loadFixture, createReplayClients } from "../src/replay.mjs";
import { DEFAULT_POLICY } from "../src/policy.mjs";

// Uses the real responses recorded on 2026-12-02 for a public wallet (fixtures/whale-demo).
const FIXTURE = fileURLToPath(new URL("../fixtures/whale-demo", import.meta.url));
const recorded = loadFixture(FIXTURE);

async function replay(policyOverride = {}) {
  const dir = mkdtempSync(join(tmpdir(), "receipted-replay-"));
  try {
    const { cg, jup } = createReplayClients(recorded);
    const policy = { ...recorded.bundle.policy, ...policyOverride };
    return await runAgent({ wallet: recorded.bundle.wallet, cg, jup, policy, outDir: dir, now: new Date(recorded.bundle.createdAt) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("replay with the recorded policy reproduces the identical bundle hash and verifies", async () => {
  const { bundle, verification } = await replay();
  assert.deepEqual(verification.errors, []);
  assert.equal(bundle.bundleHash, recorded.bundle.bundleHash);
  assert.equal(bundle.receipts.length, recorded.bundle.receipts.length);
});

test("replay keeps the original fetch timestamps", async () => {
  const { bundle } = await replay();
  assert.equal(bundle.receipts[0].fetchedAt, recorded.bundle.receipts[0].fetchedAt);
});

test("changing a policy limit that needs no new quotes works and changes the breaches", async () => {
  const base = await replay();
  const loose = await replay({ maxSingleAssetPct: 50 });
  assert.deepEqual(loose.verification.errors, []);
  const key = (b) => b.breaches.map((x) => `${x.type}:${x.subject}`);
  assert.ok(key(base.bundle).includes("OVERWEIGHT_ASSET:SOL"));
  assert.ok(!key(loose.bundle).includes("OVERWEIGHT_ASSET:SOL"));
  assert.notEqual(loose.bundle.bundleHash, base.bundle.bundleHash);
});

test("a change that needs a quote that was never recorded fails with a clear message", async () => {
  await assert.rejects(() => replay({ exitSlippagePct: 3 }), /not recorded/);
});

test("default policy equals the recorded one (fixture was made with defaults)", () => {
  assert.deepEqual(recorded.bundle.policy, DEFAULT_POLICY);
});

test("every recorded fixture replays to its own identical hash", async () => {
  const { readdirSync } = await import("node:fs");
  const root = fileURLToPath(new URL("../fixtures", import.meta.url));
  for (const name of readdirSync(root)) {
    const fx = loadFixture(join(root, name));
    const dir = mkdtempSync(join(tmpdir(), "receipted-replay-"));
    try {
      const { cg, jup } = createReplayClients(fx);
      const r = await runAgent({ wallet: fx.bundle.wallet, cg, jup, policy: fx.bundle.policy, outDir: dir, now: new Date(fx.bundle.createdAt) });
      assert.deepEqual(r.verification.errors, [], name);
      assert.equal(r.bundle.bundleHash, fx.bundle.bundleHash, name);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
