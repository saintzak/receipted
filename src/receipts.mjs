import { createHash } from "node:crypto";

export const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** In-memory receipt store. Every external response is kept (raw text) so numbers can be re-derived later. */
export function createReceiptStore() {
  const items = new Map();
  return {
    add({ source, method = "GET", url, status, rawBody, fetchedAt = new Date().toISOString() }) {
      const id = `r${items.size + 1}`;
      items.set(id, { id, source, method, url, status, fetchedAt, sha256: sha256(rawBody), rawBody });
      return id;
    },
    get: (id) => items.get(id),
    all: () => [...items.values()],
  };
}
