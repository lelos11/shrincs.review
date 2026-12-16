import { expect, test, type Locator, type Page } from "@playwright/test";

// The step kit (site/src/components/shrincs/Stepper.astro, site/src/styles/steps.css, site/public/js/shrincs-steps.js)
// as it runs on the primer: where a figure rests, playback at each step's own reading time, the controls, the
// keyboard, the pinned step strip, reduced motion, and the site's content security policy. Checked on the Merkle
// figure (six steps, fits a 1440x900 window), with the chain figure as the one that must not move and the transaction
// figure as the one whose drawing is taller than the window; the rule for which figures play by themselves, and what
// a step brings into view, are checked on all ten. That every stepped figure of the page steps with its buttons,
// and what the page shows without JavaScript, is in shrincs.spec.ts.
const ROUTE = "/shrincs/";
const FIRST = "#fig-merkle-steps";
const OTHER = "#fig-chain-steps";
const TALL = "#fig-sign-tx-steps";
const COUNT = 6;
const STEPPED = 10;
// The policy the site is served with: infra/modules/web-host/main.tf, `site_csp`.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
const TITLES = ["Recompute the leaf", "Read the sibling hashes", "Hash with sibling 1", "Hash with sibling 2", "Hash with sibling 3", "Compare with the public key"];

/** Serve HTML with production's CSP and collect console and page errors. */
async function withCsp(page: Page) {
  const problems: string[] = [];
  page.on("console", (m) => { if (m.type() === "error") problems.push(m.text()); });
  page.on("pageerror", (e) => problems.push(String(e)));
  await page.route("**/*", async (route) => {
    const res = await route.fetch();
    const headers = { ...res.headers() };
    if ((headers["content-type"] ?? "").includes("text/html")) headers["content-security-policy"] = CSP;
    await route.fulfill({ response: res, headers });
  });
  return problems;
}
/** How long each step of a figure is shown during playback, in milliseconds, step 1 first. */
const paceOf = (fig: Locator) => fig.locator("[data-steps-text]").evaluateAll((els) => els.map((el) => Number(el.getAttribute("data-steps-ms"))));
const sum = (ns: number[]) => ns.reduce((a, b) => a + b, 0);
// The script's margins (shrincs-steps.js): the room a stage must leave in the window, and the least space it keeps
// between the parts it scrolls into view and the edges they are measured against.
const SLACK = 16, TIGHT = 2;
/** Where the parts that light up at a step are, taken together, with the bottom of the strip and of the window. */
const litAt = (fig: Locator, step: number) => fig.evaluate((el, k) => {
  const parse = (window as unknown as { ShrincsSteps: { parse: (s: string | null) => number[][] } }).ShrincsSteps.parse;
  const boxes = [...el.querySelectorAll<HTMLElement>("[data-on]")].filter((p) => parse(p.getAttribute("data-on")).some((r) => r[0] === k)).map((p) => p.getBoundingClientRect())
    .filter((b) => b.width > 0 || b.height > 0);
  return { n: boxes.length, top: Math.min(...boxes.map((b) => b.top)), bottom: Math.max(...boxes.map((b) => b.bottom)), lid: el.querySelector(".fig-readout")!.getBoundingClientRect().bottom, vh: window.innerHeight };
}, step);
type Lit = Awaited<ReturnType<typeof litAt>>;
/** Not only the first of them: where they fit under the strip together, all of them are on screen; where they do
    not, the topmost starts right under the strip and the reader scrolls on from there. "" when that holds. */
const litOutOfView = (at: Lit): string => {
  if (at.n === 0) return "nothing lights up";
  if (at.bottom - at.top <= at.vh - at.lid - 2 * TIGHT) return at.top >= at.lid - 0.5 && at.bottom <= at.vh + 0.5 ? "" : `parts that fit are cut: ${at.top} to ${at.bottom}, room ${at.lid} to ${at.vh}`;
  return at.top >= at.lid - 0.5 && at.top <= at.lid + TIGHT + 1 ? "" : `parts taller than the room start at ${at.top}, strip ends at ${at.lid}`;
};
/** The stage of a figure (the drawing from its top down to the lowest part that changes) and the room the window
    leaves for it under the pinned header and the step strip. Measured here, not read from the script. */
