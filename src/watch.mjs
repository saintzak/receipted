import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, renameSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadEnv } from "./env.mjs";
import { createCgClient } from "./cg/client.mjs";
import { runAgent } from "./agent.mjs";
import { isSolanaAddress } from "./address.mjs";
import { breachKey } from "./analysis/breaches.mjs";
import { isRouteError } from "./analysis/exitFacts.mjs";
import { NATIVE_SOL } from "./analysis/exit.mjs";
import { bundleHashOf } from "./report.mjs";
import { canonicalJson } from "./receipts.mjs";
import { printable } from "./verify/cli.mjs";

export const MIN_INTERVAL_MINUTES = 10; // a run is about 10 Coingecko and up to about 60 Jupiter requests
export const MAX_INTERVAL_MINUTES = 7 * 24 * 60; // one week; also well under Node's timer limit (about 24.8 days)
const KEEP_REPORTS = 5;

const factOf = (bundle, id) => (bundle.facts ?? []).find((f) => f.id === id);
const EXIT_TYPES = new Set(["ILLIQUID_POSITION", "NO_EXIT_ROUTE"]);

/** One breach as a short line. Numbers are the displays of that run's verified facts, never recomputed here. */
export function describeBreach(bundle, b) {
  const v = b.valueFact ? factOf(bundle, b.valueFact)?.display : null;
  const l = b.limitFact ? factOf(bundle, b.limitFact)?.display : null;
  const what = {
    OVERWEIGHT_ASSET: "above the single-asset cap", OVERWEIGHT_GROUP: "above its group cap", LOW_STABLES: "stablecoins below the minimum",
    ILLIQUID_POSITION: "too little can be sold within the loss limit", NO_EXIT_ROUTE: "no route to USDC",
    RED_FLAG_HOLDER_CONCENTRATION: "top holders above the red-flag level", RED_FLAG_MINT_AUTHORITY: "mint authority active",
    RED_FLAG_FREEZE_AUTHORITY: "freeze authority active", RED_FLAG_HONEYPOT: "flagged as a honeypot",
  }[b.type] ?? b.type;
  return `${b.subject}: ${what}${v ? ` (${v}${l ? ` vs ${l}` : ""})` : ""}`;
}

/**
 * Tokens a run could not check: a quote that failed for a reason other than "no route" (rate limit, outage), or a
 * token-info request that failed. Their breaches are absent because nothing was checked, not because they cleared.
 */
export function uncheckedIn(bundle) {
  const exits = bundle.exits ?? [];
  const safety = new Set((bundle.safety ?? []).map((s) => s.address));
  return {
    exit: new Set(exits.filter((x) => x.status === "no-route" && !isRouteError(x.error)).map((x) => x.address)),
    safety: new Set(exits.filter((x) => x.address !== NATIVE_SOL && !safety.has(x.address)).map((x) => x.address)),
  };
}
const isUncheckedIn = (unchecked, b) => Boolean(b.address) && (EXIT_TYPES.has(b.type) ? unchecked.exit : b.type.startsWith("RED_FLAG_") ? unchecked.safety : new Set()).has(b.address);
export const isDegraded = (bundle) => { const u = uncheckedIn(bundle); return u.exit.size + u.safety.size > 0; };

/**
 * What changed between two verified reports of the same wallet. A breach is the same breach when its type, subject and
 * token address match; its numbers may move without an alert. A breach missing because the token could not be checked
 * this time is listed as notChecked, never as cleared; one that returns because the token is checked again is
 * listed as checkedAgain, never as new. The sellable totals are compared only when both runs measured the same tokens.
 */
