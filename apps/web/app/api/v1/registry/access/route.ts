// Who can reach a repository (admins and owners of it only; role limits are the web's).
// GET ?repo=: {collaborators, teams (granted), orgTeams}. POST {repo, email, role: read|write|admin}: adds the collaborator, or changes their role.
// DELETE ?repo=&email=: removes one.
import { fail } from "@/lib/api"
import { body, out, repoFor, repoQuery, reg } from "@/lib/registry/cli"
import { adminRepoAccess } from "@/lib/registry/manage"
import { addCollaborator, removeCollaborator, setCollaboratorRole } from "@/lib/registry/repo-admin"

export const dynamic = "force-dynamic"

const NOT_ADMIN = () => fail(403, "forbidden", "You need admin access to this repository.")

export const GET = (req: Request) =>
  reg(req, async (me) => {
    const r = await repoQuery(me, req)
    if (r instanceof Response) return r
    const a = await adminRepoAccess(me.id, r.id)
    return a ? Response.json({ repo: r.fullName, collaborators: a.collaborators, teams: a.granted, orgTeams: a.teams }) : NOT_ADMIN()
  })

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const r = await repoFor(me, b.repo)
    if (r instanceof Response) return r
    const email = String(b.email ?? "").trim().toLowerCase()
    const a = await adminRepoAccess(me.id, r.id)
    if (!a) return NOT_ADMIN()
    const have = a.collaborators.find((c) => c.email.toLowerCase() === email)
    return out(have ? await setCollaboratorRole(me.id, r.id, have.userId, String(b.role)) : await addCollaborator(me.id, r.id, email, String(b.role)))
  })

export const DELETE = (req: Request) =>
  reg(req, async (me) => {
    const r = await repoQuery(me, req)
    if (r instanceof Response) return r
    const email = (new URL(req.url).searchParams.get("email") ?? "").trim().toLowerCase()
    const a = await adminRepoAccess(me.id, r.id)
    if (!a) return NOT_ADMIN()
    const have = a.collaborators.find((c) => c.email.toLowerCase() === email)
    return have ? out(await removeCollaborator(me.id, r.id, have.userId)) : fail(404, "not_found", "They aren't a collaborator.")
  })
