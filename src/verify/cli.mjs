import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyReport } from "./reexecute.mjs";
import { parseProof } from "../proof.mjs";

/** Loads a report directory (bundle.json + receipts/rN.json) and verifies it offline. */
export function loadReportDir(dir) {
  const bundle = JSON.parse(readFileSync(join(dir, "bundle.json"), "utf8"));
  const rawBodies = {};
  for (const f of readdirSync(join(dir, "receipts"))) rawBodies[basename(f, ".json")] = readFileSync(join(dir, "receipts", f), "utf8");
  return { bundle, rawBodies };
}

/** Larger than any real report; keeps a hostile file from tying up the verifier. */
export const MAX_PROOF_BYTES = 32 * 1024 * 1024;

/** A path is either a report directory or a single proof file downloaded from the UI. */
export function loadTarget(path) {
  const st = statSync(path);
  if (st.isDirectory()) return loadReportDir(path);
  if (st.size > MAX_PROOF_BYTES) throw new Error("proof file is larger than any real report (32 MB limit)");
  return parseProof(readFileSync(path, "utf8"));
}

/** Error lines can quote text from the file being checked: control characters are shown escaped, never sent to the terminal. */
export const printable = (s) => String(s).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `\\u${c.codePointAt(0).toString(16).padStart(4, "0")}`);

async function main() {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: npm run verify -- <report-dir | proof-file.json>");
    process.exit(1);
  }
  try {
    const { ok, errors } = await verifyReport(loadTarget(target));
    if (ok) console.log(`VERIFIED: ${target} is exactly what its stored responses produce, and every number re-derives from them`);
    else {
      console.error(`INVALID:\n${errors.map((e) => "- " + printable(e)).join("\n")}`);
      process.exit(2);
    }
  } catch (e) {
    console.error(`Error: ${printable(e.message)}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
