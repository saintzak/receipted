import { createServer } from "node:http";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, extname, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { loadEnv } from "./env.mjs";
import { checkAnchor, memoText } from "./anchor.mjs";
import { runAgent, isSolanaAddress } from "./agent.mjs";
import { createCgClient } from "./cg/client.mjs";
import { loadFixture, createReplayClients } from "./replay.mjs";
import { mergePolicy, DEFAULT_POLICY } from "./policy.mjs";
import { verifyReport } from "./verify/reexecute.mjs";
import { bundleHashOf } from "./report.mjs";
import { readPointer } from "./facts.mjs";
import { askReceipted, checkAnswer, presetAnswer, PRESETS } from "./ask.mjs";
import { createAnthropicClient } from "./llm.mjs";
import { makeProof } from "./proof.mjs";
import { tmpdir } from "node:os";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PUBLIC = join(ROOT, "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
const MAX_EXCERPT = 6000;
const runs = new Map(); // runId -> { rawBodies, bundle }

const json = (res, status, body) => { res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
class BadRequest extends Error { status = 400; }
/** A data source (Coingecko, Jupiter, the recorded demo) could not answer: its message is safe to show and useful. */
class Upstream extends Error { status = 502; }
const asUpstream = (e) => (e.status ? e : new Upstream(e.message.startsWith("Replay:") ? "This policy needs a quote that was not recorded. Keep the recorded loss limit, or run live." : e.message));
const MAX_BODY = 2_000_000;
async function readJson(req) {
  let s = "";
  for await (const c of req) { s += c; if (s.length > MAX_BODY) throw Object.assign(new BadRequest("request too large"), { status: 413 }); }
  let v;
  try { v = s ? JSON.parse(s) : {}; } catch { throw new BadRequest("request body is not valid JSON"); }
  if (v === null || typeof v !== "object" || Array.isArray(v)) throw new BadRequest("request body must be a JSON object");
  return v;
}

/**
 * The UI is a local tool. Requests must name this server as their host (blocks DNS rebinding) and, when a browser
 * sends an Origin, come from this page (blocks other websites from driving the API with the server's keys).
 */
function sameOrigin(req) {
  const port = req.socket.localPort;
  const host = String(req.headers.host ?? "");
  if (![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host)) return false;
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://${host}`) return false;
  if (req.method === "POST" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return false;
  return true;
}
/** Policy values come from the browser, so a bad one is the caller's mistake (400), not a server fault. */
function policyFrom(over) {
  try { return mergePolicy(over && typeof over === "object" ? over : {}); } catch (e) { throw new BadRequest(e.message); }
}
const listFixtures = () => { const d = join(ROOT, "fixtures"); return existsSync(d) ? readdirSync(d).filter((n) => existsSync(join(d, n, "bundle.json"))).sort((a, b) => (b === "whale-demo") - (a === "whale-demo") || a.localeCompare(b)) : []; };
function remember(result, rawBodies) {
  const runId = randomUUID().slice(0, 8);
  runs.set(runId, { rawBodies, bundle: result.bundle });
  if (runs.size > 20) runs.delete(runs.keys().next().value);
  return { runId, bundle: result.bundle, verification: result.verification };
}

async function handleApi(req, res, url, ctx) {
  if (req.method === "GET" && url.pathname === "/api/config") {
    return json(res, 200, { fixtures: listFixtures(), liveAvailable: Boolean(process.env.COINGECKO_API_KEY), askAvailable: Boolean(ctx.llm || process.env.ANTHROPIC_API_KEY), presets: PRESETS, defaultPolicy: DEFAULT_POLICY });
  }
  if (req.method === "POST" && url.pathname === "/api/run") {
    const { fixture, policy } = await readJson(req);
    if (!listFixtures().includes(fixture)) return json(res, 400, { error: "Unknown fixture" });
    const fx = loadFixture(join(ROOT, "fixtures", fixture));
    const { cg, jup } = createReplayClients(fx);
    const p = policyFrom(policy);
    const out = join(tmpdir(), "receipted-run");
    const result = await runAgent({ wallet: fx.bundle.wallet, cg, jup, policy: p, outDir: out, now: new Date(fx.bundle.createdAt) }).catch((e) => { throw asUpstream(e); });
    return json(res, 200, remember(result, Object.fromEntries(cg.receipts.all().map((r) => [r.id, r.rawBody]))));
  }
  if (req.method === "POST" && url.pathname === "/api/live") {
    if (!process.env.COINGECKO_API_KEY) return json(res, 400, { error: "No API key configured on the server." });
    const { wallet, policy } = await readJson(req);
    if (!isSolanaAddress(wallet)) throw new BadRequest("That is not a valid Solana address.");
    const p = policyFrom(policy);
    // One live run at a time and a few per hour: each run spends API quota and many public Jupiter quotes.
    if (ctx.liveBusy) return json(res, 429, { error: "A live run is already in progress. Wait for it to finish." });
    ctx.liveRuns = ctx.liveRuns.filter((t) => Date.now() - t < 3600_000);
    if (ctx.liveRuns.length >= ctx.liveLimitPerHour) return json(res, 429, { error: "Live run limit reached for this hour. The recorded demos still work." });
    ctx.liveBusy = true;
    ctx.liveRuns.push(Date.now());
    try {
      const cg = createCgClient({ key: process.env.COINGECKO_API_KEY });
      const result = await runAgent({ wallet, cg, policy: p, outDir: ctx.reportsDir }).catch((e) => { throw asUpstream(e); });
      return json(res, 200, remember(result, Object.fromEntries(cg.receipts.all().map((r) => [r.id, r.rawBody]))));
    } finally {
      ctx.liveBusy = false;
    }
  }
  if (req.method === "GET" && url.pathname.startsWith("/api/receipt/")) {
    const [, , , runId, id] = url.pathname.split("/");
    const run = runs.get(runId);
    const raw = run && Object.hasOwn(run.rawBodies, id) ? run.rawBodies[id] : null;
    if (typeof raw !== "string") return json(res, 404, { error: "Receipt not found (run again)" });
    const meta = run.bundle.receipts.find((r) => r.id === id);
    const pointer = url.searchParams.get("pointer");
    let pointerValue = null;
    if (pointer) { try { pointerValue = readPointer(JSON.parse(raw), pointer); } catch { /* not JSON */ } }
    return json(res, 200, { meta, bytes: raw.length, excerpt: raw.slice(0, MAX_EXCERPT), truncated: raw.length > MAX_EXCERPT, pointer, pointerValue });
  }
  if (req.method === "GET" && url.pathname.startsWith("/api/export/")) {
    const run = runs.get(url.pathname.split("/")[3]);
    if (!run) return json(res, 404, { error: "Run expired, run again" });
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-disposition": 'attachment; filename="receipted-proof.json"', "cache-control": "no-store" });
    return res.end(JSON.stringify(makeProof(run)));
  }
  if (req.method === "POST" && url.pathname === "/api/ask") {
    const { runId, preset, question } = await readJson(req);
    const run = runs.get(runId);
    if (!run) return json(res, 404, { error: "Run expired, run again" });
    if (preset) {
      if (!PRESETS.some((p) => p.id === preset)) return json(res, 400, { error: "Unknown preset question" });
      const answer = presetAnswer(preset, run.bundle);
      const check = checkAnswer({ answer, bundle: run.bundle });
      return json(res, 200, { ok: check.ok, answer: check.ok ? answer : null, refs: check.refs, errors: check.errors, attempts: 0, source: "preset" });
    }
    if (typeof question !== "string") throw new BadRequest("question must be text");
    if (!ctx.llm && !process.env.ANTHROPIC_API_KEY) return json(res, 400, { error: "Free-text questions need ANTHROPIC_API_KEY in the server's .env. The preset questions work without it." });
    if (ctx.modelCalls.filter((t) => Date.now() - t < 3600_000).length >= 40) return json(res, 429, { error: "Question limit reached for this hour." });
    ctx.modelCalls.push(Date.now());
    const llm = ctx.llm ?? createAnthropicClient({ key: process.env.ANTHROPIC_API_KEY, model: process.env.RECEIPTED_MODEL || undefined });
    const out = await askReceipted({ bundle: run.bundle, question, llm });
    return json(res, 200, { ...out, source: "model" });
  }
  if (req.method === "POST" && url.pathname === "/api/verify") {
    const { runId, bundle, rehash } = await readJson(req);
    const run = runs.get(runId);
    if (!run) return json(res, 404, { error: "Run expired, run again" });
    if (bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) throw new BadRequest("bundle must be a JSON object");
    const b = rehash ? { ...bundle, bundleHash: bundleHashOf(bundle) } : bundle;
    return json(res, 200, await verifyReport({ bundle: b, rawBodies: run.rawBodies }));
  }
  if (req.method === "POST" && url.pathname === "/api/anchor") {
    const { runId, signature, cluster } = await readJson(req);
    const run = runs.get(runId);
    if (!run) return json(res, 404, { error: "Run expired, run again" });
    try { return json(res, 200, await checkAnchor({ signature, cluster: cluster ?? "devnet", bundleHash: run.bundle.bundleHash, fetchImpl: ctx.anchorFetch ?? fetch })); }
    catch (e) { throw new BadRequest(e.message); }
  }
  if (req.method === "GET" && url.pathname.startsWith("/api/memo/")) {
    const run = runs.get(url.pathname.split("/")[3]);
    if (!run) return json(res, 404, { error: "Run expired, run again" });
    return json(res, 200, { memo: memoText(run.bundle.bundleHash) });
  }
  return json(res, 404, { error: "Not found" });
}

export function createAppServer({ reportsDir = join(ROOT, "reports"), llm = null, anchorFetch = null, liveLimitPerHour = 10 } = {}) {
  const ctx = { reportsDir, llm, anchorFetch, modelCalls: [], liveBusy: false, liveRuns: [], liveLimitPerHour };
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      if (!sameOrigin(req)) return json(res, 403, { error: "Requests must come from this page on this machine." });
      if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url, ctx);
      const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
      const file = resolve(PUBLIC, rel);
      if (!file.startsWith(PUBLIC) || !existsSync(file)) { res.writeHead(404); return res.end("Not found"); }
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-store" });
      res.end(readFileSync(file));
    } catch (e) {
      // Caller mistakes say what was wrong; anything else is logged here and not echoed (it can name local paths).
      if (!e.status) console.error(e);
      if (!res.headersSent) json(res, e.status ?? 500, { error: e.status ? e.message : "Internal error. See the server log." });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  loadEnv();
  const port = Number(process.env.PORT ?? 4310);
  createAppServer().listen(port, "127.0.0.1", () => console.log(`Receipted UI on http://127.0.0.1:${port}`));
}
