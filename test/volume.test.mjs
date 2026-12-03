// Days-to-exit from Coingecko's one-day volume (T7).
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { loadReportDir } from "../src/verify/cli.mjs";
import { verifyReport } from "../src/verify/reexecute.mjs";
import { bundleHashOf } from "../src/report.mjs";
import { CALCS, fmtDays, fmtPctCapped } from "../src/facts.mjs";
import { mergePolicy } from "../src/policy.mjs";
import { fetchTokenData, attachVolume } from "../src/analysis/tokenData.mjs";
import { createFactStore } from "../src/facts.mjs";
import { NATIVE_SOL, WSOL_MINT } from "../src/analysis/exit.mjs";
import * as verifyMod from "../src/verify/verify.mjs";

const { bundle, rawBodies } = loadReportDir(fileURLToPath(new URL("../fixtures/whale-demo", import.meta.url)));
const fact = (id) => bundle.facts.find((f) => f.id === id);
const sealed = (b) => ({ ...b, bundleHash: bundleHashOf(b) });

test("daysToExit: position / (volume x share of volume)", () => {
  assert.equal(CALCS.daysToExit([1000, 10000, 10]), 1);
  assert.equal(CALCS.daysToExit([5000, 10000, 50]), 1);
  assert.equal(CALCS.daysToExit([1, 0, 10]), Infinity);
  assert.equal(CALCS.daysToExit([1, 10, 0]), Infinity);
});

test("days display rounds up, never understates, and does not print millions of days", () => {
  assert.equal(fmtDays(0.05), "under 0.1 days");
  assert.equal(fmtDays(2.71), "2.8 days");
  assert.equal(fmtDays(2.7), "2.7 days");
  assert.equal(fmtDays(1234), "over 365 days");
  assert.equal(fmtPctCapped(27.34), "27.3%");
  assert.equal(fmtPctCapped(1e8), "over 1,000%");
});

test("policy: the volume share must be above 0 and at most 100", () => {
  assert.equal(mergePolicy({}).volumeParticipationPct, 10);
  for (const v of [0, -5, 101, "10", null]) assert.throws(() => mergePolicy({ volumeParticipationPct: v }), undefined, String(v));
  assert.equal(mergePolicy({ volumeParticipationPct: 25 }).volumeParticipationPct, 25);
});

test("the recorded report carries volume facts for each measured position, and the narrative cites them", () => {
  const withVol = bundle.exits.filter((x) => x.volume);
  assert.ok(withVol.length >= 5);
  for (const x of withVol) {
    const days = fact(x.volume.daysFact);
    assert.equal(days.derivation.fn, "daysToExit");
    assert.deepEqual(days.derivation.inputs, [x.valueFact, x.volume.volumeFact, x.volume.participationFact]);
    assert.equal(fact(x.volume.participationFact).derivation.key, "volumeParticipationPct");
    assert.ok(bundle.narrative.includes(`{{${x.volume.daysFact}}}`), `${x.symbol} days cited in the narrative`);
  }
  assert.match(bundle.narrative, /Trading depth/);
});

test("the volume number is read from the stored Coingecko response", async () => {
  const x = bundle.exits.find((e) => e.symbol === "SOL");
  const vf = fact(x.volume.volumeFact);
  assert.equal(vf.derivation.kind, "field");
  assert.match(vf.derivation.pointer, /^\/data\/\d+\/attributes\/volume_usd\/h24$/);
  assert.equal(vf.derivation.pointer.includes("balances"), false);
  assert.deepEqual((await verifyReport({ bundle, rawBodies })).errors, []);
});

