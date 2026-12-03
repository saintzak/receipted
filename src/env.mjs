import { readFileSync, existsSync } from "node:fs";

/** Loads KEY=VALUE pairs from a .env file into process.env without overriding existing values. Never logs values. */
export function loadEnv(path = ".env") {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith("#")) continue;
    const value = m[2].trim().replace(/^["']|["']$/g, "").trim();
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}
