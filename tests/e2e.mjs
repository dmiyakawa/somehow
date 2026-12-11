// Browser check of the main flows.
// usage: PLAYWRIGHT_DIR=<dir with node_modules/playwright> node tests/e2e.mjs <base URL> <screenshot dir>
// Expects the app and the TTS server running, and 羅生門 (aozora-000128) with a finished
// modern-Japanese variant in the library.
import { createRequire } from "node:module";
import { join } from "node:path";
import assert from "node:assert/strict";

const require = createRequire(join(process.env.PLAYWRIGHT_DIR || process.cwd(), "/"));
const { chromium } = require("playwright");
const [base = "http://127.0.0.1:8770", shots = "."] = process.argv.slice(2);

const browser = await chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const results = [];
const check = async (name, fn) => {
  try { await fn(); results.push(`ok   ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e.message.split("\n")[0]}`); }
};

try {
  await check("library lists works", async () => {
    await page.goto(base + "/#/library");
    await page.locator("#library-list li").first().waitFor();
    assert.ok(await page.locator("#library-list li", { hasText: "羅生門" }).count());
    await page.screenshot({ path: join(shots, "01-library.png") });
  });

  await check("reader renders ruby and sentences", async () => {
    await page.goto(base + "/#/reader/aozora-000128");
    await page.locator("#r-text .s").first().waitFor();
    if ((await page.locator("#r-view").inputValue()) !== "original") {
      await page.selectOption("#r-view", "original"); // the saved position may be in a variant
      await page.waitForFunction(() => document.querySelectorAll("#r-text ruby").length > 0);
    }
    assert.ok((await page.locator("#r-text ruby").count()) > 50);
    assert.equal(await page.locator("#p-pos").textContent().then((t) => t.split("/")[1].trim()), "147");
  });

  await check("click a sentence plays it and advances", async () => {
    await page.locator('#r-text .s[data-i="1"]').click();
    await page.waitForFunction(() => document.querySelector("#p-play").textContent === "⏸");
    await page.waitForFunction(() => document.querySelector("#r-text .s.cur")?.dataset.i === "2", null, { timeout: 30000 });
    await page.screenshot({ path: join(shots, "02-reading.png") });
  });

  await check("pause and resume", async () => {
    await page.keyboard.press("Space");
    await page.waitForFunction(() => document.querySelector("#p-play").textContent === "▶");
    await page.keyboard.press("Space");
    await page.waitForFunction(() => document.querySelector("#p-play").textContent === "⏸");
  });

  await check("switch to the modern-Japanese variant keeps the place", async () => {
    const opts = await page.locator("#r-view option").allTextContents();
    assert.ok(opts.some((o) => o.startsWith("現代語訳")), opts.join(","));
    const value = await page.locator("#r-view option").nth(1).getAttribute("value");
    await page.selectOption("#r-view", value);
    await page.waitForFunction(() => document.querySelector("#r-text .s")?.textContent.includes("ある日"));
    const cur = Number(await page.locator("#r-text .s.cur").getAttribute("data-i"));
    assert.ok(cur >= 0 && cur < 10, "current sentence " + cur);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: join(shots, "03-modern.png") });
  });

  await check("vertical writing", async () => {
    await page.keyboard.press("Space"); // pause
    await page.click("#r-vertical");
    assert.ok(await page.locator("#r-text.vertical").count());
    await page.waitForTimeout(800);
    await page.screenshot({ path: join(shots, "04-vertical.png") });
    await page.click("#r-vertical");
  });

  await check("conversion dialog shows modes and an estimate", async () => {
    await page.click("#r-convert");
    await page.locator("#convert-dialog[open]").waitFor();
    await page.waitForFunction(() => /回に分けて処理/.test(document.querySelector("#cv-estimate").textContent));
    await page.screenshot({ path: join(shots, "05-convert.png") });
    await page.getByRole("button", { name: "閉じる" }).click();
  });

  await check("search aozora and open a work", async () => {
    await page.goto(base + "/#/search");
    await page.fill("#search-q", "はしれめろす");
    await page.click("#search-form button[type=submit]");
    await page.locator("#search-results button[data-id]").first().waitFor();
    await page.screenshot({ path: join(shots, "06-search.png") });
    await page.locator("#search-results button[data-id]").first().click();
    await page.waitForURL(/#\/reader\/aozora-/);
    await page.locator("#r-text .s").first().waitFor();
    assert.match(await page.locator("#r-title").textContent(), /メロス/);
  });

  await check("settings shows voices", async () => {
    await page.goto(base + "/#/settings");
    await page.locator("#voice-list li").first().waitFor();
    await page.screenshot({ path: join(shots, "07-settings.png"), fullPage: true });
  });
} catch (e) {
  results.push(`FAIL (outside steps): ${e.message}`);
} finally {
  await browser.close();
}
console.log(results.join("\n"));
if (errors.length) console.log("page errors:\n" + errors.join("\n"));
process.exit(results.some((r) => r.startsWith("FAIL")) || errors.length ? 1 : 0);
