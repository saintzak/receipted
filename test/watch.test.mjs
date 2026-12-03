// Watch mode (T14): the right new/cleared diff between two runs; degraded, failed and invalid runs never mislead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadReportDir } from "../src/verify/cli.mjs";
import { fromStored, createReplayClients } from "../src/replay.mjs";
import { buildReport } from "../src/pipeline.mjs";
import { mergePolicy } from "../src/policy.mjs";
import { verifyReport } from "../src/verify/reexecute.mjs";
import { quoteUrl } from "../src/jup/client.mjs";
import { diffReports, describeBreach, watchCycle, formatCycle, parseArgs, isDegraded, MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES } from "../src/watch.mjs";

const rec = loadReportDir(fileURLToPath(new URL("../fixtures/whale-demo", import.meta.url)));
const TRUMP = rec.bundle.exits.find((x) => x.symbol === "TRUMP").address;
const RENDER = rec.bundle.exits.find((x) => x.symbol === "RENDER").address;

/** Rebuilds the recorded report with another policy, optionally answering some requests with a 429 (a degraded run). */
async function reportWith(over = {}, { failQuoteOf = null, failInfoOf = null } = {}) {
  const fixture = fromStored(rec);
  const { cg, jup } = createReplayClients(fixture, { strict: true });
  const realGet = cg.get.bind(cg);
  cg.get = async (path, params) => {
    if (failInfoOf && path.endsWith(`/${failInfoOf}/info`)) {
      const url = `https://pro-api.coingecko.com/api/v3${path}`;
      fixture.byUrl.get(url)?.shift(); // the request was made, but this time it answered 429
      cg.receipts.add({ source: "coingecko", url, status: 429, rawBody: '{"error":"rate limited"}', fetchedAt: rec.bundle.receipts[0].fetchedAt });
      throw new Error("Coingecko 429");
    }
    return realGet(path, params);
  };
  const realQuote = jup.quote.bind(jup);
  let failedOnce = false;
  jup.quote = async (q) => {
    if (failQuoteOf && q.inputMint === failQuoteOf && !failedOnce) {
      failedOnce = true;
      const id = jup.receipts.add({ source: "jupiter", url: quoteUrl(q), status: 429, rawBody: '{"error":"Too many requests"}', fetchedAt: rec.bundle.receipts[0].fetchedAt });
      return { ok: false, receiptId: id, error: "Too many requests" };
    }
    return realQuote(q);
  };
  const r = await buildReport({ wallet: rec.bundle.wallet, cg, jup, policy: mergePolicy({ ...rec.bundle.policy, ...over }), now: new Date(rec.bundle.createdAt) });
  return { bundle: r.bundle, verification: { ok: true, errors: [] }, rawBodies: r.rawBodies };
}
const tmp = () => mkdtempSync(join(tmpdir(), "receipted-watch-"));
const keys = (list) => list.map((x) => x.key.split(":").slice(0, 2).join(":"));

test("identical reports: nothing appeared, nothing cleared, sellable unchanged", () => {
  const d = diffReports(rec.bundle, rec.bundle);
  assert.deepEqual([d.appeared, d.cleared, d.notChecked, d.checkedAgain], [[], [], [], []]);
  assert.equal(d.sellable.changed, false);
});

test("relaxing the single-asset cap clears exactly the SOL overweight breach; tightening it brings it back", async () => {
  const relaxed = await reportWith({ maxSingleAssetPct: 50 });
  assert.deepEqual((await verifyReport({ bundle: relaxed.bundle, rawBodies: relaxed.rawBodies })).errors, []);
  const d = diffReports(rec.bundle, relaxed.bundle);
  assert.deepEqual(keys(d.cleared), ["OVERWEIGHT_ASSET:SOL"]);
  assert.deepEqual(d.appeared, []);
  assert.match(d.cleared[0].text, /^SOL: above the single-asset cap \(38\.0% vs 35\.0%\)$/);
  assert.deepEqual(keys(diffReports(relaxed.bundle, rec.bundle).appeared), ["OVERWEIGHT_ASSET:SOL"]);
});