const stageOf = (fig: Locator) => fig.evaluate((el) => {
  const body = el.querySelector(".fig-body")!.getBoundingClientRect();
  const lows = [...el.querySelectorAll("[data-on]")].map((p) => p.getBoundingClientRect()).filter((r) => r.width > 0 || r.height > 0).map((r) => r.bottom);
  const header = document.querySelector(".site-header")!;
  const pinned = getComputedStyle(header).position === "sticky" ? header.getBoundingClientRect().height : 0;
  const lid = pinned + el.querySelector(".fig-readout")!.getBoundingClientRect().height;
  return { stage: Math.max(...lows) - body.top, lid, room: window.innerHeight - lid, height: el.getBoundingClientRect().height, window: window.innerHeight - pinned };
});
/** What the browser does when the tab goes to the background or comes back. */
const setHidden = (page: Page, hidden: boolean) => page.evaluate((h) => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (h ? "hidden" : "visible") });
  document.dispatchEvent(new Event("visibilitychange"));
}, hidden);

test("First step, Next, Back, Last step and the arrow keys move the step, the counter, the text and the parts; another figure does not move", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  const problems = await withCsp(page);
  await page.emulateMedia({ reducedMotion: "reduce" }); // no playback: the controls alone move the step
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(ROUTE);
  const fig = page.locator(FIRST), other = page.locator(OTHER);
  await fig.scrollIntoViewIfNeeded();
  const first = fig.locator("[data-steps-restart]"), prev = fig.locator("[data-steps-prev]"), next = fig.locator("[data-steps-next]"), last = fig.locator("[data-steps-last]");
  const counter = fig.locator("[data-steps-counter]"), live = fig.locator("[data-steps-live]");
  await expect(first).toHaveText(/^First/);
  await expect(last).toHaveText(/^Last/);
  await first.click();
  await expect(fig).toHaveAttribute("data-step", "1");
  await expect(counter).toHaveText(`1 / ${COUNT}`);
  await expect(prev).toHaveAttribute("aria-disabled", "true");
  await expect(first).toHaveAttribute("aria-disabled", "true");
  await expect(fig.locator(".steps-list > li.is-current .steps-title")).toHaveText(TITLES[0]!);
  // Before its step a part waits; nothing is on or past that belongs to a later step.
  expect(await fig.locator("[data-on].is-wait").count()).toBeGreaterThan(0);

  await next.click();
  await expect(fig).toHaveAttribute("data-step", "2");
  await expect(counter).toHaveText(`2 / ${COUNT}`);
  await expect(prev).not.toHaveAttribute("aria-disabled", "true");
  await expect(fig.locator(".steps-list > li.is-current .steps-title")).toHaveText(TITLES[1]!);
  await expect(live).toContainText(TITLES[1]!); // a manual step is announced
  // Every part has exactly one of the three state classes.
  const states = await fig.locator("[data-on]").evaluateAll((els) => els.map((el) => ["is-wait", "is-on", "is-past"].filter((c) => el.classList.contains(c)).length));
  expect(states.every((n) => n === 1)).toBe(true);
  // All step texts but the current one are hidden from assistive technology.
  expect(await fig.locator(".steps-list > li:not([aria-hidden='true'])").count()).toBe(1);

  // Arrow keys step while focus is inside the figure.
  await next.focus();
  await page.keyboard.press("ArrowRight");
  await expect(fig).toHaveAttribute("data-step", "3");
  await page.keyboard.press("ArrowLeft");
  await expect(fig).toHaveAttribute("data-step", "2");
  // One control jumps to the complete picture.
  await last.click();
  await expect(fig).toHaveAttribute("data-step", String(COUNT));
  await expect(next).toHaveAttribute("aria-disabled", "true");
  await expect(last).toHaveAttribute("aria-disabled", "true");
  await expect(fig.locator("[data-on].is-wait")).toHaveCount(0);
  await next.click({ force: true }); // nothing past the last step (the button reports itself as disabled)
  await expect(fig).toHaveAttribute("data-step", String(COUNT));
  await prev.click();
  await expect(fig).toHaveAttribute("data-step", String(COUNT - 1));
  // The other figure stayed where it rests under reduced motion: on its last step.
  await expect(other).toHaveAttribute("data-step", await other.getAttribute("data-steps-count") ?? "");
  expect(problems).toEqual([]);
});

