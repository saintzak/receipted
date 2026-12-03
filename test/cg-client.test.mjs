import { test } from "node:test";
import assert from "node:assert/strict";
import { createCgClient } from "../src/cg/client.mjs";

const KEY = "CG-TESTKEY-1234567890";
const noSleep = async () => {};
const res = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) });

function client(fetchImpl, extra = {}) {
  return createCgClient({ key: KEY, fetchImpl, sleep: noSleep, retries: 3, ...extra });
}

test("200: returns body and a receipt with hash, no key leaked", async () => {
  const c = client(async (url, opts) => {
    assert.equal(opts.headers["x-cg-pro-api-key"], KEY);
    return res(200, { data: { x: 1 } });
  });
  const { receiptId, body } = await c.get("/ping", { networks: "solana" });
  assert.deepEqual(body, { data: { x: 1 } });
  const r = c.receipts.get(receiptId);
  assert.equal(r.source, "coingecko");
  assert.match(r.sha256, /^[0-9a-f]{64}$/);
  assert.ok(r.url.includes("networks=solana"));
  assert.ok(!JSON.stringify(r).includes(KEY));
});

test("429 then 200: retries and succeeds", async () => {
  let n = 0;
  const c = client(async () => (++n < 2 ? res(429, { status: {} }) : res(200, { ok: true })));
  const { body } = await c.get("/ping");
  assert.equal(n, 2);
  assert.deepEqual(body, { ok: true });
});

test("timeout error then 200: retries", async () => {
  let n = 0;
  const c = client(async () => {
    if (++n < 3) throw Object.assign(new Error("fetch failed"), { cause: { code: "ETIMEDOUT" } });
    return res(200, { ok: 1 });
  });
  await c.get("/ping");
  assert.equal(n, 3);
});

test("403: no retry, clear plan message", async () => {
  let n = 0;
  const c = client(async () => (n++, res(403, { status: { error_message: "plan" } })));
  await assert.rejects(c.get("/onchain/wallets/x/balances"), /plan|Analyst|403/i);
  assert.equal(n, 1);
});

test("400 includes API message and does not retry", async () => {
  let n = 0;
  const c = client(async () => (n++, res(400, { status: { error_message: "Missing required parameter: networks" } })));
  await assert.rejects(c.get("/x"), /Missing required parameter: networks/);
  assert.equal(n, 1);
});

test("gives up after retries on persistent 500", async () => {
  let n = 0;
  const c = client(async () => (n++, res(500, {})));
  await assert.rejects(c.get("/x"), /500/);
  assert.equal(n, 4);
});
