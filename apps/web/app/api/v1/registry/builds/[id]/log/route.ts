// GET: the whole log as plain text (a running build: what the runner has said so far). Follow live with /events.
import { fail } from "@/lib/api"
import { buildLog } from "@/lib/registry/builds"
import { reg } from "@/lib/registry/cli"
import { writableBuildRepo } from "@/lib/registry/manage"

export const dynamic = "force-dynamic"

export const GET = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  reg(req, async (me) => {
    const id = (await params).id
    if (!(await writableBuildRepo(me.id, id))) return fail(404, "not_found", "No such build.")
    return new Response(await buildLog(id), { headers: { "content-type": "text/plain; charset=utf-8" } })
  })
