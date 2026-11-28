// Registry Trash (7 days). GET: repos, tags and untagged images you can restore. DELETE ?id=: delete one for good; without id: empty it all.
import { fail } from "@/lib/api"
import { out, reg } from "@/lib/registry/cli"
import { listTrash, purgeFromTrash } from "@/lib/registry/manage"

export const dynamic = "force-dynamic"

export const GET = (req: Request) => reg(req, async (me) => Response.json({ trash: await listTrash(me.id) }))

export const DELETE = (req: Request) =>
  reg(req, async (me) => {
    const id = new URL(req.url).searchParams.get("id")
    const rows = await listTrash(me.id)
    if (id) {
      const row = rows.find((r) => r.id === id)
      return row ? out(await purgeFromTrash(me.id, row.kind, id)) : fail(404, "not_found", "That is already gone from Trash.")
    }
    const skipped: { id: string; label: string; error: string }[] = []
    let purged = 0
    // Repos last: a repo's tags go with it.
    for (const row of [...rows.filter((r) => r.kind !== "repo"), ...rows.filter((r) => r.kind === "repo")]) {
      const x = await purgeFromTrash(me.id, row.kind, row.id)
      if (x.error) skipped.push({ id: row.id, label: row.label, error: x.error })
      else purged++
    }
    return Response.json({ ok: true, purged, skipped })
  })
