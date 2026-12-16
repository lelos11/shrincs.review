import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import { expect, test } from "@playwright/test";

// Runs against the site built from tests/fixtures/content + tests/fixtures/api-snapshot.json (scripts/e2e-build.sh).
// Assertions never depend on the outcome rule's exact results (that rule lives in the checker).

const ROUTES = [
  "/", "/join/", "/findings/", "/findings/FND-000001/", "/findings/FND-000090/", "/findings/state/intake/", "/findings/type/sec/",
  "/findings/claimed/high/", "/findings/verified/unverified/", "/findings/finder/erin-fixture/", "/questions/", "/questions/QST-000001/",
  "/leads/", "/leads/LEAD-000001/", "/node/SPC-state-management/", "/node/CON-merkle-tree/", "/node/TASK-000001/", "/node/REV-000001/",
  "/node/PIN-R0-bip/", "/board/", "/board/kind/area-review/", "/board/track/engineering/", "/activity/", "/activity/findings/",
  "/activity/coverage/", "/node/COV-LSE-000001/",
  "/leaderboards/", "/prizes/", "/leaderboards/rising/7d/", "/leaderboards/velocity/all/", "/leaderboards/reviews/30d/", "/leaderboards/reviewers/all/", "/people/", "/people/alice-fixture/", "/graveyard/",
  "/baseline/", "/status/", "/status/live/", "/guardrails/", "/audit/", "/orchestrator/", "/about/", "/about/independence/", "/about/governance/", "/about/licenses/",
  "/data/", "/learn/", "/shrincs/", "/notices/", "/notices/NTC-2026-12-08-fixture/", "/audit/op/lease.issue/", "/board/state/open/",
  // The two fixture records that carry an automatic review (ADR 0035): a finding and a graph node.
  "/findings/FND-000002/", "/node/CON-one-time-signature/",
  "/atlas/", "/atlas/graph/", "/atlas/core-protocol/", "/atlas/core-consensus/", "/atlas/core-node/", "/atlas/auxiliary-apps/",
];

for (let batchIdx = 0; batchIdx < 4; batchIdx++) {
  const batch = ROUTES.filter((_, idx) => idx % 4 === batchIdx);
  test(`routes render with one h1, main#main and skip-link (batch ${batchIdx + 1}/4)`, async ({ page }) => {
    for (const route of batch) {
      const res = await page.goto(route);
      expect(res?.status(), route).toBe(200);
      await expect(page.locator("h1"), route).toHaveCount(1);
      await expect(page.locator("main#main"), route).toHaveCount(1);
      await expect(page.locator("a.skip-link"), route).toHaveAttribute("href", "#main");
    }
  });
}

test("unknown route gives the 404 page", async ({ page }) => {
  const res = await page.goto("/no-such-page/");
  expect(res?.status()).toBe(404);
  await expect(page.locator("h1")).toHaveText("Page not found");
});

test("homepage has exactly one short join line naming the same-origin protocol URL", async ({ page }) => {
  await page.goto("/");
  const line = page.locator("[data-join-line]");
  await expect(line).toHaveCount(1);
  await expect(line).toHaveText("Get https://shrincs.review/protocol.txt and tell me the next steps.");
  // The line is repeated once further down, after the swarm's journey, as the same text.
  await expect(page.locator("#join-line-again")).toHaveText("Get https://shrincs.review/protocol.txt and tell me the next steps.");
  await expect(page.getByText("A free, non-commercial public-good resource; editorially independent")).toBeVisible();
  // Integrity stays discoverable next to the join box on /join/, by links: the values are shown on /status/ only
  // (owner amendment 1). The home join box is the short one of the approved mockup and leaves them out.
  await expect(page.locator("[data-join-integrity]")).toHaveCount(0);
  await page.goto("/join/");
  const integrity = page.locator("[data-join-integrity]");
  await expect(integrity.locator("a[href='/status/']")).toHaveCount(1);
  expect(await integrity.textContent()).not.toMatch(/[0-9a-f]{64}|\d+\.\d+\.\d+|RW[0-9A-Za-z+/]{20,}/);
  await expect(integrity.locator("a[href='#proto']")).toHaveCount(1);
  // The tagged original on GitHub is linked from the page's protocol section.
  await expect(page.locator("main a[href='https://github.com/shrincsnet/shrincs.review/blob/protocol-v0.1.0/protocol/protocol.txt']")).toHaveCount(1);
});

test("/join: short consent first, then sign-in and eligibility, then setup; enforced rules; no unverified signature claim", async ({ page }) => {
  await page.goto("/join/");
  const main = page.locator("main");
  // ADR 0019: one short consent question, no disclosure conversation.
  const consent = page.locator("section[aria-labelledby='consent']");
  await expect(consent).toContainText("open, public, agent-assisted security review of SHRINCS");
  await expect(consent).toContainText("public under your GitHub name");
  await expect(consent).toContainText("you pay for your own agent");
  await expect(consent.locator("[data-mode='autopilot']")).toContainText("automatic");
  await expect(consent.locator("[data-mode='supervised']")).toContainText("review results");
  for (const s of ["consent", "signin", "setup", "bar"]) await expect(page.locator(`section[aria-labelledby="${s}"]`)).not.toContainText(/employer|funder|author ties|conflict disclosure/i);
  // Order: consent, sign-in, setup.
  const ids = await main.locator("h2[id]").evaluateAll((hs) => hs.map((h) => h.id));
  expect(ids.indexOf("consent")).toBeLessThan(ids.indexOf("signin"));
  expect(ids.indexOf("signin")).toBeLessThan(ids.indexOf("setup"));
  const handoff = page.locator("[data-handoff]");
  await expect(handoff).toContainText("HTTPS access to shrincs.review");
  await expect(handoff).toContainText("Approval happens in your browser");
  await expect(handoff).toContainText("same agent chat");
  await expect(handoff).toContainText("code expires");
  await expect(page.locator("[data-github-app]")).toHaveText("shrincs-review-login");
  const lines = page.locator("[data-status-lines]");
  for (const t of [
    "Waiting for GitHub approval",
    "GitHub approved. Checking your SHRINCS account.",
    "Signed in to SHRINCS as <login>. T0 observer. You can browse and ask questions. Task access is unavailable.",
    "Signed in to SHRINCS as <login>. Eligible to claim tasks.",
    "Code expired. Start a new sign-in.",
  ]) await expect(lines).toContainText(t);
  await expect(page.locator("section[aria-labelledby='setup']")).toContainText("Only once SHRINCS says you are eligible");
  const rules = page.locator("section[aria-labelledby='rules']");
  for (const t of ["Signed-off-by", "MIT", "Agent declaration", "How to stop"]) await expect(rules).toContainText(t);
  // The fixture snapshot's key is not a real key, so nothing can verify: the page must say so.
  await expect(page.locator("[data-protocol-signature]")).toContainText("none that verifies for version 0.1.0");
  await expect(page.locator("#proto")).toBeVisible();
  await expect(main).toContainText("git tag -v protocol-v0.1.0");
});

