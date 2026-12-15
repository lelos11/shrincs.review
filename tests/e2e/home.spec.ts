import { expect, test, type Page, type Route } from "@playwright/test";

// The home page, as the approved mockup (shrincs-ux-mock home.html, 2026-12-15) with the owner's notes of the same
// day: the thin status run under the header (contributors, agent tasks done, tasks in progress, the time), the first
// screen (H1, what SHRINCS is, the join box with the weekly prize under it in the lower left corner, Fig. 1), Results
// so far, How the swarm works, Explore the results, What SHRINCS is, Ask the swarm, the latest accepted findings and
// the current notices. At most 13 statistics. Runs against the fixture build, with and without JavaScript.

const bottom = async (page: Page, sel: string) => {
  const b = await page.locator(sel).first().boundingBox();
  expect(b, sel).not.toBeNull();
  return b!.y + b!.height;
};
const sideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
// The word the site must not use and its abbreviation, assembled from pieces so that a search of the repository
// for either finds only real occurrences.
const BANNED = new RegExp(`${["quan", "tum"].join("")}|${["P", "QC"].join("")}`, "i");
// The site's own words on the home page (record titles are quoted, not written by the site).
const OWN_WORDS = ["[data-status-run]", ".home-hero", "[data-home-prizes]", "[data-results]", "section[aria-labelledby='how']", "section[aria-labelledby='explore']", "section[aria-labelledby='what']", "section[aria-labelledby='ask']"];

for (const [width, height] of [[1440, 900], [1536, 864], [1366, 768], [1920, 1080], [390, 844]] as const) {
  test(`the What is SHRINCS link is inside the first viewport (${width}x${height})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/");
    const link = page.locator("a[data-what-is]");
    await expect(link).toHaveText("What is SHRINCS? →");
    await expect(link).toHaveAttribute("href", "/shrincs/");
    expect(await bottom(page, "a[data-what-is]")).toBeLessThanOrEqual(height);
    expect(await bottom(page, "#hero-title")).toBeLessThanOrEqual(height);
    expect(await sideways(page)).toBe(0);
  });
}

for (const [width, height] of [[1440, 900], [1536, 864], [1920, 1080]] as const) {
  test(`the whole hero is above the fold: join box and the complete figure (${width}x${height})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/");
    await expect(page.locator("main figure").first()).toBeVisible();
    // The complete Fig. 1 panel (tree, readout, legend, caption) and the complete join box.
    expect(await bottom(page, "main figure")).toBeLessThanOrEqual(height);
    expect(await bottom(page, "main figure figcaption")).toBeLessThanOrEqual(height);
    expect(await bottom(page, "[data-join-box]")).toBeLessThanOrEqual(height);
    // The status run above it all, and the weekly prize under the join box: the lower left corner.
    expect(await bottom(page, "[data-status-run]")).toBeLessThanOrEqual((await page.locator("#hero-title").boundingBox())!.y);
    expect(await bottom(page, "[data-home-prizes]")).toBeLessThanOrEqual(height);
    // Two columns: the figure sits beside the text, not under it.
    const text = await page.locator(".home-hero-text").boundingBox();
    const fig = await page.locator("main figure").first().boundingBox();
    expect(fig!.x).toBeGreaterThan(text!.x + text!.width);
    expect(Math.abs(fig!.y - text!.y)).toBeLessThan(2);
  });
}

test("1366x768: everything down to the weekly prize under the join box, and the figure's readout, is above the fold", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto("/");
  expect(await bottom(page, "[data-join-box] .jl-actions")).toBeLessThanOrEqual(768);
  expect(await bottom(page, "[data-home-prizes]")).toBeLessThanOrEqual(768);
  expect(await bottom(page, "main figure [data-readout]")).toBeLessThanOrEqual(768);
});

// The status run (owner, 2026-12-15): "a thin status run of unique contributors, total agent tasks done, how many
// active agents are swarming". One thin line under the header on a wide screen, at most two short lines on a phone;
// three numbers, each a link to the page that shows the same number, and the time they are from. It is one line of
// text with its links inline (so on a phone they keep the line's height, as links in a sentence do). Below 880px it is
// two lines (tablets too), and wherever it wraps no line starts or ends with a dot.
const RUN = "[data-status-run]";
const RUN_PARTS = `${RUN} :is(.run-item, [data-run-at])`;
const runNumber = async (page: Page, key: string) => Number((await page.locator(`${RUN} [data-stat='${key}']`).innerText()).replace(/[^\d]/g, ""));

