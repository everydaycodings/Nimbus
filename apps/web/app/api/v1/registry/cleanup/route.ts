// Cleanup policies. GET ?repo=: {policy (the repo's own, null follows its name), nsPolicy, effective}.
// POST {repo}: run the effective policy now. PUT {repo, policy: {keepLast?, untaggedDays?, notPulledDays?, keepPattern?, deletePattern?} | null}: set the repo's own (null: follow the name again).
import { fail } from "@/lib/api"
import { body, out, repoFor, repoQuery, reg } from "@/lib/registry/cli"
import { log, repoDetail, setRepoPolicy, writableRepoId } from "@/lib/registry/manage"
import { applyPolicy } from "@/lib/registry/policy"

export const dynamic = "force-dynamic"

export const GET = (req: Request) =>
  reg(req, async (me) => {
    const r = await repoQuery(me, req)
    if (r instanceof Response) return r
    const d = await repoDetail(me.id, r.fullName)
    return d ? Response.json({ repo: r.fullName, policy: d.policy, nsPolicy: d.nsPolicy, effective: d.policy ?? d.nsPolicy, canWrite: d.canWrite }) : fail(404, "not_found", "That repository isn't here.")
  })

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const r = await repoFor(me, (await body(req)).repo)
    if (r instanceof Response) return r
    const id = await writableRepoId(me.id, r.fullName)
    if (!id) return fail(403, "forbidden", "You can only read this repository.")
    let sel
    try {
      sel = await applyPolicy(id)
    } catch (e) {
      return fail(400, "bad_request", e instanceof Error ? e.message : "The cleanup didn't run.")
    }
    await log(me.id, { repoId: id }, "cleanup_run")
    return Response.json({ ok: true, tags: sel.tags, untagged: sel.untagged })
  })

export const PUT = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const r = await repoFor(me, b.repo)
    if (r instanceof Response) return r
    if (b.policy !== null && (typeof b.policy !== "object" || Array.isArray(b.policy))) return fail(400, "bad_request", "policy is an object, or null.")
    return out(await setRepoPolicy(me.id, r.fullName, b.policy as Record<string, unknown> | null))
  })
