import { gunzipSync, gzipSync } from "node:zlib";
import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

// The Graph (/atlas/graph/): one swarm of every ticket, the layout worked out at build time and shipped compactly,
// one Filters drawer whose choices take any number at once, and a card with the merged review counts.
// Runs against the fixture build (scripts/e2e-build.sh). Counts are read from the page or the data, never pinned.

const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

/** Serve every HTML page with the production CSP, and collect console errors (a CSP refusal is one). */
async function withCsp(page: Page): Promise<string[]> {
  const errors: string[] = [];
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route("**/*", async (route) => {
    const res = await route.fetch();
    const headers = { ...res.headers() };
    if ((headers["content-type"] ?? "").includes("text/html")) headers["content-security-policy"] = CSP;
    await route.fulfill({ response: res, headers });
  });
  return errors;
}

async function ready(page: Page, url = "/atlas/graph/"): Promise<void> {
  await page.goto(url);
  await expect(page.locator("[data-graph]")).toHaveAttribute("data-ready", "true");
}

/** Where a record's dot is on the page now (from the hook graph.js leaves for checks). */
async function dotNow(page: Page, id: string): Promise<{ x: number; y: number }> {
  const pos = await page.evaluate((rid) => {
    const g = (window as unknown as { __graph: { find(id: string): number; screenOf(n: number): { x: number; y: number } } }).__graph;
    const n = g.find(rid);
    return n < 0 ? null : g.screenOf(n);
  }, id);
  expect(pos, `dot for ${id}`).not.toBeNull();
  const box = (await page.locator("[data-canvas]").boundingBox())!;
  return { x: box.x + pos!.x, y: box.y + pos!.y };
}

/** Where a record's dot is once the picture has stopped moving: the camera flies (420 ms) after the drawer opens or
 *  closes, and the first view is fitted again once the fonts load, so a dot read too early is not where a tap lands. */
async function dotAt(page: Page, id: string): Promise<{ x: number; y: number }> {
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await expect
    .poll(async () => {
      const a = await dotNow(page, id);
      await page.waitForTimeout(150);
      const b = await dotNow(page, id);
      return Math.hypot(a.x - b.x, a.y - b.y);
    })
    .toBeLessThan(0.5);
  return dotNow(page, id);
}

