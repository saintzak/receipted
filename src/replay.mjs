import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createReceiptStore } from "./receipts.mjs";
import { cgUrl, CG_BASE, cgErrorMessage } from "./cg/client.mjs";
import { quoteUrl, JUP_BASE } from "./jup/client.mjs";

/** Load a recorded report directory (bundle.json + receipts/rN.json). */
export function loadFixture(dir) {
  const bundle = JSON.parse(readFileSync(join(dir, "bundle.json"), "utf8"));
  const rawBodies = {};
  for (const meta of bundle.receipts) rawBodies[meta.id] = readFileSync(join(dir, "receipts", `${meta.id}.json`), "utf8");
  return { dir, ...fromStored({ bundle, rawBodies }) };
}

const SOURCES = [["coingecko", `${CG_BASE}/`], ["jupiter", `${JUP_BASE}/`]];
const isIsoTime = (s) => typeof s === "string" && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s;

/** Rejects receipt metadata the clients could never have written (the drawer shows these fields). */
function checkMeta(meta) {
  const isObj = meta !== null && typeof meta === "object" && !Array.isArray(meta);
  if (!isObj || typeof meta.id !== "string" || typeof meta.url !== "string") throw new Error("a stored response has malformed metadata");
  const source = SOURCES.find(([, prefix]) => meta.url.startsWith(prefix))?.[0];
  if (!source || meta.source !== source) throw new Error(`stored response ${meta.id} has a source that does not match its URL`);
  if (meta.method !== "GET") throw new Error(`stored response ${meta.id} has an unexpected method`);
  // 200 for an answer, 400-599 for a failed one, 0 when nothing came back (redirects are followed by fetch).
  if (!Number.isInteger(meta.status) || !(meta.status === 0 || meta.status === 200 || (meta.status >= 400 && meta.status <= 599))) throw new Error(`stored response ${meta.id} has an invalid status`);
  if (!isIsoTime(meta.fetchedAt)) throw new Error(`stored response ${meta.id} has an invalid time`);
}

/** Indexes stored responses by request URL, in the order they were recorded (a URL may legitimately repeat). */
export function fromStored({ bundle, rawBodies }) {
  const byUrl = new Map();
  for (const meta of bundle.receipts ?? []) {
    checkMeta(meta);
    if (!Object.hasOwn(rawBodies ?? {}, meta.id) || typeof rawBodies[meta.id] !== "string") throw new Error(`stored response ${meta.id} is missing`);
    if (!byUrl.has(meta.url)) byUrl.set(meta.url, []);
    byUrl.get(meta.url).push({ ...meta, rawBody: rawBodies[meta.id] });
  }
  return { bundle, byUrl };
}

/**
 * Clients that answer from recorded responses instead of the network. Every answer is re-added to one shared
 * receipt store with its ORIGINAL timestamp, so an unchanged policy reproduces the same bundle hash.
 * In strict mode (verification) every request must have its own recorded answer, and any request that has none is
 * listed in `unrecorded`, even if the code that made it caught the error: a report whose responses were left out
 * must never rebuild as if the request had simply failed.
 */
export function createReplayClients(fixture, { strict = false } = {}) {
  const receipts = createReceiptStore();
  const used = new Map();
  const unrecorded = [];
  const lookup = (url) => {
    const list = fixture.byUrl.get(url) ?? [];
    const n = used.get(url) ?? 0;
    // Outside strict mode (the UI re-running with another policy) a repeated request may reuse the last answer.
    if (!strict && n >= list.length && list.length) return list[list.length - 1];
    if (n >= list.length) {
      unrecorded.push(url);
      throw new Error(`Replay: this request was not recorded (${url}). Run live with an API key, or keep the recorded policy so the same requests are made.`);
    }
    used.set(url, n + 1);
    return list[n];
  };
  const restore = (hit) => receipts.add({ source: hit.source, method: hit.method, url: hit.url, status: hit.status, rawBody: hit.rawBody, fetchedAt: hit.fetchedAt });
  const cg = {
    receipts,
    async get(path, params = {}) {
      const hit = lookup(cgUrl(path, params));
      const receiptId = restore(hit);
      if (hit.status < 200 || hit.status >= 300) throw new Error(`${cgErrorMessage(path, hit.status, hit.rawBody)} (recorded)`);
      return { receiptId, body: JSON.parse(hit.rawBody) };
    },
  };
  const jup = {
    receipts,
    async quote({ inputMint, outputMint, amountRaw, slippageBps = 50 }) {
      if (typeof amountRaw !== "bigint" || amountRaw <= 0n) throw new Error("quote amount must be a positive BigInt");
      const hit = lookup(quoteUrl({ inputMint, outputMint, amountRaw, slippageBps }));
      const receiptId = restore(hit);
      let body = null;
      try { body = JSON.parse(hit.rawBody); } catch { /* error body */ }
      if (hit.status >= 200 && hit.status < 300 && body?.outAmount != null) {
        return { ok: true, receiptId, inRaw: BigInt(body.inAmount), outRaw: BigInt(body.outAmount), body };
      }
      return { ok: false, receiptId, error: body?.errorCode ?? body?.error ?? `HTTP ${hit.status}` };
    },
  };
  return { cg, jup, unrecorded };
}
