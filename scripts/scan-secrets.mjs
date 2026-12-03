// Fails (exit 1) if the Coingecko key from .env, or a key-shaped string, appears in any tracked-looking file.
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();
// artifacts/ is git-ignored local output (recordings, the voice venv and its multi-gigabyte model cache).
const SKIP_DIRS = new Set([".git", "node_modules", "artifacts"]);
// Local secret files are git-ignored and are where the keys are supposed to live; .env.example is scanned.
const isSecretFile = (name) => name.startsWith(".env") && name !== ".env.example";
// Everything else is scanned except media.
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|mp4|webm|mov|zip|gz|pdf|woff2?)$/i;

const KEY_NAMES = ["COINGECKO_API_KEY", "ANTHROPIC_API_KEY"];
function loadKeys() {
  if (!existsSync(join(root, ".env"))) return [];
  const text = readFileSync(join(root, ".env"), "utf8");
  return KEY_NAMES.map((n) => text.match(new RegExp(`^\\s*${n}\\s*=(.*)$`, "m"))?.[1].trim().replace(/^["']|["']$/g, "").trim() ?? "")
    .filter((v) => v.length > 10);
}

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) yield* walk(p);
    else if (!isSecretFile(name) && !BINARY_EXT.test(name)) yield p;
  }
}

const keys = loadKeys();
const patterns = [/CG-[A-Za-z0-9]{16,}/, /sk-ant-[A-Za-z0-9_-]{20,}/, /x-cg-(pro|demo)-api-key["']?\s*[:=]\s*["'][A-Za-z0-9_-]{12,}["']/];
const hits = [];
for (const file of walk(root)) {
  const text = readFileSync(file, "utf8");
  if (keys.some((k) => text.includes(k))) hits.push(`${relative(root, file)}: contains a key from .env`);
  for (const re of patterns) if (re.test(text)) hits.push(`${relative(root, file)}: matches ${re}`);
}
if (hits.length) {
  console.error("SECRET SCAN FAILED:\n" + hits.join("\n"));
  process.exit(1);
}
console.log("secret scan ok");
