import { fmtUsd, fmtPct, fmtCount } from "../facts.mjs";
import { isRouteError } from "./exitFacts.mjs";

/**
 * Pure rule evaluation shared by the agent (to build the report) and the verifier (to prove nothing was hidden).
 * Input: fact values by id, plus the structures stored in the bundle. Output: the breaches that must exist.
 *  { type, subject, valueFact, op, limitKey, scale }  numeric comparison against a policy value
 *  { type, subject, evidence }                          flag read from a stored response
 *  { type: "NO_EXIT_ROUTE", subject, receipt }          Jupiter found no route to USDC (stored response)
 */
export function evaluateBreaches({ value, holdings, stableValueFacts, buckets, exits, safety, policy }) {
  const out = [];
  for (const h of holdings) {
    if (stableValueFacts.has(h.valueFact)) continue;
    if (value(h.shareFact) > policy.maxSingleAssetPct) out.push({ type: "OVERWEIGHT_ASSET", subject: h.symbol, address: h.address, valueFact: h.shareFact, op: ">", limitKey: "maxSingleAssetPct", scale: 1 });
  }
  for (const b of buckets) {
    const cap = policy.maxBucketPct?.[b.key];
    if (cap !== undefined && value(b.shareFact) > cap) out.push({ type: "OVERWEIGHT_GROUP", subject: b.key, valueFact: b.shareFact, op: ">", limitKey: `maxBucketPct.${b.key}`, scale: 1 });
    if (b.key === "usd-stables" && value(b.shareFact) < policy.minStablePct) out.push({ type: "LOW_STABLES", subject: b.key, valueFact: b.shareFact, op: "<", limitKey: "minStablePct", scale: 1 });
  }
  for (const x of exits) {
    if (x.status === "partial" && x.ratioFact && value(x.ratioFact) < policy.minExitRatio * 100) out.push({ type: "ILLIQUID_POSITION", subject: x.symbol, address: x.address, valueFact: x.ratioFact, op: "<", limitKey: "minExitRatio", scale: 100 });
    if (x.status === "no-route" && isRouteError(x.error)) out.push({ type: "NO_EXIT_ROUTE", subject: x.symbol, address: x.address, receipt: x.errorReceipt });
    if (x.status === "none" && x.firstFail) out.push({ type: "ILLIQUID_POSITION", subject: x.symbol, address: x.address, valueFact: x.firstFail.impactFact, op: ">", limitKey: "exitSlippagePct", scale: 1 });
  }
  const rf = policy.redFlags ?? {};
  for (const s of safety) {
    if (rf.mintAuthority && s.mintAuthority?.value === "yes") out.push({ type: "RED_FLAG_MINT_AUTHORITY", subject: s.symbol, address: s.address, evidence: { ...s.mintAuthority, equals: "yes" } });
    if (rf.freezeAuthority && s.freezeAuthority?.value === "yes") out.push({ type: "RED_FLAG_FREEZE_AUTHORITY", subject: s.symbol, address: s.address, evidence: { ...s.freezeAuthority, equals: "yes" } });
    if (rf.honeypot && s.honeypot?.value === "yes") out.push({ type: "RED_FLAG_HONEYPOT", subject: s.symbol, address: s.address, evidence: { ...s.honeypot, equals: "yes" } });
    if (s.top10Fact && value(s.top10Fact) > rf.top10PctAbove) out.push({ type: "RED_FLAG_HOLDER_CONCENTRATION", subject: s.symbol, address: s.address, valueFact: s.top10Fact, op: ">", limitKey: "redFlags.top10PctAbove", scale: 1 });
  }
  return out;
}

// Identity of a breach: type, subject and token address (two tokens can share a symbol).
export const breachKey = (b) => `${b.type}:${b.subject}:${b.address ?? ""}`;

/** Creates the policy limit facts and numbered breach records for the bundle. */
export function buildBreaches({ store, holdings, stableValueFacts, buckets, exits, safety, policy }) {
  const expected = evaluateBreaches({ value: (id) => store.get(id).value, holdings, stableValueFacts, buckets, exits, safety, policy });
  const limitFacts = new Map();
  const limitFact = (key, scale) => {
    const k = `${key}*${scale}`;
    if (!limitFacts.has(k)) {
      const v = key.split(".").reduce((o, p) => o[p], policy) * scale;
      limitFacts.set(k, store.policy({ label: `Policy limit ${key}`, unit: "pct", key, scale, value: v, display: fmtPct }));
    }
    return limitFacts.get(k);
  };
  return expected.map((b, i) => ({ id: `b${i + 1}`, ...b, ...(b.limitKey ? { limitFact: limitFact(b.limitKey, b.scale) } : {}) }));
}

/**
 * Rebalance proposal (text only, never executed). For every overweight asset: how much is above the cap and how
 * many separate sales are needed if each sale must stay within the measured exit capacity. If stablecoins are short:
 * how much to raise. Sizes are facts, so the verifier re-derives them.
 */
export function buildProposal({ store, breaches, holdings, exits, totalFact, buckets, policy }) {
  const reduce = [];
  for (const b of breaches.filter((x) => x.type === "OVERWEIGHT_ASSET")) {
    const h = holdings.find((x) => x.symbol === b.subject);
    const capFact = b.limitFact;
    const overFact = store.calc({ label: `${h.symbol} USD above the cap`, unit: "usd", fn: "overweightUsd", inputs: [h.valueFact, totalFact, capFact], display: fmtUsd });
    const ex = exits.find((x) => x.symbol === h.symbol);
    const perSale = ex?.best?.usdFact ?? null;
    const tranchesFact = perSale ? store.calc({ label: `${h.symbol} separate sales needed`, unit: "count", fn: "ceilDiv", inputs: [overFact, perSale], display: fmtCount }) : null;
    reduce.push({ symbol: h.symbol, breachId: b.id, overFact, perSaleFact: perSale, tranchesFact });
  }
  let raiseStables = null;
  const low = breaches.find((x) => x.type === "LOW_STABLES");
  if (low) {
    const sb = buckets.find((x) => x.key === "usd-stables");
    const shortFact = store.calc({ label: "USD stablecoins to add", unit: "usd", fn: "shortfallUsd", inputs: [sb.valueFact, totalFact, low.limitFact], display: fmtUsd });
    raiseStables = { breachId: low.id, shortfallFact: shortFact };
  }
  return { reduce, raiseStables };
}