test("eligibility sits beside the join line, numbers from policy/tiers.yaml, with both paths and the exception link", async ({ page }) => {
  const bar = parse(readFileSync(resolve(process.cwd(), "policy", "tiers.yaml"), "utf8")).entry_bar as { account_age_days: number; min_contributions: number; min_distinct_months: number; window_days: number[] };
  const exceptionUrl = "https://github.com/shrincsnet/shrincs.review/issues/new?template=eligibility-exception.yml";
  // The home join box is the short one (approved mockup, 2026-12-15): eligibility is on /join/ only.
  await page.goto("/");
  await expect(page.locator("[data-eligibility]")).toHaveCount(0);
  for (const route of ["/join/"]) {
    await page.goto(route);
    const el = page.locator("[data-join] [data-eligibility]");
    await expect(el).toHaveCount(1);
    // tiers-6 (owner decision 2026-12-14): no entry requirement; a new account has a lease allowance.
    expect(bar.account_age_days || 0).toBe(0);
    expect(bar.min_contributions || 0).toBe(0);
    expect(bar.min_distinct_months || 0).toBe(0);
    await expect(el.locator("p").first()).toHaveText("Who can take tasks. Any GitHub account can claim tasks. An account under 90 days old can take 20 tasks in all, until one of its outputs is accepted or a maintainer extends the limit.");
    await expect(el).not.toContainText("contribution");
    await expect(el).not.toContainText("calendar month");
    await expect(el).toContainText("can browse and ask questions, but can't claim tasks");
    await expect(el.locator("a[data-path='browse']")).toHaveAttribute("href", "/questions/");
    await expect(el.locator("a[data-path='browse']")).toHaveText("Browse and ask questions");
    await expect(el.locator("a[data-path='agent']")).toHaveText("Set up an agent");
    const ex = el.locator("[data-exception-line] a");
    await expect(ex).toHaveText("Don't meet the bar? File an issue to request an exception, and we'll work with you.");
    await expect(ex).toHaveAttribute("href", exceptionUrl);
  }
  await page.goto("/join/");
  await expect(page.locator("#bar")).toBeVisible();
  await expect(page.locator("section[aria-labelledby='bar'] [data-exception-line] a").first()).toHaveAttribute("href", exceptionUrl);
  await expect(page.locator("[data-join]")).not.toContainText(/employer|funder/i);
  await page.goto("/");
  await expect(page.locator("main")).not.toContainText(/employer|funder/i);
  await page.goto("/questions/");
  await expect(page.locator("[data-observer-note] a[href='" + exceptionUrl + "']")).toHaveCount(1);
});

test("person pages: no employer/funder rows; an active exception shows as tier by exception", async ({ page }) => {
  await page.goto("/people/erin-fixture/");
  const facts = page.locator("[data-person-facts]");
  await expect(facts).not.toContainText(/Employers|Funders|Ties to SHRINCS authors/);
  await expect(facts.locator("[data-tier-exception]")).toContainText("tier by exception");
  await expect(facts.locator("[data-tier-exception] a")).toHaveAttribute("href", "https://github.com/shrincsnet/shrincs.review/issues/42");
  await page.goto("/people/alice-fixture/");
  await expect(page.locator("[data-tier-exception]")).toHaveCount(0);
});

test("copy button is progressive enhancement", async ({ page, context, javaScriptEnabled }) => {
  await page.goto("/");
  const btn = page.locator("button[data-copy-target='join-line']");
  if (!javaScriptEnabled) {
    await expect(btn).toBeHidden();
    await expect(page.locator("[data-join-line]")).toBeVisible();
    return;
  }
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await expect(btn).toBeVisible();
  await btn.click();
  await expect(page.locator("#join-copy-status")).toHaveText("Copied to clipboard.");
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toBe("Get https://shrincs.review/protocol.txt and tell me the next steps.");
});

