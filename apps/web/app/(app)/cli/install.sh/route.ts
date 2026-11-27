import { installSh } from "@/lib/cli-install"
import { cliFail, cliLite, serverUrl } from "@/lib/secrets/cli-api"
import { tokenPolicy } from "@/lib/secrets/tokens"

// The one-line installer for the command line. Public, like the downloads it fetches, unless the CLI is off.
export const GET = (req: Request) =>
  cliLite(async () => {
    if (!(await tokenPolicy()).cli) return cliFail(403, "forbidden", "An admin turned the CLI off.")
    return new Response(installSh(serverUrl(req)), { headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" } })
  })
