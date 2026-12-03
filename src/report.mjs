import { canonicalJson, sha256 } from "./receipts.mjs";

/** Report format version. Bumped when the report gains fields or settings, so an older proof gets a clear message. */
export const REPORT_VERSION = 2;

/** Hash over the whole report except the hash field itself. The time is included, so an anchored report cannot be re-dated. */
export function bundleHashOf(bundle) {
  const { bundleHash, ...rest } = bundle;
  return sha256(canonicalJson(rest));
}

/**
 * Collects facts, receipt metadata (raw bodies stay in files) and the narrative into one bundle.
 * `entities` lists literal names (wallet address, token symbols) that may contain digits in the narrative.
 * `pricedHoldings` lets the verifier check that exposure groups did not skip a qualifying holding.
 */
export function assembleBundle({ wallet, store, receipts, narrative, summary, exposure = null, exits = null, policy = null, safety = null, breaches = null, proposal = null, icons = {}, headline = null, now = new Date() }) {
  const entities = [wallet, ...summary.holdings.map((h) => h.symbol), ...summary.unpriced.slice(0, 5).map((u) => u.symbol), ...(exits ?? []).filter((x) => x.error).map((x) => x.error)];
  const bundle = {
    version: REPORT_VERSION,
    createdAt: now.toISOString(),
    wallet,
    entities: [...new Set(entities)],
    facts: store.all(),
    totalFact: summary.total,
    pricedHoldings: summary.holdings.map(({ symbol, address, valueFact, shareFact, coinIdEvidence }) => ({ symbol, address, valueFact, shareFact, coinIdEvidence: coinIdEvidence ?? null })),
    exposure,
    policy,
    exits,
    safety,
    breaches,
    proposal,
    narrative,
    icons,
    headline,
    receipts: receipts.all().map(({ rawBody, ...meta }) => meta),
  };
  bundle.bundleHash = bundleHashOf(bundle);
  return bundle;
}
