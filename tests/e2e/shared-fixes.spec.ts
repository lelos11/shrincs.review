// Fixes that live in shared files (styles/global.css, one shared component) and so belong to no single page family:
// phone tap targets for links in row-header cells and in definition rows, one header offset for anchored records,
// one width for blocks narrower than the container, and a link text that says what it links to. The last block is
// the phone rule itself, checked on every route: a control that is not part of a sentence is a 44px target.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";

/** Heights of the visible links that match the selector. */
const heights = (sel: string) => (page: import("@playwright/test").Page) =>
  page.locator(sel).evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height).filter((h) => h > 0));

test.describe("phones: a link that stands alone in a cell or a definition row is a 44px target", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  // Row-header cells: maintainers and badge holders on About, pin ids on the baseline page.
  for (const route of ["/about/", "/about/governance/", "/baseline/"]) {
    test(`${route}: links in row-header cells`, async ({ page }) => {
      await page.goto(route);
      const hs = await heights(".table-scroll th a")(page);
      expect(hs.length).toBeGreaterThan(0);
      for (const h of hs) expect(h).toBeGreaterThanOrEqual(44);
    });
  }

  // Definition rows: "All pinned versions" on Status, the copies of the protocol on Join.
  for (const route of ["/status/", "/join/"]) {
    test(`${route}: links in definition rows, and the rows keep their height`, async ({ page }) => {
      await page.goto(route);
      const hs = await heights(".kv dd a")(page);
      expect(hs.length).toBeGreaterThan(0);
      for (const h of hs) expect(h).toBeGreaterThanOrEqual(44);
      // The padding is on an inline box: it enlarges the target and does not push the lines of the row apart.
      const row = page.locator(".kv dd:has(a)").first();
      const [withPad, lineHeight, lines] = await row.evaluate((dd) => {
        const cs = getComputedStyle(dd);
        const inner = dd.getBoundingClientRect().height - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
        const lh = parseFloat(cs.lineHeight);
        return [inner, lh, Math.round(inner / lh)];
      });
      expect(Math.abs(withPad - lineHeight * lines)).toBeLessThan(3);
    });
  }
});

test("an anchored record lands once under the header, not twice", async ({ page }) => {
  // A short window, so the page can scroll far enough for the record to reach the top.
  await page.setViewportSize({ width: 1440, height: 360 });
  await page.goto("/orchestrator/");
  const id = await page.locator(".pi-records > li[id]").first().getAttribute("id");
  expect(id).toBeTruthy();
  await page.goto(`/orchestrator/#${id}`);
  const header = (await page.locator("header.site-header").boundingBox())!;
  await expect.poll(async () => Math.round((await page.locator(`[id="${id}"]`).boundingBox())!.y - (header.y + header.height))).toBe(20);
});

test("blocks narrower than the container share one width on the record and graveyard pages; the scoring table stays inside it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const BLOCKS: [route: string, selector: string][] = [
    ["/graveyard/", ".table-scroll.table-narrow"],
    // The first .kv is in the folded glossary and can have zero width. Measure the visible record sections.
    ["/findings/FND-000001/", '.record [aria-labelledby="credit-h"] > .kv'],
    ["/findings/FND-000001/", ".record [data-review-evidence] > .kv"],
    ["/findings/FND-000001/", ".record .review-list"],
    ["/node/TASK-000001/", ".record .kv"],
  ];
  for (const [route, sel] of BLOCKS) {
    await page.goto(route);
    const box = (await page.locator(sel).first().boundingBox())!;
    expect(Math.round(box.width), `${route} ${sel}`).toBe(920);
    expect(Math.round(box.x), `${route} ${sel}`).toBe(40);
  }
  // The scoring table has no cap of its own: half of the two-column block on a wide screen, and never wider than
  // the shared width once the note drops under it.
  await page.goto("/leaderboards/");
  expect(Math.round((await page.locator(".lb-scores").boundingBox())!.width)).toBe(660);
  await page.setViewportSize({ width: 959, height: 900 });
  const narrow = (await page.locator(".lb-scores").boundingBox())!;
  expect(Math.round(narrow.width)).toBeLessThanOrEqual(920);
  expect((await page.locator(".lb-scoring > p.note").boundingBox())!.y).toBeGreaterThan(narrow.y + narrow.height - 1);
});

