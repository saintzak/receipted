import { createFactStore, factsFromBalances, fmtUsd, fmtPct } from "./facts.mjs";
import { buildTemplateNarrative, render } from "./narrative.mjs";
import { assembleBundle } from "./report.mjs";
import { BUCKETS, buildExposure, fetchCategoryPages } from "./analysis/exposure.mjs";
import { USDC_MINT } from "./analysis/exit.mjs";
import { selectPositions, measureExits, makeLimitFact, isRouteError } from "./analysis/exitFacts.mjs";
import { fetchTokenData, attachVolume } from "./analysis/tokenData.mjs";
import { fetchSafety, factsFromInfo } from "./analysis/safety.mjs";
import { buildBreaches, buildProposal } from "./analysis/breaches.mjs";

export const SHOW_TOP = 10;

/**
 * Totals over the measured positions, as facts. A position with no route to USDC counts as measured with nothing
 * sellable; a position whose quote failed for another reason (rate limit, outage) is left out and named.
 * Each sellable amount is one sale measured on its own, so the sum is not one combined sale (two tokens can share a pool).
 */
function buildHeadline({ store, exits }) {
  const measured = exits.filter((x) => x.status !== "no-route" || isRouteError(x.error));
  if (!measured.length) return null;
  const sellable = measured.filter((x) => x.best);
  const measuredFact = store.calc({ label: "Value of measured positions", unit: "usd", fn: "sum", inputs: measured.map((x) => x.valueFact), display: fmtUsd });
  if (!sellable.length) return { measuredFact, exitableFact: null, shareFact: null, symbols: measured.map((x) => x.symbol) };
  const exitableFact = store.calc({ label: "Sum of the largest single sale per measured position, each within the loss limit", unit: "usd", fn: "sum", inputs: sellable.map((x) => x.best.usdFact), display: fmtUsd });
  const shareFact = store.calc({ label: "That sum as a share of the measured positions' value", unit: "pct", fn: "share", inputs: [exitableFact, measuredFact], display: fmtPct });
  return { measuredFact, exitableFact, shareFact, symbols: measured.map((x) => x.symbol) };
}

/**
 * The whole report, built only from what the clients return. Deterministic for a given set of responses, policy
 * and time, which is what lets the verifier rebuild it from stored responses and require an exact match.
 */
export async function buildReport({ wallet, cg, jup, policy, now }) {
  const store = createFactStore();
  const { receiptId, body } = await cg.get(`/onchain/wallets/${wallet}/balances`, { networks: "solana", value_usd_min: "1" });
  const summary = factsFromBalances({ store, receiptId, body });
  const categoryPages = {};
  for (const c of [...new Set(BUCKETS.flatMap((b) => b.categories))]) categoryPages[c] = await fetchCategoryPages(cg, c);
  const exposure = buildExposure({ store, summary, categoryPages });
  const usdc = await cg.get(`/onchain/networks/solana/tokens/${USDC_MINT}`);
  const positions = selectPositions({ summary, exposure, balancesBody: body, minPositionUsd: policy.minPositionUsdToCheck, maxPositions: policy.maxPositionsToMeasure, getFact: store.get });
  const exits = await measureExits({ store, jup, positions, balancesReceipt: receiptId, usdc, policy, limitFact: makeLimitFact(store, policy) });
  const headline = buildHeadline({ store, exits });
  const safetyFetch = await fetchSafety({ cg, positions });
  const safety = factsFromInfo({ store, fetched: safetyFetch.fetched });
  const { icons, volumes } = await fetchTokenData({ cg, addresses: [...new Set([...summary.holdings.slice(0, SHOW_TOP + 5).map((h) => h.address), ...positions.map((p) => p.address)])] });
  attachVolume({ store, exits, volumes, policy, valueOf: (id) => store.get(id).value });
  const stableValueFacts = new Set(exposure.buckets.find((b) => b.key === "usd-stables").members.map((m) => m.valueFact));
  const breaches = buildBreaches({ store, holdings: summary.holdings, stableValueFacts, buckets: exposure.buckets, exits, safety, policy });
  const proposal = buildProposal({ store, breaches, holdings: summary.holdings, exits, totalFact: summary.total, buckets: exposure.buckets, policy });
  const narrative = buildTemplateNarrative({ wallet, summary, exposure, exits, safety, safetyMissing: safetyFetch.missing, breaches, proposal, policy, showTop: SHOW_TOP });
  const bundle = assembleBundle({ wallet, store, receipts: cg.receipts, narrative, summary, exposure, exits, policy, safety, breaches, proposal, icons, headline, now });
  const rawBodies = Object.fromEntries(cg.receipts.all().map((r) => [r.id, r.rawBody]));
  return { bundle, rawBodies, text: render(narrative, store.get) };
}
