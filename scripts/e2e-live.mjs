// Live-mode browser test against a running server (npm run ui). Uses the server's own key; needs network. Not part of npm test.
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const core = process.env.PLAYWRIGHT_CORE ?? join(process.env.APPDATA ?? "", "npm/node_modules/@playwright/cli/node_modules/playwright-core");
const { chromium } = await import(pathToFileURL(join(core, "index.mjs")).href);
const base = process.env.RECEIPTED_URL ?? "http://127.0.0.1:4310";
const wallet = process.argv[2] ?? "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const browser = await chromium.launch({ channel: "chrome" });
try {
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(base);
  await page.click("#mode-live");
  await page.fill("#wallet", wallet);
  await page.click("#run");
  await page.waitForSelector("#verdict:not(.bad)", { timeout: 240000 });
  assert.match(await page.textContent("#verdict"), /numbers re-derived from [0-9]+ stored responses/);
  assert.match(await page.textContent("#hero-line"), /you can exit/i);
  assert.ok((await page.locator("#tokens-card tbody tr").count()) >= 1);
  await page.locator("#tokens-card .chip").first().click();
  await page.waitForSelector("#drawer-body pre");
  assert.match(await page.textContent("#drawer-body"), /pro-api\.coingecko\.com/);
  assert.ok(!(await page.content()).match(/CG-[A-Za-z0-9]{10,}/), "no key in the page");
  assert.deepEqual(errors, []);
  console.log("LIVE E2E PASS", wallet);
} finally { await browser.close(); }
