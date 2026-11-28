// GET ?repo=&tag=TAG|sha256:…[&format=json|csv|spdx-json][&platform=linux/amd64]: json (default) is {source, format, packages: [{name, version, type, licenses}], truncated};
// csv and spdx-json are the file itself (what the web's Download gives).
import { fail } from "@/lib/api"
import { repoQuery, reg } from "@/lib/registry/cli"
import { resolveImage } from "@/lib/registry/manage"
import { exportSbom, packagesFor } from "@/lib/registry/sbom"

export const dynamic = "force-dynamic"

export const GET = (req: Request) =>
  reg(req, async (me) => {
    const r = await repoQuery(me, req)
    if (r instanceof Response) return r
    const q = new URL(req.url).searchParams
    const format = q.get("format") ?? "json"
    if (format !== "json" && format !== "csv" && format !== "spdx-json") return fail(400, "bad_request", "format is json, csv or spdx-json.")
    const img = await resolveImage(me.id, r.fullName, q.get("tag") ?? "")
    if (!img) return fail(404, "not_found", `No tag ${q.get("tag")} in ${r.fullName}.`)
    if (format === "json") return Response.json({ repo: r.fullName, tag: q.get("tag"), digest: img.digest, ...(await packagesFor(img.id, img.digest, { platform: q.get("platform") ?? undefined })) })
    const f = await exportSbom(img.id, img.digest, format)
    return f ? new Response(f.body, { headers: { "content-type": f.contentType, "content-disposition": `attachment; filename="${f.filename}"` } }) : fail(404, "not_found", "No package list for that image.")
  })
