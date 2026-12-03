import { readFileSync, existsSync } from "node:fs";
import { BUCKETS } from "./analysis/exposure.mjs";

/** Defaults shown in the README. Every number the report compares against comes from here or policy.json. */
export const DEFAULT_POLICY = Object.freeze({
  maxSingleAssetPct: 35,
  maxBucketPct: { "sol-and-lst": 60 },
  minStablePct: 20,
  exitSlippagePct: 2,
  minExitRatio: 0.5,
  minPositionUsdToCheck: 500,
  maxPositionsToMeasure: 6,
  volumeParticipationPct: 10,
  redFlags: Object.freeze({ mintAuthority: true, freezeAuthority: true, honeypot: true, top10PctAbove: 60 }),
});

const NUMERIC = ["volumeParticipationPct", "maxSingleAssetPct", "minStablePct", "exitSlippagePct", "minExitRatio", "minPositionUsdToCheck", "maxPositionsToMeasure"];

/** Loads policy.json over the defaults and rejects values that make no sense. */
export function loadPolicy(path = "policy.json") {
  return mergePolicy(existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {});
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isPct = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100;
const BOOLEAN_FLAGS = ["mintAuthority", "freezeAuthority", "honeypot"];

/**
 * Defaults + overrides, validated. Shared by policy.json, the web form and the verifier. Unknown settings and values
 * of the wrong type are rejected, so a setting can never be switched off by a value that merely looks false.
 */
export function mergePolicy(user = {}) {
  if (!isObj(user)) throw new Error("policy must be an object");
  for (const [name, v] of [["maxBucketPct", user.maxBucketPct], ["redFlags", user.redFlags]]) {
    if (v !== undefined && !isObj(v)) throw new Error(`policy.${name} must be an object`);
  }
  const unknown = [
    ...Object.keys(user).filter((k) => !Object.hasOwn(DEFAULT_POLICY, k)),
    ...Object.keys(user.maxBucketPct ?? {}).filter((k) => !BUCKETS.some((b) => b.key === k)).map((k) => `maxBucketPct.${k}`),
    ...Object.keys(user.redFlags ?? {}).filter((k) => !Object.hasOwn(DEFAULT_POLICY.redFlags, k)).map((k) => `redFlags.${k}`),
  ];
  if (unknown.length) throw new Error(`unknown policy settings: ${unknown.join(", ")}`);
  const p = { ...DEFAULT_POLICY, ...user, maxBucketPct: { ...DEFAULT_POLICY.maxBucketPct, ...(user.maxBucketPct ?? {}) }, redFlags: { ...DEFAULT_POLICY.redFlags, ...(user.redFlags ?? {}) } };
  if (!isPct(p.redFlags.top10PctAbove)) throw new Error("policy.redFlags.top10PctAbove must be between 0 and 100");
  for (const k of BOOLEAN_FLAGS) if (typeof p.redFlags[k] !== "boolean") throw new Error(`policy.redFlags.${k} must be true or false`);
  for (const [k, v] of Object.entries(p.maxBucketPct)) if (!isPct(v)) throw new Error(`policy.maxBucketPct.${k} must be between 0 and 100`);
  for (const k of NUMERIC) {
    if (typeof p[k] !== "number" || !Number.isFinite(p[k]) || p[k] < 0) throw new Error(`policy.${k} must be a non-negative number`);
  }
  if (p.volumeParticipationPct <= 0 || p.volumeParticipationPct > 100) throw new Error("policy.volumeParticipationPct must be above 0 and at most 100");
  if (p.exitSlippagePct <= 0 || p.exitSlippagePct >= 50) throw new Error("policy.exitSlippagePct must be between 0 and 50");
  if (!Number.isInteger(p.maxPositionsToMeasure) || p.maxPositionsToMeasure > 20) throw new Error("policy.maxPositionsToMeasure must be an integer up to 20");
  return p;
}
