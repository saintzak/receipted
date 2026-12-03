import { fmtPct, fmtCount, fmtScore } from "../facts.mjs";
import { NATIVE_SOL } from "./exit.mjs";

/**
 * Token safety from Coingecko's token info endpoint (one call per token):
 *  GT score, holder count, top-10 holder share, and the mint/freeze/honeypot flags.
 * Numbers become facts (field facts into the info receipt); flags are kept as evidence
 * {receipt, pointer, value} which the verifier re-reads from the stored body.
 * Note: the top-10 share includes liquidity pools and treasuries; the report says so.
 */
export async function fetchSafety({ cg, positions }) {
  const fetched = [];
  const missing = [];
  let firstError = null;
  // Native SOL is skipped: it has no mint or freeze authority, and the holder data of the wrapped-SOL mint
  // (the only SOL record the token endpoints know; the native address returns 404, verified 02/12) says nothing about native SOL.
  const targets = positions.filter((x) => x.address !== NATIVE_SOL);
  for (const p of targets) {
    try {
      const { receiptId, body } = await cg.get(`/onchain/networks/solana/tokens/${p.address}/info`);
      fetched.push({ position: p, receiptId, body });
    } catch (e) {
      firstError ??= e;
      missing.push(p.symbol);
    }
  }
  // One token failing is reported as "not checked". Every token failing means a bad key or an outage: say so.
  if (targets.length && !fetched.length) throw firstError;
  return { fetched, missing };
}

const num = (v) => (v == null || v === "" ? null : Number(v));

export function factsFromInfo({ store, fetched }) {
  const out = [];
  for (const { position: p, receiptId, body } of fetched) {
    const a = body?.data?.attributes;
    if (!a) throw new Error(`Unexpected token info response for ${p.symbol}`);
    const at = (pointer) => ({ receipt: receiptId, pointer });
    const entry = { symbol: p.symbol, address: p.address, receipt: receiptId, gtFact: null, top10Fact: null, countFact: null, mintAuthority: null, freezeAuthority: null, honeypot: null };

    const gt = num(a.gt_score);
    if (gt !== null) entry.gtFact = store.field({ label: `${p.symbol} GeckoTerminal score`, unit: "score", receipt: receiptId, pointer: "/data/attributes/gt_score", value: gt, display: fmtScore(gt) });
    const top10 = num(a.holders?.distribution_percentage?.top_10);
    if (top10 !== null) entry.top10Fact = store.field({ label: `${p.symbol} top 10 holders' share`, unit: "pct", receipt: receiptId, pointer: "/data/attributes/holders/distribution_percentage/top_10", value: top10, display: fmtPct(top10) });
    const count = num(a.holders?.count);
    if (count !== null) entry.countFact = store.field({ label: `${p.symbol} holder count`, unit: "count", receipt: receiptId, pointer: "/data/attributes/holders/count", value: count, display: fmtCount(count) });

    const flag = (key, pointer) => (a[key] == null ? null : { ...at(pointer), value: String(a[key]) });
    entry.mintAuthority = flag("mint_authority", "/data/attributes/mint_authority");
    entry.freezeAuthority = flag("freeze_authority", "/data/attributes/freeze_authority");
    entry.honeypot = flag("is_honeypot", "/data/attributes/is_honeypot");
    out.push(entry);
  }
  return out;
}
