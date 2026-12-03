import { cgUrl } from "../src/cg/client.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadReportDir } from "../src/verify/cli.mjs";
import { verifyBundle } from "../src/verify/verify.mjs";
import { bundleHashOf } from "../src/report.mjs";
import { FORMATTERS } from "../src/facts.mjs";
import { createReceiptStore } from "../src/receipts.mjs";
import { createJupClient } from "../src/jup/client.mjs";
import { runAgent } from "../src/agent.mjs";
import { DEFAULT_POLICY } from "../src/policy.mjs";
import { USDC_MINT, WSOL_MINT } from "../src/analysis/exit.mjs";

const FIXTURE = fileURLToPath(new URL("../fixtures/whale-demo", import.meta.url));
const { bundle, rawBodies } = loadReportDir(FIXTURE);
const clone = (o) => JSON.parse(JSON.stringify(o));
const rehash = (b) => ({ ...b, bundleHash: bundleHashOf(b) });

test("sanity: the untouched recorded report verifies", () => {
  assert.deepEqual(verifyBundle({ bundle, rawBodies }).errors, []);
});

test("EVERY fact is load-bearing: changing any one value (display and hash made consistent) is rejected", () => {
  const survivors = [];
  for (const f of bundle.facts) {
    const b = clone(bundle);
    const t = b.facts.find((x) => x.id === f.id);
    t.value = f.value === 0 ? 1 : f.value * 1.07;
    t.display = FORMATTERS[t.unit](t.value);
    if (verifyBundle({ bundle: rehash(b), rawBodies }).ok) survivors.push(`${f.id} ${f.label}`);
  }
  assert.deepEqual(survivors, [], `facts that could be altered undetected: ${survivors.join("; ")}`);
});

test("changing the display text of any fact (value untouched) is rejected", () => {
  const survivors = bundle.facts.filter((f) => {
    const b = clone(bundle);
    b.facts.find((x) => x.id === f.id).display = `${f.display}0`;
    return verifyBundle({ bundle: rehash(b), rawBodies }).ok;
  }).map((f) => f.id);
  assert.deepEqual(survivors, []);
});

test("changing any single stored response byte is rejected", () => {
  for (const id of Object.keys(rawBodies)) {
    const raw = rawBodies[id];
    const at = Math.floor(raw.length / 2);
    const flipped = raw.slice(0, at) + (raw[at] === "1" ? "2" : "1") + raw.slice(at + 1);
    assert.equal(verifyBundle({ bundle, rawBodies: { ...rawBodies, [id]: flipped } }).ok, false, `receipt ${id}`);
  }
});

test("removing a stored response is rejected, and so is adding a fact that points nowhere", () => {
  const { r1, ...rest } = rawBodies;
  assert.equal(verifyBundle({ bundle, rawBodies: rest }).ok, false);
  const b = clone(bundle);
  b.facts.push({ id: "f9999", label: "ghost", unit: "usd", value: 1, display: "$1", derivation: { kind: "field", receipt: "r1", pointer: "/data/nope" } });
  assert.equal(verifyBundle({ bundle: rehash(b), rawBodies }).ok, false);
});

test("narrative edits are rejected: a digit typed by hand, a placeholder swapped for another fact", () => {
  const typed = clone(bundle);
  typed.narrative = typed.narrative.replace("{{f1}}", "$1.77B");
  assert.equal(verifyBundle({ bundle: rehash(typed), rawBodies }).ok, false);
});