test("every step has its own reading time: longer sentences stay longer, between 5 and 12 seconds", async ({ page }) => {
  await page.goto(ROUTE);
  const figs = page.locator("figure[data-steps]");
  await expect(figs).toHaveCount(STEPPED);
  for (let i = 0; i < STEPPED; i++) {
    const fig = figs.nth(i);
    const id = await fig.getAttribute("id");
    const rows = await fig.locator("[data-steps-text]").evaluateAll((els) => els.map((el) => ({
      ms: Number(el.getAttribute("data-steps-ms")), words: (el.textContent ?? "").trim().split(/\s+/).length, sentence: (el.querySelector(".steps-text")?.textContent ?? "").trim().split(/\s+/).length })));
    expect(rows.length, id!).toBe(Number(await fig.getAttribute("data-steps-count")));
    for (const r of rows) {
      expect(r.ms, id!).toBeGreaterThanOrEqual(5000);
      expect(r.ms, id!).toBeLessThanOrEqual(12000);
      expect(r.sentence, `${id}: a step sentence is at most 24 words`).toBeLessThanOrEqual(24);
    }
    // Reading time never falls as the text grows.
    const byWords = [...rows].sort((a, b) => a.words - b.words);
    for (let k = 1; k < byWords.length; k++) expect(byWords[k]!.ms, id!).toBeGreaterThanOrEqual(byWords[k - 1]!.ms);
    // The old single pace is gone.
    await expect(fig).not.toHaveAttribute("data-steps-interval", /.*/);
  }
});