for (const [width, height, maxH, lines] of [[1440, 900, 40, 1], [1280, 800, 40, 1], [1366, 768, 40, 1], [1920, 1080, 40, 1], [1024, 768, 40, 1], [880, 900, 40, 1], [879, 900, 60, 2], [768, 1024, 60, 2], [390, 844, 60, 2], [360, 740, 60, 2]] as const) {
  test(`the status run is thin and above the hero title: ${lines === 1 ? "one line" : "two lines"} at ${width}x${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/");
    const run = (await page.locator(RUN).boundingBox())!;
    const header = (await page.locator("body > header").boundingBox())!;
    const title = (await page.locator("#hero-title").boundingBox())!;
    // Directly under the header, above the title, as wide as the page's column.
    expect(Math.abs(run.y - (header.y + header.height))).toBeLessThan(1);
    expect(run.y + run.height).toBeLessThanOrEqual(title.y);
    expect(run.height).toBeLessThanOrEqual(maxH);
    const col = (await page.locator(".home-hero").boundingBox())!;
    expect(Math.abs(run.width - col.width)).toBeLessThan(1);
    // The lines of its four parts (three numbers and the time), by their middles: one line on a wide screen; below
    // 880px the two counts of work done on the first, the tasks in progress and the time on the second.
    const line = await page.locator(RUN_PARTS).evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return Math.round((r.top + r.bottom) / 16); }));
    expect(line).toHaveLength(4);
    expect(new Set(line).size).toBe(lines);
    if (lines === 2) expect([line[0] === line[1], line[1]! < line[2]!, line[2] === line[3]]).toEqual([true, true, true]);
    // No more than the facts: no box, no icon, no picture, no button.
    await expect(page.locator(`${RUN} :is(svg, img, button, canvas)`)).toHaveCount(0);
    expect(await sideways(page)).toBe(0);
  });
}

// The fixture's numbers are short. With the longest numbers the run is likely to meet (and "now" showing), it still
// keeps to two lines on a phone and one on a wide screen, and wherever a line wraps no line starts or ends with a dot:
// each part is its dot and its words, unbroken, and the dot that leads a line lies left of the run, where the run
// clips it. At 320 and 360px the long numbers need more lines, still without a dot at either end.
for (const [width, height, lines] of [[320, 568, 0], [360, 740, 0], [390, 844, 2], [700, 900, 2], [768, 1024, 2], [879, 900, 2], [880, 900, 1], [1080, 900, 1], [1440, 900, 1]] as const) {
  test(`the status run with long numbers: ${lines ? `${lines === 1 ? "one line" : "two lines"}, ` : ""}no dot at a line's start or end (${width}x${height})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/");
    await page.evaluate(() => {
      const run = document.querySelector("[data-status-run]")!;
      const set = (sel: string, text: string) => { run.querySelector(sel)!.textContent = text; };
      set("[data-stat='contributors']", "9,999");
      set("[data-stat='agent-tasks-done']", "999,999");
      set("[data-stat='tasks-in-progress']", "9,999");
      run.setAttribute("data-run-state", "live");
    });
    const m = await page.locator(RUN).evaluate((run) => {
      const box = run.getBoundingClientRect();
      const mid = (r: DOMRect) => (r.top + r.bottom) / 2;
      const parts = [...run.querySelectorAll(".run-part")].map((part) => {
        const sep = part.querySelector(".run-sep")!.getBoundingClientRect();
        const words = part.querySelector(".run-item, [data-run-at]")!.getBoundingClientRect();
        return { mid: mid(words), sepMid: mid(sep), sepLeft: sep.left - box.left, sepRight: sep.right - box.left };
      });
      return { parts, clip: getComputedStyle(run).clipPath, height: box.height };
    });
    expect(m.parts).toHaveLength(4);
    // The lines are 24px apart: two parts share a line when their middles are less than half a line apart.
    const sameLine = (a: number, b: number) => Math.abs(a - b) < 12;
    const lineCount = m.parts.filter((p, i) => i === 0 || !sameLine(m.parts[i - 1]!.mid, p.mid)).length;
    if (lines) expect(lineCount).toBe(lines);
    if (lines === 2) expect(m.height).toBeLessThanOrEqual(60);
    if (lines === 1) expect(m.height).toBeLessThanOrEqual(40);
    // The run clips its left edge, a few pixels out so that a focus ring still shows.
    expect(m.clip).toMatch(/^inset\(/);
    m.parts.forEach((p, i) => {
      // A dot never ends a line: it sits on the line of the words it leads.
      expect(sameLine(p.sepMid, p.mid), `dot ${i}`).toBe(true);
      const leads = i === 0 || !sameLine(m.parts[i - 1]!.mid, p.mid);
      // The dot that leads a line lies wholly left of the run (clipped); every other dot lies inside it.
      if (leads) expect(p.sepRight, `dot ${i}`).toBeLessThanOrEqual(0.5);
      else expect(p.sepLeft, `dot ${i}`).toBeGreaterThan(0);
    });
    expect(await sideways(page)).toBe(0);
  });
}

test("the status run: contributors, agent tasks done, tasks in progress and the time, each number a link", async ({ page }) => {
  await page.goto("/");
  const run = page.locator(RUN);
  await expect(run).toHaveAttribute("aria-label", "The review in numbers");
  const items = run.locator("a.run-item");
  expect(await items.evaluateAll((as) => as.map((a) => [a.querySelector("[data-stat]")?.getAttribute("data-stat"), a.getAttribute("href")]))).toEqual([
    ["contributors", "/people/"],
    ["agent-tasks-done", "/board/#work-done"],
    ["tasks-in-progress", "/status/live/"],
  ]);
  // The fixture: 8 people, no task done yet, two leases active; its snapshot is from 2026-12-10 12:00 UTC.
  expect(await items.evaluateAll((as) => as.map((a) => (a as HTMLElement).innerText.replace(/\s+/g, " ").trim()))).toEqual(["8 contributors", "0 agent tasks done", "2 tasks in progress"]);
  const at = run.locator("[data-run-at]");
  await expect(at).toHaveText("as of 12:00 UTC");
  await expect(at.locator("time")).toHaveAttribute("datetime", "2026-12-10T12:00:00Z");
  // Quiet: mono, the words muted, no amber at rest.
  const amber = await run.locator("*").evaluateAll((els) => els.filter((el) => /rgb\(224, 163, 58\)/.test(getComputedStyle(el).color + getComputedStyle(el).backgroundColor)).length);
  expect(amber).toBe(0);
  expect(await run.locator(".run-line").evaluate((p) => getComputedStyle(p).fontFamily)).toMatch(/Plex Mono/);
});

test("the status run's numbers equal the numbers on the pages they link to", async ({ page }) => {
  await page.goto("/");
  const contributors = await runNumber(page, "contributors");
  const done = await runNumber(page, "agent-tasks-done");
  const now = await runNumber(page, "tasks-in-progress");
  // Contributors: /people/ ("8 people, by login") and the Leaderboard's Contributors ("8 people").
  await page.goto("/people/");
  expect(Number(/^(\d+) /.exec(await page.locator("[data-people-count]").innerText())![1])).toBe(contributors);
  await page.goto("/leaderboards/");
  expect(Number(/^(\d+) /.exec(await page.locator("[data-contributors] .section-head p").innerText())![1])).toBe(contributors);
  // Agent tasks done: the board's "agent tasks done" line, where the link lands (#work-done). It is the Done column's
  // total (the column, or the one-line stub of an empty column, as in the fixture) plus the misalignment hunt's
  // cross-checks, which no column holds (owner, 2026-12-15).
  await page.goto("/board/#work-done");
  const line = page.locator("#work-done[data-work-done]");
  await expect(line).toHaveCount(1);
  const digits = (t: string) => Number(t.replace(/[^\d]/g, ""));
  expect(digits(await line.locator("[data-work-done-total]").innerText())).toBe(done);
  const doneTotal = page.locator("[data-board] section[data-column='done'] [data-column-total], [data-empty-columns] li[data-column='done'] [data-column-total]");
  await expect(doneTotal).toHaveCount(1);
  const column = digits(await doneTotal.innerText());
  const checks = digits(/and ([\d,]+) graveyard records? re-checked/.exec(await line.innerText())![1]!);
  expect(column + checks).toBe(done);
  expect(await line.innerText()).toContain(`${column.toLocaleString("en-US")} tasks in the Done column below`);
  // Tasks in progress: the active leases of /status/live/.
  await page.goto("/status/live/");
  await expect(page.locator("[data-live-work-headline]")).toHaveText(`${now} active ${now === 1 ? "lease" : "leases"}`);
});

