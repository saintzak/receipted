import { sha256 } from "../receipts.mjs";
import { CALCS, FORMATTERS, readPointer, countNullField } from "../facts.mjs";
import { bundleHashOf } from "../report.mjs";
import { stripEntities, strayNumbers } from "../textguard.mjs";
import { evaluateBreaches, breachKey } from "../analysis/breaches.mjs";
import { NATIVE_SOL, WSOL_MINT } from "../analysis/exit.mjs";

/** Reads "a.b.c" from the policy object. */
export const policyValue = (policy, key) => key.split(".").reduce((o, k) => (o !== null && typeof o === "object" && Object.hasOwn(o, k) ? o[k] : undefined), policy);

const REL_TOL = 1e-9;
const close = (a, b) => Math.abs(a - b) <= REL_TOL * Math.max(1, Math.abs(a), Math.abs(b));

/**
 * Re-derives every number in a bundle from the stored raw responses. Returns { ok, errors[] }.
 * `rawBodies` maps receipt id -> raw response text. Pure: no network, no clock.
 * Rules: (1) placeholders resolve, (2) no digits outside placeholders/entities, (3) field facts match the
 * stored body and its hash, (4) calc/count facts recompute, (5) display strings re-render from values,
 * (6) bundle hash matches.
 */
export function verifyBundle({ bundle, rawBodies }) {
  try {
    return verifyRules({ bundle, rawBodies });
  } catch (e) {
    // A malformed bundle is an invalid report, never a crash.
    return { ok: false, errors: [`report is malformed (${e.message})`] };
  }
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
// A field fact must point at a number or a numeric string; null, true or "" must not read as 0 or 1.
const numericValue = (v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);
const POLICY_SCALES = new Set([1, 100]);

function verifyRules({ bundle, rawBodies }) {
  const errors = [];
  if (!isObj(bundle)) return { ok: false, errors: ["report is not an object"] };
  if (!Array.isArray(bundle.facts) || !Array.isArray(bundle.receipts)) return { ok: false, errors: ["report has no facts or no receipts list"] };
  if (!isObj(rawBodies)) return { ok: false, errors: ["stored responses are missing"] };
  if (typeof bundle.narrative !== "string") errors.push("report has no narrative text");
  const facts = new Map();
  for (const f of bundle.facts) {
    if (!isObj(f) || typeof f.id !== "string") { errors.push("a fact is malformed"); continue; }
    if (facts.has(f.id)) errors.push(`fact id ${f.id} appears more than once`);
    facts.set(f.id, f);
  }
  const receiptMeta = new Map(bundle.receipts.filter(isObj).map((r) => [r.id, r]));
  const parsed = new Map();

  // Every stored receipt must match its recorded hash, even if no fact points into it
  // (e.g. the full-balance Jupiter quote that only explains why a smaller size was chosen).
  const intact = new Set();
  for (const [id, meta] of receiptMeta) {
    const raw = Object.hasOwn(rawBodies, id) && typeof rawBodies[id] === "string" ? rawBodies[id] : undefined;
    if (raw === undefined) errors.push(`receipt ${id} missing`);
    else if (sha256(raw) !== meta.sha256) errors.push(`receipt ${id} body hash does not match the recorded hash (data was altered)`);
    else intact.add(id);
  }

  // Only a response that something points into must be JSON: an outage can legitimately answer with HTML or nothing.
  const body = (id, factId) => {
    if (parsed.has(id)) return parsed.get(id);
    let result = null;
    if (!receiptMeta.has(id) || !Object.hasOwn(rawBodies, id)) errors.push(`fact ${factId}: receipt ${id} missing`);
    else if (intact.has(id)) {
      try { result = JSON.parse(rawBodies[id]); } catch { errors.push(`fact ${factId}: receipt ${id} is not valid JSON`); }
    }
    parsed.set(id, result);
    return result;
  };

  // Rules 3-5 per fact
  for (const f of facts.values()) {
    const d = f.derivation ?? {};
    if (d.kind === "field") {
      const b = body(d.receipt, f.id);
      if (b) {
        const hit = readPointer(b, d.pointer);
        const stored = hit.found ? numericValue(hit.value) : null;
        if (!hit.found) errors.push(`fact ${f.id}: pointer ${d.pointer} not found in receipt ${d.receipt}`);
        else if (stored === null) errors.push(`fact ${f.id}: ${d.pointer} in receipt ${d.receipt} is not a number`);
        else if (!close(stored, f.value)) errors.push(`fact ${f.id}: value ${f.value} does not match ${hit.value} at ${d.pointer}`);
        // Raw on-chain amounts can exceed 2^53: their display must be the stored digits exactly.
        else if (f.unit === "raw" && f.display !== String(hit.value)) errors.push(`fact ${f.id}: display ${f.display} is not exactly the stored amount ${hit.value}`);
      }
    } else if (d.kind === "count") {
      const b = body(d.receipt, f.id);
      if (b) {
        const hit = readPointer(b, d.pointer);
        if (!hit.found || !Array.isArray(hit.value)) errors.push(`fact ${f.id}: pointer ${d.pointer} is not an array in receipt ${d.receipt}`);
        else if (countNullField(hit.value, d.nullField) !== f.value) errors.push(`fact ${f.id}: count ${f.value} does not match recomputed ${countNullField(hit.value, d.nullField)}`);
      }
    } else if (d.kind === "policy") {
      const pv = typeof d.key === "string" ? policyValue(bundle.policy, d.key) : undefined;
      if (typeof pv !== "number") errors.push(`fact ${f.id}: policy key ${d.key} is not a number in the bundle policy`);
      else if (!POLICY_SCALES.has(d.scale ?? 1)) errors.push(`fact ${f.id}: policy scale ${d.scale} is not allowed`);
      else if (!close(Number(pv) * (d.scale ?? 1), f.value)) errors.push(`fact ${f.id}: policy value ${f.value} does not match policy ${d.key}=${pv}`);
    } else if (d.kind === "calc") {
      const fn = Object.hasOwn(CALCS, d.fn) ? CALCS[d.fn] : null;
      const inputs = (d.inputs ?? []).map((i) => facts.get(i));
      if (!fn || inputs.some((x) => !x)) errors.push(`fact ${f.id}: calc ${d.fn} has unknown function or inputs`);
      else if (!close(fn(inputs.map((x) => x.value)), f.value)) errors.push(`fact ${f.id}: calc ${d.fn} does not reproduce ${f.value}`);
    } else {
      errors.push(`fact ${f.id}: unknown derivation kind`);
    }
    const fmt = Object.hasOwn(FORMATTERS, f.unit) ? FORMATTERS[f.unit] : null;
    if (!fmt) errors.push(`fact ${f.id}: unknown unit ${f.unit}`);
    else if (typeof f.value !== "number" || !Number.isFinite(f.value) && f.unit !== "count") errors.push(`fact ${f.id}: value is not a finite number`);
    else if (f.unit === "raw" && d.kind === "field") { /* checked exactly against the stored digits above */ }
    else if (fmt(f.value) !== f.display) errors.push(`fact ${f.id}: display "${f.display}" does not equal rendered value "${fmt(f.value)}"`);
  }

  // Rules 1-2 on the narrative
  const narrative = typeof bundle.narrative === "string" ? bundle.narrative : "";
  for (const m of narrative.matchAll(/\{\{(f\d+)\}\}/g)) {
    if (!facts.has(m[1])) errors.push(`narrative references unknown fact ${m[1]}`);
  }
  const stray = strayNumbers(stripEntities(narrative.replace(/\{\{f\d+\}\}/g, " "), bundle.entities));
  if (stray.length) errors.push(`narrative has number outside a fact placeholder: ${[...new Set(stray)].slice(0, 5).join(", ")}`);

  // Rule 7: exposure groups. Every member is proven by two receipts (its coin id in the balances response,
  // the same id in a category list), the group sum uses exactly the members, and no qualifying holding is left out.
  for (const b of bundle.exposure?.buckets ?? []) {
    const tag = `group ${b.key}`;
    const readAt = (ev) => {
      const doc = body(ev.receipt, tag);
      if (!doc) return { found: false };
      return readPointer(doc, ev.pointer);
    };
    const categoryIds = new Set();
    for (const rid of b.categoryReceipts ?? []) {
      const doc = body(rid, tag);
      if (Array.isArray(doc)) for (const c of doc) if (c?.id) categoryIds.add(c.id);
    }
    for (const m of b.members ?? []) {
      const coin = readAt(m.coinIdEvidence ?? {});
      if (!coin.found || coin.value !== m.coinIdEvidence.equals) {
        errors.push(`${tag}: member ${m.symbol} coin id evidence does not hold`);
        continue;
      }
      const ce = m.categoryEvidence ?? {};
      const inCategory = ce.rule === "extraCoinIds"
        ? (b.extraCoinIds ?? []).includes(coin.value) && ce.equals === coin.value
        : (() => { const hit = readAt(ce); return hit.found && hit.value === coin.value && (b.categoryReceipts ?? []).includes(ce.receipt); })();
      if (!inCategory) errors.push(`${tag}: member ${m.symbol} category evidence does not hold`);
    }
    const memberFacts = new Set((b.members ?? []).map((m) => m.valueFact));
    const sumInputs = facts.get(b.valueFact)?.derivation?.inputs ?? [];
    if (sumInputs.length !== memberFacts.size || sumInputs.some((i) => !memberFacts.has(i))) {
      errors.push(`${tag}: group value is not the sum of exactly its members`);
    }
    for (const h of bundle.pricedHoldings ?? []) {
      if (!h.coinIdEvidence || memberFacts.has(h.valueFact)) continue;
      const coin = readAt(h.coinIdEvidence);
      if (coin.found && coin.value && (categoryIds.has(coin.value) || (b.extraCoinIds ?? []).includes(coin.value))) {
        errors.push(`${tag}: omits ${h.symbol} (${coin.value}) which qualifies by the stored receipts`);
      }
    }
  }

  // Rule 8: exit-liquidity claims. The sellable amount must be within the limit, the next tested (larger)
  // amount must break it, and "full" must mean the whole balance was quoted.
  const val = (id) => facts.get(id)?.value;
  for (const x of bundle.exits ?? []) {
    const tag = `exit ${x.symbol}`;
    const limit = val(x.limitFact);
    if (limit === undefined) { errors.push(`${tag}: limit fact missing`); continue; }
    if (x.best) {
      if (!(val(x.best.impactFact) <= limit + 1e-9)) errors.push(`${tag}: claimed sellable amount loses more than the limit`);
      if (x.ratioFact && facts.get(x.ratioFact)?.derivation?.inputs?.[0] !== x.best.usdFact) errors.push(`${tag}: ratio does not use the sellable amount`);
    }
    if (x.firstFail) {
      if (!(val(x.firstFail.impactFact) > limit)) errors.push(`${tag}: next tested amount does not actually break the limit`);
      if (x.best && !(val(x.firstFail.inFact) > val(x.best.inFact))) errors.push(`${tag}: next tested amount is not larger than the sellable amount`);
    }
    if (x.status === "full" && (!x.best || val(x.best.inFact) !== val(x.balanceFact))) errors.push(`${tag}: status full but the whole balance was not quoted`);
    if (x.status === "partial" && (!x.best || !x.firstFail)) errors.push(`${tag}: partial result needs both a passing and a failing quote`);
    if (x.status === "none" && x.best) errors.push(`${tag}: status none but a passing amount is present`);
  }

  // Rule 8b: trading depth. The volume must be read from this token's own record in a stored multi-token response
  // (native SOL uses wrapped SOL), and the share and days must be built from this position, that volume and the policy.
  for (const x of bundle.exits ?? []) {
    if (!x?.volume) continue;
    const tag = `trading depth ${x.symbol}`;
    const { volumeFact, shareFact, daysFact, participationFact } = x.volume;
    const vd = facts.get(volumeFact)?.derivation;
    const index = typeof vd?.pointer === "string" ? vd.pointer.match(/^\/data\/(\d+)\/attributes\/volume_usd\/h24$/)?.[1] : undefined;
    const queried = x.address === NATIVE_SOL ? WSOL_MINT : x.address;
    const meta = receiptMeta.get(vd?.receipt);
    if (vd?.kind !== "field" || index === undefined || !meta || typeof meta.url !== "string" || !meta.url.includes("/tokens/multi/")) {
      errors.push(`${tag}: volume is not read from a stored multi-token response`);
    } else {
      const doc = body(vd.receipt, tag);
      const own = doc ? readPointer(doc, `/data/${index}/attributes/address`) : { found: false };
      if (!own.found || own.value !== queried) errors.push(`${tag}: volume is read from another token's record`);
    }
    const share = facts.get(shareFact)?.derivation;
    if (share?.fn !== "share" || share.inputs?.[0] !== x.valueFact || share.inputs?.[1] !== volumeFact || share.inputs.length !== 2) errors.push(`${tag}: share is not this position over its volume`);
    const days = facts.get(daysFact)?.derivation;
    if (days?.fn !== "daysToExit" || days.inputs?.[0] !== x.valueFact || days.inputs?.[1] !== volumeFact || days.inputs?.[2] !== participationFact || days.inputs.length !== 3) errors.push(`${tag}: days are not built from this position, its volume and your volume share`);
    const part = facts.get(participationFact)?.derivation;
    if (part?.kind !== "policy" || part.key !== "volumeParticipationPct" || (part.scale ?? 1) !== 1) errors.push(`${tag}: volume share is not your policy value`);
  }

  // Rule 9: safety flags must equal what the stored token-info response says.
  const readEvidence = (ev, tag) => {
    const doc = body(ev.receipt, tag);
    return doc ? readPointer(doc, ev.pointer) : { found: false };
  };
  for (const s of bundle.safety ?? []) {
    for (const key of ["mintAuthority", "freezeAuthority", "honeypot"]) {
      const ev = s[key];
      if (!ev) continue;
      const hit = readEvidence(ev, `safety ${s.symbol}`);
      if (!hit.found || String(hit.value) !== ev.value) errors.push(`safety ${s.symbol}: ${key} ${ev.value} does not match the stored response`);
    }
  }

  // Rule 10: the breach list must be exactly what the policy rules produce from the stored facts (nothing hidden,
  // nothing invented), and each breach must hold when its numbers are compared.
  if (bundle.breaches) {
    const stableValueFacts = new Set((bundle.exposure?.buckets.find((b) => b.key === "usd-stables")?.members ?? []).map((m) => m.valueFact));
    const expected = evaluateBreaches({
      value: (id) => facts.get(id)?.value, holdings: bundle.pricedHoldings ?? [], stableValueFacts,
      buckets: bundle.exposure?.buckets ?? [], exits: bundle.exits ?? [], safety: bundle.safety ?? [], policy: bundle.policy ?? {},
    });
    const want = new Set(expected.map(breachKey));
    const have = new Set(bundle.breaches.map(breachKey));
    for (const k of want) if (!have.has(k)) errors.push(`breach list omits ${k}, which the policy rules produce from the stored facts`);
    for (const k of have) if (!want.has(k)) errors.push(`breach list contains ${k}, which the policy rules do not produce`);
    for (const b of bundle.breaches) {
      if (b.limitFact) {
        const lf = facts.get(b.limitFact);
        if (!lf || lf.derivation?.kind !== "policy" || lf.derivation.key !== b.limitKey || (lf.derivation.scale ?? 1) !== b.scale) errors.push(`breach ${b.id}: limit fact is not the policy value ${b.limitKey}`);
        const a = facts.get(b.valueFact)?.value;
        if (lf && !(b.op === ">" ? a > lf.value : a < lf.value)) errors.push(`breach ${b.id}: ${b.op} comparison does not hold (${a} vs ${lf.value})`);
      } else if (b.evidence) {
        const hit = readEvidence(b.evidence, `breach ${b.id}`);
        if (!hit.found || String(hit.value) !== b.evidence.equals) errors.push(`breach ${b.id}: flag evidence does not hold in the stored response`);
      }
    }
  }

  // Rule 11: the proposal must cover every overweight asset and any stablecoin shortfall, built from the right facts.
  if (bundle.proposal && bundle.breaches) {
    const byId = new Map(bundle.breaches.map((b) => [b.id, b]));
    // First entry per symbol, as Array.find would return; a Map keeps this linear for large hostile inputs.
    const firstBySymbol = (list) => { const m = new Map(); for (const x of list ?? []) if (isObj(x) && !m.has(x.symbol)) m.set(x.symbol, x); return m; };
    const holdingBySymbol = firstBySymbol(bundle.pricedHoldings);
    const exitBySymbol = firstBySymbol(bundle.exits);
    const covered = new Set();
    for (const rd of bundle.proposal.reduce ?? []) {
      const b = byId.get(rd.breachId);
      const h = holdingBySymbol.get(rd.symbol);
      covered.add(rd.breachId);
      const over = facts.get(rd.overFact)?.derivation;
      if (!b || b.type !== "OVERWEIGHT_ASSET" || !h) { errors.push(`proposal: ${rd.symbol} is not tied to an overweight breach`); continue; }
      if (over?.fn !== "overweightUsd" || over.inputs?.[0] !== h.valueFact || over.inputs?.[1] !== bundle.totalFact || over.inputs?.[2] !== b.limitFact) errors.push(`proposal: ${rd.symbol} excess amount is not built from its value, the wallet total and the cap`);
      if (rd.tranchesFact) {
        const t = facts.get(rd.tranchesFact)?.derivation;
        const ex = exitBySymbol.get(rd.symbol);
        if (t?.fn !== "ceilDiv" || t.inputs?.[0] !== rd.overFact || t.inputs?.[1] !== ex?.best?.usdFact) errors.push(`proposal: ${rd.symbol} sale count is not excess / measured sellable amount`);
      }
    }
    for (const b of bundle.breaches.filter((x) => x.type === "OVERWEIGHT_ASSET")) if (!covered.has(b.id)) errors.push(`proposal omits a reduction for ${b.subject}`);
    const low = bundle.breaches.find((x) => x.type === "LOW_STABLES");
    if (low && !bundle.proposal.raiseStables) errors.push("proposal omits the stablecoin shortfall");
    if (bundle.proposal.raiseStables) {
      const d = facts.get(bundle.proposal.raiseStables.shortfallFact)?.derivation;
      const sb = (bundle.exposure?.buckets ?? []).find((x) => x.key === "usd-stables");
      if (!low || d?.fn !== "shortfallUsd" || d.inputs?.[0] !== sb?.valueFact || d.inputs?.[1] !== bundle.totalFact || d.inputs?.[2] !== low.limitFact) errors.push("proposal: stablecoin shortfall is not built from the stablecoin value, total and minimum");
    }
  }

  // Rule 6
  if (bundleHashOf(bundle) !== bundle.bundleHash) errors.push("bundle hash does not match bundle content");

  return { ok: errors.length === 0, errors };
}