test("forging the volume, the days or the share is rejected even with the hash recomputed", async () => {
  const x = bundle.exits.find((e) => e.symbol === "TRUMP");
  for (const [name, edit] of Object.entries({
    "claim a much larger volume": (b, f) => { f(x.volume.volumeFact).value *= 1000; f(x.volume.volumeFact).display = "$13.34B"; },
    "claim fewer days": (b, f) => { f(x.volume.daysFact).value = 1; f(x.volume.daysFact).display = "1.0 days"; },
    "point the days at another token's volume": (b, f) => { f(x.volume.daysFact).derivation.inputs[1] = b.exits.find((e) => e.symbol === "SOL").volume.volumeFact; },
    "lower the policy share the days use": (b, f) => { f(x.volume.participationFact).value = 90; f(x.volume.participationFact).display = "90.0%"; },
    "drop the volume lines from the narrative": (b) => { b.narrative = b.narrative.split("\n").filter((l) => !/Trading depth|traded over the last day/.test(l)).join("\n"); },
    "remove the volume from one position": (b) => { b.exits.find((e) => e.symbol === "TRUMP").volume = null; },
  })) {
    const b = JSON.parse(JSON.stringify(bundle));
    edit(b, (id) => b.facts.find((f) => f.id === id));
    assert.equal((await verifyReport({ bundle: sealed(b), rawBodies })).ok, false, name);
  }
});

test("a changed volume share in the policy changes the days and still verifies", async () => {
  const { createReplayClients, fromStored } = await import("../src/replay.mjs");
  const { buildReport } = await import("../src/pipeline.mjs");
  const { cg, jup } = createReplayClients(fromStored({ bundle, rawBodies }), { strict: true });
  const r = await buildReport({ wallet: bundle.wallet, cg, jup, policy: mergePolicy({ ...bundle.policy, volumeParticipationPct: 20 }), now: new Date(bundle.createdAt) });
  const sol = r.bundle.exits.find((e) => e.symbol === "SOL");
  const days = r.bundle.facts.find((f) => f.id === sol.volume.daysFact).value;
  const before = fact(bundle.exits.find((e) => e.symbol === "SOL").volume.daysFact).value;
  assert.ok(Math.abs(days * 2 - before) < 1e-9, "twice the share halves the days");
  assert.deepEqual((await verifyReport({ bundle: r.bundle, rawBodies: r.rawBodies })).errors, []);
});

test("fetchTokenData: native SOL uses wrapped SOL, zero or missing volume gives none, a failure gives nothing", async () => {
  const cg = { async get() { return { receiptId: "r1", body: { data: [
    { attributes: { address: WSOL_MINT, image_url: "https://coin-images.coingecko.com/x.png", volume_usd: { h24: "500.5" } } },
    { attributes: { address: "A".repeat(40), image_url: "https://evil.example/x.png", volume_usd: { h24: "0" } } },
    { attributes: { address: "B".repeat(40), volume_usd: null } },
  ] } }; } };
  const r = await fetchTokenData({ cg, addresses: [NATIVE_SOL, "A".repeat(40), "B".repeat(40)] });
  assert.deepEqual(r.volumes[NATIVE_SOL], { receipt: "r1", pointer: "/data/0/attributes/volume_usd/h24", value: 500.5 });
  assert.equal(r.icons[NATIVE_SOL].url, "https://coin-images.coingecko.com/x.png");
  assert.deepEqual(Object.keys(r.volumes), [NATIVE_SOL]);
  assert.deepEqual(Object.keys(r.icons), [NATIVE_SOL]);
  const down = await fetchTokenData({ cg: { async get() { throw new Error("down"); } }, addresses: ["A".repeat(40)] });
  assert.deepEqual(down, { icons: {}, volumes: {} });
});

test("attachVolume skips positions with no route and positions without volume", () => {
  const store = createFactStore();
  const v = store.policy({ label: "x", unit: "pct", key: "k", value: 1, display: (n) => String(n) });
  const exits = [{ symbol: "A", address: "a", status: "no-route", valueFact: v }, { symbol: "B", address: "b", status: "full", valueFact: v }];
  attachVolume({ store, exits, volumes: { a: { receipt: "r1", pointer: "/x", value: 1 } }, policy: mergePolicy({}), valueOf: () => 1000 });
  assert.deepEqual(exits.map((x) => x.volume), [null, null]);
  assert.equal(store.all().length, 1, "no volume or policy fact is created when no position uses it");
});

