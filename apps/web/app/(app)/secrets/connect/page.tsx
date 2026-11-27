import { ArrowLeftIcon } from "@phosphor-icons/react/ssr"
import Link from "next/link"

import { GuidePage } from "@/components/guide-page"
import { pageUnlocked } from "@/lib/secrets/page"

export const metadata = { title: "Connect your apps · Secrets · Nimbus" }

// docs/secrets.md (kept in content/secrets-guide.md), with this server's address in the examples.
// Installing and signing in the command line is on /cli, which covers files too.
export default async function ConnectPage() {
  const me = await pageUnlocked()
  if (!me) return null
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-6">
      <div className="flex flex-col gap-2">
        <Link href="/secrets" className="flex w-fit items-center gap-1.5 rounded text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50">
          <ArrowLeftIcon className="size-3.5" />
          All projects
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">Connect your apps</h1>
        <p className="max-w-prose text-sm text-pretty text-muted-foreground">
          Every way to get a secret out of Nimbus and into a program, server or pipeline. Installing the command line is in the{" "}
          <Link href="/cli" className="underline underline-offset-2">command line guide</Link>.
        </p>
      </div>
      <GuidePage file="secrets-guide.md" slots={{}} />
    </div>
  )
}
