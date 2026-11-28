"use client"

import { Dialog } from "@base-ui/react/dialog"
import { BooksIcon, PlusIcon } from "@phosphor-icons/react"
import { useEffect, useId, useRef, useState, useTransition } from "react"

import { createLibrary, libraryProgressStatus, libraryStatus, removeLibrary, removeOfflineFiles, scanLibrary } from "@/app/(app)/admin/actions"
import { ConfirmButton } from "@/components/admin/confirm-button"
import { SELECT } from "@/components/admin/setting-styles"
import { DIALOG_BACKDROP, DIALOG_POPUP } from "@/components/overlay-styles"
import { SubmitButton } from "@/components/submit-button"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { formatBytes } from "@/lib/file-rules"
import type { LibraryRow } from "@/lib/libraries"

const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" })

function status(l: LibraryRow) {
  if (l.progress?.state === "scanning")
    return l.progress.total
      ? `Scanning: ${l.progress.seen.toLocaleString()} of ${l.progress.total.toLocaleString()} files`
      : "Scanning: listing the folder"
  return l.lastScanAt ? `Scanned ${date.format(new Date(l.lastScanAt))}` : "Not scanned yet"
}

export function LibrariesView({
  initial,
  folders,
  owners,
  root,
}: {
  initial: LibraryRow[]
  folders: string[]
  owners: { id: string; label: string }[]
  root: string
}) {
  const [rows, setRows] = useState(initial)
  const [adding, setAdding] = useState(false)
  const [pending, start] = useTransition()
  const refresh = () => libraryStatus().then(setRows, () => {})
  // Live progress: ask again every few seconds, quicker while a scan runs. Only progress is polled; the counts
  // (and the folder checks) are fetched again when a scan ends.
  const scanning = rows.some((l) => l.progress?.state === "scanning")
  useEffect(() => {
    const t = setInterval(
      () =>
        libraryProgressStatus().then((list) => {
          const by = new Map(list.map((p) => [p.id, p]))
          setRows((rs) => rs.map((r) => ({ ...r, ...by.get(r.id) })))
        }, () => {}),
      scanning ? 2500 : 15_000
    )
    return () => clearInterval(t)
  }, [scanning])
  const wasScanning = useRef(scanning)
  useEffect(() => {
    if (wasScanning.current && !scanning) refresh()
    wasScanning.current = scanning
  }, [scanning])

  return (
    <div className="flex flex-col gap-4">
      <div className="flex justify-end">
        <Button onClick={() => setAdding(true)}>
          <PlusIcon />
          Add library
        </Button>
      </div>
      {rows.length === 0 ? (
        <p className="rounded-xl border border-dashed border-input px-6 py-12 text-center text-sm text-pretty text-muted-foreground">
          No libraries yet. Mount a folder into the app and the worker (setup.sh asks for it), then add it here.
        </p>
      ) : (
        <ul className="flex flex-col divide-y rounded-xl border bg-card">
          {rows.map((l) => (
            <li key={l.id} className="flex flex-col gap-3 px-4 py-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <span className="grid size-9 shrink-0 place-items-center rounded-full bg-brand/12 text-brand">
                  <BooksIcon className="size-4" />
                </span>
                <div className="min-w-0 flex-1 basis-64">
                  <p className="truncate text-sm font-medium">{l.name}</p>
                  <p className="truncate text-sm text-muted-foreground">
                    {l.owner} · {root}/{l.dir}
                  </p>
                </div>
                <div className="grid gap-0.5 text-sm text-muted-foreground tabular-nums">
                  <span>
                    {l.files.toLocaleString()} files · {formatBytes(l.bytes)}
                    {l.offline > 0 && ` · ${l.offline.toLocaleString()} offline`}
                  </span>
                  <span aria-live="polite">{status(l)}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    disabled={pending || l.progress?.state === "scanning"}
                    onClick={() => start(async () => { await scanLibrary(l.id); await refresh() })}
                  >
                    Scan now
                  </Button>
                  {l.offline > 0 && (
                    <ConfirmButton
                      action={async () => { await removeOfflineFiles(l.id); await refresh() }}
                      label="Remove offline files"
                      title={`Remove ${l.offline.toLocaleString()} offline files from ${l.name}?`}
                      message="They are gone from the disk already. Their entries, thumbnails and shares in Nimbus are removed. Files that come back are added again by the next scan."
                    />
                  )}
                  <ConfirmButton
                    action={async () => { await removeLibrary(l.id); await refresh() }}
                    label="Delete library"
                    title={`Delete the library “${l.name}”?`}
                    message="Its entries, thumbnails, albums and shares are removed from Nimbus. The files on the disk are not touched, and you can add the folder again later."
                  />
                </div>
              </div>
              {l.problem && (
                <p role="alert" className="text-sm text-pretty text-destructive">
                  {l.problem}
                </p>
              )}
              {l.errors.length > 0 && (
                <details className="text-sm text-muted-foreground">
                  <summary className="cursor-pointer">{l.errors.length} {l.errors.length === 1 ? "problem" : "problems"} in the last scan</summary>
                  <ul className="mt-1.5 flex flex-col gap-1 break-words">
                    {l.errors.map((e, i) => (
                      <li key={i}>{e}</li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ))}
        </ul>
      )}
      <AddDialog open={adding} onClose={() => setAdding(false)} folders={folders} owners={owners} root={root} onDone={refresh} />
    </div>
  )
}

function AddDialog({
  open,
  onClose,
  folders,
  owners,
  root,
  onDone,
}: {
  open: boolean
  onClose: () => void
  folders: string[]
  owners: { id: string; label: string }[]
  root: string
  onDone: () => void
}) {
  const [error, setError] = useState<string | null>(null)
  const id = useId()
  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className={DIALOG_BACKDROP} />
        <Dialog.Popup className={DIALOG_POPUP}>
          <div className="grid gap-1.5">
            <Dialog.Title className="text-base font-semibold">Add a library</Dialog.Title>
            <Dialog.Description className="text-sm text-pretty text-muted-foreground">
              Pick a folder under {root}. Its owner sees it in My files and Photos.
            </Dialog.Description>
          </div>
          {folders.length === 0 ? (
            <p className="text-sm text-pretty text-muted-foreground">
              No unused folders under {root}. Mount one into the app and the worker first (see docs/libraries.md).
            </p>
          ) : (
            <form
              action={async (form) => {
                const r = await createLibrary(form)
                if (r.error) return setError(r.error)
                setError(null)
                onDone()
                onClose()
              }}
              className="flex flex-col gap-4"
            >
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-dir`}>Folder</Label>
                <select id={`${id}-dir`} name="dir" className={SELECT} required>
                  {folders.map((f) => (
                    <option key={f} value={f}>{f}</option>
                  ))}
                </select>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-name`}>Name</Label>
                <Input id={`${id}-name`} name="name" required maxLength={100} placeholder="Family photos" />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-owner`}>Owner</Label>
                <select id={`${id}-owner`} name="owner" className={SELECT} required>
                  {owners.map((o) => (
                    <option key={o.id} value={o.id}>{o.label}</option>
                  ))}
                </select>
              </div>
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" name="albums" className="mt-0.5 size-4 accent-primary" />
                <span className="text-pretty">Make an album for each folder that holds photos or videos</span>
              </label>
              {error && (
                <p role="alert" className="text-sm text-pretty text-destructive">
                  {error}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <Button type="button" variant="outline" onClick={onClose}>
                  Cancel
                </Button>
                <SubmitButton>Add library</SubmitButton>
              </div>
            </form>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
