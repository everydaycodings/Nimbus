// `nimbus registry login`. POST {host, readOnly?, expiresDays?: 30|90|365|null (default 90, null = never)}: makes the token
// "CLI on <host>" (pull+push, or pull with readOnly), first revoking this member's earlier one with that name. The token comes back once, with
// the host `docker login` needs. DELETE ?host=: `registry logout`, revokes it.
import { fail, withScope } from "@/lib/api"
import { body, out, reg } from "@/lib/registry/cli"
import { createToken, listTokens, revokeToken } from "@/lib/registry/manage"
import { endpoint, EXPIRY_DAYS } from "@/lib/registry/rules"

export const dynamic = "force-dynamic"

const nameOf = (host: unknown) => (typeof host === "string" && host.trim() ? `CLI on ${host.trim()}`.slice(0, 60) : null)
// What docker calls the registry: the endpoint without its scheme.
const hostOf = () => (endpoint() ?? "").replace(/^https?:\/\//, "")

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const name = nameOf(b.host)
    if (!name) return fail(400, "bad_request", "Send host (this machine's name).")
    const days = "expiresDays" in b ? b.expiresDays : 90
    if (days !== null && !EXPIRY_DAYS.some((d) => d === days)) return fail(400, "bad_request", `--expires is ${EXPIRY_DAYS.map((d) => `${d}d`).join(", ")} or never.`)
    for (const t of (await listTokens(me.id)).filter((t) => t.name === name)) await revokeToken(me.id, t.id)
    const readOnly = b.readOnly === true
    const made = await createToken(me.id, { name, access: readOnly ? "pull" : "push", allRepos: true, repoIds: [], expiry: days === null ? "never" : String(days) })
    if (!made.token) return out(made)
    const row = (await listTokens(me.id)).find((t) => t.prefix === made.prefix)
    return Response.json({ ok: true, token: made.token, name, access: readOnly ? "pull" : "push", expiresAt: row?.expiresAt ?? null, registry: hostOf(), url: endpoint(), username: "nimbus" })
  })

// Not behind the registry gate: revoking stays possible after the registry was turned off for you, as on the web.
export const DELETE = (req: Request) =>
  withScope(req, "registry", async (me) => {
    const name = nameOf(new URL(req.url).searchParams.get("host"))
    if (!name) return fail(400, "bad_request", "Send host.")
    const mine = (await listTokens(me.id)).filter((t) => t.name === name)
    for (const t of mine) await revokeToken(me.id, t.id)
    return Response.json({ ok: true, revoked: mine.length, registry: hostOf() })
  })
