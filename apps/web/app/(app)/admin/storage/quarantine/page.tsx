import { ShieldWarningIcon } from "@phosphor-icons/react/dist/ssr"

import { AdminPage, Section } from "@/components/admin/setting"
import { ConfirmButton } from "@/components/admin/confirm-button"
import { SubmitButton } from "@/components/submit-button"
import { quarantined } from "@/lib/scan"
import { deleteQuarantined, releaseQuarantined } from "../../actions"

export const metadata = { title: "Quarantine · Admin · Nimbus" }

const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" })

export default async function QuarantinePage() {
  const rows = await quarantined()

  return (
    <AdminPage
      title="Quarantine"
      description="Files ClamAV found a virus in. Nobody can open, download or share them. They are deleted for good after 30 days unless you act first."
      wide
    >
      {rows.length === 0 ? (
        <p className="rounded-xl border border-dashed border-input px-6 py-12 text-center text-sm text-muted-foreground">
          No files are quarantined.
        </p>
      ) : (
        <Section>
          <ul className="flex flex-col divide-y">
            {rows.map((f) => (
              <li key={`${f.kind}-${f.id}`} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
                <span className="grid size-9 shrink-0 place-items-center rounded-full bg-destructive/10 text-destructive">
                  <ShieldWarningIcon className="size-4" />
                </span>
                <div className="min-w-0 flex-1 basis-64">
                  <p className="truncate text-sm font-medium">{f.name}</p>
                  <p className="truncate text-sm text-muted-foreground">
                    {f.owner} · {f.path}
                  </p>
                </div>
                <div className="grid gap-0.5 text-sm text-muted-foreground">
                  <span className="font-mono text-destructive">{f.virus}</span>
                  <span>{f.at ? `Found ${date.format(f.at)}` : "Found"}</span>
                </div>
                <div className="flex items-center gap-2">
                  <form action={releaseQuarantined.bind(null, f.kind, f.id)}>
                    <SubmitButton size="sm" variant="outline">
                      Not a virus
                    </SubmitButton>
                  </form>
                  {f.library ? (
                    <span className="max-w-56 text-sm text-pretty text-muted-foreground">
                      In a library: delete it on the server&apos;s disk. It stays locked here until then.
                    </span>
                  ) : (
                    <ConfirmButton
                      action={deleteQuarantined.bind(null, f.kind, f.id)}
                      label="Delete forever"
                      title={`Delete “${f.name}” forever?`}
                      message="The file is removed for good, with its versions if it is the current one. This can't be undone."
                    />
                  )}
                </div>
              </li>
            ))}
          </ul>
        </Section>
      )}
    </AdminPage>
  )
}
