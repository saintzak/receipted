/**
 * "Ask Receipted": questions about a finished report, answered only with numbers that exist as facts.
 * A model (optional, bring your own key) may write the sentence, but the gate below decides whether it is shown:
 * every number must be a {{fN}} placeholder for a fact in the report, so the verifier's receipts back it.
 * Answers with invented numbers, links, trade advice or predictions are withheld, never displayed.
 */

import { stripEntities, strayNumbers, NUMBER_WORDS } from "./textguard.mjs";
import { isRouteError } from "./analysis/exitFacts.mjs";

const MAX_ANSWER = 900;
const ADVICE = /\b(you|we|i)\s+(should|ought|must|need to|have to|had better|'d better)\b|\b(i|we)\s+(recommend|suggest|advise)\b|\b(recommend|consider|suggest)\w*\s+(selling|buying|dumping|exiting|swapping|rotating)\b|\b(buy|sell|dump|ape|short|long|swap)\s+(now|more|all|everything|it|immediately)\b|\bgo\s+(long|short)\b|\b(best|smart) (move|play) is\b/i;
const PREDICTION = /\b(will|going to|likely to|expected to|set to|about to|bound to)\s+(\w+\s+)?(rise|fall|drop|increase|decrease|go up|go down|moon|crash|pump|dump|recover|rally|surge|plunge|be worth)\b|\bguarantee\w*\b|\bprice target\b|\brisk[- ]free\b/i;
const LINKISH = /\w+:\/\/|www\.|<[^>]+>|\]\(|\b[a-z0-9-]+(\.|\s+dot\s+)(com|io|xyz|net|org|app|fi|finance|co|gg|so|ai|dev|me|ly|to)\b/i;
// An answer with no cited fact is only allowed when it declines to answer.
const DECLINE = /\b(cannot|can't|can not|does not|doesn't|do not|don't|is not|isn't|not)\b[^.]*\b(answer|report|say|show|cover|include|know)\w*/i;

/**
 * Returns { ok, errors, refs }: refs are the fact ids the answer cites.
 * Error texts never repeat the rejected wording or numbers, so the UI can show why without showing what.
 */
export function checkAnswer({ answer, bundle }) {
  const errors = [];
  if (typeof answer !== "string" || !answer.trim()) return { ok: false, errors: ["answer is empty"], refs: [] };
  if (answer.length > MAX_ANSWER) errors.push(`answer is longer than ${MAX_ANSWER} characters`);
  const known = new Set((bundle.facts ?? []).map((f) => f.id));
  const refs = [];
  for (const m of answer.matchAll(/\{\{(f\d+)\}\}/g)) {
    if (!known.has(m[1])) errors.push("answer cites a fact that is not in the report");
    else if (!refs.includes(m[1])) refs.push(m[1]);
  }
  const stripped = stripEntities(answer.replace(/\{\{f\d+\}\}/g, " "), bundle.entities);
  if (strayNumbers(stripped).length) errors.push("answer has a number outside a fact placeholder");
  if (NUMBER_WORDS.test(stripped)) errors.push("answer writes an amount in words instead of citing a fact");
  if (/\{\{|\}\}/.test(stripped)) errors.push("answer has a malformed placeholder");
  if (ADVICE.test(answer)) errors.push("trade advice is not allowed: this agent is read-only");
  if (PREDICTION.test(answer)) errors.push("prediction or guarantee is not allowed");
  if (LINKISH.test(answer)) errors.push("links and markup are not allowed");
  if (!refs.length && !DECLINE.test(answer)) errors.push("answer cites no fact from the report");
  return { ok: errors.length === 0, errors, refs };
}

/** Facts the model may cite: those the report text already uses, plus headline and exit facts. */
export function buildContext(bundle) {
  const ids = new Set([...bundle.narrative.matchAll(/\{\{(f\d+)\}\}/g)].map((m) => m[1]));
  if (bundle.headline) for (const v of Object.values(bundle.headline)) if (typeof v === "string") ids.add(v);
  for (const x of bundle.exits ?? []) for (const k of ["valueFact", "ratioFact", "limitFact"]) if (x[k]) ids.add(x[k]);
  const byId = new Map(bundle.facts.map((f) => [f.id, f]));
  const lines = [...ids].filter((i) => byId.has(i)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    .map((i) => `${i} | ${byId.get(i).label} | ${byId.get(i).display}`);
  return [
    "REPORT (placeholders like {{f3}} stand for the facts listed below):",
    bundle.narrative,
    "",
    "FACTS (id | label | display):",
    ...lines,
    "",
    `BREACHES: ${bundle.breaches.map((b) => `${b.type}:${b.subject}`).join(", ") || "none"}`,
    `POLICY: ${JSON.stringify(bundle.policy)}`,
  ].join("\n");
}

const SYSTEM = [
  "You answer questions about one Solana wallet risk report. You are read-only.",
  "Use ONLY the facts provided. Write every number as its placeholder, for example {{f12}}. Never type a digit yourself except inside a placeholder.",
  "Do not give trade advice, predictions, links or markup. If the report cannot answer the question, say so in one sentence without numbers.",
  'Keep it under 90 words, plain English. Reply with JSON only: {"answer": "..."}.',
].join(" ");

function parseAnswer(text) {
  const cleaned = String(text).trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  try { const j = JSON.parse(cleaned); return typeof j?.answer === "string" ? j.answer : null; } catch { return null; }
}

/** Asks the model, gates the reply, retries once with the exact errors. Returns { ok, answer, refs, attempts, errors }. */
export async function askReceipted({ bundle, question, llm, maxAttempts = 2 }) {
  const q = String(question ?? "").trim().slice(0, 400);
  if (!q) return { ok: false, answer: null, refs: [], attempts: 0, errors: ["question is empty"] };
  const messages = [{ role: "user", content: `${buildContext(bundle)}\n\nQUESTION: ${q}` }];
  let errors = [];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const reply = await llm.complete({ system: SYSTEM, messages: [...messages] });
    const answer = parseAnswer(reply);
    const check = answer === null ? { ok: false, errors: ["reply was not the required JSON"], refs: [] } : checkAnswer({ answer, bundle });
    if (check.ok) return { ok: true, answer, refs: check.refs, attempts: attempt, errors: [] };
    errors = check.errors;
    messages.push({ role: "assistant", content: String(reply) }, { role: "user", content: `Rejected by the verifier: ${errors.join("; ")}. Rewrite using only placeholders for numbers. JSON only.` });
  }
  return { ok: false, answer: null, refs: [], attempts: maxAttempts, errors };
}

// ---------- preset questions: answered from the facts directly, no model and no key ----------
export const PRESETS = [
  { id: "sellable", label: "How much can I sell within my loss limit?" },
  { id: "hardest", label: "Which position is hardest to exit?" },
  { id: "breaches", label: "What breaks my policy?" },
  { id: "sales", label: "How many separate sales to cut my overweight assets?" },
];

export function presetAnswer(id, bundle) {
  const fact = (f) => bundle.facts.find((x) => x.id === f);
  const v = (f) => `{{${f}}}`;
  const hl = bundle.headline;
  const limit = bundle.exits?.[0]?.limitFact;
  if (id === "sellable") {
    if (!hl) return "The report has no measured position, so it cannot answer this.";
    if (!hl.exitableFact) return `No measured position can be sold within the ${v(limit)} loss limit, not even the smallest tested amount.`;
    return `Selling one position at a time, the largest sale within the ${v(limit)} loss limit adds up to ${v(hl.exitableFact)} across the measured positions, ${v(hl.shareFact)} of their ${v(hl.measuredFact)}. Each sale was measured on its own, so selling them together could lose more. Stablecoins are not measured.`;
  }
  if (id === "hardest") {
    const exits = bundle.exits ?? [];
    const noRoute = exits.find((x) => x.status === "no-route" && isRouteError(x.error));
    if (noRoute) return `${noRoute.symbol} is the hardest to exit: Jupiter found no route to USDC, so none of its ${v(noRoute.valueFact)} position can be sold this way right now.`;
    const none = exits.find((x) => x.status === "none" && x.firstFail);
    if (none) return `${none.symbol} is the hardest to exit: even the smallest tested sale, ${v(none.firstFail.usdFact)}, loses ${v(none.firstFail.impactFact)}, above the ${v(none.limitFact)} limit.`;
    const withRatio = exits.filter((x) => x.ratioFact);
    if (!withRatio.length) {
      if (!exits.some((x) => x.status === "full")) return "The report has no measured position, so it cannot say which is hardest to exit.";
      return `Every measured position sells in full within the ${v(exits[0].limitFact)} loss limit, so none is hard to exit.`;
    }
    const worst = withRatio.reduce((m, x) => (fact(x.ratioFact).value < fact(m.ratioFact).value ? x : m));
    return `${worst.symbol} is the hardest to exit: only ${v(worst.ratioFact)} of its ${v(worst.valueFact)} position can be sold within the ${v(worst.limitFact)} loss limit.`;
  }
  if (id === "breaches") {
    const parts = [];
    for (const b of bundle.breaches.filter((x) => x.type === "OVERWEIGHT_ASSET").slice(0, 3)) parts.push(`${b.subject} is ${v(b.valueFact)} of the wallet, above your ${v(b.limitFact)} cap`);
    const low = bundle.breaches.find((x) => x.type === "LOW_STABLES");
    if (low) parts.push(`stablecoins are ${v(low.valueFact)} of the wallet, below your ${v(low.limitFact)} minimum`);
    const thin = [...new Set(bundle.breaches.filter((x) => x.type === "ILLIQUID_POSITION" || x.type === "NO_EXIT_ROUTE").map((x) => x.subject))];
    if (thin.length) parts.push(`exit liquidity is thinner than you require for ${thin.join(", ")}`);
    const flagged = [...new Set(bundle.breaches.filter((x) => x.type.startsWith("RED_FLAG")).map((x) => x.subject))];
    if (flagged.length) parts.push(`token safety flags on ${flagged.join(", ")}`);
    return parts.length ? `Under your policy: ${parts.join("; ")}.` : "Nothing breaks your policy under the current limits.";
  }
  if (id === "sales") {
    const rs = (bundle.proposal?.reduce ?? []).slice(0, 4);
    if (!rs.length) return "The report has no overweight asset to reduce under this policy.";
    return rs.map((r) => (r.tranchesFact
      ? `Bringing ${r.symbol} back within your cap means selling about ${v(r.overFact)}; one sale within the loss limit is at most ${v(r.perSaleFact)}, so at least ${v(r.tranchesFact)} separate sales.`
      : `Bringing ${r.symbol} back within your cap means selling about ${v(r.overFact)}; no sale size within the loss limit was measured for it.`)).join(" ");
  }
  throw new Error(`unknown preset ${id}`);
}
