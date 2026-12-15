import { expect, test } from "@playwright/test";

test("published questions keep contributor text inert and separate from advisory output", async ({ page }) => {
  await page.goto("/questions/");
  await page.getByRole("link", { name: "Research whiteboard" }).first().click();
  await expect(page.getByRole("heading", { name: "Research whiteboard" })).toBeVisible();
  const row = page.locator("#TASK-000101");
  await expect(row.locator("[data-untrusted]")).toHaveText(/Does a restored signer re-read its counter\? <em>fixture<\/em>/);
  await expect(row.locator("em")).toHaveCount(0);
  await expect(row.getByRole("link", { name: "FND-000001" })).toHaveAttribute("href", "/findings/FND-000001/");
  await expect(row).toContainText("1 accepted finding ·");
  await expect(row).toContainText("Compare revisions");
  await expect(page.locator("[data-council]")).toContainText("1 of 3");
  await expect(page.getByRole("region", { name: "Blocked work" })).toContainText("TASK-000002");
  await page.setViewportSize({ width: 360, height: 760 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.goto("/orchestrator/");
  await expect(page.locator("[data-pr-count] strong")).toHaveText("1 pull request");
  await expect(page.locator("#ORUN-000002")).toContainText("Planned branches");
});

test("reproduction disagreement remains visible on an accepted finding", async ({ page }) => {
  await page.goto("/findings/FND-000005/");
  await expect(page.locator("[data-review-evidence]")).toContainText("Some reviewers reproduced the result and others could not");
});