export function diffReports(prev, next) {
  const index = (r) => new Map((r.breaches ?? []).map((b) => [breachKey(b), b]));
  const before = index(prev);
  const after = index(next);
  const uPrev = uncheckedIn(prev);
  const uNext = uncheckedIn(next);
  const out = { appeared: [], cleared: [], notChecked: [], checkedAgain: [], sellable: null };
  for (const [k, b] of after) if (!before.has(k)) (isUncheckedIn(uPrev, b) ? out.checkedAgain : out.appeared).push({ key: k, text: describeBreach(next, b) });
  for (const [k, b] of before) if (!after.has(k)) (isUncheckedIn(uNext, b) ? out.notChecked : out.cleared).push({ key: k, text: describeBreach(prev, b) });
  const total = (r) => (r.headline?.exitableFact ? factOf(r, r.headline.exitableFact) : null);
  const sameSet = canonicalJson(prev.headline?.symbols ?? null) === canonicalJson(next.headline?.symbols ?? null) && !uPrev.exit.size && !uNext.exit.size;
  const a = total(prev);
  const b = total(next);
  if (a && b && sameSet) out.sellable = { from: a.display, to: b.display, changed: a.display !== b.display };
  return out;
}

function readBaseline(path, wallet) {
  if (!existsSync(path)) return { baseline: null };
  try {
    const b = JSON.parse(readFileSync(path, "utf8"));
    if (b?.wallet !== wallet) return { baseline: null, problem: "the saved baseline is for another wallet" };
    if (bundleHashOf(b) !== b.bundleHash) return { baseline: null, problem: "the saved baseline does not match its own hash" };
    return { baseline: b };
  } catch {
    return { baseline: null, problem: "the saved baseline could not be read" };
  }
}

function writeAtomic(path, text) {
  writeFileSync(`${path}.tmp`, text);
  renameSync(`${path}.tmp`, path);
}

/** Keeps the newest report folders (their names start with the run time), deletes the rest. */
function pruneReports(dir, keep = KEEP_REPORTS) {
  if (!existsSync(dir)) return;
  const names = readdirSync(dir).sort();
  for (const name of names.slice(0, Math.max(0, names.length - keep))) rmSync(join(dir, name), { recursive: true, force: true });
}

/**
 * One watch cycle. `run()` returns { bundle, verification } for the wallet, or throws. Nothing in a cycle can stop the
 * watch: a failed run or an invalid report is logged, never compared, and never replaces the baseline. A run that
 * could not check some tokens is compared (with those tokens marked "not checked") but does not replace the baseline.
 * Alerts are returned, printed by the caller and appended to alerts.log in `dir`; nothing is sent anywhere.
 */
export async function watchCycle({ wallet, dir, run, now = new Date() }) {
  mkdirSync(dir, { recursive: true });
  const lastPath = join(dir, "last.json");
  const record = (event) => appendFileSync(join(dir, "alerts.log"), JSON.stringify({ at: now.toISOString(), wallet, ...event }) + "\n");
  let result;
  try {
    result = await run();
  } catch (e) {
    record({ type: "run-failed", error: String(e?.message ?? e) });
    return { status: "failed", error: String(e?.message ?? e) };
  }
  const { bundle, verification } = result;
  if (!verification.ok) {
    record({ type: "invalid-report", errors: verification.errors.slice(0, 3) });
    return { status: "invalid", errors: verification.errors };
  }
  const { baseline, problem } = readBaseline(lastPath, wallet);
  const degraded = isDegraded(bundle);
  if (!baseline) {
    if (degraded) {
      record({ type: "partial-run", note: "some tokens could not be checked; not used as a baseline", problem });
      return { status: "partial-no-baseline", problem };
    }
    writeAtomic(lastPath, JSON.stringify(bundle));
    record({ type: "baseline", problem, breaches: (bundle.breaches ?? []).map((b) => describeBreach(bundle, b)) });
    return { status: "baseline", problem, breaches: (bundle.breaches ?? []).length };
  }
  const diff = diffReports(baseline, bundle);
  const policyChanged = canonicalJson(baseline.policy) !== canonicalJson(bundle.policy);
  if (!degraded) writeAtomic(lastPath, JSON.stringify(bundle));
  const quiet = !diff.appeared.length && !diff.cleared.length;
  const status = quiet ? "no-change" : "change";
  record({ type: status, partial: degraded, policyChanged, ...diff });
  return { status, partial: degraded, policyChanged, ...diff };
}

