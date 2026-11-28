import { existsSync, renameSync } from "node:fs"
import path from "node:path"
import { expect, test, type Page } from "@playwright/test"

import { OTHER, PASSWORD, row, signIn } from "./helpers"

// P4: an admin adds a folder from LIBRARIES_ROOT as a read-only library for a member; it scans, shows up in
// My files and Photos, refuses changes, and a file removed from disk turns Offline after a rescan.
// Needs LIBRARIES_ROOT (in .env.local for the app and worker) holding a folder "family" with
// 2019/Summer/IMG_0001.png ... and "Trip Goa/notes.txt", and the worker running.

const ADMIN = process.env.E2E_ADMIN ?? "admin-test@example.invalid"
const ADMIN_PASS = process.env.E2E_ADMIN_PASSWORD ?? "admin-test-pass-123"
const ROOT = process.env.LIBRARIES_ROOT ?? ""
const NAME = `Family e2e ${Date.now().toString(36)}`

async function scanDone(page: Page) {
  await expect
    .poll(async () => {
      await page.reload()
      return page.getByRole("listitem").filter({ hasText: NAME }).innerText()
    }, { timeout: 120_000, intervals: [3000] })
    .toMatch(/Last scan|Scanned|files?/i)
}

test.describe.serial("external libraries", () => {
  test.skip(!ROOT || !existsSync(path.join(ROOT, "family")), "LIBRARIES_ROOT/family is missing")

  test("admin adds a library for a member and it scans", async ({ page }) => {
    test.setTimeout(150_000)
    await signIn(page, ADMIN, ADMIN_PASS)
    await page.goto("/admin/storage/libraries")
    await page.getByRole("button", { name: "Add library" }).first().click()
    const dialog = page.getByRole("dialog")
    await dialog.getByLabel("Folder", { exact: true }).selectOption("family")
    await dialog.getByLabel("Name", { exact: true }).fill(NAME)
    await dialog.getByLabel("Owner", { exact: true }).selectOption({ label: await ownerLabel(page) })
    await dialog.getByRole("button", { name: "Add library" }).click()
    await expect(page.getByRole("listitem").filter({ hasText: NAME })).toBeVisible()
    await scanDone(page)
  })

  test("the member sees it read-only in My files and Photos", async ({ page }) => {
    test.setTimeout(120_000)
    await signIn(page, OTHER, PASSWORD)
    await expect(row(page, NAME)).toBeVisible()
    const id = await row(page, NAME).getAttribute("data-id")
    // Renaming a library folder is refused by the API.
    const r = await page.request.patch(`/api/v1/items/${id}`, { data: { name: "renamed" } })
    expect(r.status()).toBeGreaterThanOrEqual(400)
    await row(page, NAME).dblclick()
    await expect(row(page, "2019")).toBeVisible()
    await expect(row(page, "Trip Goa")).toBeVisible()
    // The scan put the photos in the timeline.
    const photos = await (await page.request.get("/api/v1/photos?limit=1000")).json()
    expect(photos.items.some((p: { name: string }) => p.name === "IMG_0002.png")).toBe(true)
  })

  test("a file removed from disk turns Offline after Scan now", async ({ page }) => {
    test.setTimeout(150_000)
    const from = path.join(ROOT, "family", "Trip Goa", "notes.txt")
    const away = `${from}.away`
    renameSync(from, away)
    try {
      await signIn(page, ADMIN, ADMIN_PASS)
      await page.goto("/admin/storage/libraries")
      await page.getByRole("listitem").filter({ hasText: NAME }).getByRole("button", { name: "Scan now" }).click()
      await expect
        .poll(async () => {
          await page.reload()
          return page.getByRole("listitem").filter({ hasText: NAME }).innerText()
        }, { timeout: 120_000, intervals: [3000] })
        .toMatch(/1 offline/i)
    } finally {
      renameSync(away, from)
    }
  })

  test("admin deletes the library; the disk files stay", async ({ page }) => {
    await signIn(page, ADMIN, ADMIN_PASS)
    await page.goto("/admin/storage/libraries")
    await page.getByRole("listitem").filter({ hasText: NAME }).getByRole("button", { name: "Delete library" }).click()
    await page.getByRole("alertdialog").getByRole("button", { name: /Delete/ }).click()
    await expect(page.getByRole("listitem").filter({ hasText: NAME })).toHaveCount(0)
    expect(existsSync(path.join(ROOT, "family", "2019", "Summer", "IMG_0001.png"))).toBe(true)
  })
})

// The owner select lists members by a label like "New Bie (newbie@example.invalid)".
async function ownerLabel(page: Page) {
  const labels = await page.getByRole("dialog").getByLabel("Owner", { exact: true }).locator("option").allInnerTexts()
  const hit = labels.find((l) => l.includes(OTHER))
  if (!hit) throw new Error(`No owner option for ${OTHER}: ${labels.join(", ")}`)
  return hit
}
