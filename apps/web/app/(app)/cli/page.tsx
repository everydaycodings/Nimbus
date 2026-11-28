import { GuidePage } from "@/components/guide-page"
import { ApproveBox, Downloads } from "@/components/secrets/device-panel"
import { listBinaries, listNodeFiles } from "@/lib/secrets/cli-files"
import { lookupDevice, tokenPolicy } from "@/lib/secrets/tokens"

// When the terminal asked, in words: a code from long ago is a reason to refuse.
const started = (at: Date) => {
  const m = Math.floor((Date.now() - at.getTime()) / 60_000)
  return m < 1 ? "just now" : m === 1 ? "1 minute ago" : `${m} minutes ago`
}

// Get started (docs/cli/get-started.md, kept in content/cli/get-started.md): install and sign in.
// `nimbus login` opens this with ?code= to approve a terminal.
export default async function CliPage({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  const { code } = await searchParams
  const [pol, binaries, device] = await Promise.all([
    tokenPolicy(),
    Promise.all([listNodeFiles(), listBinaries()]).then((l) => l.flat()),
    code ? lookupDevice(code) : null,
  ])
  return (
    <>
      {code && pol.cli && <ApproveBox code={code} device={device && { ...device, started: started(device.createdAt) }} />}
      <GuidePage file="cli/get-started.md" slots={{ downloads: <Downloads binaries={binaries} /> }} />
    </>
  )
}
