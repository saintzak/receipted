import { fmtUsd, fmtPct } from "../facts.mjs";

/**
 * Exposure groups. Membership comes from Coingecko category lists (`/coins/markets?category=`), so every
 * member has evidence: the holding's coin id (from the balances receipt) and the same id in a category receipt.
 * `extraCoinIds` are listed in the bundle so a reader can see the rule (SOL itself is not a liquid staking token).
 */
export const BUCKETS = [
  { key: "usd-stables", label: "USD stablecoins", categories: ["usd-stablecoin"], extraCoinIds: [] },
  { key: "sol-and-lst", label: "SOL and liquid staking tokens", categories: ["liquid-staking-tokens"], extraCoinIds: ["solana"] },
];

const PER_PAGE = 250;

/** Fetches every page of a Coingecko category's coin list (stops at a short page or maxPages). */
export async function fetchCategoryPages(cg, category, { maxPages = 4 } = {}) {
  const pages = [];
  for (let page = 1; page <= maxPages; page++) {
    const { receiptId, body } = await cg.get("/coins/markets", { vs_currency: "usd", category, per_page: String(PER_PAGE), page: String(page) });
    if (!Array.isArray(body)) throw new Error(`Unexpected /coins/markets response for category ${category}`);
    pages.push({ receiptId, body });
    if (body.length < PER_PAGE) break;
  }
  return pages;
}

/** Index: coin id -> { receipt, pointer } of its first appearance in the category pages. */
function indexPages(pages) {
  const idx = new Map();
  for (const { receiptId, body } of pages) {
    body.forEach((c, i) => {
      if (c?.id && !idx.has(c.id)) idx.set(c.id, { receipt: receiptId, pointer: `/${i}/id`, equals: c.id });
    });
  }
  return idx;
}

/**
 * Builds bucket facts: value = sum of member value facts, share = value / wallet total.
 * categoryPages: { [categoryId]: [{ receiptId, body }] }.
 */
export function buildExposure({ store, summary, categoryPages }) {
  const buckets = BUCKETS.map((def) => {
    const pages = def.categories.flatMap((c) => {
      if (!categoryPages[c]) throw new Error(`Missing category pages for ${c}`);
      return categoryPages[c];
    });
    const index = indexPages(pages);
    const members = [];
    for (const h of summary.holdings) {
      if (!h.coinId) continue;
      const categoryEvidence = index.get(h.coinId) ?? (def.extraCoinIds.includes(h.coinId) ? { rule: "extraCoinIds", equals: h.coinId } : null);
      if (!categoryEvidence) continue;
      members.push({ symbol: h.symbol, valueFact: h.valueFact, coinIdEvidence: { ...h.coinIdEvidence, equals: h.coinId }, categoryEvidence });
    }
    const valueFact = store.calc({ label: `${def.label} value`, unit: "usd", fn: "sum", inputs: members.map((m) => m.valueFact), display: fmtUsd });
    const shareFact = store.calc({ label: `${def.label} share of wallet`, unit: "pct", fn: "share", inputs: [valueFact, summary.total], display: fmtPct });
    return {
      key: def.key, label: def.label, categories: def.categories, extraCoinIds: def.extraCoinIds,
      categoryReceipts: pages.map((p) => p.receiptId), valueFact, shareFact, members,
    };
  });
  return { buckets };
}