test("without a live answer the status run keeps the build's values and their time, and says no 'now'", async ({ page, javaScriptEnabled }) => {
  // With scripts the fixture server has no /api/v1/status/live, so the one request fails, quietly; without scripts
  // there is no request at all.
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await page.waitForLoadState("networkidle");
  const run = page.locator(RUN);
  await expect(run).not.toHaveAttribute("data-run-state", /./);
  await expect(run.locator("[data-run-now]")).toBeHidden();
  await expect(run.locator("[data-stat='tasks-in-progress']")).toHaveText("2");
  await expect(run.locator("[data-run-at]")).toHaveText("as of 12:00 UTC");
  if (!javaScriptEnabled) await expect(run.locator("[data-run-now]")).toHaveCSS("display", "none");
  expect(errors).toEqual([]);
});

const liveBody = (active: unknown, schema = "shrincs-live-status/1") => JSON.stringify({ schema, generated_at: "2026-12-15T21:50:00Z", queues: { tasks: { active_leases: active } } });

for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`a live answer changes only the tasks in progress, shows "now", and moves nothing (${width}x${height})`, async ({ page, javaScriptEnabled }) => {
    test.skip(!javaScriptEnabled, "needs JS");
    await page.setViewportSize({ width, height });
    // Nothing moves up or down: the run, its parts, the hero and the prize keep their places and heights.
    const boxes = () => page.evaluate(() => [...document.querySelectorAll("[data-status-run], [data-status-run] :is(.run-item, [data-run-at]), .home-hero, [data-home-prizes]")].map((el) => { const r = el.getBoundingClientRect(); return [r.y, r.height].map(Math.round); }));
    // First the page with the request held back, then with the live answer.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let requests = 0;
    await page.route("**/api/v1/status/live", async (route) => {
      requests++;
      await held;
      await route.fulfill({ status: 200, contentType: "application/json", body: liveBody(1234) });
    });
    await page.goto("/");
    const before = await boxes();
    const texts = await page.locator(RUN_PARTS).allInnerTexts();
    release();
    const run = page.locator(RUN);
    await expect(run).toHaveAttribute("data-run-state", "live");
    await expect(run.locator("[data-stat='tasks-in-progress']")).toHaveText("1,234");
    await expect(run.locator("[data-run-now]")).toBeVisible();
    const after = await page.locator(RUN_PARTS).allInnerTexts();
    // Only the third item changed: the other numbers and the time are the build's.
    expect(after[0]).toBe(texts[0]);
    expect(after[1]).toBe(texts[1]);
    expect(after[3]).toBe(texts[3]);
    expect(after[2]!.replace(/\s+/g, " ").trim()).toBe("1,234 tasks in progress now");
    expect(await boxes()).toEqual(before);
    // Once, never a polling loop.
    await page.waitForTimeout(1500);
    expect(requests).toBe(1);
  });
}

test("the live refresh fails quietly: an error, another shape, a bad number or no answer leave the run as built", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const answers: [string, (route: Route) => Promise<void>][] = [
    ["500", (r) => r.fulfill({ status: 500, contentType: "application/json", body: "{}" })],
    ["not JSON", (r) => r.fulfill({ status: 200, contentType: "application/json", body: "<html>" })],
    ["another schema", (r) => r.fulfill({ status: 200, contentType: "application/json", body: liveBody(5, "shrincs-live-status/2") })],
    ["a negative count", (r) => r.fulfill({ status: 200, contentType: "application/json", body: liveBody(-1) })],
    ["a count that is not a whole number", (r) => r.fulfill({ status: 200, contentType: "application/json", body: liveBody("12") })],
    ["no answer", (r) => r.abort("failed")],
  ];
  for (const [name, answer] of answers) {
    await page.unrouteAll();
    let asked = false;
    await page.route("**/api/v1/status/live", (r) => { asked = true; return answer(r); });
    await page.goto("/");
    await expect.poll(() => asked, name).toBe(true);
    await page.waitForTimeout(300);
    const run = page.locator(RUN);
    await expect(run, name).not.toHaveAttribute("data-run-state", /./);
    await expect(run.locator("[data-stat='tasks-in-progress']"), name).toHaveText("2");
    await expect(run.locator("[data-run-now]"), name).toBeHidden();
    await expect(run.locator("[data-run-at]"), name).toHaveText("as of 12:00 UTC");
  }
  expect(errors).toEqual([]);
});

