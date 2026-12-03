import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createAppServer } from "../src/server.mjs";

let server, base;
before(async () => { server = createAppServer(); await new Promise((r) => server.listen(0, "127.0.0.1", r)); base = `http://127.0.0.1:${server.address().port}`; });
after(() => server.close());
const post = (path, body, raw) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: raw ?? JSON.stringify(body) });

test("static files cannot escape the public folder (path traversal, encoded dots, .env)", async () => {
  for (const p of ["/..%2fsrc%2fserver.mjs", "/%2e%2e/package.json", "/../package.json", "/.env", "/..%2f.env", "/%00"]) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
});

test("malformed JSON and bad policy values are the caller's error (400), never a server fault", async () => {
  assert.equal((await post("/api/run", null, "{oops")).status, 400);
  for (const policy of [{ maxSingleAssetPct: "abc" }, { minStablePct: -5 }, { maxPositionsToMeasure: 999 }, { exitSlippagePct: 80 }, "text", 5]) {
    const r = await post("/api/run", { fixture: "whale-demo", policy });
    assert.ok(r.status === 400 || r.status === 200, `${JSON.stringify(policy)} -> ${r.status}`);
    if (typeof policy === "object") assert.equal(r.status, 400, JSON.stringify(policy));
  }
});

test("unknown fixtures, expired runs and bad addresses are rejected cleanly", async () => {
  assert.equal((await post("/api/run", { fixture: "../../etc" })).status, 400);
  assert.equal((await post("/api/verify", { runId: "nope", bundle: {} })).status, 404);
  assert.equal((await post("/api/ask", { runId: "nope", question: "hi" })).status, 404);
  assert.equal((await fetch(`${base}/api/export/nope`)).status, 404);
  assert.equal((await fetch(`${base}/api/receipt/nope/r1`)).status, 404);
  assert.equal((await post("/api/live", { wallet: "not-an-address" })).status, 400);
});

test("a prototype-pollution style policy does not change defaults for the next request", async () => {
  await post("/api/run", { fixture: "whale-demo", policy: JSON.parse('{"__proto__":{"maxSingleAssetPct":1},"constructor":{"prototype":{"polluted":true}}}') });
  const cfg = await (await fetch(`${base}/api/config`)).json();
  assert.equal(cfg.defaultPolicy.maxSingleAssetPct, 35);
  assert.equal({}.polluted, undefined);
});

test("the exported proof file contains no API key material", async () => {
  const run = await (await post("/api/run", { fixture: "whale-demo", policy: {} })).json();
  const text = await (await fetch(`${base}/api/export/${run.runId}`)).text();
  assert.ok(!/x-cg-pro-api-key|CG-[A-Za-z0-9]{20,}|sk-ant-/.test(text));
});

test("anchor endpoint: unknown run 404, bad signature 400, matching memo accepted, other hash refused", async () => {
  assert.equal((await post("/api/anchor", { runId: "nope", signature: "x" })).status, 404);
  const run = await (await post("/api/run", { fixture: "whale-demo" })).json();
  assert.equal((await post("/api/anchor", { runId: run.runId, signature: "bad" })).status, 400);
  assert.match((await (await fetch(`${base}/api/memo/${run.runId}`)).json()).memo, /^receipted:v1:[0-9a-f]{64}$/);
  const SIG = "4k95m1awPT4Ws38H6ZB49dWPeV8XH1RULoXckAEGcKuV4b2QV81E2oPaL8updHqvzQK1B9nMQpjd5sThzd3Wi8zi";
  const memo = (m) => async () => ({ ok: true, status: 200, json: async () => ({ result: { slot: 9, blockTime: 1796229061, meta: { err: null }, transaction: { message: { instructions: [{ programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", parsed: m }] } } } }) });
  const hash = (await (await fetch(`${base}/api/memo/${run.runId}`)).json()).memo;
  const s2 = createAppServer({ anchorFetch: memo(hash) }); await new Promise((r) => s2.listen(0, "127.0.0.1", r));
  const b2 = `http://127.0.0.1:${s2.address().port}`;
  const r2 = await (await fetch(`${b2}/api/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fixture: "whale-demo" }) })).json();
  const ok = await (await fetch(`${b2}/api/anchor`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: r2.runId, signature: SIG }) })).json();
  s2.close();
  assert.equal(ok.ok, true, "same fixture gives the same hash, so the memo matches");
  assert.equal((await (await post("/api/anchor", { runId: run.runId, signature: SIG })).json().catch(() => ({}))).ok ?? false, false);
});

test("requests from another site or host are refused (CSRF, DNS rebinding)", async () => {
  const { request } = await import("node:http");
  const port = server.address().port;
  const send = (headers, body = "{}") => new Promise((resolve) => {
    const r = request({ host: "127.0.0.1", port, path: "/api/run", method: "POST", headers }, (res) => { res.resume(); resolve(res.statusCode); });
    r.end(body);
  });
  assert.equal(await send({ "content-type": "application/json", origin: "https://evil.example" }), 403);
  assert.equal(await send({ "content-type": "application/json", host: "evil.example" }), 403);
  assert.equal(await send({ "content-type": "text/plain" }), 403);
  assert.equal(await send({ "content-type": "application/json", origin: `http://127.0.0.1:${port}` }, JSON.stringify({ fixture: "whale-demo" })), 200);
});

test("malformed bodies and prototype keys are 400/404, never 500", async () => {
  for (const p of ["/api/run", "/api/ask", "/api/verify", "/api/anchor"]) {
    assert.equal((await post(p, null, "null")).status, 400, p);
    assert.equal((await post(p, null, "[1]")).status, 400, p);
  }
  const run = await (await post("/api/run", { fixture: "whale-demo" })).json();
  for (const id of ["__proto__", "constructor", "toString"]) assert.equal((await fetch(`${base}/api/receipt/${run.runId}/${id}`)).status, 404, id);
  assert.equal((await post("/api/verify", { runId: run.runId, bundle: null, rehash: true })).status, 400);
  const v = await (await post("/api/verify", { runId: run.runId, bundle: { facts: "x" }, rehash: true })).json();
  assert.equal(v.ok, false);
  assert.equal((await post("/api/ask", { runId: run.runId, question: {} })).status, 400);
  assert.equal((await post("/api/anchor", { runId: run.runId, signature: "4k95m1awPT4Ws38H6ZB49dWPeV8XH1RULoXckAEGcKuV4b2QV81E2oPaL8updHqvzQK1B9nMQpjd5sThzd3Wi8zi", cluster: "constructor" })).status, 400);
});

test("live runs are capped: the limit answers 429 before any network call", async () => {
  const had = process.env.COINGECKO_API_KEY;
  process.env.COINGECKO_API_KEY = "test-placeholder";
  const s = createAppServer({ liveLimitPerHour: 0 });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  try {
    const r = await fetch(`http://127.0.0.1:${s.address().port}/api/live`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" }) });
    assert.equal(r.status, 429);
  } finally {
    s.close();
    if (had === undefined) delete process.env.COINGECKO_API_KEY; else process.env.COINGECKO_API_KEY = had;
  }
});
