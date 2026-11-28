import { ArrowLeftIcon } from "@phosphor-icons/react/ssr"
import Link from "next/link"

import { GuidePage } from "@/components/guide-page"
import { ApproveBox, Devices, Downloads } from "@/components/secrets/device-panel"
import { listBinaries, listNodeFiles } from "@/lib/secrets/cli-files"
import { listCliTokens, lookupDevice, tokenPolicy } from "@/lib/secrets/tokens"
import { requireMember } from "@/lib/session"

export const metadata = { title: "Command line · Nimbus" }

// When the terminal asked, in words: a code from long ago is a reason to refuse.
const started = (at: Date) => {
  const m = Math.floor((Date.now() - at.getTime()) / 60_000)
  return m < 1 ? "just now" : m === 1 ? "1 minute ago" : `${m} minutes ago`
}
export const dynamic = "force-dynamic"

// The one guide for the `nimbus` command line (docs/cli.md, kept in content/cli-guide.md): install, sign in,
// files, Secrets, registry. `nimbus login` opens this with ?code= to approve a terminal. Needs a signed-in
// member only, so it works with Secrets off and without unlocking Secrets.
export default async function CliPage({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  const me = await requireMember()
  const { code } = await searchParams
  const [pol, binaries, tokens, device] = await Promise.all([
    tokenPolicy(),
    Promise.all([listNodeFiles(), listBinaries()]).then((l) => l.flat()),
    listCliTokens(me.id),
    code ? lookupDevice(code) : null,
  ])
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
      {code && pol.cli && <ApproveBox code={code} device={device && { ...device, started: started(device.createdAt) }} />}
      <GuidePage file="cli-guide.md" slots={{ downloads: <Downloads binaries={binaries} />, devices: <Devices tokens={tokens} /> }} />
    </div>
  )
}
