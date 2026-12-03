// Rebuilds a recorded fixture's bundle.json from its stored responses with the current code.
// The stored responses (receipts/*.json) are never touched: only the report derived from them is regenerated.
// Usage: node scripts/rebuild-fixture.mjs fixtures/<name> [...]
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadFixture, createReplayClients } from "../src/replay.mjs";
import { buildReport } from "../src/pipeline.mjs";
import { mergePolicy } from "../src/policy.mjs";
import { verifyReport } from "../src/verify/reexecute.mjs";

for (const dir of process.argv.slice(2)) {
  const fx = loadFixture(dir);
  const { cg, jup } = createReplayClients(fx, { strict: true });
  const { bundle, rawBodies } = await buildReport({ wallet: fx.bundle.wallet, cg, jup, policy: mergePolicy(fx.bundle.policy), now: new Date(fx.bundle.createdAt) });
  if (bundle.receipts.length !== fx.bundle.receipts.length) throw new Error(`${dir}: rebuilt report uses ${bundle.receipts.length} responses, recorded ${fx.bundle.receipts.length}`);
  const verification = await verifyReport({ bundle, rawBodies });
  if (!verification.ok) throw new Error(`${dir}: rebuilt report does not verify:\n${verification.errors.join("\n")}`);
  writeFileSync(join(dir, "bundle.json"), JSON.stringify(bundle, null, 2));
  writeFileSync(join(dir, "verification.json"), JSON.stringify(verification, null, 2));
  console.log(`rebuilt ${dir}: ${bundle.facts.length} facts, ${bundle.receipts.length} responses, sha256 ${bundle.bundleHash}`);
}