test("a figure that fits the window plays once when it is in full view, at each step's reading time, stops on the last step, and offers Pause and Replay", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  const problems = await withCsp(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install();
  await page.goto(ROUTE);
  const fig = page.locator(FIRST);
  const play = fig.locator("[data-steps-play]");
  const ms = await paceOf(fig);
  expect(ms).toHaveLength(COUNT);
  // Below the fold it waits at the first step.
  await expect(fig).toHaveAttribute("data-steps-ready", "");
  await expect(fig).toHaveAttribute("data-step", "1");
  await expect(fig).toHaveAttribute("data-playing", "false");
  // While it waits, Play is the one filled button of the strip and says how many steps there are.
  await expect(play).toHaveText(`Play the ${COUNT} steps`);
  await expect(play).toHaveAttribute("aria-label", `Play the ${COUNT} steps`);
  await expect(play).toHaveClass(/(^| )fig-btn--primary( |$)/);
  await expect(fig.locator(".fig-btn--primary")).toHaveCount(1);
  const fill = (l: Locator) => l.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(await fill(play)).not.toBe(await fill(fig.locator("[data-steps-next]")));
  // Half in view is not enough: nothing may light up where the reader cannot see it.
  await fig.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - window.innerHeight + el.getBoundingClientRect().height * 0.6));
  await page.clock.runFor(500);
  await expect(fig).toHaveAttribute("data-playing", "false");
  await fig.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(fig).toHaveAttribute("data-playing", "true");
  // When playback starts, the whole figure is on screen: its controls and the part that is lit at step 1.
  await expect(fig.locator("[data-steps-next]")).toBeInViewport({ ratio: 1 });
  await expect(fig.locator("[data-on].is-on").first()).toBeInViewport({ ratio: 1 });
  await expect(play).toHaveText("Pause");
  await expect(play).toHaveAttribute("aria-label", "Pause the steps");
  // Once it has played, the button is an outline like the others, and keeps its width, so its neighbours stay put.
  await expect(fig.locator(".fig-btn--primary")).toHaveCount(0);
  expect(await fill(play)).toBe(await fill(fig.locator("[data-steps-next]")));
  const playWidth = (await play.boundingBox())!.width;
  await page.clock.runFor(ms[0]! - 200);
  await expect(fig).toHaveAttribute("data-step", "1"); // step 1 is held for its own time
  await page.clock.runFor(200);
  await expect(fig).toHaveAttribute("data-step", "2");
  await page.clock.runFor(sum(ms.slice(1, COUNT - 1)));
  await expect(fig).toHaveAttribute("data-step", String(COUNT));
  await expect(fig).toHaveAttribute("data-playing", "false");
  await expect(play).toHaveText("Replay");
  await expect(play).toHaveAttribute("aria-label", "Replay the steps from the first");
  expect((await play.boundingBox())!.width).toBe(playWidth);
  await page.clock.runFor(40_000); // it stops at the end: no loop
  await expect(fig).toHaveAttribute("data-step", String(COUNT));

  await play.click(); // Replay: back to the first step and on
  await expect(fig).toHaveAttribute("data-step", "1");
  await expect(fig).toHaveAttribute("data-playing", "true");
  await page.clock.runFor(ms[0]! + ms[1]!);
  await expect(fig).toHaveAttribute("data-step", "3");
  await play.click(); // Pause
  await expect(fig).toHaveAttribute("data-playing", "false");
  await expect(play).toHaveText("Play");
  await expect(play).toHaveAttribute("aria-label", "Play the steps");
  await expect(fig.locator(".fig-btn--primary")).toHaveCount(0);
  expect((await play.boundingBox())!.width).toBe(playWidth);
  await page.clock.runFor(40_000);
  await expect(fig).toHaveAttribute("data-step", "3");

  // Playing again, then scrolled away: it pauses, and goes on when it is back.
  await play.click();
  await expect(fig).toHaveAttribute("data-playing", "true");
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect(fig).toHaveAttribute("data-playing", "false");
  await page.clock.runFor(40_000);
  await expect(fig).toHaveAttribute("data-step", "3");
  await fig.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(fig).toHaveAttribute("data-playing", "true");
  await page.clock.runFor(sum(ms.slice(2)));
  await expect(fig).toHaveAttribute("data-step", String(COUNT));
  expect(problems).toEqual([]);
});

test("a figure whose drawing is taller than the window rests on the complete picture and waits for Play; the strip with the controls stays pinned", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install();
  await page.goto(ROUTE);
  const fig = page.locator(TALL);
  const n = Number(await fig.getAttribute("data-steps-count"));
  expect((await fig.boundingBox())!.height).toBeGreaterThan(900);
  await expect(fig).toHaveAttribute("data-step", String(n));
  await expect(fig.locator("[data-on].is-wait")).toHaveCount(0);
  await fig.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await page.clock.runFor(30_000);
  await expect(fig).toHaveAttribute("data-playing", "false");
  await expect(fig).toHaveAttribute("data-step", String(n));
  const play = fig.locator("[data-steps-play]");
  await expect(play).toBeVisible();
  // The only sign that this picture moves is its Play button: filled, and naming the steps.
  await expect(play).toHaveText(`Play the ${n} steps`);
  await expect(play).toHaveClass(/(^| )fig-btn--primary( |$)/);
  await expect(fig.locator(".fig-btn--primary")).toHaveCount(1);
  // Scrolled to the bottom of the figure, the strip is still on screen, under the site header.
  await fig.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().bottom + window.scrollY - window.innerHeight + 40));
  const strip = fig.locator(".fig-readout");
  await expect(strip).toBeInViewport({ ratio: 1 });
  await expect(fig.locator("[data-steps-next]")).toBeInViewport({ ratio: 1 });
  expect(await strip.evaluate((el) => getComputedStyle(el).position)).toBe("sticky");
  const header = (await page.locator(".site-header").boundingBox())!;
  expect((await strip.boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
  // Play, pressed by the reader, starts from the first step.
  await play.click();
  await expect(fig).toHaveAttribute("data-step", "1");
  await expect(fig).toHaveAttribute("data-playing", "true");
  await expect(play).toHaveText("Pause");
  await expect(fig.locator(".fig-btn--primary")).toHaveCount(0);
});

