// GET: one build (status, reason, tags, digest, times, who, the rule). Writers of its repository only. The log: /log, or /events for the live stream.
import { fail } from "@/lib/api"
import { reg } from "@/lib/registry/cli"
import { getBuild } from "@/lib/registry/builds"
import { toItem } from "@/lib/registry/build-view"
import { writableBuildRepo } from "@/lib/registry/manage"

export const dynamic = "force-dynamic"

const buildOf = async (me: { id: string }, id: string) => {
  const w = await writableBuildRepo(me.id, id)
  return w ? { w, b: await getBuild(id) } : null
}

export const GET = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  reg(req, async (me) => {
    const x = await buildOf(me, (await params).id)
    if (!x?.b) return fail(404, "not_found", "No such build.")
    const { logTail, ruleSummary, ...b } = x.b
    return Response.json({ ...toItem(b), repo: x.w.fullName, rule: ruleSummary ?? null })
  })