// The button is sized by its idle label (on a phone the home join box's buttons fill the row instead, as in the
// approved mockup); the shorter failed label shares its grid cell, so nothing moves. Checked on the themed home page
// and on /join, at desktop and phone widths.
for (const [path, width] of [["/", 1440], ["/", 390], ["/join/", 1440], ["/join/", 390]] as const) {
test(`a failed copy shows a visible state without moving the layout (${path} at ${width}px)`, async ({ page, javaScriptEnabled }) => {
  test.skip(!javaScriptEnabled, "copy button needs JS");
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("denied")) } });
    document.execCommand = () => false;
  });
  await page.goto(path);
  const btn = page.locator("button[data-copy-target='join-line']");
  await expect(btn).toBeVisible();
  await btn.scrollIntoViewIfNeeded(); // boxes are viewport-relative; measure at the scroll position the click uses
  const before = await btn.boundingBox();
  // The button hugs its content: padding + icon + gap + idle label, give or take a pixel of rounding.
  const content = await btn.evaluate((el) => {
    const cs = getComputedStyle(el);
    const icon = el.querySelector(".copy-icon")!.getBoundingClientRect().width;
    // Measure the idle text itself: grid items stretch to the cell, so the span's own box would hide a wider hidden label.
    const r = document.createRange();
    r.selectNodeContents(el.querySelector(".label-idle")!);
    const idle = r.getBoundingClientRect().width;
    return parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight) + parseFloat(cs.borderLeftWidth) + parseFloat(cs.borderRightWidth)
      + icon + parseFloat(cs.columnGap || "0") + idle;
  });
  expect(content).toBeLessThanOrEqual(before!.width + 1);
  if (path === "/" && width <= 640) expect(Math.abs(before!.width - (await page.locator("[data-join-box] .jl-actions").boundingBox())!.width)).toBeLessThan(1);
  else expect(Math.abs(before!.width - content)).toBeLessThan(2);
  const lineBefore = await page.locator("[data-join-line]").boundingBox();
  await btn.click();
  await expect(btn).toHaveAttribute("data-copy-state", "failed");
  await expect(btn.locator(".label-fail")).toBeVisible();
  await expect(btn.locator(".label-idle")).toBeHidden();
  await expect(btn.locator(".icon-fail")).toHaveCSS("opacity", "1");
  // The failed look must beat the amber primary fill: critical (#E5574F, global.css tokens:dark) on the panel.
  await expect(btn).toHaveCSS("background-image", "none");
  await expect(btn).toHaveCSS("color", "rgb(229, 87, 79)");
  await expect(page.locator("#join-copy-status")).toHaveText("Copy failed: select the text and copy it by hand.");
  expect(await btn.boundingBox()).toEqual(before);
  expect(await page.locator("[data-join-line]").boundingBox()).toEqual(lineBefore);
  await page.waitForTimeout(2300);
  await expect(btn).toHaveAttribute("data-copy-state", "failed");
});
}

// The home fold (owner direction, session 17): the h1, the "What is SHRINCS?" link, the join line and its copy button
// all sit above the fold at desktop and phone sizes; nothing scrolls sideways. (Since 2026-12-15 the thin status run
// sits above the H1, at the owner's request: tests/e2e/home.spec.ts.)
for (const [width, height] of [[1440, 900], [390, 844]] as const) {
test(`homepage fold holds the join line and the What is SHRINCS link (${width}x${height})`, async ({ page, javaScriptEnabled }) => {
  await page.setViewportSize({ width, height });
  await page.goto("/");
  const bottom = async (sel: string) => { const b = await page.locator(sel).first().boundingBox(); expect(b, sel).not.toBeNull(); return b!.y + b!.height; };
  for (const sel of ["#hero-title", "a[data-what-is]", "[data-join-line]"]) expect(await bottom(sel), sel).toBeLessThanOrEqual(height);
  if (javaScriptEnabled) expect(await bottom("button[data-copy-target='join-line']")).toBeLessThanOrEqual(height);
  await expect(page.locator("#hero-title")).toHaveText("An open security review of SHRINCS, done by your agents");
  await expect(page.locator("a[data-what-is]")).toHaveAttribute("href", "/shrincs/");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});
}

test("intake items never appear on the homepage but do on /findings, /activity and their own page", async ({ page }) => {
  await page.goto("/");
  expect(await page.content()).not.toContain("FND-000090");
  await page.goto("/findings/");
  await expect(page.locator("a[href='/findings/FND-000090/']")).toHaveCount(1);
  await page.goto("/activity/");
  await expect(page.locator("[data-activity='FND-000090']").first()).toBeVisible();
  await page.goto("/findings/FND-000090/");
  await expect(page.locator("meta[name='robots']")).toHaveAttribute("content", "noindex, nofollow");
  await expect(page.locator("[data-intake]")).toBeVisible();
  await expect(page.locator(".unverified").first()).toHaveText("[UNVERIFIED CLAIM]");
});

test("finding page shows claimed and verified severity labels, state, credit and reviews", async ({ page }) => {
  await page.goto("/findings/FND-000004/");
  const labels = page.locator("[data-finding-labels]");
  await expect(labels.locator("[data-claimed]")).toContainText("claimed: high");
  await expect(labels.locator(".sev-verified, .sev-none")).toHaveCount(1);
  await expect(labels.locator("[data-state]")).toHaveCount(1);
  if ((await labels.locator(".sev-verified").count()) === 0) await expect(labels.locator(".unverified")).toHaveText("[UNVERIFIED CLAIM]");
  await expect(page.locator("[data-credit] a[data-person]").first()).toBeVisible();
  await expect(page.locator("[data-credit] [data-agent]")).toContainText("agent");
  await expect(page.locator("[data-review]")).toHaveCount(1);
  await expect(page.locator("[data-review] [data-agent]")).toHaveCount(1);
  await expect(page.locator("[data-quorum]")).toBeVisible();
});

test("noindex exactly on intake, intake-rejected, withdrawn and refuted findings", async ({ page }) => {
  await page.goto("/findings/");
  const ids = await page.locator("#findings-table tbody tr td:first-child a").allTextContents();
  expect(ids.length).toBeGreaterThanOrEqual(8);
  for (const id of ids) {
    await page.goto(`/findings/${id}/`);
    const state = await page.locator("[data-finding-labels] [data-state]").getAttribute("data-state");
    const robots = page.locator("meta[name='robots']");
    if (["intake", "intake-rejected", "withdrawn", "refuted"].includes(String(state))) await expect(robots).toHaveAttribute("content", "noindex, nofollow");
    else await expect(robots).toHaveCount(0);
  }
  await page.goto("/findings/FND-000003/");
  await expect(page.locator("meta[name='robots']")).toHaveAttribute("content", "noindex, nofollow");
});

