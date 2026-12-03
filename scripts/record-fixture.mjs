// Copies a finished live report (real responses) into fixtures/<name>/ so it can be replayed without a key.
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
const [src, name] = process.argv.slice(2);
if (!src || !name) { console.error("Usage: npm run record -- <report-dir> <fixture-name>"); process.exit(1); }
if (!existsSync(join(src, "bundle.json"))) { console.error(`${src} has no bundle.json`); process.exit(1); }
const dest = join("fixtures", name);
if (existsSync(dest)) { console.error(`${dest} already exists; pick a new name`); process.exit(1); }
mkdirSync("fixtures", { recursive: true });
cpSync(src, dest, { recursive: true });
console.log(`recorded ${src} -> ${dest}`);
