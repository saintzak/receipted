// Anchoring: the report hash can be written on Solana with the Memo program, signed by the user's own wallet.
// This project never signs or sends anything. It only builds the memo text and later reads the transaction back (read-only RPC).
export const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
export const CLUSTERS = { devnet: "https://api.devnet.solana.com", "mainnet-beta": "https://api.mainnet-beta.solana.com" };
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const HASH = /^[0-9a-f]{64}$/;

export function memoText(bundleHash) {
  if (!HASH.test(String(bundleHash))) throw new Error("bundle hash must be 64 hex characters");
  return `receipted:v1:${bundleHash}`;
}

export const isSignature = (s) => typeof s === "string" && SIGNATURE.test(s);

/** Reads a transaction and checks that it succeeded and carries exactly this report's memo. */
export async function checkAnchor({ signature, bundleHash, cluster = "devnet", fetchImpl = fetch }) {
  if (!isSignature(signature)) throw new Error("That does not look like a Solana transaction signature.");
  if (typeof cluster !== "string" || !Object.hasOwn(CLUSTERS, cluster)) throw new Error("Unknown cluster. Use devnet or mainnet-beta.");
  const expected = memoText(bundleHash);
  const res = await fetchImpl(CLUSTERS[cluster], {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }] }),
  });
  if (!res.ok) throw new Error(`Solana RPC answered ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`Solana RPC error: ${body.error.message}`);
  const tx = body.result;
  if (!tx) return { ok: false, reason: `Transaction not found on ${cluster} (not confirmed yet, or the wrong cluster).` };
  if (tx.meta?.err) return { ok: false, reason: "That transaction failed on-chain." };
  const ix = [...(tx.transaction?.message?.instructions ?? []), ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions)];
  const memos = ix.filter((i) => i.programId === MEMO_PROGRAM_ID && typeof i.parsed === "string").map((i) => i.parsed);
  if (!memos.length) return { ok: false, reason: "That transaction has no Memo instruction." };
  if (!memos.includes(expected)) return { ok: false, reason: "The memo in that transaction does not match this report's hash.", found: memos[0].slice(0, 120) };
  return { ok: true, cluster, slot: tx.slot, blockTime: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null, memo: expected };
}