// Which figures play by themselves is decided on the stage, not on the whole figure: the caption, the legend and the
// folded table under a drawing do not have to fit. Before, a figure had to fit whole, and at 1366x768 none did.
for (const [width, height, atLeast] of [[1440, 900, 9], [1366, 768, 5]] as const) {
  test(`${width}x${height}: a figure plays by itself when its drawing fits under the strip, with every part that changes on screen; at least ${atLeast} of the ten do`, async ({ page, javaScriptEnabled }) => {
    test.skip(!javaScriptEnabled, "needs JS");
    const problems = await withCsp(page);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setViewportSize({ width, height });
    await page.clock.install(); // no time passes: a figure that has started stays on its first step
    await page.goto(ROUTE);
    await page.evaluate(() => document.fonts.ready);
    const figs = page.locator("figure[data-steps]");
    await expect(figs).toHaveCount(STEPPED);
    let playing = 0, tallerThanTheWindow = 0;
    for (let i = 0; i < STEPPED; i++) {
      const fig = figs.nth(i);
      const id = (await fig.getAttribute("id"))!;
      const count = await fig.getAttribute("data-steps-count") ?? "";
      const at = await stageOf(fig);
      const play = fig.locator("[data-steps-play]");
      if (at.stage + SLACK > at.room) {
        // The drawing cannot be seen whole: the complete picture, and no playback wherever the reader stops.
        await expect(fig, id).toHaveAttribute("data-step", count);
        for (const part of [0, 0.25, 0.5, 0.75, 1]) {
          await fig.evaluate((el, f) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 80 + (el.getBoundingClientRect().height - window.innerHeight + 80) * f), part);
          await expect(fig, id).toHaveAttribute("data-playing", "false");
          await expect(fig, id).toHaveAttribute("data-step", count);
        }
        await expect(play, id).toHaveText(`Play the ${count} steps`);
        continue;
      }
      playing += 1;
      if (at.height > at.window) tallerThanTheWindow += 1;
      await expect(fig, id).toHaveAttribute("data-step", "1");
      // The reader scrolls until the stage sits between the strip and the bottom of the window.
      await fig.evaluate((el, g) => window.scrollTo(0, el.querySelector(".fig-body")!.getBoundingClientRect().top + window.scrollY - g.lid - (g.room - g.stage) / 2), at);
      await expect(fig, id).toHaveAttribute("data-playing", "true");
      await expect(fig, id).toHaveAttribute("data-step", "1");
      await expect(play, id).toHaveText("Pause");
      // Nothing that will light up is off screen or under the strip.
      const hidden = await fig.evaluate((el) => {
        const lid = el.querySelector(".fig-readout")!.getBoundingClientRect().bottom;
        return [...el.querySelectorAll("[data-on]")].map((p) => p.getBoundingClientRect()).filter((r) => (r.width > 0 || r.height > 0) && (r.top < lid - 1 || r.bottom > window.innerHeight + 1)).length;
      });
      expect(hidden, `${id}: parts out of view when playback starts`).toBe(0);
    }
    expect(playing).toBeGreaterThanOrEqual(atLeast);
    // The rule is about the drawing: some of these figures are taller than the window with their captions and folds.
    expect(tallerThanTheWindow).toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });
}