test("an implementer entry's link says what it is", async ({ page }) => {
  await page.goto("/findings/FND-000001/");
  const link = page.locator("#IMN-000002 [data-entry-link]");
  await expect(link).toHaveText("source link");
  await expect(link).toHaveAttribute("href", /^https:\/\//);
});

// The rule for phones, on every route: a link, button, fold or select that is not part of a sentence is at least
// 44px tall. "Part of a sentence" means its block (paragraph, list item, cell, caption) holds other words beside
// it; a row that lays its parts out side by side (flex or grid) is not a sentence. Links inside sentences keep the
// line and are checked by the page families' own tests. Two things the rule must not miss: a source line that
// stands on a line of its own under a sentence (SOURCE_LINES) is not part of that sentence, and what a fold holds
// is measured too, so every fold is opened first.
const SOURCE_LINES = ".ftr-src, .fev-ref, .ff-src, .chp-src, .fst-src";
const ROUTES = [...(readFileSync(resolve(process.cwd(), "tests/e2e/site.spec.ts"), "utf8").match(/const ROUTES = \[([\s\S]*?)\];/)?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]!);

test("the route list of site.spec.ts is found", () => {
  expect(ROUTES.length).toBeGreaterThan(35);
});

test.describe("phones: every control outside a sentence is a 44px target", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  for (const route of ROUTES) {
    test(route, async ({ page }) => {
      await page.goto(route);
      const found = await page.evaluate((sourceLines) => {
        for (const fold of document.querySelectorAll("details")) fold.open = true;
        const shown = (el: Element) => {
          const s = getComputedStyle(el), r = el.getBoundingClientRect();
          return s.visibility !== "hidden" && s.display !== "none" && r.width > 0 && r.height > 0 && r.right > 0;
        };
        const inSentence = (el: Element) => {
          if (el.closest(sourceLines)) return false;
          const block = el.closest("p, li, dd, dt, td, th, figcaption, summary, div");
          if (!block || /flex|grid/.test(getComputedStyle(block).display)) return false;
          let beside = "";
          const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
          for (let n = walker.nextNode(); n; n = walker.nextNode()) if (!el.contains(n) && !n.parentElement?.closest("a, button")) beside += n.textContent ?? "";
          return beside.replace(/[\s.,;:()·→]+/g, "").length > 8;
        };
        const controls = [...document.querySelectorAll("a[href], button, summary, select, input")].filter(shown);
        const alone = controls.filter((el) => !inSentence(el));
        return {
          controls: controls.length,
          alone: alone.length,
          small: alone.filter((el) => Math.round(el.getBoundingClientRect().height) < 44)
            .map((el) => `${Math.round(el.getBoundingClientRect().height)}px "${(el.textContent ?? "").trim().slice(0, 40)}" in ${el.parentElement?.tagName.toLowerCase()}.${el.parentElement?.className}`),
          sources: controls.filter((el) => el.closest(sourceLines)).length,
          folds: document.querySelectorAll("details[open]").length,
        };
      }, SOURCE_LINES);
      // The header and the footer alone hold more than a dozen such controls on every page.
      expect(found.alone).toBeGreaterThan(12);
      // The primer is where the source lines and most of the folds are: the rule has really looked at them.
      if (route === "/shrincs/") {
        expect(found.sources).toBeGreaterThan(60);
        expect(found.folds).toBeGreaterThan(10);
      }
      expect(found.small, route).toEqual([]);
    });
  }
});