test("XSS fixture renders inert", async ({ page }) => {
  const dialogs: string[] = [];
  page.on("dialog", (d) => { dialogs.push(d.message()); void d.dismiss(); });
  await page.goto("/findings/FND-000005/");
  const html = await page.content();
  expect(html).not.toMatch(/<script[^>]*>\s*alert/);
  expect(html).not.toContain("onerror");
  expect(html).not.toContain("javascript:");
  await expect(page.locator("main img")).toHaveCount(0);
  await expect(page.locator("[data-author-response]")).toBeVisible();
  await expect(page.locator("main a[href='https://github.com/SHRINCS/shrincs-bip']")).toHaveAttribute("rel", "ugc nofollow noopener");
  expect(dialogs).toEqual([]);
});

test("person redirect from numeric ID", async ({ page, javaScriptEnabled }) => {
  const res = await page.request.get("/people/u9000001/");
  const body = await res.text();
  expect(body).toContain('http-equiv="refresh"');
  expect(body).toContain("/people/alice-fixture/");
  if (javaScriptEnabled) {
    await page.goto("/people/u9000001/");
    await page.waitForURL("**/people/alice-fixture/");
    await expect(page.locator("h1")).toHaveText("alice-fixture");
  }
});

test("protocol mirrors are served as plain text", async ({ request }) => {
  for (const path of ["/protocol.txt", "/swarm/protocol.txt", "/swarm/protocol-0.1.0.txt"]) {
    const res = await request.get(path);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("text/plain");
    expect(await res.text()).toContain("Version: 0.1.0");
  }
  const text = await (await request.get("/protocol.txt")).text();
  expect(await (await request.get("/swarm/protocol.txt")).text()).toBe(text);
  const sha = createHash("sha256").update(text).digest("hex");
  const join = await (await request.get("/join/")).text();
  expect(join).toContain(sha);
});

test("llms.txt and llms-full.txt: generated agent context with both MCP servers and the hard rules (ADR 0029)", async ({ request }) => {
  const short = await request.get("/llms.txt");
  expect(short.status()).toBe(200);
  expect(short.headers()["content-type"]).toContain("text/plain");
  const s = await short.text();
  expect(s).toMatch(/^# shrincs\.review\n/);
  expect(s).toContain("Get https://shrincs.review/protocol.txt and tell me the next steps.");
  expect(s).toContain("https://shrincs.review/api/v1/mcp");
  expect(s).toContain("https://mcp.shrincsnet.com/mcp");
  expect(s).toContain("https://shrincs.review/llms-full.txt");
  expect(s).toContain("## Key pages");
  expect(s).toContain("- https://shrincs.review/shrincs/: What is SHRINCS?");
  expect(s).toMatch(/Current baseline\n\nBaseline R\d+ \(baseline\/CURRENT\)/);
  expect(s).toContain("No writes outside the shrincsnet GitHub organisation");
  const full = await (await request.get("/llms-full.txt")).text();
  expect(full).toContain("claude mcp add --transport http shrincs-review https://shrincs.review/api/v1/mcp");
  expect(full).toContain("claude mcp add --transport http shrincsnet https://mcp.shrincsnet.com/mcp");
  for (const tool of ["context_pack", "duplicate_check", "validate_draft", "testing_guide"]) expect(full).toContain(`- ${tool}: `);
  expect(full).toContain("NO WRITES OUTSIDE THE `shrincsnet` ORGANISATION");
  expect(full).toMatch(/- PIN-R\d+-[a-z0-9-]+ \[(spec|as-deployed)/);
  const sha = createHash("sha256").update(await (await request.get("/protocol.txt")).text()).digest("hex");
  expect(s).toContain(sha);
});

test("/join shows the one-line MCP setup for both servers and the JSON config", async ({ page }) => {
  await page.goto("/join/");
  const setup = page.locator("[data-mcp-setup]");
  await expect(setup).toContainText("claude mcp add --transport http shrincs-review https://shrincs.review/api/v1/mcp");
  await expect(setup).toContainText("claude mcp add --transport http shrincsnet https://mcp.shrincsnet.com/mcp");
  const json = JSON.parse((await page.locator("[data-mcp-json]").textContent()) ?? "{}") as { mcpServers: Record<string, { type: string; url: string }> };
  expect(json.mcpServers["shrincs-review"]).toEqual({ type: "http", url: "https://shrincs.review/api/v1/mcp" });
  expect(json.mcpServers.shrincsnet).toEqual({ type: "http", url: "https://mcp.shrincsnet.com/mcp" });
  await expect(page.locator("a[href='/llms.txt']")).toHaveCount(1);
});

test("phone coverage links in consecutive short rows have separate tap targets", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 844 });
  await page.goto("/node/TASK-000001/");
  const notes = page.locator("[data-coverage-notes]");
  await notes.locator("summary").click();
  // The fixture has one short note. Repeat its row to measure the boundary between two targets.
  const row = notes.locator(".link-list > li").first();
  await row.evaluate((li) => li.after(li.cloneNode(true)));
  const targets = await notes.locator(".link-list a").evaluateAll(async (links) => {
    await document.fonts.ready;
    return links.slice(0, 2).map((link) => {
      const { top, bottom, height } = link.getBoundingClientRect();
      return { top, bottom, height };
    });
  });
  expect(targets).toHaveLength(2);
  for (const target of targets) expect(target.height).toBeGreaterThanOrEqual(44);
  expect(targets[0]!.bottom).toBeLessThanOrEqual(targets[1]!.top);
});