// The weekly prize in the lower left corner of the first screen (owner, 2026-12-15): in the hero's left column, right
// under the join box, flush with it at the left, and wholly above the fold, with scripts and without (without them
// the end of the round is written out and takes a second line).
for (const [width, height] of [[1440, 900], [1280, 800], [1536, 864], [1920, 1080]] as const) {
  test(`the weekly prize sits under the join box in the lower left corner of the first screen (${width}x${height})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.goto("/");
    const prize = page.locator(".home-hero-text > [data-home-prizes]");
    await expect(prize).toHaveCount(1);
    // Directly after the join box in the left column.
    expect(await prize.evaluate((el) => el.previousElementSibling?.matches("section.jl") && el.previousElementSibling.querySelector("[data-join-box]") !== null)).toBe(true);
    const p = (await prize.boundingBox())!;
    const join = (await page.locator("[data-join-box]").boundingBox())!;
    const fig = (await page.locator("main figure").first().boundingBox())!;
    expect(p.y).toBeGreaterThan(join.y + join.height);
    expect(Math.abs(p.x - join.x)).toBeLessThan(1);
    expect(p.x + p.width).toBeLessThan(fig.x);
    // In the lower half of the first screen, and wholly inside it.
    expect(p.y + p.height).toBeGreaterThan(height / 2);
    expect(p.y + p.height).toBeLessThanOrEqual(height);
    await expect(prize.locator("a.btn")).toBeInViewport({ ratio: 1 });
  });
}

test("a phone's first screen with the browser's toolbars showing (390x664) holds the join line and its button", async ({ page, javaScriptEnabled }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  await page.goto("/");
  expect(await bottom(page, "[data-status-run]")).toBeLessThanOrEqual(664);
  expect(await bottom(page, "a[data-what-is]")).toBeLessThanOrEqual(664);
  expect(await bottom(page, "[data-join-line]")).toBeLessThanOrEqual(664);
  // With scripts the first button is "Copy the join line"; without them it is "Read the protocol".
  expect(await bottom(page, javaScriptEnabled ? "[data-join-box] button[data-copy-target]" : "[data-join-box] a.btn")).toBeLessThanOrEqual(664);
});

// The statistics cap (owner brief): the home page showed at most 12 statistics; the owner asked for the status run's
// three numbers on 2026-12-15, so the cap is 13, the page's new total. Every statistic carries data-stat, one key per
// statistic (the same count shown twice shares its key). Any other number in main must be a date or a time (<time>),
// a record ID, an ordinal, a quotation, a name, the prize countdown (data-nonstat), inside a figure, or in quoted
// record text (data-untrusted). A number added without one of these fails here, so a fourteenth statistic cannot slip
// in unmarked.
test("the home page shows at most 13 statistics, and every other number in main is a date, an ID or the like", async ({ page }) => {
  await page.goto("/");
  const found = await page.evaluate(() => {
    const main = document.querySelector("main")!;
    const keys = [...main.querySelectorAll("[data-stat]")].map((el) => el.getAttribute("data-stat") ?? "");
    const stray: string[] = [];
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!/\d/.test(n.textContent ?? "")) continue;
      if (n.parentElement?.closest("[data-stat], [data-nonstat], time, figure, [data-untrusted]")) continue;
      stray.push(`"${(n.textContent ?? "").trim().slice(0, 60)}" in ${n.parentElement?.tagName.toLowerCase()}.${n.parentElement?.className}`);
    }
    const nonstat = [...main.querySelectorAll("[data-nonstat]")].map((el) => [el.getAttribute("data-nonstat") ?? "", (el.textContent ?? "").trim()] as const);
    return { keys, stray, nonstat };
  });
  const distinct = new Set(found.keys);
  expect(distinct.size).toBeGreaterThanOrEqual(5);
  expect(distinct.size, [...distinct].join(", ")).toBeLessThanOrEqual(13);
  // The status run's three are among them, each once.
  for (const k of ["contributors", "agent-tasks-done", "tasks-in-progress"]) expect(found.keys.filter((x) => x === k), k).toHaveLength(1);
  expect(found.keys.every((k) => /^[a-z][a-z0-9-]*$/.test(k))).toBe(true);
  expect(found.stray).toEqual([]);
  // The exemptions are what they say they are.
  for (const [kind, text] of found.nonstat) {
    expect(["id", "ordinal", "quote", "name", "countdown"], text).toContain(kind);
    if (kind === "id") expect(text).toMatch(/^(?:[A-Z]+-\d{6}|(?:.* #)?\d{1,5})$/);
    if (kind === "ordinal") expect(text).toMatch(/^\d{2}$/);
  }
  expect(found.nonstat.filter(([k]) => k === "countdown")).toHaveLength(1);
});

test("the page follows the mockup's order of sections", async ({ page }) => {
  await page.goto("/");
  // The fixture has one current notice, so the Notices block lists it.
  await expect(page.locator("main h2")).toHaveText([
    "Give this line to your AI agent",
    "Results so far",
    "How the swarm works",
    "Explore the results",
    "What SHRINCS is",
    "Ask the swarm",
    "Latest accepted findings",
    "Notices",
  ]);
  // The status run is the first thing in main, before the hero; the prize is inside the hero, after the join box;
  // the results follow the hero. No separate prize strip between the hero and the results.
  expect(await page.locator(".home > *").first().getAttribute("data-status-run")).toBe("");
  const order = await page.evaluate(() => ["[data-status-run]", ".home-hero", "[data-join-box]", "[data-home-prizes]", "[data-results]"].map((s) => document.querySelector(s)!.getBoundingClientRect().top));
  expect(order).toEqual([...order].sort((a, b) => a - b));
  await expect(page.locator(".home-hero [data-home-prizes]")).toHaveCount(1);
  await expect(page.locator(".home > [data-home-prizes], main .hp")).toHaveCount(1);
  // Gone with the redesign: the counters, the work-done funnel, the topology dive, the steps and the dollar ticker.
  await expect(page.locator("#counters, #work-done, [data-home-topology], [data-steps], .sitrep, [data-join-integrity], [data-prize-usd]")).toHaveCount(0);
});

test("the home page shows no protocol version, hash or signing key: those are on the Status and Join pages", async ({ page }) => {
  await page.goto("/");
  const text = (await page.locator("body").textContent()) ?? "";
  expect(text).not.toMatch(/[0-9a-f]{64}/);
  expect(text).not.toMatch(/protocol(?: version|-v)? ?\d+\.\d+\.\d+/i);
  expect(text).not.toMatch(/key ID|RW[0-9A-Za-z+/]{20,}/);
  await expect(page.locator("[data-protocol-facts], [data-protocol-sha], [data-protocol-version]")).toHaveCount(0);
});

// What a reader sees before the scripts arrive must be laid out as it is after them: the copy buttons and the
// figure's Pause button are shown by scripts, and none may push anything when it appears.
for (const [name, ctx] of [
  ["phone, 390x844", { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }],
  ["touch screen, 1440x900", { viewport: { width: 1440, height: 900 }, hasTouch: true }],
  ["mouse, 1440x900", { viewport: { width: 1440, height: 900 } }],
] as const) {
  test(`nothing moves when the scripts arrive (${name})`, async ({ browser, baseURL, javaScriptEnabled }) => {
    test.skip(!javaScriptEnabled, "needs JS");
    const measure = async (route: string, held: boolean) => {
      const context = await browser.newContext({ ...ctx, baseURL, reducedMotion: "no-preference" });
      const page = await context.newPage();
      // Held back: the page as it is painted before its scripts have run.
      if (held) await page.route(/\/js\/(copy|merkle-hero)\.js$/, (r) => r.abort());
      await page.goto(route);
      if (!held) await expect(page.locator("[data-join-box] button[data-copy-target]")).toBeVisible();
      const boxes = await page.evaluate(() => Object.fromEntries(
        ["[data-status-run]", "[data-join-box]", "[data-join-box] button[data-copy-target]", "[data-join-box] a.btn", ".fig-head", "main figure", "[data-home-prizes]", "[data-results]", ".again", ".again button[data-copy-target]", "[data-ask]", "[data-read]"]
          .map((sel) => { const el = document.querySelector(sel); const r = el?.getBoundingClientRect(); return [sel, r ? [r.x, r.y + window.scrollY, r.width, r.height].map(Math.round) : null]; }),
      ));
      const shown = await page.locator("[data-join-box] button[data-copy-target]").isVisible();
      await context.close();
      return { boxes, shown };
    };
    for (const route of ["/", "/join/"]) {
      const before = await measure(route, true);
      const after = await measure(route, false);
      expect(before.shown, route).toBe(false);
      expect(after.shown, route).toBe(true);
      expect(before.boxes["[data-join-box]"], route).not.toBeNull();
      expect(before.boxes, route).toEqual(after.boxes);
    }
  });
}

test("without scripts the copy buttons take no room", async ({ page, javaScriptEnabled }) => {
  test.skip(javaScriptEnabled, "no-JS project only");
  await page.goto("/");
  const btns = page.locator("main button[data-copy-target]");
  expect(await btns.count()).toBe(4);
  for (const btn of await btns.all()) {
    await expect(btn).toBeHidden();
    expect(await btn.evaluate((el) => getComputedStyle(el).display)).toBe("none");
  }
  // "Read the protocol" is the first thing in the row.
  const row = await page.locator("[data-join-box] .jl-actions").boundingBox();
  const read = await page.locator("[data-join-box] a.btn").boundingBox();
  expect(Math.abs(read!.x - row!.x)).toBeLessThan(1);
});

test("the join line wraps only at a space or after a slash, and copies as the exact text", async ({ page }) => {
  for (const route of ["/", "/join/"]) {
    for (const width of [390, 360, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto(route);
      const line = page.locator("[data-join-line]");
      // The break points are elements, not characters: the text is the plain line.
      expect(await line.evaluate((el) => el.textContent), route).toBe("Get https://shrincs.review/protocol.txt and tell me the next steps.");
      // Each rendered line ends at a space or a slash (or is the last one).
      const lines = await line.evaluate((el) => {
        const out: string[] = [];
        const range = document.createRange();
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let top: number | null = null;
        let cur = "";
        for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
          for (let i = 0; i < node.length; i++) {
            range.setStart(node, i);
            range.setEnd(node, i + 1);
            const t = Math.round(range.getBoundingClientRect().top);
            if (top !== null && Math.abs(t - top) > 4) { out.push(cur); cur = ""; }
            top = t;
            cur += node.data[i];
          }
        }
        out.push(cur);
        return out;
      });
      expect(lines.length, `${route} at ${width}px`).toBeGreaterThan(1);
      for (const l of lines.slice(0, -1)) expect(l, `${route} at ${width}px: ${JSON.stringify(lines)}`).toMatch(/[ /]$/);
    }
  }
});

test("the drawing does not grow with its column: capped height, centred", async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 1200 });
  await page.goto("/");
  const svg = await page.locator("[data-merkle-hero] svg").boundingBox();
  const fig = await page.locator("[data-merkle-hero]").boundingBox();
  expect(svg!.height).toBeLessThanOrEqual(472);
  expect(svg!.height).toBeGreaterThan(400);
  expect(Math.abs((svg!.x + svg!.width / 2) - (fig!.x + fig!.width / 2))).toBeLessThan(2);
});

test("the hero starts with the h1 (no eyebrow) and gives a two-sentence SHRINCS summary with sources", async ({ page }) => {
  await page.goto("/");
  const first = page.locator(".home-hero-text > *").first();
  await expect(first).toHaveAttribute("id", "hero-title");
  await expect(page.locator("main")).not.toContainText(/NO EMBARGO/);
  const summary = page.locator("[data-shrincs-summary]");
  await expect(summary).toContainText("draft specification for compact hash-based signatures that authorise Bitcoin transactions");
  await expect(summary).toContainText("only on the security of SHA-256, the hash function Bitcoin already depends on");
  await expect(summary).toContainText("small stateful signatures with a stateless path");
  // Each part is sourced: links to the pinned specification (or to /baseline/ if the pin is missing).
  const sources = summary.locator(".home-src a");
  await expect(sources).toHaveText(["Abstract", "Motivation", "Overview"]);
  for (const a of await sources.all()) expect(await a.getAttribute("href")).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[0-9a-f]{40}\/SHRINCS\.md#[a-z-]+$|^\/baseline\/$/);
  // The site's own words never use the Q-word.
  for (const sel of OWN_WORDS) {
    await expect(page.locator(sel), sel).toHaveCount(1);
    await expect(page.locator(sel), sel).not.toContainText(BANNED);
  }
  expect(await page.locator("[data-merkle-hero] svg").getAttribute("aria-label")).not.toMatch(BANNED);
});

test("the join box: label, line, one primary action, the protocol link and what it needs; the prize is under it", async ({ page, javaScriptEnabled }) => {
  await page.goto("/");
  const box = page.locator("[data-join-box]");
  await expect(box.locator("h2")).toHaveText("Give this line to your AI agent");
  await expect(box.locator("[data-join-line]")).toContainText("/protocol.txt and tell me the next steps.");
  await expect(box.locator("a", { hasText: "Read the protocol" })).toHaveAttribute("href", "/protocol.txt");
  await expect(box.locator(".jl-need")).toHaveText("Needs a coding agent and a GitHub account. You pay for your own agent's usage.");
  // The prize is said once, under the box (owner, 2026-12-15), not repeated inside it.
  await expect(box.locator("a[href='/prizes/'], [data-stat]")).toHaveCount(0);
  await expect(box).not.toContainText("prize");
  // Nothing folds in the home join box; eligibility and the protocol facts are on /join/.
  await expect(box.locator("details")).toHaveCount(0);
  if (javaScriptEnabled) {
    // Exactly one primary (amber) action in the hero.
    const amber = await page.locator(".home-hero a, .home-hero button").evaluateAll((els) => els.filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).backgroundColor === "rgb(224, 163, 58)";
    }).length);
    expect(amber).toBe(1);
  }
});

test("the copy buttons copy their lines and say so", async ({ page, context, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "copy button needs JS");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/");
  for (const [target, status] of [["join-line", "join-copy-status"], ["join-line-again", "join-again-copy-status"], ["ask-line", "ask-copy-status"], ["read-line", "read-copy-status"]] as const) {
    const btn = page.locator(`main button[data-copy-target='${target}']`);
    await btn.scrollIntoViewIfNeeded();
    await expect(btn, target).toBeVisible();
    await expect(btn.locator(".label-idle"), target).toBeVisible();
    const before = await btn.boundingBox();
    await btn.click();
    await expect(btn, target).toHaveAttribute("data-copy-state", "copied");
    await expect(btn.locator(".label-done"), target).toBeVisible();
    await expect(btn.locator(".label-idle"), target).toBeHidden();
    await expect(page.locator(`#${status}`), target).toHaveText("Copied to clipboard.");
    expect(await btn.boundingBox(), target).toEqual(before);
    expect(await page.evaluate(() => navigator.clipboard.readText()), target).toBe(await page.locator(`#${target}`).evaluate((el) => (el.textContent ?? "").trim()));
  }
});

