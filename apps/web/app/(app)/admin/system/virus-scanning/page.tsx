import Link from "next/link"

import {
  AdminPage,
  SELECT,
  SettingRow,
  SettingsForm,
  resettable,
  sizeField,
} from "@/components/admin/setting"
import { SubmitButton } from "@/components/submit-button"
import { Input } from "@/components/ui/input"
import { avStatus } from "@/lib/scan"
import { getSettings } from "@/lib/signup"
import { scanEverythingNow, setVirusScanning } from "../../actions"

export const metadata = { title: "Virus scanning · Admin · Nimbus" }

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`

export default async function VirusScanningPage() {
  const s = await getSettings()
  const reset = resettable(s)
  const max = sizeField(s.avMaxBytes, "MB", "GB")
  const st = await avStatus()

  const status = !s.avEnabled
    ? "Off. Files are not scanned."
    : !st.clamd
      ? "Checking…"
      : "error" in st.clamd
        ? `ClamAV isn't answering (${st.clamd.error}). It runs as the clamav service: start it with the clamav profile (docker compose --profile clamav up -d), and check CLAMD_HOST and CLAMD_PORT.`
        : `${st.clamd.version} is running. ${plural(st.pending, "file")} waiting to be checked.`

  return (
    <AdminPage
      title="Virus scanning"
      description="New and existing files are checked with ClamAV by the worker, one at a time, without slowing uploads. Vaults are encrypted on the device, so they are never scanned."
    >
      <SettingsForm
        action={setVirusScanning}
        title="ClamAV"
        description={status}
        note={
          st.infected > 0 && (
            <Link href="/admin/storage/quarantine" className="underline underline-offset-4">
              {plural(st.infected, "quarantined file")}
            </Link>
          )
        }
      >
        <SettingRow
          id="av-enabled"
          label="Scan files for viruses"
          htmlFor="enabled"
          hint="Members can use a file straight away. Public links, albums, transfers and file drops serve a file only after it is checked and clean. A file with a virus is quarantined: locked and shown in red, and the owner and admins are told."
          tip={{
            does: "Streams every new file, and every existing one in the background, to the ClamAV service, including inside zip and other archives. Checks again after a week while a file is under a month old.",
            affects: "All files outside vaults.",
            default: "Off",
          }}
          reset={reset("avEnabled")}
        >
          <input
            type="checkbox"
            id="enabled"
            name="enabled"
            defaultChecked={s.avEnabled}
            className="size-4 shrink-0 accent-primary self-start sm:self-end"
          />
        </SettingRow>
        <SettingRow
          id="av-max"
          label="Largest file to scan"
          htmlFor="max"
          hint="Bigger files are not read and show Too big to scan, so they can't be sent through a public link."
          tip={{
            does: "Skips files above this size.",
            affects: "Files checked from now on.",
            default: "1 GB",
            example: "2 GB",
          }}
          reset={reset("avMaxBytes")}
        >
          <div className="grid grid-cols-[1fr_5rem] gap-2">
            <Input id="max" name="max" type="number" min={1} step="any" defaultValue={max.value} />
            <select key={max.unit} aria-label="Unit" name="unit" defaultValue={max.unit} className={SELECT}>
              <option value="MB">MB</option>
              <option value="GB">GB</option>
            </select>
          </div>
        </SettingRow>
      </SettingsForm>
      {s.avEnabled && (
        <form action={scanEverythingNow} className="flex max-w-3xl items-center gap-4">
          <SubmitButton variant="outline">Scan all files now</SubmitButton>
          <p className="text-sm text-muted-foreground">
            Queues every file that isn&apos;t checked yet. Otherwise the worker takes 50 a minute.
          </p>
        </form>
      )}
    </AdminPage>
  )
}
