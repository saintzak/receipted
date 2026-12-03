import { NATIVE_SOL, WSOL_MINT } from "./exit.mjs";
import { CALCS, fmtUsd, fmtPct, fmtPctCapped, fmtDays } from "../facts.mjs";

const CHUNK = 30; // the multi-token endpoint takes up to 30 addresses per call
const MIN_VOLUME_USD = 1; // below a dollar a day the figure is noise (and would display as $0.00)

/** Same rule the verifier applies to field facts: a finite number or a numeric string, never null, true or an array. */
const numeric = (v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * Token records from Coingecko's multi-token endpoint: icons (decorative, no number depends on them) and the one-day
 * trading volume in the on-chain pools Coingecko tracks (used for the days-to-exit estimate). Each chunk of 30 is
 * independent: a failed chunk only loses its own tokens, and its failed answer is stored as a receipt, so the verifier
 * can tell it from a response that was left out. Native SOL uses the wrapped SOL token's record.
 * Both results are keyed by the address used in the balances response:
 *   icons:   { [address]: { url, receipt } }
 *   volumes: { [address]: { receipt, pointer, value } }   (pointer into the stored response)
 */
export async function fetchTokenData({ cg, addresses, network = "solana" }) {
  const query = (a) => (a === NATIVE_SOL ? WSOL_MINT : a);
  const unique = [...new Set(addresses.map(query))];
  const icons = {};
  const volumes = {};
  for (let i = 0; i < unique.length; i += CHUNK) {
    let answer;
    try {
      answer = await cg.get(`/onchain/networks/${network}/tokens/multi/${unique.slice(i, i + CHUNK).join(",")}`);
    } catch {
      continue;
    }
    const { receiptId, body } = answer;
    (Array.isArray(body?.data) ? body.data : []).forEach((t, index) => {
      const a = t?.attributes;
      if (typeof a?.address !== "string") return;
      if (typeof a.image_url === "string" && /^https:\/\/coin-images\.coingecko\.com\//.test(a.image_url)) icons[a.address] = { url: a.image_url, receipt: receiptId };
      const volume = numeric(a.volume_usd?.h24);
      if (volume !== null && volume >= MIN_VOLUME_USD) volumes[a.address] = { receipt: receiptId, pointer: `/data/${index}/attributes/volume_usd/h24`, value: volume };
    });
  }
  const pick = (byQueried) => Object.fromEntries(addresses.filter((a) => byQueried[query(a)]).map((a) => [a, byQueried[query(a)]]));
  return { icons: pick(icons), volumes: pick(volumes) };
}

/**
 * Adds the trading-depth facts to each measured position (exit.volume), or null when there is no usable volume:
 *  - the token's one-day volume (a field fact into the stored response),
 *  - the position as a share of that volume,
 *  - days to sell the whole position if each day's sales are `policy.volumeParticipationPct` % of that day's volume.
 * A rough guide, not a quote: the volume covers only the on-chain pools Coingecko tracks, and a seller of that size
 * moves the price. Positions whose quote failed are skipped (they were not measured).
 */
export function attachVolume({ store, exits, volumes, policy, valueOf }) {
  let participation = null;
  for (const x of exits) {
    const v = volumes[x.address];
    const position = valueOf(x.valueFact);
    const ok = v && x.status !== "no-route" && Number.isFinite(CALCS.share([position, v.value])) && Number.isFinite(CALCS.daysToExit([position, v.value, policy.volumeParticipationPct]));
    if (!ok) { x.volume = null; continue; }
    participation ??= store.policy({ label: "Share of daily volume you would sell", unit: "pct", key: "volumeParticipationPct", value: policy.volumeParticipationPct, display: fmtPct });
    const volumeFact = store.field({ label: `${x.symbol} one-day trading volume`, unit: "usd", receipt: v.receipt, pointer: v.pointer, value: v.value, display: fmtUsd(v.value) });
    const shareFact = store.calc({ label: `${x.symbol} position as a share of one-day volume`, unit: "pctCapped", fn: "share", inputs: [x.valueFact, volumeFact], display: fmtPctCapped });
    const daysFact = store.calc({ label: `${x.symbol} days to sell the position at the chosen share of daily volume`, unit: "days", fn: "daysToExit", inputs: [x.valueFact, volumeFact, participation], display: fmtDays });
    x.volume = { volumeFact, shareFact, participationFact: participation, daysFact };
  }
}