test("a rate-limited run never reports CLEARED for tokens it could not check, and is not used as a baseline", async () => {
  const degraded = await reportWith({}, { failQuoteOf: TRUMP, failInfoOf: RENDER });
  assert.ok(isDegraded(degraded.bundle));
  assert.deepEqual((await verifyReport({ bundle: degraded.bundle, rawBodies: degraded.rawBodies })).errors, [], "a degraded run is still an honest, valid report");
  const d = diffReports(rec.bundle, degraded.bundle);
  assert.deepEqual(d.cleared, [], "nothing is claimed as cleared");
  assert.deepEqual(keys(d.notChecked).sort(), ["ILLIQUID_POSITION:TRUMP", "RED_FLAG_FREEZE_AUTHORITY:RENDER", "RED_FLAG_MINT_AUTHORITY:RENDER"]);
  assert.equal(d.sellable, null, "totals over different token sets are not compared");
  const back = diffReports(degraded.bundle, rec.bundle);
  assert.deepEqual(back.appeared, [], "breaches that return because the token is checked again are not NEW");
  assert.equal(back.checkedAgain.length, 3);

  const dir = tmp();
  try {
    await watchCycle({ wallet: rec.bundle.wallet, dir, run: async () => ({ bundle: rec.bundle, verification: { ok: true, errors: [] } }) });
    const r = await watchCycle({ wallet: rec.bundle.wallet, dir, run: async () => degraded });
    assert.equal(r.status, "no-change");
    assert.equal(r.partial, true);
    assert.match(formatCycle(r), /NOT CHECKED {2}RENDER: mint authority active \(this run could not check the token\)/);
    assert.match(formatCycle(r), /the baseline was kept/);
    assert.equal(JSON.parse(readFileSync(join(dir, "last.json"), "utf8")).bundleHash, rec.bundle.bundleHash, "baseline kept");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("two tokens sharing a symbol keep separate breaches (key includes the token address)", () => {
  const twin = JSON.parse(JSON.stringify(rec.bundle));
  const b = twin.breaches.find((x) => x.type === "RED_FLAG_MINT_AUTHORITY" && x.subject === "RENDER");
  b.address = "FakeRender1111111111111111111111111111111111";
  const d = diffReports(rec.bundle, twin);
  assert.equal(d.appeared.length, 1);
  assert.equal(d.cleared.length, 1);
});

test("alert text uses the display of the run's own facts, so it carries no number the verifier did not check", () => {
  for (const b of rec.bundle.breaches) {
    const text = describeBreach(rec.bundle, b);
    for (const m of text.match(/\d[\d.,]*[%MKB]?/g) ?? []) assert.ok(rec.bundle.facts.some((f) => f.display.includes(m)), `${m} in "${text}"`);
  }
});

test("watch cycles: baseline, change, no change; a policy change is called out; alerts are logged, nothing is sent", async () => {
  const dir = tmp();
  try {
    const wallet = rec.bundle.wallet;
    const original = await reportWith({});
    const relaxed = await reportWith({ maxSingleAssetPct: 50 });
    assert.equal((await watchCycle({ wallet, dir, run: async () => original })).status, "baseline");
    const second = await watchCycle({ wallet, dir, run: async () => relaxed });
    assert.equal(second.status, "change");
    assert.equal(second.policyChanged, true);
    assert.match(formatCycle(second), /your policy changed since the baseline/);
    assert.match(formatCycle(second), /CLEARED {6}SOL: above the single-asset cap/);
    const third = await watchCycle({ wallet, dir, run: async () => relaxed });
    assert.equal(third.status, "no-change");
    const log = readFileSync(join(dir, "alerts.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(log.map((e) => e.type), ["baseline", "change", "no-change"]);
    assert.ok(!existsSync(join(dir, "last.json.tmp")), "baseline written atomically");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a run that throws is logged and does not stop the watch; an invalid report never replaces the baseline", async () => {
  const dir = tmp();
  try {
    const wallet = rec.bundle.wallet;
    await watchCycle({ wallet, dir, run: async () => reportWith({}) });
    const failed = await watchCycle({ wallet, dir, run: async () => { throw new Error("Coingecko 429 on /onchain/wallets\u001b[2J"); } });
    assert.equal(failed.status, "failed");
    assert.match(formatCycle(failed), /RUN FAILED, nothing compared: Coingecko 429/);
    assert.ok(!formatCycle(failed).includes("\u001b"), "error text is escaped for the terminal");
    const forged = await reportWith({ maxSingleAssetPct: 50 });
    forged.verification = { ok: false, errors: ["forged"] };
    assert.equal((await watchCycle({ wallet, dir, run: async () => forged })).status, "invalid");
    const real = await watchCycle({ wallet, dir, run: async () => reportWith({ maxSingleAssetPct: 50 }) });
    assert.deepEqual(keys(real.cleared), ["OVERWEIGHT_ASSET:SOL"], "compared with the original baseline");
    const log = readFileSync(join(dir, "alerts.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l).type);
    assert.deepEqual(log, ["baseline", "run-failed", "invalid-report", "change"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a damaged or foreign baseline is replaced with a fresh one, never trusted", async () => {
  const dir = tmp();
  try {
    const wallet = rec.bundle.wallet;
    writeFileSync(join(dir, "last.json"), "{ half written");
    const r1 = await watchCycle({ wallet, dir, run: async () => ({ bundle: rec.bundle, verification: { ok: true, errors: [] } }) });
    assert.equal(r1.status, "baseline");
    assert.match(formatCycle(r1), /could not be read, so a new one was started/);
    const tampered = JSON.parse(readFileSync(join(dir, "last.json"), "utf8"));
    tampered.breaches = [];
    writeFileSync(join(dir, "last.json"), JSON.stringify(tampered));
    assert.match(formatCycle(await watchCycle({ wallet, dir, run: async () => ({ bundle: rec.bundle, verification: { ok: true, errors: [] } }) })), /does not match its own hash/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("arguments: a wallet is required, the interval has a floor and a ceiling, --runs needs --every", () => {
  const w = rec.bundle.wallet;
  assert.throws(() => parseArgs([]), /Usage/);
  assert.throws(() => parseArgs(["nope"]), /Usage/);
  assert.throws(() => parseArgs([w, "--every", "1"]), new RegExp(`between ${MIN_INTERVAL_MINUTES} minutes`));
  assert.throws(() => parseArgs([w, "--every", String(MAX_INTERVAL_MINUTES + 1)]), /one week/);
  assert.throws(() => parseArgs([w, "--every", "43200"]), /one week/, "a month would overflow Node's timer and run back to back");
  assert.throws(() => parseArgs([w, "--every", "abc"]), /between/);
  assert.throws(() => parseArgs([w, "--every", "15", "--runs", "0"]), /--runs/);
  assert.throws(() => parseArgs([w, "--runs", "5"]), /--runs needs --every/);
  assert.throws(() => parseArgs([w, "--bogus"]), /unknown option/);
  assert.deepEqual(parseArgs([w]), { wallet: w, everyMinutes: null, runs: 1 });
  assert.deepEqual(parseArgs([w, "--every", "15"]), { wallet: w, everyMinutes: 15, runs: null });
  assert.ok(MAX_INTERVAL_MINUTES * 60_000 < 2 ** 31 - 1);
});
