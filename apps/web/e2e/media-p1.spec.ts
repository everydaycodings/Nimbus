import { readFileSync } from "node:fs"
import { expect, test } from "@playwright/test"

import { row, signIn, unique } from "./helpers"

const ADMIN = process.env.E2E_ADMIN ?? "admin-test@example.invalid"
const ADMIN_PASS = process.env.E2E_ADMIN_PASSWORD ?? "admin-test-pass-123"

// P1: the worker draws video thumbnails itself, the GPU row tests on the worker, and Health lists the queues.

test("a video the browser couldn't thumb gets one from the worker", async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page)
  // Stop the browser saving its own thumbnail, so only the worker can make one.
  await page.route(/\/api\/files\/[^/]+\/thumb/, (r) => (r.request().method() === "GET" ? r.continue() : r.abort()))
  const name = unique("clip.mp4")
  const chooser = page.waitForEvent("filechooser")
  await page.getByRole("button", { name: "New", exact: true }).click()
  await page.getByRole("menuitem", { name: "File upload" }).click()
  await (await chooser).setFiles({ name, mimeType: "video/mp4", buffer: readFileSync("e2e/fixtures/convert-clip.mp4") })
  await expect(row(page, name)).toBeVisible()
  const id = await row(page, name).getAttribute("data-id")
  expect(id).toBeTruthy()
  await expect
    .poll(async () => (await page.request.get(`/api/files/${id}/thumb`)).status(), { timeout: 150_000, intervals: [3000] })
    .toBe(200)
})

test("hardware acceleration Test runs on the worker", async ({ page }) => {
  test.setTimeout(90_000)
  await signIn(page, ADMIN, ADMIN_PASS)
  await page.goto("/admin/system/ocr")
  await expect(page.getByRole("heading", { name: "Media processing" })).toBeVisible()
  await page.locator("select#hwaccel").selectOption("off")
  await page.getByRole("button", { name: "Test", exact: true }).click()
  await expect(page.getByRole("status").filter({ hasText: "Works" })).toBeVisible({ timeout: 60_000 })
})

test("Health lists the background queues", async ({ page }) => {
  await signIn(page, ADMIN, ADMIN_PASS)
  await page.goto("/admin/system/health")
  await expect(page.getByRole("heading", { name: "Background queues" })).toBeVisible()
  await expect(page.getByRole("rowheader").first()).toBeVisible()
})
