import { test } from "node:test";
import assert from "node:assert/strict";
import { createAnthropicClient } from "../src/llm.mjs";

const fake = (status, body) => {
  const calls = [];
  return { calls, fetchImpl: async (url, init) => { calls.push({ url, init }); return { ok: status < 300, status, json: async () => body }; } };
};

test("request has no sampling parameters, low effort, room for thinking, and a fallback", async () => {
  const f = fake(200, { stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: '{"answer":' }, { type: "text", text: '"x"}' }] });
  const out = await createAnthropicClient({ key: "k", fetchImpl: f.fetchImpl }).complete({ system: "s", messages: [{ role: "user", content: "q" }] });
  assert.equal(out, '{"answer":"x"}', "all text blocks are joined, thinking blocks skipped");
  const body = JSON.parse(f.calls[0].init.body);
  assert.equal(body.temperature, undefined);
  assert.equal(body.output_config.effort, "low");
  assert.ok(body.max_tokens >= 2000);
  assert.equal(body.fallbacks, "default");
  assert.equal(f.calls[0].init.headers["anthropic-beta"], "server-side-fallback-2026-07-01");
});

test("a refusal returns an empty reply (the gate then withholds it); an API error raises", async () => {
  assert.equal(await createAnthropicClient({ key: "k", fetchImpl: fake(200, { stop_reason: "refusal", content: [] }).fetchImpl }).complete({ system: "", messages: [] }), "");
  await assert.rejects(() => createAnthropicClient({ key: "k", fetchImpl: fake(400, { error: { message: "bad" } }).fetchImpl }).complete({ system: "", messages: [] }), /400/);
});
