// POST {repo, team: name or id, role: read|write|admin|null}: gives an org team a role on one of the org's repositories (null takes it away). Org owners only.
import { fail } from "@/lib/api"
import { body, out, repoFor, reg } from "@/lib/registry/cli"
import { adminRepoAccess } from "@/lib/registry/manage"
import { setTeamRepo } from "@/lib/registry/repo-admin"

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const r = await repoFor(me, b.repo)
    if (r instanceof Response) return r
    const a = await adminRepoAccess(me.id, r.id)
    if (!a) return fail(403, "forbidden", "You need admin access to this repository.")
    const t = a.teams.find((t) => t.id === b.team || t.name === b.team)
    if (!t) return fail(404, "not_found", "No such team in this repository's org.")
    return out(await setTeamRepo(me.id, t.id, r.id, b.role === null ? null : String(b.role)))
  })
