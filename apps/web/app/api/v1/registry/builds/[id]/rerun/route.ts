// POST: run a finished build again (same rule, ref and settings). {id} of the new build.
import { fail } from "@/lib/api"
import { retryBuild } from "@/lib/registry/builds"
import { out, reg } from "@/lib/registry/cli"
import { writableBuildRepo } from "@/lib/registry/manage"

export const POST = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  reg(req, async (me) => {
    const id = (await params).id
    return (await writableBuildRepo(me.id, id)) ? out(await retryBuild(me.id, id)) : fail(404, "not_found", "No such build.")
  })
