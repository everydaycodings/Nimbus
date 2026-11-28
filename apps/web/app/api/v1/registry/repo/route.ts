// One repository. GET ?repo=ns/name: its settings (no tag list; see /tags) plus the README.
// PATCH {repo, public?, description?, archived?, immutable?, blockCritical?, readme?, rename?: "ns/new"}: changes are applied in that order, the first refusal stops.
// DELETE ?repo=: to Trash for 7 days.
import { fail } from "@/lib/api"
import { body, out, repoFor, repoQuery, reg } from "@/lib/registry/cli"
import { deleteRepo, repoDetail, setBlockCritical, setImmutable, setRepoPublic } from "@/lib/registry/manage"
import { readmeFor, setReadme } from "@/lib/registry/readme"
import { renameRepo, setArchived, setDescription } from "@/lib/registry/repo-admin"
import { splitName } from "@/lib/registry/rules"

export const dynamic = "force-dynamic"

export const GET = (req: Request) =>
  reg(req, async (me) => {
    const r = await repoQuery(me, req)
    if (r instanceof Response) return r
    const d = await repoDetail(me.id, r.fullName)
    if (!d) return fail(404, "not_found", "That repository isn't here, or you can't open it.")
    const { tags, ...rest } = d
    return Response.json({ ...rest, tags: tags.length, readme: await readmeFor(r.id) })
  })

export const PATCH = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const r = await repoFor(me, b.repo)
    if (r instanceof Response) return r
    const steps: (() => Promise<{ error?: string }>)[] = []
    if (typeof b.public === "boolean") steps.push(() => setRepoPublic(me.id, r.fullName, b.public as boolean))
    if ("description" in b) steps.push(() => setDescription(me.id, r.id, typeof b.description === "string" ? b.description : null))
    if (typeof b.archived === "boolean") steps.push(() => setArchived(me.id, r.id, b.archived as boolean))
    if (typeof b.immutable === "string") steps.push(() => setImmutable(me.id, r.fullName, b.immutable as string))
    if (typeof b.blockCritical === "boolean") steps.push(() => setBlockCritical(me.id, r.fullName, b.blockCritical as boolean))
    if ("readme" in b) steps.push(() => setReadme(me.id, r.id, typeof b.readme === "string" ? b.readme : null))
    let fullName = r.fullName
    if (typeof b.rename === "string") {
      const to = splitName(b.rename)
      if (!to) return fail(400, "bad_request", "rename must be namespace/name.")
      steps.push(async () => {
        const x = await renameRepo(me.id, r.id, { namespace: to.namespace, name: to.repo })
        if (x.fullName) fullName = x.fullName
        return x
      })
    }
    if (!steps.length) return fail(400, "bad_request", "Nothing to change.")
    for (const s of steps) {
      const x = await s()
      if (x.error) return out(x)
    }
    return Response.json({ ok: true, repo: fullName })
  })

export const DELETE = (req: Request) =>
  reg(req, async (me) => {
    const r = await repoQuery(me, req)
    return r instanceof Response ? r : out(await deleteRepo(me.id, r.fullName))
  })
