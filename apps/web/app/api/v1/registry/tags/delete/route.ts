// POST {repo, tags: ["1.0", …]} (200 at most): each goes through deleteTag (immutable and archived rules, audit, activity).
// Answers {deleted: [tag], skipped: [{tag, error}]}; a repo you can only read is a 403.
import { fail } from "@/lib/api"
import { body, repoFor, reg } from "@/lib/registry/cli"
import { deleteTag } from "@/lib/registry/manage"

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const r = await repoFor(me, b.repo)
    if (r instanceof Response) return r
    if (!r.canWrite) return fail(403, "forbidden", "You can only read this repository.")
    if (!Array.isArray(b.tags) || !b.tags.length) return fail(400, "bad_request", "Send tags: [..].")
    const deleted: string[] = []
    const skipped: { tag: string; error: string }[] = []
    for (const tag of b.tags.slice(0, 200).map(String)) {
      const x = await deleteTag(me.id, r.fullName, tag)
      if (x.error || !x.id) skipped.push({ tag, error: x.error ?? "Already gone." })
      else deleted.push(tag)
    }
    return Response.json({ ok: true, deleted, skipped })
  })
