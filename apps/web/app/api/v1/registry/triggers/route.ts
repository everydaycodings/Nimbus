// GET ?repo=: where builds come from {source: {kind: github|git|upload, url, webhookUrl, ...}|null} and the build rules (branch or tag pattern → image tags).
import { fail } from "@/lib/api"
import { repoQuery, reg } from "@/lib/registry/cli"
import { getSource, listRules } from "@/lib/registry/builds"

export const dynamic = "force-dynamic"

export const GET = (req: Request) =>
  reg(req, async (me) => {
    const r = await repoQuery(me, req)
    if (r instanceof Response) return r
    if (!r.canWrite) return fail(403, "forbidden", "You can only read this repository.")
    const [source, rules] = await Promise.all([getSource(r.id), listRules(r.id)])
    return Response.json({ repo: r.fullName, source, rules })
  })