test("days display uses plain formatting (no locale data needed) and rounds up to one decimal", () => {
  assert.equal(fmtDays(12.31), "12.4 days");
  assert.equal(fmtDays(365), "365.0 days");
  assert.equal(fmtDays(365.01), "over 365 days");
  assert.equal(fmtDays(Infinity), "over 365 days");
});

test("fetchTokenData: one failed chunk of 30 loses only its own tokens", async () => {
  const addrs = Array.from({ length: 31 }, (_, i) => `Tok${String(i).padStart(2, "0")}`.padEnd(40, "x"));
  let call = 0;
  const cg = { async get(path) {
    call++;
    if (call === 2) throw new Error("Coingecko 429");
    const list = path.split("/").pop().split(",");
    return { receiptId: `r${call}`, body: { data: list.map((address) => ({ attributes: { address, volume_usd: { h24: "1000" } } })) } };
  } };
  const r = await fetchTokenData({ cg, addresses: addrs });
  assert.equal(call, 2);
  assert.equal(Object.keys(r.volumes).length, 30);
  assert.equal(r.volumes[addrs[30]], undefined);
});

test("fetchTokenData: volume values that are not plain numbers, or below a dollar, are skipped", async () => {
  const odd = [true, ["5"], "1e-320", "0.5", "", " ", "NaN", "Infinity", { h: 1 }, 1e400];
  const addrs = odd.map((_, i) => `Odd${i}`.padEnd(40, "y"));
  const cg = { async get() { return { receiptId: "r1", body: { data: odd.map((h24, i) => ({ attributes: { address: addrs[i], volume_usd: { h24 } } })) } }; } };
  assert.deepEqual((await fetchTokenData({ cg, addresses: addrs })).volumes, {});
});

test("the per-number rules alone (no re-execution) catch a volume taken from another token or days built the wrong way", () => {
  const { verifyBundle } = verifyMod;
  const x = bundle.exits.find((e) => e.symbol === "TRUMP");
  const other = bundle.exits.find((e) => e.symbol !== "TRUMP" && e.volume && fact(e.volume.volumeFact).derivation.receipt === fact(x.volume.volumeFact).derivation.receipt);
  assert.ok(other, "another token's volume sits in the same stored response");
  const cases = {
    "volume is read from another token's record": (b, f) => {
      const src = f(other.volume.volumeFact);
      Object.assign(f(x.volume.volumeFact), { value: src.value, display: src.display, derivation: { ...src.derivation } });
    },
    "days are not built from this position": (b, f) => { const d = f(x.volume.daysFact).derivation; [d.inputs[0], d.inputs[1]] = [d.inputs[1], d.inputs[0]]; },
    "share is not this position over its volume": (b, f) => { f(x.volume.shareFact).derivation.inputs.reverse(); },
    "volume share is not your policy value": (b) => { b.exits.find((e) => e.symbol === "TRUMP").volume.participationFact = x.valueFact; },
  };
  for (const [msg, edit] of Object.entries(cases)) {
    const b = JSON.parse(JSON.stringify(bundle));
    edit(b, (id) => b.facts.find((f) => f.id === id));
    const errors = verifyBundle({ bundle: sealed(b), rawBodies }).errors;
    assert.ok(errors.some((e) => e.includes(msg)), `${msg}: ${errors.join(" | ")}`);
  }
});

test("a report in another format version gets a clear message", async () => {
  const b = sealed({ ...JSON.parse(JSON.stringify(bundle)), version: 1 });
  const { errors } = await verifyReport({ bundle: b, rawBodies });
  assert.ok(errors.some((e) => /format version 1, and this verifier checks version 2/.test(e)), errors.join(" | "));
});
