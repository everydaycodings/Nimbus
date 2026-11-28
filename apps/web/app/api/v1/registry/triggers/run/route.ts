// POST {repo, rule?: rule id, ref?: {type: branch|tag, name}}: start a build from the connected source (what "Build now" does). {id} of the build.
import { fail } from "@/lib/api"
import { body, out, repoFor, reg } from "@/lib/registry/cli"
import { startBuild } from "@/lib/registry/builds"

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const r = await repoFor(me, b.repo)
    if (r instanceof Response) return r
    const ref = b.ref as { type?: unknown; name?: unknown } | undefined
    if (ref && ((ref.type !== "branch" && ref.type !== "tag") || typeof ref.name !== "string")) return fail(400, "bad_request", "ref is {type: branch|tag, name}.")
    return out(await startBuild(me.id, r.id, { ruleId: typeof b.rule === "string" ? b.rule : undefined, ref: ref as { type: "branch" | "tag"; name: string } | undefined }))
  })
