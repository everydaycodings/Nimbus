// GET: your orgs. GET ?org=NAME: its members. POST {org, email, role: owner|write|read}: add a member or change a role. DELETE ?org=&email=: remove one.
import { fail } from "@/lib/api"
import type { Me } from "@/lib/session"
import { body, out, reg } from "@/lib/registry/cli"
import { addOrgMember, listOrgs, orgMembers, removeOrgMember, setOrgRole } from "@/lib/registry/manage"

export const dynamic = "force-dynamic"

const orgOf = async (me: Me, name: unknown) => (await listOrgs(me.id)).find((o) => o.name === name)

export const GET = (req: Request) =>
  reg(req, async (me) => {
    const name = new URL(req.url).searchParams.get("org")
    if (!name) return Response.json({ orgs: await listOrgs(me.id) })
    const o = await orgOf(me, name)
    return o ? Response.json({ org: o.name, members: await orgMembers(me.id, o.id) }) : fail(404, "not_found", "No such org.")
  })

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const o = await orgOf(me, b.org)
    if (!o) return fail(404, "not_found", "No such org.")
    const email = String(b.email ?? "").trim().toLowerCase()
    const have = (await orgMembers(me.id, o.id)).find((m) => m.email.toLowerCase() === email)
    return out(have ? await setOrgRole(me.id, o.id, have.userId, String(b.role)) : await addOrgMember(me.id, o.id, email, String(b.role)))
  })

export const DELETE = (req: Request) =>
  reg(req, async (me) => {
    const q = new URL(req.url).searchParams
    const o = await orgOf(me, q.get("org"))
    if (!o) return fail(404, "not_found", "No such org.")
    const have = (await orgMembers(me.id, o.id)).find((m) => m.email.toLowerCase() === (q.get("email") ?? "").trim().toLowerCase())
    return have ? out(await removeOrgMember(me.id, o.id, have.userId)) : fail(404, "not_found", "They aren't a member.")
  })