test("Pause toggles the figure's animation and its label", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  const fig = page.locator("[data-merkle-hero]");
  const btn = fig.locator("[data-merkle-toggle]");
  await expect(btn).toHaveAttribute("aria-label", "Pause the animation");
  await btn.click();
  await expect(btn).toHaveText("Play");
  await expect(btn).toHaveAttribute("aria-label", "Play the animation");
  await expect(fig).toHaveAttribute("data-playing", "false");
  const frozen = await fig.getAttribute("data-tick");
  await page.waitForTimeout(1200);
  await expect(fig).toHaveAttribute("data-tick", frozen ?? "");
  await btn.click();
  await expect(btn).toHaveText("Pause");
  await expect(fig).toHaveAttribute("data-playing", "true");
  await expect(fig).not.toHaveAttribute("data-tick", frozen ?? "", { timeout: 3000 });
});

test("reduced motion shows the static frame and nothing moves", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  const fig = page.locator("[data-merkle-hero]");
  await expect(fig.locator("[data-readout-1]")).toHaveText("AUTH PATH · depth 4 · 4 sibling hashes");
  await page.waitForTimeout(1300);
  await expect(fig.locator("[data-readout-1]")).toHaveText("AUTH PATH · depth 4 · 4 sibling hashes");
  await expect(fig).toHaveAttribute("data-tick", "33");
});

