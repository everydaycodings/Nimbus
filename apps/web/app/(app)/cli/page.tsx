import { ArrowLeftIcon } from "@phosphor-icons/react/ssr"
import Link from "next/link"

import { ApproveBox, Devices, Downloads } from "@/components/secrets/device-panel"
import { listBinaries, listNodeFiles } from "@/lib/secrets/cli-files"
import { listCliTokens, lookupDevice, tokenPolicy } from "@/lib/secrets/tokens"
import { requireMember } from "@/lib/session"

export const metadata = { title: "Command line · Nimbus" }
export const dynamic = "force-dynamic"

// Sign in the command line (`nimbus login` opens this with ?code=), download it, and see which devices are signed in.
// Needs a signed-in member only: it works with Secrets off and without unlocking Secrets.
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
    <div className="mx-auto flex w-full min-w-0 max-w-3xl flex-col gap-6">
      <div className="flex flex-col gap-2">
        <Link href="/more" className="flex w-fit items-center gap-1.5 rounded text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50">
          <ArrowLeftIcon className="size-4" />
          More
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Command line</h1>
        <p className="max-w-prose text-sm text-pretty text-muted-foreground">
          Upload, download and sync your files from a terminal, a server or a script.
        </p>
      </div>
      {!pol.cli && (
        <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm">
          An admin turned the command line off on this server. Sign-ins and downloads are paused.
        </p>
      )}
      {code && pol.cli && <ApproveBox code={code} device={device} />}
      <section className="flex flex-col gap-2" aria-label="Your files">
        <h2 className="text-base font-semibold">Your files</h2>
        <p className="text-sm text-pretty text-muted-foreground">Download the command line, then sign in with <code>nimbus login --server {"<this address>"}</code>.</p>
        <pre className="overflow-x-auto rounded-lg border bg-muted/40 p-3 text-xs">{`nimbus upload ~/Documents --to Backup
nimbus upload ~/Pictures --photos
nimbus download Backup ~/restore
nimbus ls   nimbus mkdir   nimbus mv   nimbus rm      (rm goes to the trash)
nimbus sync ~/site Sites/site --dry-run`}</pre>
      </section>
      <section className="flex flex-col gap-2" aria-label="Downloads">
        <h2 className="text-base font-semibold">Downloads</h2>
        <Downloads binaries={binaries} />
      </section>
      <Devices tokens={tokens} />
    </div>
  )
}
