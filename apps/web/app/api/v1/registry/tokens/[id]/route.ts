// DELETE: revoke one of your tokens. Like the web, this works even when the registry was turned off for you.
import { fail, withScope } from "@/lib/api"
import { listTokens, revokeToken } from "@/lib/registry/manage"

export const DELETE = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  withScope(req, "registry", async (me) => {
    const { id } = await params
    if (!(await listTokens(me.id)).some((t) => t.id === id)) return fail(404, "not_found", "No such token.")
    await revokeToken(me.id, id)
    return Response.json({ ok: true })
  })
