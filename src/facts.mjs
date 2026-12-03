// A fact is a number plus the provenance needed to re-derive it.
//  - field fact: points into a stored raw Coingecko response (receipt + JSON pointer)
//  - calc fact:  a named pure function applied to other facts
export const fmtUsd = (v) =>
  v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}K` : `$${v.toFixed(2)}`;
export const fmtPct = (v) => `${v.toFixed(1)}%`;

export const fmtCount = (v) => (Number.isFinite(v) ? v.toLocaleString("en-US", { maximumFractionDigits: 0 }) : String(v));
/** Raw on-chain amounts can exceed 2^53, so their display is the exact string from the response, checked character for character. */
export const fmtRaw = (v) => String(v);
// Losses are shown with two decimals and rounded UP, so a loss just above a 2.00% limit reads "2.01%", never "2.00%".
// (Rounded to 1e-6 first so float noise such as 0.07 * 100 = 7.000000000000001 does not round up a whole step.)
export const fmtPct2 = (v) => `${(Math.ceil(Math.round(v * 1e6) / 1e4) / 100).toFixed(2)}%`;
export const fmtScore = (v) => v.toFixed(0);
// Days to exit are shown rounded UP to one decimal (never understated); under a tenth of a day is just said so.
// A position far larger than the day's volume has no meaningful figure: say so instead of printing millions of days.
export const fmtPctCapped = (v) => (v > 1000 ? "over 1,000%" : fmtPct(v));
export const fmtDays = (v) => (Number.isNaN(v) || v === -Infinity ? String(v) : v > 365 ? "over 365 days" : v < 0.1 ? "under 0.1 days" : `${(Math.ceil(Math.round(v * 1e6) / 1e5) / 10).toFixed(1)} days`);
export const FORMATTERS = { usd: fmtUsd, pct: fmtPct, pct2: fmtPct2, count: fmtCount, raw: fmtRaw, score: fmtScore, days: fmtDays, pctCapped: fmtPctCapped };

export const CALCS = {
  share: ([part, total]) => (total === 0 ? 0 : (part / total) * 100),
  sum: (values) => values.reduce((a, b) => a + b, 0),
  // [rawAmount, decimals, priceUsd] -> USD value
  // [valueUsd, totalUsd, capPct] -> USD above the cap
  overweightUsd: ([value, total, cap]) => value - (total * cap) / 100,
  // [stableUsd, totalUsd, minPct] -> USD missing to reach the minimum
  shortfallUsd: ([stable, total, min]) => (total * min) / 100 - stable,
  // [amountUsd, perSaleUsd] -> number of separate sales needed
  ceilDiv: ([a, b]) => (b <= 0 ? Infinity : Math.ceil(a / b)),
  // [positionUsd, volume24hUsd, sharePct] -> days to sell the position if each day's sales are `sharePct` % of that day's volume
  daysToExit: ([position, volume, sharePct]) => (volume <= 0 || sharePct <= 0 ? Infinity : position / (volume * (sharePct / 100))),
  rawToUsd: ([raw, decimals, price]) => (raw / 10 ** decimals) * price,
  // [inRaw, inDecimals, inPrice, outRaw, outDecimals, outPrice] -> loss vs reference price, %
  impactPct: ([inRaw, inDec, inPrice, outRaw, outDec, outPrice]) => (1 - ((outRaw / 10 ** outDec) * outPrice) / ((inRaw / 10 ** inDec) * inPrice)) * 100,
};

/** Reads a JSON pointer ("/a/0/b") from a parsed object. Returns { found, value }. */
export function readPointer(root, pointer) {
  let cur = root;
  if (typeof pointer !== "string") return { found: false };
  for (const part of pointer.split("/").slice(1)) {
    if (cur == null || typeof cur !== "object" || !Object.hasOwn(cur, part)) return { found: false };
    cur = cur[part];
  }
  return { found: true, value: cur };
}

/** Count rule for `count` facts: how many array items at the pointer have a null/missing field. */
export const countNullField = (arr, field) => arr.filter((x) => x?.[field] == null).length;

export function createFactStore() {
  const facts = new Map();
  const next = () => `f${facts.size + 1}`;
  return {
    field({ label, unit, receipt, pointer, value, display }) {
      const id = next();
      facts.set(id, { id, label, unit, value, display, derivation: { kind: "field", receipt, pointer } });
      return id;
    },
    /** Number of items in the array at `pointer` whose `nullField` is null/missing. Re-derivable from the raw body. */
    countNull({ label, receipt, pointer, nullField, value }) {
      const id = next();
      facts.set(id, { id, label, unit: "count", value, display: fmtCount(value), derivation: { kind: "count", receipt, pointer, nullField } });
      return id;
    },
    /** A user-chosen policy value; the verifier checks it equals bundle.policy[key]. */
    policy({ label, unit, key, scale = 1, value, display }) {
      const id = next();
      facts.set(id, { id, label, unit, value, display: display(value), derivation: { kind: "policy", key, scale } });
      return id;
    },
    calc({ label, unit, fn, inputs, display }) {
      const id = next();
      const value = CALCS[fn](inputs.map((i) => facts.get(i).value));
      facts.set(id, { id, label, unit, value, display: display(value), derivation: { kind: "calc", fn, inputs } });
      return id;
    },
    get: (id) => facts.get(id),
    all: () => [...facts.values()],
  };
}

/**
 * Turn a wallet-balances response into facts. Holdings are taken in the order Coingecko returns
 * (largest first) and capped at maxHoldings; unpriced tokens are reported, never dropped silently.
 */
/**
 * Token names are chosen by whoever minted the token, so they are untrusted text. They end up inside the narrative,
 * where `{{fN}}` means "fact N", so braces and markup are removed, control characters turned into spaces, and the length capped.
 */
export function cleanSymbol(raw) {
  const s = String(raw ?? "")
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ") // control characters
    .replace(/\p{Cf}/gu, "") // invisible format marks: zero-width, text-direction, byte-order
    .replace(/[{}<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
  return s || "?";
}

/** A symbol without any letter (for example "100" or "$5,000,000") would put a number in the text, so such tokens are named by their address. */
export function tokenLabel(row) {
  const s = cleanSymbol(row?.symbol);
  if (/\p{L}/u.test(s)) return s;
  const a = String(row?.address ?? "");
  return a.length > 8 ? `token ${a.slice(0, 4)}...${a.slice(-4)}` : "unnamed token";
}

export function factsFromBalances({ store, receiptId, body, maxHoldings = 50 }) {
  const a = body?.data?.attributes;
  if (!a || !Array.isArray(a.balances)) throw new Error("Unexpected balances response shape (no data.attributes.balances)");
  const totalValue = Number(a.total_value_usd);
  const out = { total: null, holdings: [], unpriced: [], totalHoldings: null };

  out.total = store.field({ label: "Wallet total value", unit: "usd", receipt: receiptId, pointer: "/data/attributes/total_value_usd", value: totalValue, display: fmtUsd(totalValue) });
  out.totalHoldings = store.field({ label: "Number of holdings", unit: "count", receipt: receiptId, pointer: "/data/attributes/total_holdings", value: Number(a.total_holdings), display: fmtCount(Number(a.total_holdings)) });

  a.balances.forEach((h, i) => {
    if (h.value_usd == null) {
      out.unpriced.push({ symbol: tokenLabel(h), address: h.address, index: i });
      return;
    }
    if (out.holdings.length >= maxHoldings) return;
    const value = Number(h.value_usd);
    // A zero, negative or non-numeric value is not a position worth reporting (and would print as NaN), so it is skipped.
    if (!Number.isFinite(value) || value <= 0) return;
    const symbol = tokenLabel(h);
    const valueFact = store.field({ label: `${symbol} value`, unit: "usd", receipt: receiptId, pointer: `/data/attributes/balances/${i}/value_usd`, value, display: fmtUsd(value) });
    const shareFact = store.calc({ label: `${symbol} share of wallet`, unit: "pct", fn: "share", inputs: [valueFact, out.total], display: fmtPct });
    out.holdings.push({
      symbol, address: h.address, name: h.name, coinId: h.coingecko_coin_id ?? null, valueFact, shareFact,
      coinIdEvidence: { receipt: receiptId, pointer: `/data/attributes/balances/${i}/coingecko_coin_id` },
    });
  });
  if (out.unpriced.length) {
    out.unpricedCount = store.countNull({ label: "Tokens without a USD price", receipt: receiptId, pointer: "/data/attributes/balances", nullField: "value_usd", value: out.unpriced.length });
  }
  return out;
}
