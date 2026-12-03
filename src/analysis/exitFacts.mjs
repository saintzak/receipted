import { fmtUsd, fmtPct, fmtPct2, fmtCount } from "../facts.mjs";
import { searchExitCapacity, USDC_MINT, WSOL_MINT, NATIVE_SOL } from "./exit.mjs";

/** Jupiter's "no route" answers (as opposed to a rate limit or an outage): the token cannot be sold into USDC right now. */
export const isRouteError = (error) => typeof error === "string" && /ROUTE|NOT_TRADABLE|NOT_TRADEABLE/i.test(error);

/**
 * Picks the positions worth measuring: priced, at least `minPositionUsd`, not USD stablecoins
 * (selling USDC for USDC is meaningless), largest first, at most `maxPositions`.
 */
export function selectPositions({ summary, exposure, balancesBody, minPositionUsd, maxPositions, getFact }) {
  const stable = new Set((exposure?.buckets.find((b) => b.key === "usd-stables")?.members ?? []).map((m) => m.valueFact));
  const rows = balancesBody.data.attributes.balances;
  return summary.holdings
    .filter((h) => !stable.has(h.valueFact) && h.address !== USDC_MINT && getFact(h.valueFact).value >= minPositionUsd)
    .slice(0, maxPositions)
    .map((h) => {
      const index = rows.findIndex((r) => r.address === h.address);
      return { ...h, index, row: rows[index] };
    });
}

/**
 * Measures each selected position and records facts:
 *  - inputs as field facts (balance, decimals, price from the Coingecko balances receipt; USDC decimals and price
 *    from the Coingecko token receipt; in/out amounts from each Jupiter quote receipt)
 *  - results as calc facts (USD amounts, impact %, exit ratio)
 * The verifier re-derives all of them and checks the search claims (best <= limit < first failing).
 */
export async function measureExits({ store, jup, positions, balancesReceipt, usdc, policy, limitFact }) {
  const usdcPrice = store.field({ label: "USDC price", unit: "usd", receipt: usdc.receiptId, pointer: "/data/attributes/price_usd", value: Number(usdc.body.data.attributes.price_usd), display: fmtUsd(Number(usdc.body.data.attributes.price_usd)) });
  const usdcDecimals = store.field({ label: "USDC decimals", unit: "count", receipt: usdc.receiptId, pointer: "/data/attributes/decimals", value: Number(usdc.body.data.attributes.decimals), display: fmtCount(Number(usdc.body.data.attributes.decimals)) });
  const out = [];

  for (const p of positions) {
    const base = `/data/attributes/balances/${p.index}`;
    const decimals = Number(p.row.decimals);
    const price = Number(p.row.price_usd);
    const balanceRaw = BigInt(p.row.balance_raw);
    const fBal = store.field({ label: `${p.symbol} balance (raw)`, unit: "raw", receipt: balancesReceipt, pointer: `${base}/balance_raw`, value: Number(p.row.balance_raw), display: String(p.row.balance_raw) });
    const fDec = store.field({ label: `${p.symbol} decimals`, unit: "count", receipt: balancesReceipt, pointer: `${base}/decimals`, value: decimals, display: fmtCount(decimals) });
    const fPrice = store.field({ label: `${p.symbol} Coingecko price`, unit: "usd", receipt: balancesReceipt, pointer: `${base}/price_usd`, value: price, display: fmtUsd(price) });

    const inputMint = p.address === NATIVE_SOL ? WSOL_MINT : p.address;
    const search = await searchExitCapacity({
      quote: (amountRaw) => jup.quote({ inputMint, outputMint: USDC_MINT, amountRaw }),
      balanceRaw, maxImpactPct: policy.exitSlippagePct,
      inDecimals: decimals, inPriceUsd: price, outDecimals: Number(usdc.body.data.attributes.decimals), outPriceUsd: Number(usdc.body.data.attributes.price_usd),
    });

    const probeFacts = (probe, tag) => {
      if (!probe) return null;
      const q = jup.receipts.get(probe.receiptId);
      const body = JSON.parse(q.rawBody);
      const fIn = store.field({ label: `${p.symbol} ${tag} amount in (raw)`, unit: "raw", receipt: probe.receiptId, pointer: "/inAmount", value: Number(body.inAmount), display: String(body.inAmount) });
      const fOut = store.field({ label: `${p.symbol} ${tag} USDC out (raw)`, unit: "raw", receipt: probe.receiptId, pointer: "/outAmount", value: Number(body.outAmount), display: String(body.outAmount) });
      const fUsd = store.calc({ label: `${p.symbol} ${tag} amount in USD`, unit: "usd", fn: "rawToUsd", inputs: [fIn, fDec, fPrice], display: fmtUsd });
      const fImp = store.calc({ label: `${p.symbol} ${tag} loss vs Coingecko price`, unit: "pct2", fn: "impactPct", inputs: [fIn, fDec, fPrice, fOut, usdcDecimals, usdcPrice], display: fmtPct2 });
      return { inFact: fIn, outFact: fOut, usdFact: fUsd, impactFact: fImp };
    };

    const best = probeFacts(search.best, "exit");
    const firstFail = probeFacts(search.firstFail, "next tested");
    // Every quote tried becomes a point on the exit curve (loss versus size); the best and first-failing ones reuse their facts.
    const known = new Map([[search.best?.receiptId, best], [search.firstFail?.receiptId, firstFail]]);
    const curve = search.probes.map((pr) => known.get(pr.receiptId) ?? probeFacts(pr, "tested"))
      .map((f) => ({ usdFact: f.usdFact, impactFact: f.impactFact }));
    const ratioFact = best ? store.calc({ label: `${p.symbol} share of position sellable within limit`, unit: "pct", fn: "share", inputs: [best.usdFact, p.valueFact], display: fmtPct }) : null;
    out.push({
      symbol: p.symbol, address: p.address, status: search.status, nonMonotonic: search.nonMonotonic,
      quotesUsed: search.probes.length, error: search.error ?? null, errorReceipt: search.errorReceiptId ?? null,
      valueFact: p.valueFact, balanceFact: fBal, limitFact, best, firstFail, ratioFact, curve,
    });
  }
  return out;
}

export function makeLimitFact(store, policy) {
  return store.policy({ label: "Max loss allowed when selling", unit: "pct2", key: "exitSlippagePct", value: policy.exitSlippagePct, display: fmtPct2 });
}
