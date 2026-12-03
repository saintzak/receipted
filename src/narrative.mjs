import { isRouteError } from "./analysis/exitFacts.mjs";

// Flag values come from an API response: only plain words are printed, never digits or placeholder braces.
const flagText = (ev) => (/^[A-Za-z][A-Za-z ]{0,23}$/.test(ev.value) ? ev.value : "unrecognised value");

/**
 * Template narrator (default, no LLM). Numbers appear only as {{fN}} placeholders;
 * render() substitutes each fact's display string.
 */
export function buildTemplateNarrative({ wallet, summary, exposure = null, exits = null, safety = null, safetyMissing = [], breaches = null, proposal = null, policy = null, showTop = 10 }) {
  const lines = [
    `Wallet ${wallet} holds {{${summary.total}}} across {{${summary.totalHoldings}}} positions (Solana).`,
    summary.holdings.length > showTop ? "Largest priced positions (smaller ones are left out here):" : "Priced positions:",
    ...summary.holdings.slice(0, showTop).map((h) => `- ${h.symbol}: {{${h.valueFact}}} ({{${h.shareFact}}} of wallet)`),
  ];
  if (exposure) {
    lines.push("Exposure by group (membership from Coingecko categories):");
    for (const b of exposure.buckets) {
      const who = b.members.length ? ` - ${b.members.map((m) => m.symbol).join(", ")}` : " - none held";
      lines.push(`- ${b.label}: {{${b.valueFact}}} ({{${b.shareFact}}} of wallet)${who}`);
    }
  }
  if (exits?.length) {
    lines.push("Exit liquidity (sell into USDC via live Jupiter quotes, loss measured against the Coingecko price):");
    for (const x of exits) {
      const v = (id) => `{{${id}}}`;
      const warn = x.nonMonotonic ? " Quotes were not monotonic, so treat this as approximate." : "";
      if (x.status === "full") lines.push(`- ${x.symbol}: the whole position (${v(x.valueFact)}) sells losing ${v(x.best.impactFact)}, within the ${v(x.limitFact)} limit.${warn}`);
      else if (x.status === "partial") lines.push(`- ${x.symbol}: ${v(x.best.usdFact)} of ${v(x.valueFact)} (${v(x.ratioFact)}) sells within the ${v(x.limitFact)} limit, losing ${v(x.best.impactFact)}; the next tested amount, ${v(x.firstFail.usdFact)}, would lose ${v(x.firstFail.impactFact)}.${warn}`);
      else if (x.status === "none") lines.push(`- ${x.symbol}: even the smallest tested amount, ${v(x.firstFail.usdFact)}, loses ${v(x.firstFail.impactFact)}, above the ${v(x.limitFact)} limit.`);
      else if (isRouteError(x.error)) lines.push(`- ${x.symbol}: Jupiter found no route to USDC (${x.error}), so none of it can be sold this way right now; the quote response is stored as a receipt.`);
      else lines.push(`- ${x.symbol}: could not be measured (Jupiter answered ${x.error}); it is left out of the totals.`);
    }
  }
  const withVolume = (exits ?? []).filter((x) => x.volume);
  if (withVolume.length) {
    lines.push("Trading depth (Coingecko one-day trading volume in the on-chain pools it tracks, so a token that trades mostly elsewhere looks thin here; a rough guide, not a quote, because a seller of this size moves the price):");
    for (const x of withVolume) lines.push(`- ${x.symbol}: {{${x.volume.volumeFact}}} traded over the last day, and the position is {{${x.volume.shareFact}}} of that; selling {{${x.volume.participationFact}}} of each day's volume, it would take {{${x.volume.daysFact}}}.`);
  }
  // Measured positions with no usable volume are named, never dropped silently.
  const noVolume = (exits ?? []).filter((x) => x.status !== "no-route" && !x.volume).map((x) => x.symbol);
  if (noVolume.length) lines.push(`No usable one-day trading volume from Coingecko for ${noVolume.join(", ")}, so no days-to-exit estimate is shown for ${noVolume.length === 1 ? "it" : "them"}.`);
  if (safety?.length) {
    lines.push("Token safety (Coingecko token info; the share held by the ten largest holders includes liquidity pools and treasuries):");
    for (const s of safety) {
      const parts = [];
      if (s.gtFact) parts.push(`GeckoTerminal score {{${s.gtFact}}}`);
      if (s.top10Fact) parts.push(`the ten largest holders hold {{${s.top10Fact}}}`);
      if (s.countFact) parts.push(`{{${s.countFact}}} holders`);
      if (s.mintAuthority) parts.push(`mint authority active: ${flagText(s.mintAuthority)}`);
      if (s.freezeAuthority) parts.push(`freeze authority active: ${flagText(s.freezeAuthority)}`);
      parts.push(`honeypot flag: ${s.honeypot ? flagText(s.honeypot) : "not reported"}`);
      lines.push(`- ${s.symbol}: ${parts.join(", ")}.`);
    }
  }
  const off = [["mintAuthority", "mint authority"], ["freezeAuthority", "freeze authority"], ["honeypot", "honeypot"]].filter(([k]) => policy?.redFlags?.[k] === false).map(([, label]) => label);
  if (safety?.length && off.length) lines.push(`Red-flag checks turned off in your policy: ${off.join(", ")}.`);
  if (safetyMissing.length) lines.push(`Token safety could not be fetched for ${safetyMissing.join(", ")}, so no safety flags were checked for them.`);
  if (breaches) {
    lines.push(breaches.length ? "Policy breaches:" : "Policy breaches: none.");
    const v = (id) => `{{${id}}}`;
    for (const b of breaches) {
      if (b.type === "OVERWEIGHT_ASSET") lines.push(`- ${b.subject} is ${v(b.valueFact)} of the wallet, above the ${v(b.limitFact)} single-asset cap.`);
      else if (b.type === "OVERWEIGHT_GROUP") lines.push(`- Group ${b.subject} is ${v(b.valueFact)} of the wallet, above its ${v(b.limitFact)} cap.`);
      else if (b.type === "LOW_STABLES") lines.push(`- USD stablecoins are ${v(b.valueFact)} of the wallet, below the ${v(b.limitFact)} minimum.`);
      else if (b.type === "ILLIQUID_POSITION" && b.op === "<") lines.push(`- ${b.subject}: only ${v(b.valueFact)} of the position can be sold within the loss limit, below the ${v(b.limitFact)} you require.`);
      else if (b.type === "ILLIQUID_POSITION") lines.push(`- ${b.subject}: even the smallest tested sale loses ${v(b.valueFact)}, above the ${v(b.limitFact)} limit.`);
      else if (b.type === "NO_EXIT_ROUTE") lines.push(`- ${b.subject}: no route to USDC was found, so it cannot be sold within any loss limit right now.`);
      else if (b.type === "RED_FLAG_HOLDER_CONCENTRATION") lines.push(`- ${b.subject}: the ten largest holders hold ${v(b.valueFact)}, above the ${v(b.limitFact)} red-flag level.`);
      else if (b.type === "RED_FLAG_MINT_AUTHORITY") lines.push(`- ${b.subject}: mint authority is still active (common for issuers of staked or wrapped tokens, a risk for new tokens).`);
      else if (b.type === "RED_FLAG_FREEZE_AUTHORITY") lines.push(`- ${b.subject}: freeze authority is still active.`);
      else if (b.type === "RED_FLAG_HONEYPOT") lines.push(`- ${b.subject}: flagged as a honeypot by Coingecko.`);
    }
  }
  if (proposal && (proposal.reduce.length || proposal.raiseStables)) {
    lines.push("Rebalance proposal (draft for a human to review; nothing is executed):");
    const v = (id) => `{{${id}}}`;
    for (const r of proposal.reduce) {
      lines.push(r.tranchesFact
        ? `- Reduce ${r.symbol} by about ${v(r.overFact)}. One sale at the loss limit is at most ${v(r.perSaleFact)}, so plan for at least ${v(r.tranchesFact)} separate sales. The quotes do not show how fast liquidity returns between sales.`
        : `- Reduce ${r.symbol} by about ${v(r.overFact)}. No measured sale size is available, so size it by hand.`);
    }
    if (proposal.raiseStables) lines.push(`- Add about ${v(proposal.raiseStables.shortfallFact)} in USD stablecoins to reach the minimum${proposal.reduce.length ? " (sales above made into USDC count toward this)" : ""}.`);
  }
  if (summary.unpriced.length) {
    lines.push(`{{${summary.unpricedCount}}} token(s) have no USD price from Coingecko and are excluded: ${summary.unpriced.slice(0, 5).map((u) => u.symbol).join(", ")}${summary.unpriced.length > 5 ? ", ..." : ""}.`);
  }
  lines.push("Data provided by CoinGecko (https://www.coingecko.com).");
  return lines.join("\n");
}

export function render(narrative, getFact) {
  return narrative.replace(/\{\{(f\d+)\}\}/g, (_, id) => {
    const f = getFact(id);
    if (!f) throw new Error(`Narrative references unknown fact ${id}`);
    return f.display;
  });
}