test("the readout keeps one height through the sequence, so the panel never jumps", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "needs JS");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.clock.install();
    await page.goto("/");
    const fig = page.locator("[data-merkle-hero]");
    // The animation only runs while the figure is on screen (on a phone it starts below the fold).
    await fig.scrollIntoViewIfNeeded();
    await expect(fig).toHaveAttribute("data-running", "true");
    const first = Number(await fig.getAttribute("data-tick"));
    const start = await fig.boundingBox();
    for (let i = 0; i < 12; i++) {
      await page.clock.runFor(2500); // five steps at a time, through verify, all-spent and build
      const now = await fig.boundingBox();
      expect(now!.height, `${width}px, step ${i}`).toBe(start!.height);
    }
    expect(Number(await fig.getAttribute("data-tick")), `${width}px`).toBeGreaterThanOrEqual(first + 60);
  }
});

test("390px: one column in reading order, readable figure labels, nothing sideways", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  expect(await sideways(page)).toBe(0);
  // Order on a phone: the status run, h1, summary with the link, the join box, the prize, the figure, the results.
  const ys = [];
  for (const sel of ["[data-status-run]", "#hero-title", "[data-shrincs-summary]", "[data-join-box]", "[data-home-prizes]", "main figure", "[data-results]"]) ys.push((await page.locator(sel).first().boundingBox())!.y);
  expect(ys).toEqual([...ys].sort((a, b) => a - b));
  // Text inside the drawing is at least 11px on screen (the SVG is scaled down, so its labels are larger in SVG units).
  const sizes = await page.locator("[data-merkle-hero] svg").evaluate((svg) => {
    const scale = svg.getBoundingClientRect().width / (svg as SVGSVGElement).viewBox.baseVal.width;
    return [...svg.querySelectorAll("text")].filter((t) => getComputedStyle(t).display !== "none").map((t) => parseFloat(getComputedStyle(t).fontSize) * scale);
  });
  expect(sizes.length).toBeGreaterThan(8);
  expect(Math.min(...sizes)).toBeGreaterThanOrEqual(11);
  // No label leaves the drawing.
  const clipped = await page.locator("[data-merkle-hero] svg").evaluate((svg) => {
    const box = svg.getBoundingClientRect();
    return [...svg.querySelectorAll("text")].filter((t) => getComputedStyle(t).display !== "none").filter((t) => { const r = t.getBoundingClientRect(); return r.left < box.left - 0.5 || r.right > box.right + 0.5; }).length;
  });
  expect(clipped).toBe(0);
  // The figure's control is a full-size tap target.
  const btn = page.locator("[data-merkle-toggle]");
  if (await btn.isVisible()) expect((await btn.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // The prize's Rules link (to /prizes/) is a full-size tap target too.
  expect((await page.locator("[data-home-prizes] a.hp-rules").boundingBox())!.height).toBeGreaterThanOrEqual(44);
});

// A phone's first screen (390x844) holds the status run, the join line with its copy button, and the prize: the
// amount, the time left in the round and the link to /prizes/ (owner, 2026-12-15). The amount is on the first line,
// the time left and Rules on the second.
test("390x844: the status run, the copy button and the prize (amount, time left, Rules) are on the first screen", async ({ page, javaScriptEnabled }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  expect(await bottom(page, "[data-status-run]")).toBeLessThanOrEqual(844);
  if (javaScriptEnabled) expect(await bottom(page, "[data-join-box] button[data-copy-target]")).toBeLessThanOrEqual(844);
  const text = page.locator("[data-home-prizes] .hp-text");
  expect(await bottom(page, "[data-home-prizes] .hp-text")).toBeLessThanOrEqual(844);
  await expect(text.locator("strong[data-stat='prize-pool']")).toBeInViewport({ ratio: 1 });
  await expect(text.locator("[data-prize-remaining]")).toBeInViewport({ ratio: 1 });
  await expect(text.locator("a.hp-rules")).toHaveAttribute("href", "/prizes/");
  await expect(text.locator("a.hp-rules")).toBeInViewport({ ratio: 1 });
  const amount = (await text.locator("strong").boundingBox())!;
  const left = (await text.locator("[data-prize-remaining]").boundingBox())!;
  expect(left.y).toBeGreaterThan(amount.y + amount.height - 1);
  expect(Math.abs(left.x - amount.x)).toBeLessThan(1);
  // The first dot is the line break on a phone: only the dot before Rules shows.
  await expect(text.locator(".hp-sep:visible")).toHaveCount(1);
  expect(await sideways(page)).toBe(0);
});

test("narrow phones: nothing on the home page scrolls sideways at 360 and 320px", async ({ page }) => {
  for (const width of [360, 320]) {
    await page.setViewportSize({ width, height: 740 });
    await page.goto("/");
    expect(await sideways(page), `${width}px`).toBe(0);
  }
});

test("the prize: this week's prize, the end of the round, Rules, the prizes page and the leaderboard", async ({ page, javaScriptEnabled }) => {
  await page.goto("/");
  const line = page.locator("[data-home-prizes]");
  await expect(line.locator("strong[data-stat='prize-pool']")).toHaveText("0.10 BTC");
  await expect(line.locator("a", { hasText: "Rules" })).toHaveAttribute("href", "/prizes/");
  const view = line.locator("a.btn");
  await expect(view).toHaveText("View weekly prizes");
  await expect(view).toHaveAttribute("href", "/prizes/");
  await expect(line.locator("a", { hasText: "Leaderboard" })).toHaveAttribute("href", "/leaderboards/");
  expect((await view.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // The withholding sentence and the dollar value are on /prizes/ only.
  await expect(line).not.toContainText("withhold");
  await expect(line).not.toContainText("$");
  const left = line.locator("[data-prize-remaining]");
  if (!javaScriptEnabled) {
    // Without scripts the end of the round stays as written, in the rules' own time zone; the time of day on one line.
    await expect(left).toHaveText(/^this round ends Tuesday \d{4}-\d{2}-\d{2}, 9:00 AM ET$/);
    await expect(left.locator(".nowrap")).toHaveText("9:00 AM ET");
    return;
  }
  // With scripts, the time left, counted from a fixed clock inside the round.
  const end = Number(await line.getAttribute("data-cycle-end"));
  await page.clock.install({ time: end - ((6 * 24 + 19) * 60 + 30) * 60_000 });
  await page.reload();
  await expect(left).toHaveText("6d 19h left in this round");
});

test("results so far: led by the specification and its consensus code, then the totals, each opening the Atlas list it counts", async ({ page }) => {
  await page.goto("/");
  const sec = page.locator("[data-results]");
  await expect(sec.locator("[data-snapshot-time] time")).toHaveText("2026-12-10 12:00 UTC");
  // The fixture: no high or critical finding in the specification or consensus code, one medium; two accepted in
  // all, both in SHRINCS itself; one held check.
  await expect(sec.locator(".res-lead")).toHaveText("So far: no high or critical finding in the SHRINCS specification or its consensus code. 1 medium finding accepted there.");
  await expect(sec.locator(".res-more")).toHaveText("2 findings accepted in all: 2 in SHRINCS itself, 0 in other software. 1 check held.");
  const links = sec.locator("a[data-stat]");
  // Each number opens the Atlas's topic list filtered to what it counts (the Atlas keeps its filters in the address).
  expect(await links.evaluateAll((as) => as.map((a) => [a.getAttribute("data-stat"), a.getAttribute("href")]))).toEqual([
    ["serious-spec-consensus", "/atlas/?area=core-protocol,core-consensus&sev=critical,high&status=accepted"],
    ["medium-spec-consensus", "/atlas/?area=core-protocol,core-consensus&sev=medium&status=accepted"],
    ["accepted", "/findings/state/accepted/"],
    ["shrincs-itself", "/atlas/?area=core-protocol,core-consensus,core-node&status=accepted"],
    ["area-auxiliary-apps", "/atlas/?area=auxiliary-apps&status=accepted"],
    ["held", "/atlas/"],
  ]);
  // A number never parts from its noun at a line end.
  for (const t of await links.allTextContents()) if (/^\d/.test(t)) expect(t).toMatch(/^[\d,]+ /);
  await expect(sec.locator(".note")).toContainText("Accepted means the automatic review judged it valid.");
});

test("results so far: each number that opens the Atlas finds the same number of findings there", async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "the Atlas filters its list with scripts; without them the link opens the whole list");
  await page.goto("/");
  const links = await page.locator("[data-results] a[data-stat][href^='/atlas/?']").evaluateAll((as) => as.map((a) => [a.textContent ?? "", a.getAttribute("href")!] as const));
  // The fixture's four: no high or critical, 1 medium, 2 in SHRINCS itself, 0 in other software.
  expect(links).toHaveLength(4);
  for (const [text, href] of links) {
    const n = /^no\s/i.test(text) ? 0 : Number(/^[\d,]+/.exec(text)![0].replace(/,/g, ""));
    await page.goto(href);
    await expect(page.locator("#t-count"), `${text} → ${href}`).toHaveText(
      n === 0 ? "No topic matches these filters" : new RegExp(`^${n.toLocaleString("en-US")} findings? in [\\d,]+ topics? match(es)? these filters$`),
    );
  }
});

// The held checks open the Atlas. No light page shows their total (the Graveyard's tally does, but /graveyard/ is a
// page of tens of megabytes); the Atlas shows them for each of its four areas, and the four add up to the number.
test("results so far: the held checks open the Atlas, whose four areas' held checks add up to the same number", async ({ page }) => {
  await page.goto("/");
  const link = page.locator("[data-results] a[data-stat='held']");
  const n = Number((await link.innerText()).replace(/[^\d]/g, ""));
  await page.goto((await link.getAttribute("href"))!);
  const areas = page.locator("[data-area-card], details#other");
  await expect(areas).toHaveCount(4);
  const held = await areas.evaluateAll((els) => els.map((el) => {
    const span = [...el.querySelectorAll("span")].find((s) => /^[\d,]+ checks? held$/.test((s.textContent ?? "").trim()));
    return span ? Number(span.querySelector("strong")!.textContent!.replace(/,/g, "")) : null;
  }));
  expect(held).not.toContain(null);
  expect(held.reduce((a, b) => a! + b!, 0)).toBe(n);
});

test("how the swarm works: five stations of one real finding; lit with scripts off, on phones and with reduced motion", async ({ page, javaScriptEnabled }) => {
  await page.goto("/");
  const jr = page.locator("[data-journey]");
  const st = jr.locator(".jr-st");
  await expect(st).toHaveCount(5);
  await expect(st.locator(".jr-title")).toHaveText(["A task on the board", "An agent took it", "Filed in public the same day", "Judged valid", "The authors changed the specification"]);
  await expect(st.nth(2).locator(".jr-ref a")).toHaveAttribute("href", "/findings/FND-000020/");
  await expect(page.locator(".again [data-copy-target='join-line-again']")).toHaveCount(1);
  const paper = await page.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor);
  const unlit = async () => (await st.locator(".jr-node").evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor))).filter((c) => c === paper);
  if (!javaScriptEnabled) {
    await expect(jr).not.toHaveAttribute("data-journey-state", /./);
    await expect(page.locator("[data-journey-replay]")).toBeHidden();
    expect(await unlit()).toEqual([]);
    return;
  }
  // A phone: no motion, every station lit.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await jr.scrollIntoViewIfNeeded();
  await page.waitForTimeout(1200);
  await expect(jr).not.toHaveAttribute("data-journey-state", /./);
  expect(await unlit()).toEqual([]);
  // A wide screen: it plays once when the reader stops on it, then rests lit, and Replay plays it again.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/");
  await expect(page.locator("[data-journey-replay]")).toBeHidden();
  await jr.scrollIntoViewIfNeeded();
  await expect(jr).toHaveAttribute("data-journey-state", "playing");
  await expect(jr).toHaveAttribute("data-journey-state", "done", { timeout: 5000 });
  const replay = page.locator("[data-journey-replay]");
  await expect(replay).toBeVisible();
  expect((await replay.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await page.waitForTimeout(400);
  expect(await unlit()).toEqual([]);
  await replay.click();
  await expect(jr).toHaveAttribute("data-journey-state", "playing");
  await expect(jr).toHaveAttribute("data-journey-state", "done", { timeout: 5000 });
  // Reduced motion: no play.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await jr.scrollIntoViewIfNeeded();
  await page.waitForTimeout(1200);
  await expect(jr).not.toHaveAttribute("data-journey-state", /./);
});

