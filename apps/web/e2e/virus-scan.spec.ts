import { expect, test, type Page } from "@playwright/test"

import { row, signIn, unique } from "./helpers"

// P7: ClamAV quarantines an infected upload, locks it, lists it for admins, and an admin can release it.
// Needs the dev clamav profile (local_server: docker compose --profile clamav up -d) and CLAMD_HOST=localhost.

const ADMIN = process.env.E2E_ADMIN ?? "admin-test@example.invalid"
const ADMIN_PASS = process.env.E2E_ADMIN_PASSWORD ?? "admin-test-pass-123"
// The EICAR test file, assembled at run time so this spec doesn't trip a scanner itself.
const EICAR = ["X5O!P%@AP[4\\PZX54(P^)7CC)7}$", "EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*"].join("")

async function setScanning(page: Page, on: boolean) {
  await page.goto("/admin/system/virus-scanning")
  const box = page.locator("input#enabled")
  if ((await box.isChecked()) === on) return
  await box.setChecked(on)
  await page.getByRole("button", { name: "Save", exact: true }).first().click()
  await expect.poll(async () => (await page.reload(), page.locator("input#enabled").isChecked())).toBe(on)
}

async function uploadText(page: Page, name: string, body: string) {
  const chooser = page.waitForEvent("filechooser")
  await page.getByRole("button", { name: "New", exact: true }).click()
  await page.getByRole("menuitem", { name: "File upload" }).click()
  await (await chooser).setFiles({ name, mimeType: "text/plain", buffer: Buffer.from(body) })
  await expect(row(page, name)).toBeVisible()
}

test.describe.serial("virus scanning", () => {
  const bad = unique("eicar.txt")
  const good = unique("clean.txt")

  test("admin turns scanning on and sees ClamAV", async ({ page }) => {
    await signIn(page, ADMIN, ADMIN_PASS)
    await setScanning(page, true)
    await expect(page.getByText(/ClamAV \d/).first()).toBeVisible()
  })

  test("an infected upload is quarantined and can't be downloaded; a clean one is fine", async ({ page }) => {
    test.setTimeout(150_000)
    await signIn(page)
    await uploadText(page, bad, EICAR)
    await uploadText(page, good, "just some words")
    await expect
      .poll(async () => {
        await page.reload()
        return row(page, bad).getByText("Quarantined").count()
      }, { timeout: 120_000, intervals: [3000] })
      .toBe(1)
    await expect(row(page, good).getByText("Quarantined")).toHaveCount(0)
    const id = await row(page, bad).getAttribute("data-id")
    const r = await page.request.get(`/api/files/${id}/download`, { maxRedirects: 0 })
    expect(r.status()).toBeGreaterThanOrEqual(400)
  })

  test("admin sees it in Quarantine and releases it", async ({ page }) => {
    await signIn(page, ADMIN, ADMIN_PASS)
    await page.goto("/admin/storage/quarantine")
    const line = page.getByRole("listitem").filter({ hasText: bad })
    await expect(line).toBeVisible()
    await expect(line).toContainText(/Eicar/i)
    await line.getByRole("button", { name: "Not a virus" }).click()
    await expect(page.getByRole("listitem").filter({ hasText: bad })).toHaveCount(0)
    await setScanning(page, false)
  })
})
