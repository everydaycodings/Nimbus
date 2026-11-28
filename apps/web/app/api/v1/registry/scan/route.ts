// GET ?repo=&tag=TAG|sha256:…: the scan of one image: {scan: "on"|"off", status, critical, high, medium, low, scannedAt, vulns: [...], error}.
// POST {repo, tag}: scan it again (writers). Counts for every tag come with GET /tags.
import { fail } from "@/lib/api"
import { body, out, repoFor, repoQuery, reg } from "@/lib/registry/cli"
import { repoDetail, writableTagManifest } from "@/lib/registry/manage"
import { requestScan, scanAvailable, scanReport, scanSummaries } from "@/lib/registry/scan"

export const dynamic = "force-dynamic"

export const GET = (req: Request) =>
  reg(req, async (me) => {
    const r = await repoQuery(me, req)
    if (r instanceof Response) return r
    const ref = new URL(req.url).searchParams.get("tag") ?? ""
    const t = (await repoDetail(me.id, r.fullName))?.tags.find((t) => t.name === ref || t.digest === ref)
    if (!t) return fail(404, "not_found", `No tag ${ref} in ${r.fullName}.`)
    const on = await scanAvailable()
    const s = on && t.manifestId ? ((await scanSummaries([t.manifestId]))[t.manifestId] ?? null) : null
    const rep = on && s && t.manifestId ? await scanReport(t.manifestId) : null
    return Response.json({ repo: r.fullName, tag: t.name, digest: t.digest, scan: on ? "on" : "off", ...s, vulns: rep?.vulns ?? [], error: rep?.error ?? null })
  })

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const r = await repoFor(me, b.repo)
    if (r instanceof Response) return r
    if (!(await scanAvailable())) return fail(400, "bad_request", "Scanning isn't turned on on this server.")
    const id = await writableTagManifest(me.id, r.fullName, String(b.tag ?? ""))
    if (!id) return fail(r.canWrite ? 404 : 403, r.canWrite ? "not_found" : "forbidden", r.canWrite ? `No tag ${b.tag} in ${r.fullName}.` : "You can only read this repository.")
    await requestScan(id)
    return out({})
  })
