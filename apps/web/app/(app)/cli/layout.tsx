import { ArrowLeftIcon, ArrowRightIcon, TerminalWindowIcon } from "@phosphor-icons/react/ssr"
import Link from "next/link"

import { CliTabs } from "@/components/cli-docs"
import { listCliTokens, tokenPolicy } from "@/lib/secrets/tokens"
import { requireMember } from "@/lib/session"

export const metadata = { title: "Command line · Nimbus" }
export const dynamic = "force-dynamic"

const ago = (iso: string) => {
  const m = Math.floor((Date.now() - new Date(iso).getTime()) / 60_000)
  if (m < 1) return "just now"
  if (m < 60) return `${m} min ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.floor(h / 24)
  return d === 1 ? "yesterday" : `${d} days ago`
}

// The `nimbus` docs: Get started, Guides, Reference, Devices. Needs a signed-in member only,
// so it works with Secrets off. The strip names this person's sign-ins on every tab.
export default async function CliLayout({ children }: { children: React.ReactNode }) {
  const me = await requireMember()
  const [pol, tokens] = await Promise.all([tokenPolicy(), listCliTokens(me.id)])
  const last = tokens.map((t) => t.lastUsedAt).filter((x): x is string => !!x).sort().at(-1)
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-6">
      <div className="flex flex-col gap-2">
        <Link href="/more" className="flex w-fit items-center gap-1.5 rounded text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50">
          <ArrowLeftIcon className="size-3.5" />
          More
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Command line</h1>
        <p className="max-w-prose text-sm text-pretty text-muted-foreground">
          One <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">nimbus</code> command for your files, Secrets and the container registry, from a terminal, a server or a script.
        </p>
      </div>
      {!pol.cli && (
        <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm">
          An admin turned the command line off on this server. Sign-ins and downloads are paused.
        </p>
      )}
      <section aria-label="Your sign-ins" className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border bg-card px-4 py-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted">
          <TerminalWindowIcon className="size-5 text-muted-foreground" />
        </span>
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-sm font-medium">
            {tokens.length ? `Signed in on ${tokens.length} ${tokens.length === 1 ? "device" : "devices"}` : "Not signed in anywhere yet"}
          </p>
          <p className="text-sm text-muted-foreground">
            {tokens.length
              ? last
                ? `Last used ${ago(last)}. Sign out any you don't recognise.`
                : "None used yet. Sign out any you don't recognise."
              : "Install nimbus and run nimbus login to use your files from a terminal."}
          </p>
        </div>
        <Link
          href={tokens.length ? "/cli/devices" : "/cli#install"}
          className="flex items-center gap-1.5 rounded-md px-2 py-1 text-sm font-medium outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50"
        >
          {tokens.length ? "Manage" : "Get started"}
          <ArrowRightIcon className="size-3.5" />
        </Link>
      </section>
      <CliTabs devices={tokens.length} />
      {children}
    </div>
  )
}
