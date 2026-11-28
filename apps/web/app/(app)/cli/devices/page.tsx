import { Devices } from "@/components/secrets/device-panel"
import { listCliTokens } from "@/lib/secrets/tokens"
import { requireMember } from "@/lib/session"

export const metadata = { title: "Devices · Command line · Nimbus" }

// Every terminal signed in as me, with sign-out (also in Account → Command line).
export default async function Page() {
  const me = await requireMember()
  const tokens = await listCliTokens(me.id)
  return (
    <div className="flex max-w-3xl flex-col gap-4">
      <p className="max-w-prose text-sm text-pretty text-muted-foreground">
        Each one acts as you with the access it was given at sign-in. Signing one out stops its token at once; it can sign in again with <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">nimbus login</code>. Servers and CI jobs using <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">NIMBUS_TOKEN</code> show here under the name of the machine that signed in.
      </p>
      <Devices tokens={tokens} heading={false} all />
    </div>
  )
}