test("playback pauses while the tab is hidden or less than half the figure is in view, and goes on afterwards; a reader's pause is kept", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install();
  await page.goto(ROUTE);
  const fig = page.locator(FIRST);
  const play = fig.locator("[data-steps-play]");
  const ms = await paceOf(fig);
  await fig.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(fig).toHaveAttribute("data-playing", "true");
  await page.clock.runFor(ms[0]!);
  await expect(fig).toHaveAttribute("data-step", "2");

  // The tab goes to the background: the step holds, however long it stays there.
  await setHidden(page, true);
  await expect(fig).toHaveAttribute("data-playing", "false");
  await page.clock.runFor(60_000);
  await expect(fig).toHaveAttribute("data-step", "2");
  // Back: it goes on from the step it stopped at, for that step's whole reading time.
  await setHidden(page, false);
  await expect(fig).toHaveAttribute("data-playing", "true");
  await expect(play).toHaveText("Pause");
  await page.clock.runFor(ms[1]! - 200);
  await expect(fig).toHaveAttribute("data-step", "2");
  await page.clock.runFor(200);
  await expect(fig).toHaveAttribute("data-step", "3");

  // A third of the figure in view is not enough to go on; two thirds is.
  const show = (share: number) => fig.evaluate((el, f) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - window.innerHeight + el.getBoundingClientRect().height * f), share);
  await show(0.33);
  await expect(fig).toHaveAttribute("data-playing", "false");
  await page.clock.runFor(60_000);
  await expect(fig).toHaveAttribute("data-step", "3");
  await show(0.67);
  await expect(fig).toHaveAttribute("data-playing", "true");
  await page.clock.runFor(ms[2]!);
  await expect(fig).toHaveAttribute("data-step", "4");

  // Paused by the reader, then hidden and shown again, then scrolled away and back: it stays paused.
  await fig.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await play.click();
  await expect(play).toHaveText("Play");
  await setHidden(page, true);
  await setHidden(page, false);
  await page.evaluate(() => window.scrollTo(0, 0));
  await fig.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(fig).toHaveAttribute("data-playing", "false");
  await expect(play).toHaveText("Play");
  await page.clock.runFor(60_000);
  await expect(fig).toHaveAttribute("data-step", "4");
});

test("reduced motion: every figure starts on its last step, with no Play button, First step available, manual stepping and no transitions", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install();
  await page.goto(ROUTE);
  const figs = page.locator("figure[data-steps]");
  await expect(figs).toHaveCount(STEPPED);
  for (let i = 0; i < STEPPED; i++) {
    const f = figs.nth(i);
    await expect(f).toHaveAttribute("data-steps-ready", "");
    // The complete picture, the same one a reader without JavaScript gets: nothing dimmed, nothing inert.
    await expect(f).toHaveAttribute("data-step", await f.getAttribute("data-steps-count") ?? "");
    await expect(f.locator("[data-on].is-wait, [inert]")).toHaveCount(0);
  }
  const fig = page.locator(FIRST);
  await fig.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.clock.runFor(30_000);
  await expect(fig).toHaveAttribute("data-step", String(COUNT));
  await expect(fig).toHaveAttribute("data-playing", "false");
  await expect(fig.locator("[data-steps-play]")).toBeHidden();
  await expect(fig.locator("[data-steps-restart]")).toBeVisible();
  await expect(fig.locator("[data-steps-restart]")).toHaveAttribute("aria-disabled", "false");
  await fig.locator("[data-steps-restart]").click();
  await expect(fig).toHaveAttribute("data-step", "1");
  await fig.locator("[data-steps-next]").click();
  await expect(fig).toHaveAttribute("data-step", "2");
  const durations = await fig.locator("[data-on]").evaluateAll((els) => els.map((el) => getComputedStyle(el).transitionDuration));
  expect(durations.every((d) => d.split(",").every((x) => parseFloat(x) === 0))).toBe(true);
});

test("with motion allowed, parts change over a quarter of a second", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto(ROUTE);
  const fig = page.locator(FIRST);
  await expect(fig).toHaveAttribute("data-steps-anim", "");
  const d = await fig.locator("[data-on]").first().evaluate((el) => getComputedStyle(el).transitionDuration);
  expect(d.split(",").map((x) => parseFloat(x))).toContain(0.25);
});

test("a waiting part is dimmed, not erased: 0.45 opacity", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(ROUTE);
  const fig = page.locator(FIRST);
  await fig.locator("[data-steps-restart]").click();
  const opacities = await fig.locator("[data-on].is-wait:not([data-on-hide]):not([data-on-keep])").evaluateAll((els) => els.map((el) => getComputedStyle(el).opacity));
  expect(opacities.length).toBeGreaterThan(0);
  for (const o of opacities) expect(Number(o)).toBeCloseTo(0.45, 2);
});

