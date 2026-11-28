// Webhooks (owners of the name only). GET ?repo=ns/name or ?namespace=ns: the hooks. POST {repo | namespace, url, events?: [push,delete,scan,build] (default all)}: the secret comes back once.
import { fail } from "@/lib/api"
import { audit } from "@/lib/audit"
import { body, reg } from "@/lib/registry/cli"
import { createHook } from "@/lib/registry/hooks"
import { hookTarget, listHooksFor, log } from "@/lib/registry/manage"
import { splitName } from "@/lib/registry/rules"

export const dynamic = "force-dynamic"

// "ns/repo" or "ns": the namespace and the repo part (undefined for namespace-wide).
const scope = (repo: unknown, ns: unknown) => {
  if (typeof repo === "string") {
    const p = splitName(repo)
    return p && { ns: p.namespace, repo: p.repo }
  }
  return typeof ns === "string" && ns ? { ns, repo: undefined } : null
}
const EVENTS = ["push", "delete", "scan", "build"]

export const GET = (req: Request) =>
  reg(req, async (me) => {
    const q = new URL(req.url).searchParams
    const s = scope(q.get("repo"), q.get("namespace"))
    if (!s) return fail(400, "bad_request", "Send repo=ns/name or namespace=ns.")
    return Response.json({ hooks: await listHooksFor(me.id, s.ns, s.repo) })
  })

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const s = scope(b.repo, b.namespace)
    if (!s) return fail(400, "bad_request", "Send repo=ns/name or namespace=ns.")
    const target = await hookTarget(me.id, s.ns, s.repo)
    if (!target) return fail(403, "forbidden", "You can't add webhooks here.")
    const events = Array.isArray(b.events) ? b.events.map(String) : EVENTS
    if (!events.length || events.some((e) => !EVENTS.includes(e))) return fail(400, "bad_request", `events are ${EVENTS.join(", ")}.`)
    const url = String(b.url ?? "").trim()
    try {
      const r = await createHook(me.id, { ...target, url, events: events as ("push" | "delete" | "scan" | "build")[] })
      await audit("registry_hook", { detail: `added ${s.repo ? `${s.ns}/${s.repo}` : s.ns}: ${url}` })
      await log(me.id, target, "hook_add", { url })
      return Response.json({ ok: true, id: r.id, secret: r.secret })
    } catch (e) {
      return fail(400, "bad_request", e instanceof Error ? e.message : "Couldn't add the webhook.")
    }
  })
