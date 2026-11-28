// GET: every repository you can reach (yours and orgs'), with your role. POST {repo: "ns/name", public?, description?}: create one.
import { fail } from "@/lib/api"
import { setDescription } from "@/lib/registry/repo-admin"
import { body, out, reg } from "@/lib/registry/cli"
import { createRepository, listRepos } from "@/lib/registry/manage"
import { splitName } from "@/lib/registry/rules"

export const dynamic = "force-dynamic"

export const GET = (req: Request) => reg(req, async (me) => Response.json({ repos: await listRepos(me.id) }))

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const p = typeof b.repo === "string" ? splitName(b.repo) : null
    if (!p) return fail(400, "bad_request", "repo must be namespace/name.")
    const made = await createRepository(me.id, { namespace: p.namespace, name: p.repo, isPublic: b.public === true })
    if (made.error || typeof b.description !== "string" || !b.description) return out(made)
    const id = (await listRepos(me.id)).find((r) => r.fullName === made.fullName)?.id
    // The repo exists now; a bad description is reported, not rolled back.
    return out(id ? await setDescription(me.id, id, b.description) : {}, { fullName: made.fullName })
  })