test("phone, 390x844: five 44px controls in a strip that stays on screen; after every Next every part that lights up and the Next button are in view", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  test.setTimeout(120_000);
  await page.emulateMedia({ reducedMotion: "reduce" }); // scrolling is instant, so each check reads a settled page
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(ROUTE);
  const figs = page.locator("figure[data-steps]");
  const n = await figs.count();
  expect(n).toBe(STEPPED);
  for (let i = 0; i < n; i++) {
    const fig = figs.nth(i);
    const id = await fig.getAttribute("id");
    const count = Number(await fig.getAttribute("data-steps-count"));
    // A phone never shows a whole figure, so it rests on the complete picture.
    await expect(fig, id!).toHaveAttribute("data-step", String(count));
    await fig.evaluate((el) => el.scrollIntoView({ block: "start" }));
    const box = (await fig.boundingBox())!;
    const ctl = (await fig.locator("[data-steps-controls]").boundingBox())!;
    expect(ctl.x, id!).toBeGreaterThanOrEqual(box.x);
    expect(ctl.x + ctl.width, id!).toBeLessThanOrEqual(box.x + box.width + 0.5);
    for (const sel of ["[data-steps-restart]", "[data-steps-prev]", "[data-steps-next]", "[data-steps-last]"]) {
      const b = (await fig.locator(sel).boundingBox())!;
      expect(b.height, `${id} ${sel}`).toBeGreaterThanOrEqual(44);
      expect(b.width, `${id} ${sel}`).toBeGreaterThanOrEqual(44);
    }
    await fig.locator("[data-steps-restart]").click();
    await expect(fig, id!).toHaveAttribute("data-step", "1");
    // The step strip does not change height from one step to the next, so the drawing does not jump.
    const strip = fig.locator(".fig-readout");
    const height = (await strip.boundingBox())!.height;
    for (let k = 2; k <= count; k++) {
      await fig.locator("[data-steps-next]").click();
      await expect(fig, `${id} step ${k}`).toHaveAttribute("data-step", String(k));
      expect((await strip.boundingBox())!.height, `${id} step ${k}: strip height`).toBe(height);
      const seen = await fig.evaluate((el, step) => {
        const strip = el.querySelector(".fig-readout")!.getBoundingClientRect();
        const next = el.querySelector("[data-steps-next]")!.getBoundingClientRect();
        const parse = (window as unknown as { ShrincsSteps: { parse: (s: string | null) => number[][] } }).ShrincsSteps.parse;
        const part = [...el.querySelectorAll<HTMLElement>("[data-on]")].find((p) => parse(p.getAttribute("data-on")).some((r) => r[0] === step) && p.getBoundingClientRect().height > 0);
        const r = part?.getBoundingClientRect();
        return {
          next: next.top >= 0 && next.bottom <= window.innerHeight,
          // Some of the part shows between the bottom of the strip and the bottom of the window.
          part: r ? Math.min(r.bottom, window.innerHeight) - Math.max(r.top, strip.bottom) : -1,
        };
      }, k);
      expect(seen.next, `${id} step ${k}: Next on screen`).toBe(true);
      expect(seen.part, `${id} step ${k}: the lit part on screen`).toBeGreaterThan(8);
      // Every part that lights up, not only the first.
      expect(litOutOfView(await litAt(fig, k)), `${id} step ${k}`).toBe("");
      // The counter has left the button row: it stands beside the step's title.
      await expect(fig.locator(".steps-list > li.is-current .steps-k"), `${id} step ${k}`).toHaveText(`${k} / ${count}`);
      await expect(fig.locator(".steps-list > li.is-current .steps-k"), `${id} step ${k}`).toBeVisible();
    }
    await expect(fig.locator("[data-steps-counter]"), id!).toBeHidden();
  }
});

