import { expect, test } from "@playwright/test"

import { OTHER, signIn } from "./helpers"

// The /cli docs: four tabs with their own URLs, the sign-ins strip on each, OS tabs, output blocks,
// the Guides index and Devices. Signs in as the second member so the first one's devices stay out of it.
test("command line docs: tabs, strip, OS switch, output, guides index, devices", async ({ page }) => {
  await signIn(page, OTHER)
  await page.goto("/cli")
  const tabs = page.getByRole("navigation", { name: "Command line sections" })
  const strip = page.getByRole("region", { name: "Your sign-ins" })
  await expect(tabs.getByRole("link", { name: "Get started" })).toHaveAttribute("aria-current", "page")
  await expect(strip).toBeVisible()
  await expect(page.getByRole("heading", { name: "Install", level: 2 })).toBeVisible()

  // One OS switch: the choice changes the command and sticks across pages.
  const os = page.getByRole("tablist", { name: "Operating system" }).first()
  await os.getByRole("tab", { name: "Windows" }).click()
  await expect(page.getByRole("tabpanel", { name: "Windows" }).locator("pre")).toContainText("install.ps1")
  await os.getByRole("tab", { name: "Linux" }).click()
  await expect(page.getByRole("tabpanel", { name: "Linux" }).locator("pre")).toContainText(/install\.sh \| sh/)
  // This server's address, never the sample one.
  await expect(page.locator("pre", { hasText: "nimbus.example.com" })).toHaveCount(0)
  // Output blocks have no copy button.
  const out = page.getByRole("figure").filter({ hasText: "Signed in as you@example.com." })
  await expect(out).toBeVisible()
  await expect(out.getByRole("button")).toHaveCount(0)

  // Guides opens with its index; a row jumps to its section.
  await tabs.getByRole("link", { name: "Guides" }).click()
  await expect(page).toHaveURL(/\/cli\/guides$/)
  const index = page.getByRole("navigation", { name: "Guides" })
  await index.getByRole("link", { name: /Undo a bad delete/ }).click()
  await expect(page).toHaveURL(/#undo-a-bad-delete$/)
  await expect(page.getByRole("heading", { name: "Undo a bad delete", level: 2 })).toBeInViewport()

  // Reference: every command has its own entry in the contents.
  await tabs.getByRole("link", { name: "Reference" }).click()
  const toc = page.getByRole("navigation", { name: "On this page" })
  for (const cmd of ["find", "trash", "versions", "link", "transfer", "sync --two-way", "du, quota", "Access keys", "registry login", "registry build and builds", "help"])
    await expect(toc.getByRole("link", { name: cmd, exact: true }).first()).toBeAttached()
  // Links between pages point at the app's pages, not the .md files.
  await expect(page.locator('a[href$=".md"], a[href*=".md#"]')).toHaveCount(0)

  // Devices: the strip's Manage (or Get started) and the tab land on the list.
  await tabs.getByRole("link", { name: /^Devices/ }).click()
  await expect(page).toHaveURL(/\/cli\/devices$/)
  await expect(page.getByRole("region", { name: "Signed-in devices" })).toBeVisible()

  // A phone: nothing scrolls sideways on any tab.
  await page.setViewportSize({ width: 390, height: 844 })
  for (const path of ["/cli", "/cli/guides", "/cli/reference", "/cli/devices"]) {
    await page.goto(path)
    await expect(tabs).toBeVisible()
    const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(wide, path).toBeLessThanOrEqual(0)
    await page.screenshot({ path: `test-results/cli-docs${path.replaceAll("/", "-")}-phone.png`, fullPage: false })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  for (const path of ["/cli", "/cli/guides", "/cli/reference", "/cli/devices"]) {
    await page.goto(path)
    await page.screenshot({ path: `test-results/cli-docs${path.replaceAll("/", "-")}.png`, fullPage: false })
  }
})
