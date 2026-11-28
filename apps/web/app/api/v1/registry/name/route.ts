// GET ?name=x: is it free? POST {name}: claim your registry name (what /registry asks first).
import { fail } from "@/lib/api"
import { body, out, reg } from "@/lib/registry/cli"
import { checkName, claimName, registryState } from "@/lib/registry/manage"

export const dynamic = "force-dynamic"

export const GET = (req: Request) => reg(req, async () => Response.json(await checkName(String(new URL(req.url).searchParams.get("name") ?? "").slice(0, 64))), true)

export const POST = (req: Request) =>
  reg(
    req,
    async (me) => {
      if ((await registryState(me.id)) !== "unclaimed") return fail(400, "bad_request", "You already have a registry name.")
      return out(await claimName(me.id, String((await body(req)).name ?? "")))
    },
    true
  )