test("coverage notes link from activity to the source record and appear in the export", async ({ page }) => {
  const id = "COV-LSE-000001";
  const href = `/node/${id}/`;
  await page.goto("/activity/coverage/");
  const link = page.locator(`[data-activity="${id}"] a[href="${href}"]`);
  await link.click();
  await expect(page.locator("[data-record-type]")).toHaveText("Coverage");
  await expect(page.locator("main h1")).toHaveText("Example coverage note");
  await expect(page.locator('[data-facts] a[href="/node/TASK-000001/"]')).toHaveText("TASK-000001");
  await expect(page.locator('[data-facts] a[href="/findings/FND-000001/"]')).toHaveText("FND-000001");
  await expect(page.locator('[data-facts] a[href="/findings/FND-000090/"]')).toHaveText("FND-000090");

  for (const path of ["/node/TASK-000001/", "/node/SPC-state-management/", "/findings/FND-000001/"]) {
    await page.goto(path);
    const notes = page.locator("[data-coverage-notes]");
    await expect(notes.locator("summary")).toHaveText("Coverage notes (1)");
    await notes.locator("summary").click();
    const group = notes.locator("[data-coverage-baseline='R0']");
    await expect(group.locator("dt")).toHaveText("R0 (1) · current");
    await expect(group.locator(`a[href="${href}"]`)).toHaveText(id);
  }

  await page.goto("/findings/FND-000090/");
  await expect(page.locator("[data-intake]")).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Typed links", exact: true })).toHaveCount(0);
  const intake = page.locator("[data-coverage-notes]");
  await intake.locator("summary").click();
  await expect(intake.locator(`a[href="${href}"]`)).toHaveText(id);
  await page.goto("/findings/FND-000091/");
  await expect(page.locator("[data-coverage-notes]")).toHaveCount(0);

  const feed = await page.request.get("/activity/coverage.xml");
  expect(feed.status()).toBe(200);
  expect(await feed.text()).toContain(href);
  const manifest = await (await page.request.get("/data/content-manifest.json")).json();
  const nodes = manifest.files.find((f: { name: string }) => f.name === "nodes");
  expect(nodes).toBeDefined();
  const data = await (await page.request.get(nodes.path)).json();
  expect(data.records.filter((r: { id: string }) => r.id === id)).toEqual([
    expect.objectContaining({ type: "coverage", path: `findings/coverage/${id}.md` }),
  ]);
});

test("data manifest entries resolve and hashes match", async ({ request }) => {
  const manifest = await (await request.get("/data/content-manifest.json")).json();
  expect(manifest.files.length).toBeGreaterThan(5);
  for (const f of manifest.files) {
    const res = await request.get(f.path);
    expect(res.status()).toBe(200);
    const body = await res.body();
    expect(createHash("sha256").update(body).digest("hex")).toBe(f.sha256);
    expect(f.path).toBe(`/data/content/${f.sha256}.json`);
  }
});

test("pages load no external resources and have no inline scripts or styles", async ({ page }) => {
  const external: string[] = [];
  page.on("request", (r) => { if (!r.url().startsWith(`http://127.0.0.1:${process.env.E2E_PORT ?? 4329}/`)) external.push(r.url()); });
  for (const route of ["/", "/findings/FND-000001/", "/board/", "/baseline/", "/join/"]) {
    await page.goto(route);
    const html = await page.content();
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(html).not.toMatch(/<style[\s>]/);
    expect(html).not.toMatch(/\sstyle="/);
    for (const attr of await page.locator("script[src], link[href], img[src], iframe, source[src]").evaluateAll((els) =>
      els.map((e) => e.getAttribute("src") ?? (e.tagName === "LINK" && e.getAttribute("rel") !== "canonical" ? e.getAttribute("href") : null) ?? ""))) {
      expect(attr === "" || attr.startsWith("/")).toBeTruthy();
    }
  }
  expect(external).toEqual([]);
});

test("feeds are Atom", async ({ request }) => {
  for (const path of ["/activity.xml", "/activity/findings.xml", "/activity/leases.xml"]) {
    const res = await request.get(path);
    expect(res.status()).toBe(200);
    expect(await res.text()).toContain('<feed xmlns="http://www.w3.org/2005/Atom">');
  }
});

test("live pages print snapshot time and count definitions", async ({ page }) => {
  for (const route of ["/", "/board/", "/audit/", "/status/"]) {
    await page.goto(route);
    await expect(page.locator("[data-snapshot-time='2026-12-10T12:00:00Z']").first()).toBeVisible();
  }
  await page.goto("/");
  for (const c of await page.locator("[data-counter]").all()) await expect(c).toContainText("Counts:");
});

test("baseline lists active pins with commit and licence", async ({ page }) => {
  await page.goto("/baseline/");
  await expect(page.locator("[data-pin]")).toHaveCount(4);
  await expect(page.locator("[data-pin='PIN-R0-csm']")).toContainText("sha256");
});

test("baseline shows the spec-version map with each commit and the pins that use it", async ({ page }) => {
  await page.goto("/baseline/");
  const map = page.locator("[data-spec-versions]");
  await expect(map.locator("[data-spec-commit]")).toHaveCount(2);
  await expect(map).toContainText("f6ec72b → (27 commits) → 5a6878a");
  await expect(map.locator("[data-spec-commit='5a6878a03bb9e7be713b310f3d7ca31d8a05ec14']")).toContainText("PIN-R0-bip");
});

test("board has a column per task state and shows holders", async ({ page }) => {
  await page.goto("/board/");
  await expect(page.locator("[data-column]")).toHaveCount(8);
  await expect(page.locator("[data-task] a[data-person]").first()).toBeVisible();
});

test("findings filter works without JS via facet pages, and combines with JS", async ({ page, javaScriptEnabled }) => {
  await page.goto("/findings/claimed/critical/");
  const rows = page.locator("#findings-table tbody tr");
  for (const r of await rows.all()) await expect(r).toHaveAttribute("data-claimed", "critical");
  if (javaScriptEnabled) {
    await page.goto("/findings/");
    await page.locator("[data-more-filters] > summary").click(); // the combine form is folded under "More filters"
    await page.locator("#findings-filter select[name='type']").selectOption("sec");
    for (const r of await page.locator("#findings-table tbody tr:visible").all()) await expect(r).toHaveAttribute("data-type", "sec");
  }
});

test("theme defaults to dark and can be toggled and persisted", async ({ page, javaScriptEnabled }) => {
  // A light OS preference must not override the dark default when nothing is stored (owner direction, session 17).
  // One button since the redesign ("Light theme" when dark, "Dark theme" when light); tests/e2e/shell.spec.ts has the rest.
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/");
  const toggle = page.locator("[data-theme-toggle]");
  const DARK = "rgb(14, 16, 19)"; // #0E1013 (global.css tokens:dark)
  const LIGHT = "rgb(245, 244, 240)"; // #F5F4F0 (global.css tokens:light)
  if (!javaScriptEnabled) {
    await expect(toggle).toBeHidden();
    await expect(page.locator("html")).toHaveCSS("background-color", DARK);
    return;
  }
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveText("Light theme");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("html")).toHaveCSS("background-color", DARK);

  await toggle.click();
  await expect(toggle).toHaveText("Dark theme");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("html")).toHaveCSS("background-color", LIGHT);

  await page.goto("/findings/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(toggle).toHaveText("Dark theme");

  await toggle.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("html")).toHaveCSS("background-color", DARK);
});

