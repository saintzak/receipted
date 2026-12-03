import { canonicalJson } from "../receipts.mjs";
import { fromStored, createReplayClients } from "../replay.mjs";
import { buildReport } from "../pipeline.mjs";
import { mergePolicy } from "../policy.mjs";
import { isSolanaAddress } from "../address.mjs";
import { verifyBundle } from "./verify.mjs";
import { REPORT_VERSION } from "../report.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isIsoTime = (s) => typeof s === "string" && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s;
/** A live run fetches everything within minutes of its start; the window leaves room for slow retries. */
export const MAX_RUN_MS = 30 * 60 * 1000;

/** Names the first place two JSON values differ, e.g. "breaches[1].subject". */
export function firstDifference(a, b, path = "") {
  if (canonicalJson(a) === canonicalJson(b)) return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return `${path || "(root)"} has ${b.length} items, expected ${a.length}`;
    for (let i = 0; i < a.length; i++) { const d = firstDifference(a[i], b[i], `${path}[${i}]`); if (d) return d; }
  }
  if (isObj(a) && isObj(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!Object.hasOwn(b, k)) return `${path ? path + "." : ""}${k} is missing`;
      if (!Object.hasOwn(a, k)) return `${path ? path + "." : ""}${k} is not part of the report`;
      const d = firstDifference(a[k], b[k], `${path ? path + "." : ""}${k}`);
      if (d) return d;
    }
  }
  return `${path || "(root)"} differs`;
}

/** Checks done before re-execution: the inputs it takes from the bundle (wallet, policy, time, stored responses). */
function checkInputs(bundle, rawBodies) {
  const errors = [];
  if (bundle.version !== REPORT_VERSION) {
    errors.push(`the report uses format version ${JSON.stringify(bundle.version)}, and this verifier checks version ${REPORT_VERSION} (an older report needs the Receipted release that made it)`);
    return { errors, policy: null };
  }
  if (!isSolanaAddress(bundle.wallet)) errors.push("the wallet is not a valid Solana address");
  let policy = null;
  try {
    policy = mergePolicy(isObj(bundle.policy) ? bundle.policy : {});
    if (canonicalJson(policy) !== canonicalJson(bundle.policy)) throw new Error("it has missing settings");
  } catch (e) {
    errors.push(`the policy is not a valid policy (${e.message})`);
  }
  const receipts = Array.isArray(bundle.receipts) ? bundle.receipts : [];
  const ids = new Set(receipts.map((r) => r?.id));
  const extra = isObj(rawBodies) ? Object.keys(rawBodies).filter((k) => !ids.has(k)) : [];
  if (extra.length) errors.push(`the proof carries stored responses that the report does not list (${extra.slice(0, 3).map((k) => JSON.stringify(k)).join(", ")})`);
  if (!isIsoTime(bundle.createdAt)) errors.push("createdAt is not a valid time");
  else {
    // Every response was fetched during the run: at or after its start, and not long after.
    const start = Date.parse(bundle.createdAt);
    const outside = receipts.filter((r) => isIsoTime(r?.fetchedAt) && (Date.parse(r.fetchedAt) < start || Date.parse(r.fetchedAt) > start + MAX_RUN_MS));
    if (outside.length) errors.push(`stored response ${outside[0].id} was not fetched during this run (it must fall within thirty minutes after the report start)`);
  }
  return { errors, policy };
}

/**
 * Full check of a report: the per-number rules (verifyBundle) plus re-execution. The report is rebuilt from the
 * stored responses alone, with the bundle's own wallet, policy and time, by the same deterministic pipeline, and must
 * match exactly. So nothing can be hidden, relabelled, reworded or added: every section, label, sentence and list
 * is what those responses produce, and every request the pipeline makes must have its own stored answer (a failed
 * request is stored as a failure, so leaving a response out cannot pass as "could not be fetched").
 * What it cannot show is that the stored responses themselves came from Coingecko and Jupiter; see README
 * "What the proof does and does not show".
 */
export async function verifyReport({ bundle, rawBodies }) {
  const rules = verifyBundle({ bundle, rawBodies });
  const errors = [...rules.errors];
  if (!isObj(bundle)) return { ok: false, errors };
  const inputs = checkInputs(bundle, rawBodies);
  errors.push(...inputs.errors.map((e) => `re-execution: ${e}`));
  if (inputs.errors.length) return { ok: false, errors };
  try {
    const { cg, jup, unrecorded } = createReplayClients(fromStored({ bundle, rawBodies }), { strict: true });
    const rebuilt = await buildReport({ wallet: bundle.wallet, cg, jup, policy: inputs.policy, now: new Date(bundle.createdAt) });
    if (unrecorded.length) throw new Error(`a request has no stored response: ${unrecorded[0]}`);
    const { bundleHash: _a, ...want } = rebuilt.bundle;
    const { bundleHash: _b, ...have } = bundle;
    const diff = firstDifference(want, have);
    if (diff) errors.push(`re-execution: the report does not match what its stored responses produce (${diff})`);
  } catch (e) {
    errors.push(`re-execution: the report cannot be rebuilt from its stored responses (${e.message})`);
  }
  return { ok: errors.length === 0, errors };
}
