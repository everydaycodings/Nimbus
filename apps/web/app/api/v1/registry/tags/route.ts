// GET ?repo=ns/name: the tags, newest first, with scan counts when scanning is on.
import { repoQuery, reg } from "@/lib/registry/cli"
import { repoDetail } from "@/lib/registry/manage"
import { scanAvailable, scanSummaries } from "@/lib/registry/scan"

export const dynamic = "force-dynamic"

export const GET = (req: Request) =>
  reg(req, async (me) => {
    const r = await repoQuery(me, req)
    if (r instanceof Response) return r
    const d = await repoDetail(me.id, r.fullName)
    const tags = d?.tags ?? []
    const on = await scanAvailable()
    const sums = on ? await scanSummaries(tags.flatMap((t) => (t.manifestId ? [t.manifestId] : []))) : {}
    return Response.json({
      repo: r.fullName,
      scan: on,
      tags: tags.map(({ manifestId, ...t }) => ({ ...t, scan: (manifestId && sums[manifestId]) || null })),
    })
  })
