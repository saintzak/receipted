import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { loadReportDir } from "../src/verify/cli.mjs";
import { makeProof, parseProof, PROOF_FORMAT } from "../src/proof.mjs";

const FIXTURE = fileURLToPath(new URL("../fixtures/whale-demo", import.meta.url));
const CLI = fileURLToPath(new URL("../src/verify/cli.mjs", import.meta.url));
const { bundle, rawBodies } = loadReportDir(FIXTURE);

function cli(proof) {
  const dir = mkdtempSync(join(tmpdir(), "receipted-proof-"));
  const file = join(dir, "proof.json");
  writeFileSync(file, typeof proof === "string" ? proof : JSON.stringify(proof));
  const r = spawnSync(process.execPath, [CLI, file], { encoding: "utf8" });
  rmSync(dir, { recursive: true, force: true });
  return r;
}

test("a proof file is self-contained and verifies offline with the CLI (exit 0)", () => {
  const r = cli(makeProof({ bundle, rawBodies }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /VERIFIED/);
});

test("editing a stored API response inside the proof file is caught (exit 2)", () => {
  const p = makeProof({ bundle, rawBodies: { ...rawBodies } });
  p.receipts.r1 = p.receipts.r1.replace('"total_holdings":277', '"total_holdings":1');
  const r = cli(p);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /hash/);
});

test("editing a number in the bundle inside the proof file is caught (exit 2)", () => {
  const p = makeProof({ bundle: JSON.parse(JSON.stringify(bundle)), rawBodies });
  p.bundle.facts[0].value = 1;
  p.bundle.facts[0].display = "$1";
  const r = cli(p);
  assert.equal(r.status, 2);
});

test("a file that is not a proof gives a clear error, not a crash", () => {
  const r = cli(JSON.stringify({ hello: "world" }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, new RegExp(PROOF_FORMAT));
});

test("parseProof rejects malformed input", () => {
  assert.throws(() => parseProof("not json"), /not valid JSON/);
  assert.throws(() => parseProof(JSON.stringify({ format: PROOF_FORMAT, bundle: {} })), /receipts/);
});
