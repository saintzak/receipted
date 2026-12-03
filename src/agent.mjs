import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadEnv } from "./env.mjs";
import { createCgClient } from "./cg/client.mjs";
import { loadFixture, createReplayClients } from "./replay.mjs";
import { verifyReport } from "./verify/reexecute.mjs";
import { createJupClient } from "./jup/client.mjs";
import { loadPolicy } from "./policy.mjs";
import { buildReport } from "./pipeline.mjs";

import { isSolanaAddress } from "./address.mjs";

export { isSolanaAddress };

/**
 * One agent run: collect -> facts -> narrative -> verify -> write bundle.
 * A report that fails verification is still written (for inspection) but marked INVALID and never presented as a result.
 */
export async function runAgent({ wallet, cg, jup = createJupClient({ receipts: cg.receipts }), policy = loadPolicy(), outDir = "reports", now = new Date() }) {
  if (!isSolanaAddress(wallet)) throw new Error(`"${wallet}" is not a valid Solana address`);
  const { bundle, rawBodies, text } = await buildReport({ wallet, cg, jup, policy, now });
  const verification = await verifyReport({ bundle, rawBodies });

  const id = `${now.toISOString().replace(/[:.]/g, "-")}_${wallet.slice(0, 6)}`;
  const dir = join(outDir, id);
  mkdirSync(join(dir, "receipts"), { recursive: true });
  for (const r of cg.receipts.all()) writeFileSync(join(dir, "receipts", `${r.id}.json`), r.rawBody);
  writeFileSync(join(dir, "bundle.json"), JSON.stringify(bundle, null, 2));
  writeFileSync(join(dir, "verification.json"), JSON.stringify(verification, null, 2));
  writeFileSync(join(dir, "report.txt"), verification.ok ? text + "\n" : `INVALID REPORT - not published\n${verification.errors.join("\n")}\n`);
  return { dir, bundle, text, verification };
}

async function main() {
  const args = process.argv.slice(2);
  const ri = args.indexOf("--replay");
  const replayDir = ri >= 0 ? args.splice(ri, 2)[1] : process.env.RECEIPTED_REPLAY;
  let wallet = args[0];
  let clients;
  let policy;
  let now;
  if (replayDir) {
    // Replay: answers come from recorded responses, no API key and no network needed.
    const fixture = loadFixture(replayDir);
    wallet ??= fixture.bundle.wallet;
    clients = createReplayClients(fixture);
    if (wallet === fixture.bundle.wallet) now = new Date(fixture.bundle.createdAt);
    policy = existsSync("policy.json") ? loadPolicy() : fixture.bundle.policy;
    console.log(`REPLAY of recorded responses from ${replayDir} (no network, no key)`);
    console.log("");
  } else {
    loadEnv();
    if (!wallet) {
      console.error("Usage: npm run agent -- <solana-wallet-address> | npm run agent -- --replay <fixture-dir>");
      process.exit(1);
    }
    clients = { cg: createCgClient({ key: process.env.COINGECKO_API_KEY }) };
  }
  const { dir, bundle, text, verification } = await runAgent({ wallet, ...clients, ...(policy ? { policy } : {}), ...(now ? { now } : {}) });
  if (!verification.ok) {
    console.error(["REPORT INVALID (verifier failed):", ...verification.errors].join("\n"));
    process.exit(1);
  }
  console.log(text);
  console.log(`
verified: PASS (${bundle.facts.length} facts re-derived from stored receipts)
bundle: ${dir}
sha256: ${bundle.bundleHash}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`Error: ${e.message}`);
    process.exit(1);
  });
}