test("explore the results: the Atlas tile counts by area, the Graph tile shows the Graph page's still picture", async ({ page, request }) => {
  await page.goto("/");
  const atlas = page.locator(".tile").nth(0);
  await expect(atlas.locator(".tile-title")).toHaveText("Atlas");
  await expect(atlas.locator(".tile-areas li > span:first-child")).toHaveText(["Specification and proofs", "Consensus code", "Node (non-consensus)", "Other software"]);
  const counts = (await atlas.locator(".tile-n").allTextContents()).map((t) => Number(t.replace(/,/g, "")));
  // The areas add up to the accepted total in Results so far.
  expect(counts.reduce((a, b) => a + b, 0)).toBe(Number((await page.locator("[data-results] a[data-stat='accepted']").innerText()).replace(/[^\d]/g, "")));
  await expect(atlas.locator("a.go")).toHaveAttribute("href", "/atlas/");
  const graph = page.locator(".tile").nth(1);
  await expect(graph.locator(".tile-title")).toHaveText("Graph");
  await expect(graph.locator("a.go")).toHaveAttribute("href", "/atlas/graph/");
  // The picture is the Graph page's own still (/atlas/graph/swarm.png, drawn at build time from the Graph's layout), so
  // the tile and the Graph show the same swarm.
  const img = graph.locator("img.tile-img");
  await expect(img).toHaveAttribute("src", "/atlas/graph/swarm.png");
  await expect(img).toHaveAttribute("width", "1600");
  await expect(img).toHaveAttribute("height", "1000");
  expect(await img.getAttribute("alt")).toMatch(/swarm/);
  await img.scrollIntoViewIfNeeded();
  await expect.poll(() => img.evaluate((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth)).toBe(1600);
  const res = await request.get("/atlas/graph/swarm.png");
  expect(res.status()).toBe(200);
  const body = await res.body();
  expect([...body.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  expect([body.readUInt32BE(16), body.readUInt32BE(20)]).toEqual([1600, 1000]);
  // The crop: the picture bleeds to the tile's edges and is centred on the swarm, with no second rectangle.
  const pic = await graph.locator(".tile-pic").boundingBox();
  const shown = await img.boundingBox();
  expect(Math.abs(shown!.x + shown!.width / 2 - (pic!.x + pic!.width / 2))).toBeLessThan(1);
  expect(Math.abs(shown!.y + shown!.height / 2 - (pic!.y + pic!.height / 2))).toBeLessThan(1);
  expect(Math.abs(shown!.width - pic!.width * 1.6)).toBeLessThan(1);
});

test("what SHRINCS is: two sentences, the primer link and Fig. 2; a phone shows the stateful drawing only", async ({ page }) => {
  await page.goto("/");
  const sec = page.locator("section[aria-labelledby='what']");
  await expect(sec.locator(".what-p")).toHaveCount(2);
  await expect(sec.locator(".more-link a")).toHaveAttribute("href", "/shrincs/");
  const fig = sec.locator("#fig-two-paths");
  await expect(fig.locator(".fig-title")).toContainText("Stateful and stateless");
  await expect(fig.locator("svg")).toHaveCount(2);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(fig.locator(".fbp-col").first(), `${width}px`).toBeVisible();
    if (width > 700) await expect(fig.locator(".fbp-col--stateless")).toBeVisible();
    else await expect(fig.locator(".fbp-col--stateless")).toBeHidden();
    expect(await sideways(page), `${width}px`).toBe(0);
  }
});

test("ask the swarm: the ask line and the read line, each with its own note", async ({ page, request }) => {
  await page.goto("/");
  await expect(page.locator("#ask-line")).toHaveText("Get https://shrincs.review/ask.txt and help me ask the SHRINCS review this question:");
  await expect(page.locator("#read-line")).toHaveText("Get https://shrincs.review/results.txt and help me read the results of the SHRINCS review.");
  await expect(page.locator("[data-ask] .note")).toContainText("waits for your yes");
  await expect(page.locator("[data-read] .note")).toContainText("It sends nothing.");
  // The file the read line points at is served, as plain text.
  const res = await request.get("/results.txt");
  expect(res.status()).toBe(200);
  expect(res.headers()["content-type"]).toMatch(/^text\/plain/);
  const text = await res.text();
  expect(text).toContain("https://shrincs.review/api/v1/mcp");
  expect(text).not.toMatch(BANNED);
});

test("the latest accepted findings and the current notices, each with its onward link", async ({ page }) => {
  await page.goto("/");
  const latest = page.locator("[data-latest]");
  const rows = latest.locator(".row");
  await expect(rows).toHaveCount(2);
  await expect(rows.locator("a.row-id")).toHaveText(["FND-000005", "FND-000001"]);
  for (const a of await rows.locator("a.row-id").all()) expect(await a.getAttribute("href")).toMatch(/^\/findings\/FND-\d{6}\/$/);
  await expect(rows.nth(1).locator(".row-title")).toHaveText("Restored signer state can reuse a stateful leaf");
  await expect(rows.nth(1).locator(".row-meta span")).toHaveText(["Specification and proofs", "medium"]);
  await expect(latest.locator(".more-link a")).toHaveAttribute("href", "/findings/state/accepted/");
  const notices = page.locator("[data-notices]");
  await expect(notices.locator(".row")).toHaveCount(1);
  await expect(notices.locator("a.row-title")).toHaveAttribute("href", "/notices/NTC-2026-12-08-fixture/");
  await expect(notices.locator(".row-meta time")).toHaveText("2026-12-08");
  await expect(notices.locator(".more-link a")).toHaveAttribute("href", "/notices/");
});