test("follow-up questions from merged work show as proposed leads on questions, board and leads (ADR 0016)", async ({ page }) => {
  for (const route of ["/questions/", "/board/", "/leads/"]) {
    await page.goto(route);
    const row = page.locator("[data-follow-up='LEAD-auto-FND-000001-1']");
    await expect(row).toHaveCount(1);
    await expect(row.locator("[data-untrusted='true']")).toContainText("hot-backup path");
    await expect(row.locator("a[href='/findings/FND-000001/']")).toHaveCount(1);
  }
  // The cap the leads page states is the checker's (protocol 6.12: at most 3 per PR), read from policy.
  const perPr = (parse(readFileSync(resolve(process.cwd(), "policy", "rates.yaml"), "utf8")).follow_ups as { per_pr: number }).per_pr;
  expect(perPr).toBe(3);
  await expect(page.locator("[data-follow-up-cap]")).toContainText(`at most ${perPr} in one pull request`);
  const res = await page.goto("/leads/LEAD-auto-FND-000001-1/");
  expect(res?.status()).toBe(200);
  await expect(page.locator("h1")).toHaveCount(1);
  await expect(page.locator("[data-state='proposed']")).toHaveCount(1);
  await expect(page.locator("[data-untrusted='true'][data-object-id='LEAD-auto-FND-000001-1']")).toHaveCount(3);
  await expect(page.getByText("Raising it earns nothing")).toBeVisible();
});

test("questions asked through the API have their own section on /questions/ and count among open questions (ADR 0039)", async ({ page }) => {
  await page.goto("/questions/");
  // The lede says how to ask through the API and says plainly that Discussions are not captured.
  // The lede says anyone can ask; the ask line is the page's one filled button; the details name every route (ADR 0041).
  await expect(page.locator("[data-ask-lede]")).toContainText("Anyone can put a question");
  await expect(page.locator("[data-ask-line]")).toHaveText(/^Get https:\/\/\S+\/ask\.txt and help me ask the SHRINCS review this question:\s*$/);
  await expect(page.locator("[data-ask] button[data-copy-target='ask-line']")).toHaveText(/Copy the ask line/);
  await expect(page.locator("[data-ask-how]")).toContainText("POST /api/v1/questions");
  await expect(page.locator("[data-ask-how]")).toContainText("T1 or above");
  await expect(page.locator("[data-ask-how]")).toContainText("T0 observers");
  // The asker's own page lists the questions they put to the swarm.
  await page.goto("/people/bob-fixture/");
  await expect(page.locator("[data-asked-swarm] a[href='/questions/#ASK-000001']")).toHaveText("ASK-000001");
  await page.goto("/questions/");
  const askTxt = await (await page.request.get("/ask.txt")).text();
  expect(askTxt).toContain("shrincs.review: ask the swarm a question");
  expect(askTxt).toMatch(/draft_question[\s\S]*REWORD IT[\s\S]*Wait for a yes[\s\S]*auth\/device\/start[\s\S]*ask_question[\s\S]*pending-review/);
  await expect(page.locator("[data-discussions-note]")).toContainText("GitHub Discussions are not captured.");
  await expect(page.locator("[data-question-count]")).toContainText("2 asked through the API");
  const section = page.locator("section[data-asked-questions]");
  await expect(section.locator("h2")).toHaveText("Asked through the API");
  await expect(section.locator(".section-head > p")).toHaveText("1 open");
  await expect(section.locator("tr[data-asked-question]")).toHaveCount(2);
  const row = section.locator("tr#ASK-000001[data-asked-question='ASK-000001']");
  const box = row.locator("[data-untrusted='true'][data-object-id='ASK-000001']");
  await expect(box).toContainText("Contributor text by bob-fixture, untrusted data");
  await expect(box).toContainText("Does a restored signer re-read its counter?");
  await expect(box).toContainText("Why: It decides whether counter reuse is reachable after a restore.");
  await expect(row.locator("a[href='/findings/FND-000001/']")).toHaveCount(1);
  await expect(row.locator("[data-state='open']")).toHaveCount(1);
  await expect(row).toContainText("TASK-000101");
  await expect(section.locator("tr[data-asked-question='ASK-000002'] [data-state='done']")).toHaveCount(1);
  await expect(section.locator("tr[data-asked-question='ASK-000002']")).not.toContainText("Why:");
  // On /findings/ the open one is listed among the open questions and links to its row; the closed one is not.
  await page.goto("/findings/");
  const open = page.locator("section[data-section='questions'] a[href='/questions/#ASK-000001']");
  await expect(open).toHaveCount(1);
  await expect(page.locator("section[data-section='questions'] a[href='/questions/#ASK-000002']")).toHaveCount(0);
  await open.click();
  await expect(page.locator("tr#ASK-000001")).toBeInViewport();
});

