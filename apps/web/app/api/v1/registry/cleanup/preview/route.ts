// GET ?repo=: what the effective cleanup policy would move to Trash now: {tags: [name], untagged: [digest]} (nothing changes).
import { fail } from "@/lib/api"
import { repoQuery, reg } from "@/lib/registry/cli"
import { previewPolicy } from "@/lib/registry/policy"

export const dynamic = "force-dynamic"

export const GET = (req: Request) =>
  reg(req, async (me) => {
    const r = await repoQuery(me, req)
    if (r instanceof Response) return r
    if (!r.canWrite) return fail(403, "forbidden", "You can only read this repository.")
    return Response.json({ repo: r.fullName, ...(await previewPolicy(r.id)) })
  })
