// Records the demo video: a scripted, repeatable walk through the recorded demo with on-screen captions (no audio).
// Needs playwright-core (PLAYWRIGHT_CORE) and Chrome. Output: artifacts/demo/raw.webm, then finalize with
//   bash .claude/skills/demo-recording/finalize.sh artifacts/demo/raw.webm artifacts/demo/demo.mp4
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { createAppServer } from "../src/server.mjs";

const core = process.env.PLAYWRIGHT_CORE ?? join(process.env.APPDATA ?? "", "npm/node_modules/@playwright/cli/node_modules/playwright-core");
const { chromium } = await import(pathToFileURL(join(core, "index.mjs")).href);

const out = "artifacts/demo";
const tmp = join(out, "take");
rmSync(tmp, { recursive: true, force: true });
mkdirSync(tmp, { recursive: true });

const server = createAppServer({});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "chrome" });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, colorScheme: "light", recordVideo: { dir: tmp, size: { width: 1280, height: 720 } } });
const page = await ctx.newPage();

const wait = (ms) => page.waitForTimeout(ms);
// A caption bar at the bottom of the screen; "" removes it.
async function caption(text) {
  await page.evaluate((t) => {
    let el = document.getElementById("demo-cap");
    if (!t) { el?.remove(); return; }
    if (!el) {
      el = document.createElement("div");
      el.id = "demo-cap";
      el.setAttribute("style", "position:fixed;left:50%;bottom:22px;transform:translateX(-50%);max-width:1040px;z-index:99999;background:rgba(17,24,17,.92);color:#fff;font:600 21px/1.35 system-ui,sans-serif;padding:12px 22px;border-radius:12px;text-align:center;box-shadow:0 6px 24px rgba(0,0,0,.35)");
      document.body.append(el);
    }
    el.textContent = t;
  }, text);
}
// A full-screen card (title and closing).
async function card(lines) {
  await page.evaluate((ls) => {
    document.getElementById("demo-card")?.remove();
    if (!ls) return;
    const el = document.createElement("div");
    el.id = "demo-card";
    el.setAttribute("style", "position:fixed;inset:0;z-index:100000;background:#0d1a0d;color:#fff;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;font-family:system-ui,sans-serif;text-align:center;padding:40px");
    ls.forEach(([text, size, color], i) => {
      const p = document.createElement("div");
      p.textContent = text;
      p.setAttribute("style", `font-size:${size}px;font-weight:${i === 0 ? 800 : 500};color:${color ?? "#fff"};max-width:1000px;line-height:1.3`);
      el.append(p);
    });
    document.body.append(el);
  }, lines);
}
const scrollTo = (sel) => page.evaluate((s) => document.querySelector(s)?.scrollIntoView({ behavior: "smooth", block: "start" }), sel);

await page.goto(base);
await wait(500);

// 1. Title (about 7 s)
await card([["Receipted", 84, "#4bcc00"], ["A read-only Solana wallet risk agent where every number has a receipt", 34], ["Built for the CoinGecko Long Tail Hackathon, AI Agents track", 24, "#9db89d"]]);
await wait(7000);
await card(null);

// 2. The problem and the run (about 20 s)
await caption("Portfolio tools show what a wallet holds. Receipted measures what it could actually sell.");
await wait(5500);
await caption("This run replays real CoinGecko and Jupiter responses recorded on 2 Dec 2026: no key, no network.");
await wait(5000);
await page.click("#run");
await page.waitForSelector("#verdict:not(.bad)");
await wait(2500);
await caption("");

// 3. The answer (about 20 s)
await caption("The headline: selling one token at a time, how much can this $1.8B wallet exit within a 2% loss?");
await wait(7500);
await caption("Loss is measured against the CoinGecko price, using real Jupiter quotes for each size.");
await wait(5500);
await caption("");
await scrollTo("#curve-card");
await wait(1500);
await caption("Exit liquidity curve: every dot is a real quote and a verified fact.");
await wait(6000);
await caption("");

// 4. Receipts (about 30 s)
await scrollTo("#tokens-card");
await wait(1500);
await caption("Days to exit comes from CoinGecko one-day volume: a rough guide, next to the measured sellable amount.");
await wait(6000);
await caption("Every number is a chip. Click one to see its receipt.");
await wait(4000);
await page.locator("#tokens-card .chip").first().click();
await page.waitForSelector("#drawer-body pre");
await wait(1500);
await caption("The exact CoinGecko request, status, time, SHA-256 and the raw response it came from.");
await wait(8000);
await caption("");
await page.keyboard.press("Escape");
await wait(800);

// 5. Verifier and tamper (about 40 s)
await scrollTo("#tamper-card");
await wait(1500);
await caption("A separate verifier re-derives every number and rebuilds the whole report from the stored responses.");
await wait(7000);
await caption("Now cheat: claim a larger sellable amount, and even recompute the report hash.");
await wait(5000);
await page.setChecked("#t-rehash", true);
await page.click("#t-go");
await page.waitForSelector("#t-out .result.bad");
await wait(1500);
await caption("Caught. The forged number no longer matches what its stored responses produce.");
await wait(7000);
await caption("The same check runs offline: npm run verify on the downloadable proof file.");
await wait(5500);
await caption("");

// 6. Policy (about 25 s)
await scrollTo("#breaches-card");
await wait(1500);
await caption("Breaches are recomputed from your policy, never typed in by the model.");
await wait(5500);
await caption("");
await scrollTo("#policy-card");
await wait(800);
await caption("Change a limit: raise the single-asset cap to 50%; the report re-runs instantly.");
await page.evaluate(() => { const r = document.getElementById("s-maxSingleAssetPct"); r.value = 50; r.dispatchEvent(new Event("input", { bubbles: true })); });
await wait(3500);
// a slider change re-runs by itself; the report then lists what changed since the previous run
await page.waitForSelector("#since");
await scrollTo("#breaches-card");
await caption("The SOL overweight breach is gone: the report says what cleared since the previous run, and it verifies too.");
await wait(6500);
await page.click("#reset");

await page.waitForFunction(() => document.querySelector("#since")?.textContent.includes("new: SOL"));
await wait(3000);
await caption("");

// 7. Ask (about 20 s)
await scrollTo("#ask-card");
await wait(1200);
await caption("Ask Receipted: answers use verified facts only. An invented number or advice is withheld.");
await wait(5500);
await page.click('[data-preset="hardest"]');
await page.waitForSelector("#ask-out .answer.ok");
await wait(6500);
await caption("");

// 8. Closing (about 15 s)
await card([["What it is, and is not", 50, "#4bcc00"], ["Read-only: quotes only, no transaction is built, signed or sent.", 28], ["Measured amounts are snapshots, not advice. The proof shows consistency with stored responses, not their origin.", 24, "#c7d8c7"], ["Data provided by CoinGecko. Swap quotes from Jupiter.", 24, "#9db89d"]]);
await wait(12000);

await ctx.close();
await browser.close();
server.close();
const file = readdirSync(tmp).find((f) => f.endsWith(".webm"));
renameSync(join(tmp, file), join(out, "raw.webm"));
rmSync(tmp, { recursive: true, force: true });
console.log("recorded", join(out, "raw.webm"));
