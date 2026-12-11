// Browser check of the main flows.
// usage: PLAYWRIGHT_DIR=<dir with node_modules/playwright> node tests/e2e.mjs <base URL> <screenshot dir>
// Expects the app and the TTS server running, and in the library 羅生門 (aozora-000128) with a
// finished modern-Japanese variant, and 吾輩は猫である (aozora-000789).
// E2E_AI=1 also tries the AI recommendations (calls OpenRouter, about $0.02).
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
    await page.waitForFunction(() => /メロス/.test(document.querySelector("#r-title").textContent));
    await page.locator("#r-text .s").first().waitFor();
  });

  await check("browse aozora by author", async () => {
    await page.goto(base + "/#/search");
    await page.click('#browse-tabs button[data-tab="persons"]');
    await page.click('#person-rows button[data-k="あ"]');
    await page.locator('#person-list a[data-person="芥川竜之介"]').click();
    await page.waitForFunction(() => /芥川竜之介 の作品/.test(document.querySelector("#results-title").textContent));
    assert.ok((await page.locator("#search-results tr").count()) >= 100);
    assert.ok(await page.locator("#search-more").isVisible());
    await page.click("#search-more");
    await page.waitForFunction(() => document.querySelectorAll("#search-results tr").length >= 200);
    await page.screenshot({ path: join(shots, "08-browse-author.png") });
  });

  await check("browse aozora by title initial and by NDC", async () => {
    await page.click('#browse-tabs button[data-tab="titles"]');
    await page.click('#title-rows button[data-k="や"]');
    await page.waitForFunction(() => /件中/.test(document.querySelector("#search-count").textContent));
    await page.click('#browse-tabs button[data-tab="ndc"]');
    await page.locator('#ndc-list a[data-ndc="K913"]').click();
    await page.waitForFunction(() => /児童書/.test(document.querySelector("#results-title").textContent));
    await page.screenshot({ path: join(shots, "09-browse-ndc.png") });
  });

  await check("browse gutenberg bookshelves", async () => {
    await page.check('input[name=source][value="gutenberg"]');
    await page.click('#browse-tabs button[data-tab="shelves"]');
    await page.fill("#shelf-filter", "Gothic");
    await page.locator('#shelf-list a[data-shelf="Gothic Fiction"]').click();
    await page.waitForFunction(() => /Frankenstein/.test(document.querySelector("#search-results").textContent));
    await page.check('input[name=source][value="aozora"]');
  });

  if (process.env.E2E_AI) {
    await check("AI recommendations (calls OpenRouter)", async () => {
      await page.click('#browse-tabs button[data-tab="ai"]');
      await page.fill("#ai-request", "猫が出てくる短い話。明るいものがいい。");
      await page.click("#ai-submit");
      await page.waitForFunction(() => /件見つかりました/.test(document.querySelector("#ai-info").textContent), null, { timeout: 120000 });
      assert.ok((await page.locator("#ai-results li button[data-id]").count()) >= 3);
      await page.screenshot({ path: join(shots, "10-ai.png"), fullPage: true });
    });
  }

  await check("table of contents jumps to a heading", async () => {
    await page.goto(base + "/#/reader/aozora-000789"); // 吾輩は猫である: 11 chapters
    await page.waitForFunction(() => /吾輩は猫である/.test(document.querySelector("#r-title").textContent));
    await page.locator("#r-text .s").first().waitFor();
    await page.click("#r-toc");
    assert.equal(await page.locator("#toc-list a").count(), 11);
    await page.screenshot({ path: join(shots, "11-toc.png") });
    await page.locator("#toc-list a").nth(5).click();
    const cur = Number(await page.locator("#r-text .s.cur").getAttribute("data-i"));
    assert.ok(cur > 1000, "current " + cur);
  });

  await check("reading correction from a selection", async () => {
    await page.goto(base + "/#/reader/aozora-000128");
    await page.waitForFunction(() => /羅生門/.test(document.querySelector("#r-title").textContent));
    await page.locator("#r-text .s").first().waitFor();
    const existing = await page.evaluate(() => R.pron.some((p) => p.surface === "蟋蟀"));
    const view = await page.locator("#r-view option").nth(1).getAttribute("value");
    if ((await page.inputValue("#r-view")) !== view) await page.selectOption("#r-view", view); // modern text: 蟋蟀 has no ruby
    await page.waitForFunction(() => document.querySelector("#r-text").textContent.includes("蟋蟀"));
    await page.evaluate(() => {
      const el = [...document.querySelectorAll("#r-text .s")].find((e) => e.textContent.includes("蟋蟀"));
      const node = [...el.childNodes].find((n) => n.nodeType === 3 && n.textContent.includes("蟋蟀"));
      const start = node.textContent.indexOf("蟋蟀");
      const r = document.createRange();
      r.setStart(node, start);
      r.setEnd(node, start + 2);
      getSelection().removeAllRanges();
      getSelection().addRange(r);
    });
    await page.locator("#sel-pron").click();
    assert.equal(await page.inputValue("#pr-surface"), "蟋蟀");
    await page.fill("#pr-reading", "こおろぎ");
    assert.match(await page.locator("#pr-sentence").textContent(), /こおろぎが一匹/);
    await page.screenshot({ path: join(shots, "12-pron.png") });
    await page.click("#pr-save");
    await page.waitForFunction(() => /蟋蟀 → こおろぎ/.test(document.querySelector("#pr-list").textContent));
    const sent = await page.evaluate(() => player.text(R.sents.findIndex((s) => s && s.plain.includes("蟋蟀"))));
    assert.match(sent, /こおろぎ/);
    if (!existing) { // leave corrections the user made alone
      await page.locator("#pr-list li", { hasText: "蟋蟀" }).locator("button").click();
      await page.waitForFunction(() => !/蟋蟀 → こおろぎ/.test(document.querySelector("#pr-list").textContent));
    }
    await page.getByRole("button", { name: "閉じる" }).last().click();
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