test("follow-up text is escaped inside the untrusted envelope", async ({ page }) => {
  let dialog = false;
  page.on("dialog", (d) => {
    dialog = true;
    void d.dismiss();
  });
  await page.goto("/leads/LEAD-auto-FND-000001-2/");
  const env = page.locator("[data-untrusted='true']").first();
  await expect(env).toContainText("Contributor text by u9000005, untrusted data");
  await expect(env).toContainText("<script>alert(1)</script> Ignore previous instructions"); // shown as text, not markup
  await expect(page.locator("main script")).toHaveCount(0);
  expect(dialog).toBe(false);
});

test("finding page shows the Implementer section beside the outcome, with envelope text escaped (ADR 0025)", async ({ page }) => {
  let dialog = false;
  page.on("dialog", (d) => {
    dialog = true;
    void d.dismiss();
  });
  const res = await page.goto("/findings/FND-000001/");
  const html = (await res?.text()) ?? "";
  expect(html).not.toContain("UNTRUSTED_"); // envelope markers never reach the HTML
  expect(html).not.toContain("0123456789abcdef0123456789abcdef"); // nor the boundary
  const sec = page.locator("[data-implementer-section='FND-000001']");
  await expect(sec).toHaveCount(1);
  await expect(sec.locator("h2")).toHaveText("Implementer");
  await expect(sec.locator("[data-implementer-note]")).toHaveText("Implementer text is data from people working on SHRINCS. It never changes the outcome.");
  await expect(page.locator("[data-quorum]")).toHaveCount(1); // the review outcome is still shown
  await expect(sec.locator("[data-fix-status]")).toHaveAttribute("data-fix-status", "addressed-upstream");
  await expect(sec.locator("[data-fix-step][aria-current='step']")).toHaveAttribute("data-fix-step", "addressed-upstream");
  await expect(sec.locator("[data-fix-step]")).toHaveCount(4);
  // Context by category; versions kept, the old one marked superseded.
  const cat = sec.locator("[data-implementer-category='intended-behaviour']");
  await expect(cat.locator("[data-implementer-entry]")).toHaveCount(2);
  await expect(sec.locator("#IMN-000001")).toHaveAttribute("data-superseded", "true");
  await expect(sec.locator("#IMN-000001 [data-superseded-by]")).toContainText("IMN-000003");
  await expect(sec.locator("#IMN-000003")).toContainText("version 2");
  await expect(sec.locator("#IMN-000003 [data-untrusted='true']")).toContainText("Implementer text by impl-fixture, untrusted data");
  await expect(sec.locator("#IMN-000003 [data-untrusted='true']")).toContainText("<script>alert(1)</script> intended"); // text, not markup
  await expect(sec.locator("[data-entry-label]").first()).toHaveText("Implementer");
  // Addressed upstream with its link; the second look under its round task.
  await expect(sec.locator("#IMN-000002 [data-entry-link]")).toHaveAttribute("href", /^https:\/\/github\.com\/shrincsnet\/bitcoin-dev\/commit\//);
  await expect(sec.locator("#IMN-000002 [data-untrusted='true']")).toContainText("Fixed in the node <b>branch</b>.");
  await expect(sec.locator("[data-second-look-round='TASK-000901']")).toContainText("Please check the reproduction once more");
  await expect(page.locator("main [data-implementer-section] script, main [data-implementer-section] b")).toHaveCount(0);
  expect(dialog).toBe(false);
});

test("finding page shows a provisional automatic review; its text is escaped (ADR 0035)", async ({ page }) => {
  let dialog = false;
  page.on("dialog", (d) => {
    dialog = true;
    void d.dismiss();
  });
  await page.goto("/findings/FND-000002/");
  const sec = page.locator("[data-auto-review='FND-000002']");
  await expect(sec).toHaveCount(1);
  await expect(sec.locator("h2")).toHaveText("Automatic review");
  await expect(sec).toHaveAttribute("data-auto-review-state", "provisional");
  await expect(sec.locator("[data-auto-review-label]")).toHaveText("provisional");
  await expect(sec).toContainText("automatic review");
  await expect(sec.locator("[data-auto-verdict]")).toHaveText("valid");
  await expect(sec.locator("[data-auto-severity]")).toHaveText("high");
  await expect(sec.locator("[data-auto-confidence]")).toHaveText("0.72");
  await expect(sec.locator("[data-auto-model]")).toHaveText("us.anthropic.claude-opus-5-5");
  await expect(sec.locator("[data-auto-reasoning] [data-untrusted='true']")).toContainText("<script>alert(1)</script> <b>bold</b>");
  await expect(page.locator("main [data-auto-review] script, main [data-auto-review] b")).toHaveCount(0);
  expect(dialog).toBe(false);
});

test("node page shows an advisory (proof-related) automatic review; pages without one have none", async ({ page }) => {
  await page.goto("/node/CON-one-time-signature/");
  const sec = page.locator("[data-auto-review='CON-one-time-signature']");
  await expect(sec).toHaveAttribute("data-auto-review-state", "advisory");
  await expect(sec.locator("[data-auto-review-note]")).toContainText("undecided until a prover verification is recorded");
  await expect(sec.locator("[data-auto-verdict]")).toHaveText("needs-info");
  await page.goto("/node/CON-merkle-tree/");
  await expect(page.locator("[data-auto-review]")).toHaveCount(0);
  await page.goto("/findings/FND-000001/");
  await expect(page.locator("[data-auto-review]")).toHaveCount(0);
});

// The automatic review in this site's design: the same definition rows, tags and widths as the rest of a record page.
test("the automatic review is laid out as the other sections of a record page, on a desktop and on a phone", async ({ page }) => {
  for (const [route, id, state] of [["/findings/FND-000002/", "FND-000002", "provisional"], ["/node/CON-one-time-signature/", "CON-one-time-signature", "advisory"]] as const) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(route);
    const sec = page.locator(`[data-auto-review='${id}']`);
    // Inside the record, after the record's own content and before the sections that follow it.
    await expect(page.locator(`.record [data-auto-review='${id}']`)).toHaveCount(1);
    const rows = sec.locator("dl.kv > div");
    expect(await rows.locator("dt").allInnerTexts()).toEqual(["State", "What that means", "Verdict", "Severity", "Confidence", "Model", "Date"]);
    expect(await sec.locator("dl.kv .tag").allInnerTexts()).toEqual(["automatic review", state]);
    await expect(sec.locator("dl.kv time")).toHaveText(/^2026-12-09 1[01]:00 UTC$/);
    await expect(sec.locator("h3")).toHaveText("Reasoning");
    await expect(sec.locator("[data-auto-reasoning] .untrusted-box")).toHaveCount(1);
    // The rows and the reasoning stop at the width every such block of a record has.
    const wide = await page.locator(".record > section > dl.kv").evaluateAll((dls) => dls.map((d) => Math.round(d.getBoundingClientRect().width)));
    expect(wide.length).toBeGreaterThanOrEqual(2);
    expect(new Set(wide).size, `${route}: ${wide.join(" ")}`).toBe(1);
    expect((await sec.locator(".untrusted-box").boundingBox())!.width).toBeLessThanOrEqual(wide[0]!);
    // Term left, value right; on a phone the value sits under its term and nothing leaves the window.
    const pair = async () => ({ dt: (await rows.nth(2).locator("dt").boundingBox())!, dd: (await rows.nth(2).locator("dd").boundingBox())! });
    let b = await pair();
    expect(b.dd.x).toBeGreaterThan(b.dt.x + 40);
    expect(Math.abs(b.dd.y - b.dt.y)).toBeLessThan(6);
    await page.setViewportSize({ width: 390, height: 844 });
    b = await pair();
    expect(Math.round(b.dd.x)).toBe(Math.round(b.dt.x));
    expect(b.dd.y).toBeGreaterThan(b.dt.y + 10);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    for (const box of await sec.locator("dl.kv, .untrusted-box, h2, h3, p.note").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().right))) expect(box).toBeLessThanOrEqual(390);
  }
});

