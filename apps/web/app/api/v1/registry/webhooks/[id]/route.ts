// One webhook. GET: its last 10 deliveries. PATCH {enabled}: turn on or off. DELETE: remove it.
import { fail } from "@/lib/api"
import { audit } from "@/lib/audit"
import { body, out, reg } from "@/lib/registry/cli"
import { deleteHook } from "@/lib/registry/hooks"
import { canManageHook, hookDeliveries, hookNamespace, log, setHookEnabled } from "@/lib/registry/manage"

export const dynamic = "force-dynamic"
type P = { params: Promise<{ id: string }> }

const mine = async (me: { id: string }, id: string) => ((await canManageHook(me.id, id)) ? null : fail(403, "forbidden", "You can't change that webhook."))

export const GET = (req: Request, { params }: P) =>
  reg(req, async (me) => {
    const { id } = await params
    return (await mine(me, id)) ?? Response.json({ deliveries: await hookDeliveries(me.id, id) })
  })

export const PATCH = (req: Request, { params }: P) =>
  reg(req, async (me) => {
    const { id } = await params
    const b = await body(req)
    if (typeof b.enabled !== "boolean") return fail(400, "bad_request", "Send enabled: true|false.")
    return (await mine(me, id)) ?? out(await setHookEnabled(me.id, id, b.enabled))
  })

export const DELETE = (req: Request, { params }: P) =>
  reg(req, async (me) => {
    const { id } = await params
    const no = await mine(me, id)
    if (no) return no
    const at = await hookNamespace(id)
    await deleteHook(me.id, id)
    await audit("registry_hook", { detail: "removed a webhook" })
    if (at) await log(me.id, at, "hook_remove")
    return Response.json({ ok: true })
  })