/** axe (WCAG 2.2 AA) on the page as it is now: no serious or critical violation. */
async function axeClean(page: Page, what: string): Promise<void> {
  const res = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
  const bad = res.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(bad.map((v) => `[${what}] ${v.id}: ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

/** The example on the page: "<ID>, for example, reads “Accepted at <sev>. <s> of <m> reviews agree.”" */
async function example(page: Page): Promise<{ id: string; state: string; agree: string }> {
  const p = page.locator(".gr-read p").filter({ hasText: "for example, reads" });
  const id = (await p.locator("a").first().textContent())!.trim();
  const quote = /“(Accepted at [a-z]+\.) (\d+ of \d+ reviews agree\.)”/.exec((await p.textContent())!.replace(/\s+/g, " "));
  expect(quote, "example sentence").not.toBeNull();
  return { id, state: quote![1]!, agree: quote![2]! };
}

test("graph: one picture under the header, one Filters button, a plain key, no style attributes, no CSP errors", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "the drawn picture needs scripts; the still picture is checked below");
  const errors = await withCsp(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await ready(page);

  await expect(page.locator("h1")).toHaveText(/Every ticket is a dot\.\s*The specification is at the centre\./);
  // The picture fills the window under the header, edge to edge.
  const header = (await page.locator("header.site-header").boundingBox())!;
  const stage = (await page.locator("[data-graph]").boundingBox())!;
  expect(Math.abs(stage.y - (header.y + header.height))).toBeLessThanOrEqual(1);
  expect(Math.abs(stage.y + stage.height - 900)).toBeLessThanOrEqual(1);
  expect(stage.x).toBe(0);
  expect(stage.width).toBe(1440);
  await expect(page.locator("[data-canvas]")).toBeVisible();
  await expect(page.locator("img.gr-still")).toHaveCount(0);

  // One control on the picture: Filters. Every other control is in the closed drawer.
  await expect(page.locator("[data-filters-btn]")).toBeVisible();
  await expect(page.locator("[data-filters-btn]")).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("[data-drawer]")).toBeHidden();
  const stageControls = page.locator("[data-graph] :is(button, input, select)").filter({ visible: true });
  await expect(stageControls).toHaveCount(1);
  // The key is plain words and swatches, not a control.
  const key = page.locator("[data-key]");
  await expect(key).toBeVisible();
  await expect(key.locator("button, input, select, a")).toHaveCount(0);
  await expect(key).toContainText("Held: an agent checked and reported no defect.");
  await expect(key).toContainText("Accepted: the automatic review judged it valid.");

  expect(await page.content()).not.toMatch(/\sstyle="/);
  await expect(page.locator("style")).toHaveCount(0);
  await expect(page.locator("script:not([src])")).toHaveCount(0);
  expect(errors).toEqual([]);
});

test("graph: the data files are compact, gzip, and agree with each other and with the page", async ({ page, request }) => {
  await page.goto("/atlas/graph/");
  const stage = page.locator("[data-graph]");
  const binUrl = (await stage.getAttribute("data-bin"))!;
  const textUrl = (await stage.getAttribute("data-text"))!;
  expect(binUrl).toMatch(/^\/atlas\/graph\/graph\.bin\.gz\?v=\w+$/);
  const bin = gunzipSync(await (await request.get(binUrl)).body());
  const text = JSON.parse(gunzipSync(await (await request.get(textUrl)).body()).toString("utf8")) as { n: number; v: number; ids: (string | null)[]; titles: string[] };
  const head = new Uint32Array(bin.buffer, bin.byteOffset, 8);
  expect(head[0]).toBe(0x4d525753);
  expect(head[1]).toBe(4);
  const n = head[2]!, links = head[3]!;
  expect(text.n).toBe(n);
  expect(text.titles).toHaveLength(n);
  // Both files and the page carry the same data version, and the addresses are tagged with it.
  const version = Number(await stage.getAttribute("data-version"));
  expect(version).toBeGreaterThan(0);
  expect(head[6]).toBe(version);
  expect(text.v).toBe(version);
  expect(binUrl.endsWith(`?v=${version.toString(36)}`)).toBe(true);
  // The page counts the same dots and links.
  const read = (await page.locator(".gr-read").textContent())!.replace(/\s+/g, " ");
  expect(read).toContain(`Every ticket is a dot: ${n.toLocaleString("en-US")} dots and ${links.toLocaleString("en-US")} links`);
  // The old 16 MB constellation and its per-area shards are gone.
  expect((await request.get("/atlas/graph/constellation.json")).status()).toBe(404);
  expect((await request.get("/atlas/graph/core-protocol.json")).status()).toBe(404);
  const png = await request.get("/atlas/graph/swarm.png");
  expect(png.status()).toBe(200);
  expect((await png.body()).subarray(1, 4).toString("latin1")).toBe("PNG");
});

test("graph with scripts off: the still picture, one line that says so, and the text under it", async ({ page, javaScriptEnabled }) => {
  test.skip(javaScriptEnabled, "the still picture is what the page shows with scripts off");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/atlas/graph/");
  const still = page.locator("img.gr-still");
  await expect(still).toBeVisible();
  await expect(still).toHaveAttribute("src", "/atlas/graph/swarm.png");
  expect((await still.getAttribute("alt"))!.length).toBeGreaterThan(40);
  expect(await still.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  // (Playwright's text and role queries skip <noscript>, so these go by class.)
  const line = page.locator(".gr-noscript");
  await expect(line).toBeVisible();
  await expect(line).toContainText("Scripts are off, so this is a still picture.");
  await expect(line.locator("a[href='/atlas/']")).toBeVisible();
  await expect(page.locator("h1")).toBeVisible();
  // No control that cannot work: no Filters button, no drawn picture, no drawer.
  await expect(page.locator("[data-filters-btn]")).toBeHidden();
  await expect(page.locator("[data-canvas]")).toBeHidden();
  await expect(page.locator("[data-drawer]")).toBeHidden();
  await expect(page.getByRole("heading", { name: "How to read the picture" })).toBeVisible();
  expect(await page.content()).not.toMatch(/\sstyle="/);
});

for (const [width, height] of [[320, 640], [360, 640]] as const) {
  test(`graph on a small phone (${width}x${height}): at least 150px of picture between the top lines and the key, nothing overlapping`, async ({ page, javaScriptEnabled }) => {
    await page.setViewportSize({ width, height });
    if (javaScriptEnabled) await ready(page);
    else await page.goto("/atlas/graph/");
    const top = (await page.locator(".gr-top").boundingBox())!;
    const key = (await page.locator("[data-key]").boundingBox())!;
    const stage = (await page.locator("[data-graph]").boundingBox())!;
    let above = top.y + top.height;
    if (!javaScriptEnabled) {
      // With scripts off the "Scripts are off" note sits under the title.
      const note = (await page.locator(".gr-noscript").boundingBox())!;
      expect(note.y, "the note starts below the title").toBeGreaterThanOrEqual(top.y + top.height);
      above = note.y + note.height;
    }
    expect(key.y - above, "picture visible between the top lines and the key").toBeGreaterThanOrEqual(150);
    expect(key.y + key.height, "the key ends inside the picture").toBeLessThanOrEqual(stage.y + stage.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
  });
}

test("graph drawer: kinds, links and areas each take any number of choices at once; colour by is one or the other", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "the drawer needs scripts");
  const errors = await withCsp(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await ready(page);
  const btn = page.locator("[data-filters-btn]");
  await btn.click();
  const drawer = page.locator("[data-drawer]");
  await expect(drawer).toBeVisible();
  await expect(btn).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#gr-q")).toBeFocused();
  // Drawer: a panel on the right of the picture.
  const d = (await drawer.boundingBox())!;
  expect(Math.round(d.x + d.width)).toBe(1440);
  expect(d.width).toBeLessThanOrEqual(520);
  await expect(page.locator("[data-key]")).toBeHidden();
  // Every control is in sight at 1440x900 without scrolling the drawer; zoom and reset sit in its head.
  expect(await drawer.locator(".gr-drawer-body").evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0);
  for (const z of ["in", "out", "reset"]) {
    const b = (await drawer.locator(`.gr-drawer-head [data-zoom='${z}']`).boundingBox())!;
    expect(b.y + b.height).toBeLessThanOrEqual(120);
    expect(b.height).toBeGreaterThanOrEqual(44);
  }
  const lastChip = (await drawer.locator("[data-area]").last().boundingBox())!;
  expect(lastChip.y + lastChip.height).toBeLessThanOrEqual(900);

  // Show: every kind on to start; turn two off, then one back on.
  const kinds = drawer.locator("[data-kinds]");
  const nKinds = await kinds.count();
  expect(nKinds).toBeGreaterThan(5);
  for (let i = 0; i < nKinds; i++) await expect(kinds.nth(i)).toHaveAttribute("aria-pressed", "true");
  await kinds.nth(1).click();
  await kinds.nth(3).click();
  await expect(kinds.nth(1)).toHaveAttribute("aria-pressed", "false");
  await expect(kinds.nth(3)).toHaveAttribute("aria-pressed", "false");
  await expect(drawer.locator("[data-kinds][aria-pressed='true']")).toHaveCount(nKinds - 2);
  await kinds.nth(1).click();
  await expect(drawer.locator("[data-kinds][aria-pressed='true']")).toHaveCount(nKinds - 1);

  // Links: any number of the four types.
  const links = drawer.locator("[data-link]");
  await expect(links).toHaveCount(4);
  await links.nth(0).click();
  await links.nth(2).click();
  await expect(drawer.locator("[data-link][aria-pressed='false']")).toHaveCount(2);
  await expect(drawer.locator("[data-link][aria-pressed='true']")).toHaveCount(2);

  // Areas: none picked means all four alike; pick two, then three.
  const areas = drawer.locator("[data-area]");
  await expect(areas).toHaveCount(4);
  await expect(areas.nth(0)).toHaveText("Specification and proofs");
  await expect(areas.nth(1)).toHaveText("Consensus code");
  await expect(areas.nth(2)).toHaveText("Node (non-consensus)");
  await expect(areas.nth(3)).toHaveText("Other software");
  await expect(drawer.locator("[data-area][aria-pressed='true']")).toHaveCount(0);
  await expect(drawer.locator("[data-area-hint]")).toHaveText("None picked: all four areas alike.");
  await areas.nth(0).click();
  await areas.nth(2).click();
  await expect(drawer.locator("[data-area][aria-pressed='true']")).toHaveCount(2);
  await expect(drawer.locator("[data-area-hint]")).toHaveText("Picked: 2 of 4. The rest are dimmed.");
  await areas.nth(3).click();
  await expect(drawer.locator("[data-area][aria-pressed='true']")).toHaveCount(3);
  await areas.nth(0).click();
  await expect(drawer.locator("[data-area][aria-pressed='true']")).toHaveCount(2);
  await expect(areas.nth(2)).toHaveAttribute("aria-pressed", "true");

  // Colour by: one or the other; the key follows.
  await drawer.locator("[data-colour='area']").click();
  await expect(drawer.locator("[data-colour='area']")).toHaveAttribute("aria-pressed", "true");
  await expect(drawer.locator("[data-colour='kind']")).toHaveAttribute("aria-pressed", "false");

  // Every choice above is still the same after the drawer is closed and opened again.
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(btn).toBeFocused();
  await expect(page.locator("[data-key-areas]")).toBeVisible();
  await expect(page.locator("[data-key-kinds]")).toBeHidden();
  await btn.click();
  await expect(drawer.locator("[data-kinds][aria-pressed='false']")).toHaveCount(1);
  await expect(drawer.locator("[data-link][aria-pressed='false']")).toHaveCount(2);
  await expect(drawer.locator("[data-area][aria-pressed='true']")).toHaveCount(2);
  await drawer.locator("[data-drawer-close]").click();
  await expect(drawer).toBeHidden();
  expect(await page.content()).not.toMatch(/\sstyle="/);
  expect(errors).toEqual([]);
});

test("graph card: search finds a record; its card shows ID, kind, title, state and the merged review count, and one link", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "the card needs scripts");
  const errors = await withCsp(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await ready(page);
  const ex = await example(page);

  // Hover: the card follows the pointer and lets it through (no link to reach).
  const at = await dotAt(page, ex.id);
  await page.mouse.move(at.x, at.y);
  const card = page.locator("[data-card]");
  await expect(card).toBeVisible();
  await expect(card.locator("[data-card-id]")).toHaveText(ex.id);
  await expect(card).not.toHaveClass(/is-pinned/);
  const hovered = (await card.boundingBox())!;
  expect(hovered.x).toBeGreaterThan(at.x - 400);
  expect(hovered.x).toBeLessThan(at.x + 40);

  // Search, then pick: the card stays, with its words and one link.
  await page.mouse.move(5, 300);
  await page.locator("[data-filters-btn]").click();
  await page.locator("#gr-q").fill(ex.id);
  const hit = page.locator("[data-results] button").first();
  await expect(hit).toContainText(ex.id);
  await hit.click();
  await expect(card).toBeVisible();
  await expect(card).toHaveClass(/is-pinned/);
  await expect(page.locator("[data-graph]")).toHaveAttribute("data-pinned", ex.id);
  await expect(card.locator("[data-card-id]")).toHaveText(ex.id);
  await expect(card.locator("[data-card-kind]")).toHaveText("Finding");
  await expect(card.locator("[data-card-title]")).not.toHaveText("");
  await expect(card.locator("[data-card-state]")).toHaveText(ex.state);
  await expect(card.locator("[data-card-agree]")).toHaveText(ex.agree);
  // No percentages: the card counts reviews.
  expect(await card.textContent()).not.toMatch(/%/);
  const links = card.locator("a");
  await expect(links).toHaveCount(1);
  await expect(links).toHaveText("Open record →");
  const href = (await links.getAttribute("href"))!;
  expect(href).toBe(`/findings/${ex.id}/`);
  expect(await page.content()).not.toMatch(/\sstyle="/);
  expect(errors).toEqual([]);
  const res = await page.goto(href);
  expect(res?.status()).toBe(200);
});

test("graph deep links: ?zone= and ?area= pick out areas (several at once), ?node= opens a record's card", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "deep links are read by the script");
  await page.setViewportSize({ width: 1440, height: 900 });
  // The older ?zone= address (links from before the Graph changed) still picks out an area, and is left as it is.
  await ready(page, "/atlas/graph/?zone=core-consensus");
  await expect(page).toHaveURL(/\/atlas\/graph\/\?zone=core-consensus$/);
  await expect(page.locator("[data-area-id='core-consensus']")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-area][aria-pressed='true']")).toHaveCount(1);
  await expect(page.locator("[data-filters-btn]")).toHaveText("Filters (1)");

  await ready(page, "/atlas/graph/?area=core-protocol,auxiliary-apps");
  await expect(page.locator("[data-area][aria-pressed='true']")).toHaveCount(2);
  await expect(page.locator("[data-area-id='core-protocol']")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-area-id='auxiliary-apps']")).toHaveAttribute("aria-pressed", "true");

  await page.goto("/atlas/graph/");
  const ex = await example(page);
  await ready(page, `/atlas/graph/?node=${ex.id}`);
  await expect(page.locator("[data-card]")).toBeVisible();
  await expect(page.locator("[data-card-id]")).toHaveText(ex.id);
  await expect(page.locator("[data-card-agree]")).toHaveText(ex.agree);
});

test("graph on a phone: the picture fills the screen under the header, Filters is a bottom sheet, a tapped dot's card docks at the bottom", async ({ browser, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "the sheet and the card need scripts");
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = await withCsp(page);
  await ready(page);
  const header = (await page.locator("header.site-header").boundingBox())!;
  const stage = (await page.locator("[data-graph]").boundingBox())!;
  expect(Math.abs(stage.y - (header.y + header.height))).toBeLessThanOrEqual(1);
  expect(Math.abs(stage.y + stage.height - 844)).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  // The key sits at the bottom of the picture, across its width.
  const key = (await page.locator("[data-key]").boundingBox())!;
  expect(Math.abs(key.y + key.height - (stage.y + stage.height - 12))).toBeLessThanOrEqual(1);
  expect(key.width).toBeGreaterThan(350);

  // Filters: a sheet from the bottom, the full width.
  await page.locator("[data-filters-btn]").tap();
  const sheet = page.locator("[data-drawer]");
  await expect(sheet).toBeVisible();
  const s = (await sheet.boundingBox())!;
  expect(s.x).toBe(0);
  expect(s.width).toBe(390);
  expect(Math.abs(s.y + s.height - (stage.y + stage.height))).toBeLessThanOrEqual(1);
  expect(s.y).toBeGreaterThan(stage.y);
  // Choices are 44px tall targets.
  const chip = (await sheet.locator("[data-kinds]").first().boundingBox())!;
  expect(chip.height).toBeGreaterThanOrEqual(44);
  // Zoom and reset are in the sheet's head, in sight without scrolling.
  for (const z of ["in", "out", "reset"]) {
    const b = (await sheet.locator(`.gr-drawer-head [data-zoom='${z}']`).boundingBox())!;
    expect(b.y).toBeGreaterThanOrEqual(s.y);
    expect(b.y + b.height).toBeLessThanOrEqual(s.y + 130);
    expect(b.x + b.width).toBeLessThanOrEqual(390);
  }
  await sheet.locator("[data-drawer-close]").tap();
  await expect(sheet).toBeHidden();

  // Tap a dot: its card docks at the bottom, in place of the key.
  const ex = await example(page);
  const at = await dotAt(page, ex.id);
  await page.touchscreen.tap(at.x, at.y);
  const card = page.locator("[data-card]");
  await expect(card).toBeVisible();
  await expect(card.locator("[data-card-id]")).toHaveText(ex.id);
  const c = (await card.boundingBox())!;
  expect(Math.abs(c.y + c.height - (stage.y + stage.height - 12))).toBeLessThanOrEqual(1);
  expect(Math.round(c.x)).toBe(12);
  expect(Math.round(c.width)).toBe(366);
  await expect(page.locator("[data-key]")).toBeHidden();
  await card.locator("[data-card-close]").tap();
  await expect(card).toBeHidden();
  await expect(page.locator("[data-key]")).toBeVisible();
  expect(errors).toEqual([]);
  await ctx.close();
});

test("graph address: choices under Filters are kept in the address, a reload shows them again, Show all clears them", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "the address is written by the script");
  const errors = await withCsp(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await ready(page);
  const btn = page.locator("[data-filters-btn]");
  const drawer = page.locator("[data-drawer]");
  const clear = drawer.locator("[data-clear]");
  await expect(btn).toHaveText("Filters");
  await btn.click();
  await expect(clear).toBeHidden();

  // By keyboard: two areas, one kind off; then one link type off and colour by area.
  await drawer.locator("[data-area-id='core-consensus']").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(drawer.locator("[data-area-id='core-node']")).toBeFocused();
  await page.keyboard.press("Space");
  await drawer.locator("[data-kinds][data-slug='open']").focus();
  await page.keyboard.press("Enter");
  await drawer.locator("[data-link][data-slug='supports']").click();
  await drawer.locator("[data-colour='area']").click();
  await expect(page).toHaveURL(/\/atlas\/graph\/\?area=core-consensus,core-node&hide=open&hide-links=supports&colour=area$/);
  // With the drawer closed, the button counts what is filtered, and the key says what is off or dimmed.
  await expect(btn).toHaveText("Filters (4)");
  await expect(clear).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(page.locator("[data-key-areas] li.is-off")).toHaveCount(2);
  await expect(page.locator("[data-key-area='1']")).not.toHaveClass(/is-off/);
  await expect(page.locator("[data-key-row='open']")).toHaveClass(/is-off/);
  await expect(page.locator("[data-key-row='held']")).not.toHaveClass(/is-off/);

  // A reload (or the link, shared) shows the same view.
  await page.reload();
  await expect(page.locator("[data-graph]")).toHaveAttribute("data-ready", "true");
  await expect(btn).toHaveText("Filters (4)");
  await btn.click();
  await expect(drawer.locator("[data-area][aria-pressed='true']")).toHaveCount(2);
  await expect(drawer.locator("[data-area-id='core-node']")).toHaveAttribute("aria-pressed", "true");
  await expect(drawer.locator("[data-kinds][aria-pressed='false']")).toHaveCount(1);
  await expect(drawer.locator("[data-kinds][data-slug='open']")).toHaveAttribute("aria-pressed", "false");
  await expect(drawer.locator("[data-link][aria-pressed='false']")).toHaveCount(1);
  await expect(drawer.locator("[data-link][data-slug='supports']")).toHaveAttribute("aria-pressed", "false");
  await expect(drawer.locator("[data-colour='area']")).toHaveAttribute("aria-pressed", "true");
  await expect(drawer.locator("[data-area-hint]")).toHaveText("Picked: 2 of 4. The rest are dimmed.");

  // Show all: every kind and link type back on, no area picked out (the colour mode is not a filter and stays).
  await clear.click();
  await expect(clear).toBeHidden();
  await expect(drawer.locator("[data-drawer-close]")).toBeFocused();
  await expect(drawer.locator("[data-kinds][aria-pressed='false'], [data-link][aria-pressed='false']")).toHaveCount(0);
  await expect(drawer.locator("[data-area][aria-pressed='true']")).toHaveCount(0);
  await expect(btn).toHaveText("Filters");
  await expect(page).toHaveURL(/\/atlas\/graph\/\?colour=area$/);
  await drawer.locator("[data-colour='kind']").click();
  await expect(page).toHaveURL(/\/atlas\/graph\/$/);

  // An open card is in the address too, and leaves it when closed.
  const ex = await example(page);
  await page.locator("#gr-q").fill(ex.id);
  await page.locator("[data-results] button").first().click();
  await expect(page.locator("[data-card]")).toHaveClass(/is-pinned/);
  await expect(page).toHaveURL(new RegExp(`/atlas/graph/\\?node=${ex.id}$`));
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-card]")).toBeHidden();
  await expect(page).toHaveURL(/\/atlas\/graph\/$/);
  expect(errors).toEqual([]);
});

test("graph while its data loads: one line in the picture, and Filters in its place but not yet usable", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "only the script loads the data");
  await page.setViewportSize({ width: 1440, height: 900 });
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route("**/atlas/graph/graph.bin.gz*", async (route) => { await held; await route.continue(); });
  await page.goto("/atlas/graph/");
  const line = page.locator("[data-loading]");
  await expect(line).toBeVisible();
  await expect(line).toHaveText("Drawing every ticket…");
  const btn = page.locator("[data-filters-btn]");
  await expect(btn).toBeVisible();
  await expect(btn).toBeDisabled();
  await expect(page.locator("img.gr-still")).toHaveCount(0);
  const before = (await page.locator("#gr-title").boundingBox())!;
  release();
  await expect(page.locator("[data-graph]")).toHaveAttribute("data-ready", "true");
  await expect(line).toHaveCount(0);
  await expect(btn).toBeEnabled();
  // The title did not move when the picture arrived.
  expect((await page.locator("#gr-title").boundingBox())!.x).toBe(before.x);
});

test("graph data from another build: the still picture, never one build's dots with another's words", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "only the script loads the data");
  await page.setViewportSize({ width: 1440, height: 900 });
  // A cache still holding the words of an earlier build: same number of dots, another version.
  await page.route("**/atlas/graph/graph-text.json.gz*", async (route) => {
    const res = await route.fetch();
    const words = JSON.parse(gunzipSync(await res.body()).toString("utf8")) as { v: number };
    words.v = (words.v + 1) >>> 0;
    await route.fulfill({ response: res, body: gzipSync(Buffer.from(JSON.stringify(words), "utf8")) });
  });
  await page.goto("/atlas/graph/");
  await expect(page.locator("img.gr-still")).toBeVisible();
  await expect(page.locator(".gr-noscript")).toContainText("The picture’s data is being updated, so this is a still picture.");
  await expect(page.locator("[data-canvas]")).toBeHidden();
  await expect(page.locator("[data-filters-btn]")).toBeHidden();
  await expect(page.locator("[data-loading]")).toHaveCount(0);
  await expect(page.locator("[data-graph]")).not.toHaveAttribute("data-ready", "true");
});

test("graph accessibility: with the drawer open and with a card pinned, in both themes", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "axe, the drawer and the card need scripts");
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const theme of ["dark", "light"] as const) {
    await page.addInitScript((t) => window.localStorage.setItem("shrincs-theme", t), theme);
    await ready(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.locator("[data-filters-btn]").click();
    // Something filtered, so "Show all" and the quiet chip state are scanned too.
    await page.locator("[data-kinds][data-slug='open']").click();
    await page.locator("[data-area-id='core-protocol']").click();
    await expect(page.locator("[data-clear]")).toBeVisible();
    await axeClean(page, `drawer, ${theme}`);
    await page.locator("[data-clear]").click();
    const ex = await example(page);
    await page.locator("#gr-q").fill(ex.id);
    await page.locator("[data-results] button").first().click();
    await expect(page.locator("[data-card]")).toHaveClass(/is-pinned/);
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-drawer]")).toBeHidden();
    await expect(page.locator("[data-card]")).toBeVisible();
    await axeClean(page, `card, ${theme}`);
  }
});
