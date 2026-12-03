export const PROOF_FORMAT = "receipted-proof/1";

/** One self-contained file: the report bundle plus every stored API response. Anyone can verify it offline. */
export function makeProof({ bundle, rawBodies }) {
  return { format: PROOF_FORMAT, bundle, receipts: rawBodies };
}

/** Parses and shape-checks a proof file. The verifier itself decides whether the contents are valid. */
export function parseProof(text) {
  let p;
  try { p = JSON.parse(text); } catch { throw new Error("proof file is not valid JSON"); }
  if (p?.format !== PROOF_FORMAT) throw new Error(`not a Receipted proof file (expected format "${PROOF_FORMAT}")`);
  if (!p.bundle || typeof p.bundle !== "object") throw new Error("proof file has no bundle");
  if (!p.receipts || typeof p.receipts !== "object") throw new Error("proof file has no receipts");
  return { bundle: p.bundle, rawBodies: p.receipts };
}