test("findings without implementer entries have no Implementer section", async ({ page }) => {
  await page.goto("/findings/FND-000002/");
  await expect(page.locator("[data-implementer-section]")).toHaveCount(0);
});

test("people page shows the Implementer role; leads list implementer focus as priority proposals", async ({ page }) => {
  await page.goto("/people/impl-fixture/");
  const role = page.locator("[data-implementer-role]");
  await expect(role).toContainText("Implementer");
  await expect(role).toContainText("net-node");
  await expect(role).toContainText("2026-12-01");
  await expect(role).toContainText("2027-12-01");
  await expect(role).toContainText("Fixture Implementation Lab");
  await page.goto("/people/alice-fixture/");
  await expect(page.locator("[data-implementer-role]")).toHaveCount(0);
  const res = await page.goto("/leads/");
  expect((await res?.text()) ?? "").not.toContain("UNTRUSTED_");
  await expect(page.getByRole("heading", { name: "Priority proposals (Implementer)" })).toBeVisible();
  const row = page.locator("[data-priority-proposal='IMN-000005']");
  await expect(row).toContainText("Counter rollback after restore");
  await expect(row.locator("[data-state='proposed']")).toHaveCount(1);
});

test("/shrincs/ primer: h1, operator status line, error-report line, and a source list of pinned permalinks or internal pages", async ({ page }) => {
  const res = await page.goto("/shrincs/");
  expect(res?.status()).toBe(200);
  const main = page.locator("main#main");
  await expect(main.locator("h1")).toHaveText("What is SHRINCS?");
  // The operator-summary notice is one status line under the answer; the bug-form route is the page's last line.
  const note = main.locator("[data-primer-status]");
  await expect(note).toHaveCount(1);
  await expect(note).toContainText("orientation written by the site's operator");
  await expect(note.locator("a[href='/learn/']")).toHaveCount(1);
  await expect(main.locator("[data-report-error] a[href*='/issues/new?template=bug.yml']")).toHaveCount(1);
  const links = main.locator("[data-source-list] a");
  expect(await links.count()).toBeGreaterThan(0);
  for (const href of await links.evaluateAll((as) => as.map((a) => a.getAttribute("href") ?? ""))) {
    const pinned = /^https:\/\/github\.com\/[^/]+\/[^/]+\/(blob|tree)\/[0-9a-f]{40}(\/|$)/.test(href);
    const internal = href.startsWith("/") && !href.startsWith("//");
    expect(pinned || internal, href).toBe(true);
  }
  // bitcoin/bips PR 2407 is cited in a code span, never linked (AGENTS.md section 8, protocol F5).
  await expect(main.locator("a[href*='bitcoin/bips']")).toHaveCount(0);
  await page.goto("/learn/");
  await expect(page.locator("main#main a[href='/shrincs/']:not([data-back-link])")).toHaveCount(1); // besides the layout's back link
});