// The Play button's three labels on the phones the site is checked on. Before, "Pause" and "Replay" broke across two
// lines, the button grew, and the drawing under the strip moved when playback ended.
for (const width of [320, 360, 375, 390, 414]) {
  test(`phone, ${width}px wide: Play, Pause and Replay each stay on one line inside a 44px button, and the strip keeps its height`, async ({ page, javaScriptEnabled }) => {
    test.skip(!javaScriptEnabled, "needs JS");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setViewportSize({ width, height: 844 });
    await page.clock.install();
    await page.goto(ROUTE);
    await page.evaluate(() => document.fonts.ready);
    for (const sel of [FIRST, TALL]) {
      const fig = page.locator(sel);
      const play = fig.locator("[data-steps-play]"), strip = fig.locator(".fig-readout");
      const count = Number(await fig.getAttribute("data-steps-count"));
      const ms = await paceOf(fig);
      await fig.evaluate((el) => el.scrollIntoView({ block: "start" }));
      await expect(fig).toHaveAttribute("data-step", String(count));
      const shape = async (label: string) => {
        const now = await play.evaluate((b) => {
          const range = document.createRange();
          range.selectNodeContents(b);
          const text = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
          const box = b.getBoundingClientRect();
          return {
            label: (b as HTMLElement).innerText.trim(), lines: new Set(text.map((r) => Math.round(r.top))).size,
            inside: text.every((r) => r.left >= box.left - 0.5 && r.right <= box.right + 0.5), width: box.width, height: box.height,
            sideways: document.documentElement.scrollWidth - window.innerWidth,
          };
        });
        expect(now.label, `${sel} at ${width}px`).toBe(label);
        expect(now.lines, `${sel} at ${width}px: "${label}" on one line`).toBe(1);
        expect(now.inside, `${sel} at ${width}px: "${label}" inside its button`).toBe(true);
        expect(now.width, `${sel} at ${width}px: "${label}"`).toBeGreaterThanOrEqual(44);
        expect(now.height, `${sel} at ${width}px: "${label}"`).toBeGreaterThanOrEqual(44);
        expect(now.sideways, `${sel} at ${width}px: "${label}"`).toBeLessThanOrEqual(0);
        return { width: now.width, height: now.height, strip: (await strip.boundingBox())!.height };
      };
      // At rest the button names the steps for assistive technology and shows the one word the row has room for.
      await expect(play).toHaveAttribute("aria-label", `Play the ${count} steps`);
      const rest = await shape("Play");
      await play.click();
      await expect(fig).toHaveAttribute("data-playing", "true");
      await expect(fig).toHaveAttribute("data-step", "1");
      expect(await shape("Pause"), `${sel} at ${width}px: playing`).toEqual(rest);
      await page.clock.runFor(sum(ms));
      await expect(fig).toHaveAttribute("data-step", String(count));
      await expect(fig).toHaveAttribute("data-playing", "false");
      expect(await shape("Replay"), `${sel} at ${width}px: played`).toEqual(rest);
      // The four other buttons kept their 44px beside it.
      for (const other of ["[data-steps-restart]", "[data-steps-prev]", "[data-steps-next]", "[data-steps-last]"]) {
        const b = (await fig.locator(other).boundingBox())!;
        expect(b.width, `${sel} ${other} at ${width}px`).toBeGreaterThanOrEqual(44);
        expect(b.height, `${sel} ${other} at ${width}px`).toBeGreaterThanOrEqual(44);
      }
    }
  });
}

test("phone, 390x844: during playback the reader started, every part that lights up comes into view", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  test.setTimeout(90_000);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  await page.goto(ROUTE);
  await page.evaluate(() => document.fonts.ready);
  const fig = page.locator(FIRST);
  const ms = await paceOf(fig);
  await fig.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await fig.locator("[data-steps-play]").click();
  await expect(fig).toHaveAttribute("data-step", "1");
  for (let k = 2; k <= COUNT; k++) {
    await page.clock.runFor(ms[k - 2]!);
    await expect(fig).toHaveAttribute("data-step", String(k));
    // The page scrolls smoothly here, so the check waits for it to settle.
    await expect.poll(async () => litOutOfView(await litAt(fig, k)), { message: `step ${k}`, timeout: 10_000 }).toBe("");
  }
});