export function formatCycle(result) {
  const p = (s) => printable(s);
  if (result.status === "failed") return `RUN FAILED, nothing compared: ${p(result.error)}`;
  if (result.status === "invalid") return `REPORT INVALID, not compared:\n${result.errors.slice(0, 3).map((e) => "- " + p(e)).join("\n")}`;
  const note = result.problem ? ` (${result.problem}, so a new one was started)` : "";
  if (result.status === "partial-no-baseline") return `Some tokens could not be checked in this run, so it is not used as a baseline${note}.`;
  if (result.status === "baseline") return `Baseline saved${note}: ${result.breaches} breach(es) under the current policy. Later runs report what appears or clears.`;
  const lines = [result.status === "no-change" ? "No breach appeared or cleared." : "CHANGE since the baseline:"];
  if (result.policyChanged) lines.push("  Note: your policy changed since the baseline, which can add or clear breaches by itself.");
  for (const x of result.appeared) lines.push(`  NEW          ${p(x.text)}`);
  for (const x of result.cleared) lines.push(`  CLEARED      ${p(x.text)}`);
  for (const x of result.notChecked) lines.push(`  NOT CHECKED  ${p(x.text)} (this run could not check the token)`);
  for (const x of result.checkedAgain) lines.push(`  CHECKED      ${p(x.text)} (not checked last time)`);
  if (result.sellable?.changed) lines.push(`  Sellable within the loss limit: ${result.sellable.from} -> ${result.sellable.to}`);
  if (result.partial) lines.push("  Some tokens could not be checked in this run; the baseline was kept.");
  return lines.join("\n");
}

export function parseArgs(argv) {
  const args = { wallet: null, everyMinutes: null, runs: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--every") args.everyMinutes = Number(argv[++i]);
    else if (argv[i] === "--runs") args.runs = Number(argv[++i]);
    else if (!argv[i].startsWith("--")) args.wallet = argv[i];
    else throw new Error(`unknown option ${argv[i]}`);
  }
  if (!isSolanaAddress(args.wallet)) throw new Error("Usage: npm run watch -- <solana-wallet-address> [--every <minutes>] [--runs <n>]");
  if (args.everyMinutes !== null && !(Number.isFinite(args.everyMinutes) && args.everyMinutes >= MIN_INTERVAL_MINUTES && args.everyMinutes <= MAX_INTERVAL_MINUTES)) {
    throw new Error(`--every must be between ${MIN_INTERVAL_MINUTES} minutes and one week (${MAX_INTERVAL_MINUTES} minutes)`);
  }
  if (args.runs !== null && !(Number.isInteger(args.runs) && args.runs >= 1)) throw new Error("--runs must be a whole number of at least 1");
  if (args.runs !== null && args.everyMinutes === null) throw new Error("--runs needs --every (without --every the watch makes one run)");
  if (args.everyMinutes === null) args.runs = 1;
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnv();
  if (!process.env.COINGECKO_API_KEY) throw new Error("COINGECKO_API_KEY is missing. Copy .env.example to .env and set it.");
  const dir = join("watch", args.wallet);
  const reportsDir = join(dir, "reports");
  for (let n = 1; args.runs === null || n <= args.runs; n++) {
    console.log(`[${new Date().toISOString()}] run ${n}${args.runs ? ` of ${args.runs}` : ""}`);
    const result = await watchCycle({ wallet: args.wallet, dir, run: async () => runAgent({ wallet: args.wallet, cg: createCgClient({ key: process.env.COINGECKO_API_KEY }), outDir: reportsDir }) });
    console.log(formatCycle(result));
    pruneReports(reportsDir);
    if (args.runs !== null && n >= args.runs) break;
    await new Promise((r) => setTimeout(r, args.everyMinutes * 60_000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(`Error: ${printable(e.message)}`); process.exit(1); });
}
