import { test } from "node:test";
import assert from "node:assert/strict";
import { memoText, checkAnchor, isSignature, MEMO_PROGRAM_ID } from "../src/anchor.mjs";

const H = "a".repeat(64);
const SIG = "4k95m1awPT4Ws38H6ZB49dWPeV8XH1RULoXckAEGcKuV4b2QV81E2oPaL8updHqvzQK1B9nMQpjd5sThzd3Wi8zi";
const rpc = (result, { ok = true, error } = {}) => async () => ({ ok, status: ok ? 200 : 503, json: async () => (error ? { error } : { result }) });
// shape taken from a real devnet Memo transaction
const tx = (memo, extra = {}) => ({ slot: 5, blockTime: 1796229061, meta: { err: null, innerInstructions: [] }, transaction: { message: { instructions: [{ program: "spl-memo", programId: MEMO_PROGRAM_ID, parsed: memo }] } }, ...extra });

test("memo text is fixed-format and rejects a bad hash", () => {
  assert.equal(memoText(H), `receipted:v1:${H}`);
  assert.throws(() => memoText("nope"));
});
test("signature shape check", () => {
  assert.ok(isSignature(SIG));
  assert.ok(!isSignature("short") && !isSignature(null) && !isSignature(`${SIG}0`));
});
test("a transaction carrying the exact memo is accepted", async () => {
  const r = await checkAnchor({ signature: SIG, bundleHash: H, fetchImpl: rpc(tx(`receipted:v1:${H}`)) });
  assert.equal(r.ok, true);
  assert.equal(r.slot, 5);
});
test("memo inside an inner instruction is accepted too", async () => {
  const t = tx("x"); t.transaction.message.instructions = []; t.meta.innerInstructions = [{ instructions: [{ programId: MEMO_PROGRAM_ID, parsed: `receipted:v1:${H}` }] }];
  assert.equal((await checkAnchor({ signature: SIG, bundleHash: H, fetchImpl: rpc(t) })).ok, true);
});
test("a different hash, no memo, a failed tx, a missing tx and a foreign program are all refused", async () => {
  const other = await checkAnchor({ signature: SIG, bundleHash: H, fetchImpl: rpc(tx(`receipted:v1:${"b".repeat(64)}`)) });
  assert.equal(other.ok, false);
  const none = tx("x"); none.transaction.message.instructions = [];
  assert.equal((await checkAnchor({ signature: SIG, bundleHash: H, fetchImpl: rpc(none) })).ok, false);
  assert.equal((await checkAnchor({ signature: SIG, bundleHash: H, fetchImpl: rpc(tx(`receipted:v1:${H}`, { meta: { err: { InstructionError: [0, "x"] } } })) })).ok, false);
  assert.equal((await checkAnchor({ signature: SIG, bundleHash: H, fetchImpl: rpc(null) })).ok, false);
  const foreign = tx(`receipted:v1:${H}`); foreign.transaction.message.instructions[0].programId = "11111111111111111111111111111111";
  assert.equal((await checkAnchor({ signature: SIG, bundleHash: H, fetchImpl: rpc(foreign) })).ok, false);
});
test("bad input and RPC failures raise clear errors", async () => {
  await assert.rejects(() => checkAnchor({ signature: "bad", bundleHash: H }), /signature/);
  await assert.rejects(() => checkAnchor({ signature: SIG, bundleHash: H, cluster: "evil" }), /cluster/);
  await assert.rejects(() => checkAnchor({ signature: SIG, bundleHash: H, fetchImpl: rpc(null, { ok: false }) }), /503/);
  await assert.rejects(() => checkAnchor({ signature: SIG, bundleHash: H, fetchImpl: rpc(null, { error: { message: "boom" } }) }), /boom/);
});