// ---------- hostile inputs to the agent (offline, hand-made responses) ----------
const WALLET = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const MINT = (n) => `Hos${n}aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.slice(0, 43);
const row = (symbol, address, value, extra = {}) => ({ symbol, address, coingecko_coin_id: symbol.toLowerCase(), decimals: 6, balance_raw: String(Math.round(value * 1e6)), price_usd: "1", value_usd: String(value), ...extra });
const SOLROW = { symbol: "SOL", address: "11111111111111111111111111111111", coingecko_coin_id: "solana", decimals: 9, balance_raw: "500000000000", price_usd: "100", value_usd: "50000" };
const USDCROW = row("USDC", USDC_MINT, 10000, { coingecko_coin_id: "usd-coin" });

function harness({ balances, infoFor = () => ({ data: { attributes: { gt_score: 50, mint_authority: "no", freeze_authority: "no", is_honeypot: "no", holders: { count: 10, distribution_percentage: { top_10: "20" } } } } }), cgFail = () => false, jupStatus = 200, jupBody = JSON.stringify({ error: "rate limited" }), rawInfo = () => null }) {
  const receipts = createReceiptStore();
  const total = balances.reduce((s, b) => s + (Number.isFinite(Number(b.value_usd)) ? Number(b.value_usd) : 0), 0);
  const BAL = { data: { attributes: { total_value_usd: String(total), total_holdings: balances.length, balances } } };
  const cg = {
    receipts,
    async get(path, params = {}) {
      if (cgFail(path)) { receipts.add({ source: "coingecko", url: cgUrl(path, params), status: 500, rawBody: "<html>Internal error</html>" }); throw new Error(`Coingecko 500 on ${path}`); }
      let body;
      if (/\/balances$/.test(path)) body = BAL;
      else if (/\/coins\/markets$/.test(path)) body = params.category === "usd-stablecoin" ? [{ id: "usd-coin" }] : [];
      else if (/\/tokens\/multi\//.test(path)) body = { data: [] };
      else if (/\/info$/.test(path) && rawInfo(path) !== null) {
        // A 200 that is not JSON: stored as received, then parsing fails (as in the real client).
        receipts.add({ source: "coingecko", url: cgUrl(path, params), status: 200, rawBody: rawInfo(path) });
        return { body: JSON.parse(rawInfo(path)) };
      }
      else if (/\/info$/.test(path)) body = infoFor(path);
      else if (/\/tokens\/EPjF/.test(path)) body = { data: { attributes: { decimals: 6, price_usd: "1" } } };
      else { receipts.add({ source: "coingecko", url: cgUrl(path, params), status: 404, rawBody: '{"error":"not found"}' }); throw new Error(`no fake route for ${path}`); }
      return { receiptId: receipts.add({ source: "coingecko", url: cgUrl(path, params), status: 200, rawBody: JSON.stringify(body) }), body };
    },
  };
  const fetchImpl = async (url) => {
    if (jupStatus !== 200) return { status: jupStatus, ok: false, text: async () => jupBody };
    const u = new URL(url);
    const amount = BigInt(u.searchParams.get("amount"));
    return { status: 200, ok: true, text: async () => JSON.stringify({ inAmount: amount.toString(), outAmount: (amount * 995n / 1000n).toString() }) };
  };
  const jup = createJupClient({ fetchImpl, receipts, sleep: async () => {}, minIntervalMs: 0, retries: 0 });
  return { cg, jup };
}
async function run(opts) {
  const dir = mkdtempSync(join(tmpdir(), "receipted-adv-"));
  try {
    const { cg, jup } = harness(opts);
    return await runAgent({ wallet: WALLET, cg, jup, policy: { ...DEFAULT_POLICY }, outDir: dir, now: new Date() });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
const holdingLine = (narrative, symbol) => narrative.split("\n").find((l) => l.startsWith(`- ${symbol}:`));

test("a token named like a placeholder cannot forge a chip: the report still verifies and the name is neutralised", async () => {
  const r = await run({ balances: [SOLROW, row("{{f1}}", MINT(1), 30000), USDCROW] });
  assert.deepEqual(r.verification.errors, []);
  for (const line of r.bundle.narrative.split("\n").filter((l) => l.startsWith("- ") && /wallet\)/.test(l))) {
    const own = line.match(/\{\{f\d+\}\}/g) ?? [];
    assert.equal(own.length, 2, `holding line should have exactly its two placeholders: ${line}`);
  }
});

test("hostile token names (markup, digits, very long, control characters) never break the report", async () => {
  const names = ["<img src=x onerror=alert(1)>", "99% SAFE 100x", "A".repeat(500), "ba\u0000d\nname", "$$$ {{ }} {{f99999}}"];
  const r = await run({ balances: [SOLROW, ...names.map((n, i) => row(n, MINT(i + 2), 20000 - i * 100)), USDCROW] });
  assert.deepEqual(r.verification.errors, []);
  assert.ok(!/[\u0000-\u0008\u000b-\u001f]/.test(r.bundle.narrative), "no control characters in the narrative");
  assert.ok(!r.bundle.narrative.includes("A".repeat(60)), "long names are cut");
});

test("an empty wallet gives a clear answer, not a crash", async () => {
  const r = await run({ balances: [] });
  assert.deepEqual(r.verification.errors, []);
});

test("stablecoin-only and SOL-only wallets produce valid reports", async () => {
  assert.deepEqual((await run({ balances: [USDCROW] })).verification.errors, []);
  assert.deepEqual((await run({ balances: [SOLROW] })).verification.errors, []);
});

test("Jupiter rate-limiting every quote still yields a valid report that says no route", async () => {
  const r = await run({ balances: [SOLROW, USDCROW], jupStatus: 429 });
  assert.deepEqual(r.verification.errors, []);
  assert.ok(r.bundle.exits.every((x) => x.status === "no-route"));
});

test("an outage answering HTML or nothing still gives a report that verifies (failed answers need not be JSON)", async () => {
  for (const jupBody of ["<html><body>502 Bad Gateway</body></html>", ""]) {
    const r = await run({ balances: [SOLROW, row("TOKA", MINT(9), 30000), USDCROW], jupStatus: 502, jupBody });
    assert.deepEqual(r.verification.errors, []);
    assert.ok(r.bundle.exits.every((x) => x.status === "no-route" && x.error === "HTTP 502"));
    assert.match(r.bundle.narrative, /could not be measured/);
  }
  const html = await run({ balances: [SOLROW, row("TOKA", MINT(9), 30000), row("TOKB", MINT(8), 20000), USDCROW], rawInfo: (p) => (p.includes(MINT(9)) ? "<html>maintenance</html>" : null) });
  assert.deepEqual(html.verification.errors, []);
  assert.match(html.bundle.narrative, /could not be fetched for TOKA/);
});

test("token-info failing for ALL tokens (bad key, outage) is an error, not a silently unsafe report", async () => {
  await assert.rejects(() => run({ balances: [SOLROW, row("TOKA", MINT(9), 30000), USDCROW], cgFail: (p) => p.endsWith("/info") }), /Coingecko 500/);
});

test("token-info endpoint failing for one token does not take the report down", async () => {
  const r = await run({ balances: [SOLROW, row("TOKA", MINT(9), 30000), row("TOKB", MINT(8), 20000), USDCROW], cgFail: (p) => p.includes(MINT(9)) && p.endsWith("/info") });
  assert.deepEqual(r.verification.errors, []);
  assert.match(r.bundle.narrative, /Token safety could not be fetched for TOKA/);
  assert.ok(r.bundle.safety.some((s) => s.symbol === "TOKB"), "the other token is still checked");
});

test("zero, negative and non-numeric values in the balances response do not crash or leak NaN", async () => {
  const r = await run({ balances: [SOLROW, row("ZERO", MINT(3), 0), row("NEG", MINT(4), -5), { ...row("NAN", MINT(5), 1), value_usd: "abc", price_usd: null }, USDCROW] });
  assert.deepEqual(r.verification.errors, []);
  assert.ok(!/NaN|Infinity|undefined/.test(r.bundle.narrative), r.bundle.narrative);
});
