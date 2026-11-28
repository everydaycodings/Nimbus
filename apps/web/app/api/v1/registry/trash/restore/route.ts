// POST {id, as?}: bring one trashed item back (a tag under another name with `as` when a live tag has its name: 400 with conflict: true).
import { fail } from "@/lib/api"
import { body, out, reg } from "@/lib/registry/cli"
import { listTrash, restoreFromTrash } from "@/lib/registry/manage"

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const row = (await listTrash(me.id)).find((r) => r.id === b.id)
    if (!row) return fail(404, "not_found", "That is already gone from Trash.")
    const x = await restoreFromTrash(me.id, row.kind, row.id, typeof b.as === "string" ? b.as : undefined)
    return x.conflict ? Response.json({ error: "conflict", message: x.error, conflict: true }, { status: 409 }) : out(x, { kind: row.kind, label: row.label })
  })
