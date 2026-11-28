// POST: send one signed "test" delivery now. {ok, status, error}; a delivery that failed is still a 200 with ok: false.
import { fail } from "@/lib/api"
import { reg } from "@/lib/registry/cli"
import { testHook } from "@/lib/registry/hooks"
import { canManageHook } from "@/lib/registry/manage"

export const POST = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  reg(req, async (me) => {
    const { id } = await params
    if (!(await canManageHook(me.id, id))) return fail(403, "forbidden", "You can't change that webhook.")
    try {
      const r = await testHook(me.id, id)
      return Response.json({ ok: !r.error && Boolean(r.status && r.status < 400), status: r.status, error: r.error })
    } catch (e) {
      return fail(400, "bad_request", e instanceof Error ? e.message : "The test didn't send.")
    }
  })
