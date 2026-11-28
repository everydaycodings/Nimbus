"use client"

import { DesktopTowerIcon, DownloadSimpleIcon } from "@phosphor-icons/react"
import { useRouter } from "next/navigation"
import { useState } from "react"

import { api, errorText } from "@/components/secrets/client"
import { Confirm } from "@/components/secrets/ui"
import { Button } from "@/components/ui/button"

type Device = { deviceName: string; scopes?: string[]; ip: string | null; status: string; started?: string } | null
type Tok = { id: string; name: string; scopes?: string[]; createdAt: string; lastUsedAt: string | null; lastIp: string | null }
type Bin = { name: string; os: string; arch: string; size: number }

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
const OS: Record<string, string> = { linux: "Linux", darwin: "macOS", windows: "Windows", node: "Node.js" }
const size = (b: number) => (b < 1048576 ? `${Math.ceil(b / 1024)} KB` : `${(b / 1048576).toFixed(1)} MB`)

// Approve a `nimbus login` (the page opens here with ?code=).
export function ApproveBox({ code, device }: { code: string; device: Device }) {
  const router = useRouter()
  const [answer, setAnswer] = useState<"approved" | "denied" | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [matches, setMatches] = useState(false)

  async function reply(allow: boolean) {
    setError(null)
    try {
      await api("/../cli/approve", "POST", { code, allow })
      setAnswer(allow ? "approved" : "denied")
      router.refresh()
    } catch (e) {
      setError(errorText(e))
    }
  }

  return (
    <section aria-label="Approve sign-in" className="flex flex-col gap-3 rounded-xl border bg-card p-5">
      {answer ? (
        <p role="status" className="text-sm">
          {answer === "approved" ? "Approved. Your terminal signs in within a few seconds." : "Refused. The terminal won't be signed in."}
        </p>
      ) : device?.status === "pending" ? (
        <>
          <h2 className="text-base font-semibold">Sign in the command line?</h2>
          <p role="note" className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-pretty">
            <strong>Only approve if you just ran <code className="font-mono">nimbus login</code> yourself.</strong> If someone sent you
            this link, refuse: approving gives them your account.
          </p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">Device</dt>
            <dd className="font-medium break-all">{device.deviceName}</dd>
            <dt className="text-muted-foreground">From</dt>
            <dd className="font-mono break-all">{device.ip ?? "unknown address"}</dd>
            {device.started && (
              <>
                <dt className="text-muted-foreground">Asked</dt>
                <dd>{device.started}</dd>
              </>
            )}
          </dl>
          <p className="text-sm text-pretty text-muted-foreground">It asks to act as you, with:</p>
          <ul className="list-inside list-disc text-sm text-muted-foreground" aria-label="Access requested">
            {(device.scopes ?? ["secrets"]).map((s) => (
              <li key={s}>
                {SCOPE_TEXT[s] ?? "Secrets, as you"}
              </li>
            ))}
          </ul>
          <p className="font-mono text-2xl tracking-widest" data-testid="device-code">{code.toUpperCase()}</p>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={matches} onChange={(e) => setMatches(e.target.checked)} />
            This code matches the one in my terminal
          </label>
          <p role="alert" className="text-sm text-destructive empty:hidden">{error}</p>
          <div className="flex gap-2">
            <Button onClick={() => reply(true)} disabled={!matches}>Approve</Button>
            <Button variant="outline" onClick={() => reply(false)}>Refuse</Button>
          </div>
        </>
      ) : (
        <p role="status" className="text-sm text-muted-foreground">
          {device ? "That code was already answered or has expired." : "That code isn't valid."} Run <code className="font-mono">nimbus login</code> again for a new one.
        </p>
      )}
    </section>
  )
}

const SCOPE_TEXT: Record<string, string> = {
  files:
    "Your files: list, search, upload, download, move, trash and restore, share links and transfers, and delete from the trash for good (never your Vault)",
  secrets: "Secrets, as you",
  buckets:
    "Your S3 buckets: create, rename and remove them, change their settings, make, rotate and revoke access keys, and see metrics and activity",
  registry:
    "Your container registry: repositories and tags, registry tokens (including for docker login), access, builds, scans, trash, cleanup and webhooks",
}

// The Node CLI and Go builds this server has.
export function Downloads({ binaries }: { binaries: Bin[] }) {
  if (!binaries.length)
    return (
      <p className="rounded-lg border border-dashed px-3 py-3 text-muted-foreground">
        No CLI builds are on this server yet. The Docker image includes them; from a checkout, run{" "}
        <code>npm run cli:build</code> (needs Docker for the Go builds) and they appear here.
      </p>
    )
  return (
    <ul className="grid gap-1.5 sm:grid-cols-2" aria-label="Downloads">
      {binaries.map((b) => (
        <li key={b.name}>
          <a
            href={`/cli/download/${b.name}`}
            className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm no-underline hover:bg-muted/50"
          >
            <DownloadSimpleIcon className="size-4 shrink-0" />
            <span className="flex-1">{OS[b.os] ?? b.os} · {b.arch}</span>
            <span className="text-xs text-muted-foreground">{size(b.size)}</span>
          </a>
        </li>
      ))}
    </ul>
  )
}

// Devices where `nimbus login` is signed in as you. `heading`: false where a card already titles the list (Account).
// `all`: a Sign out all button when there are two or more.
export function Devices({ tokens, heading = true, all = false }: { tokens: Tok[]; heading?: boolean; all?: boolean }) {
  const router = useRouter()
  const [drop, setDrop] = useState<Tok | "all" | null>(null)
  return (
    <section className="flex flex-col gap-2" aria-label="Signed-in devices">
      {heading && <h4 className="text-sm font-semibold">Signed-in devices</h4>}
      {tokens.length ? (
        <ul className="flex flex-col divide-y rounded-xl border">
          {tokens.map((t) => (
            <li key={t.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
              <DesktopTowerIcon className="size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1 basis-48">
                <p className="truncate text-sm font-medium">{t.name}</p>
                <p className="text-xs text-muted-foreground">
                  Signed in {when(t.createdAt)} · {(t.scopes ?? ["secrets"]).join(" + ")} · {t.lastUsedAt ? `last used ${when(t.lastUsedAt)}${t.lastIp ? ` from ${t.lastIp.replace(/^::ffff:/, "")}` : ""}` : "never used"}
                </p>
              </div>
              <Button variant="outline" size="sm" aria-label={`Sign out ${t.name}`} onClick={() => setDrop(t)}>
                Sign out
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">No command line is signed in as you.</p>
      )}
      {all && tokens.length > 1 && (
        <Button variant="outline" size="sm" className="w-fit text-destructive" onClick={() => setDrop("all")}>
          Sign out all {tokens.length}
        </Button>
      )}
      {drop === "all" && (
        <Confirm
          title={`Sign out all ${tokens.length} devices?`}
          description="Every command line signed in as you stops working at once, including servers and CI jobs that use one of these tokens."
          action="Sign out all"
          danger
          run={async () => {
            for (const t of tokens) await api(`/../cli/tokens/${t.id}`, "DELETE")
            router.refresh()
          }}
          onClose={() => setDrop(null)}
        />
      )}
      {drop && drop !== "all" && (
        <Confirm
          title={`Sign out ${drop.name}?`}
          description="Its token stops working at once. It can sign in again with nimbus login."
          action="Sign out"
          danger
          run={async () => {
            await api(`/../cli/tokens/${drop.id}`, "DELETE")
            router.refresh()
          }}
          onClose={() => setDrop(null)}
        />
      )}
    </section>
  )
}
