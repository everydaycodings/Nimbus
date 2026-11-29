// Stand-in for the Batch 3 routes: whoami, /buckets, /s3-keys, a little of the files API for s3 cp, and /registry.
import { createServer } from "node:http"

export async function startB3() {
  const files = new Map() // key -> Buffer (bucket "photos", folder id "n1")
  const uploads = new Map()
  const state = { plans: [], calls: [], tags: ["v1", "v2"], login: null }
  let base = ""
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    const u = new URL(req.url, "http://x")
    const p = u.pathname
    const send = (code, b, h = {}) => res.writeHead(code, { "content-type": "application/json", ...h }).end(b === undefined ? undefined : JSON.stringify(b))
    const json = () => (raw.length ? JSON.parse(raw.toString()) : {})
    state.calls.push(`${req.method} ${p}${u.search}`)
    if (p.startsWith("/blob/")) return res.writeHead(200).end(files.get(decodeURIComponent(p.slice(6))))
    if (p.startsWith("/files/")) {
      const id = p.slice(7)
      if (req.method === "POST") {
        const meta = Object.fromEntries(req.headers["upload-metadata"].split(",").map((kv) => { const [k, v] = kv.split(" "); return [k, Buffer.from(v, "base64").toString()] }))
        const nid = String(uploads.size + 1)
        uploads.set(nid, { meta, data: Buffer.alloc(0) })
        return res.writeHead(201, { location: `/files/${nid}` }).end()
      }
      const up = uploads.get(id)
      if (req.method === "HEAD") return res.writeHead(200, { "upload-offset": String(up.data.length) }).end()
      up.data = Buffer.concat([up.data, raw])
      return res.writeHead(204, { "upload-offset": String(up.data.length) }).end()
    }
    if (req.headers.authorization !== "Bearer nmu_test") return send(401, { error: "unauthorized", message: "Sign in first." })
    if (p === "/api/v1/secrets/whoami")
      return send(200, { type: "user", name: "Tester", email: "t@example.com", server: base, version: "0.2.9", device: "box (linux)", signedInAt: "2026-11-29T14:02:00.000Z", expiresAt: null, scopes: ["files", "secrets"],
        access: { files: { ok: true }, secrets: { ok: true }, buckets: { ok: false, reason: "Off on this server." }, registry: { ok: true } },
        usage: { used: 1024 ** 3, quota: 10 * 1024 ** 3, buckets: 3, registry: { namespace: "ninja", repos: 4, used: 300 * 1024 ** 2, quota: null } } })
    if (p === "/api/v1/buckets" && req.method === "GET") return send(200, { buckets: [{ id: "b1", nodeId: "n1", name: "photos", quiet: false, role: "owner", owner: null, path: "S3 buckets/photos", bytes: 2048, objects: 3, createdAt: "2026-11-17T16:50:00.000Z", gone: false }], endpoint: "http://s3", region: "us-east-1" })
    if (p === "/api/v1/buckets" && req.method === "POST") { state.created = json(); return send(200, {}) }
    if (p === "/api/v1/buckets/photos") return send(200, { id: "b1", nodeId: "n1", name: "photos", role: "owner", path: "S3 buckets/photos", bytes: 2048, allBytes: 2048, objects: 3, createdAt: "2026-11-17T16:50:00.000Z" })
    if (p === "/api/v1/buckets/gone") return send(404, { error: "not-found", message: "No bucket." })
    if (p === "/api/v1/buckets/photos/objects") {
      const pre = u.searchParams.get("prefix") ?? ""
      const items = new Map()
      for (const [k, d] of files) {
        if (!k.startsWith(pre)) continue
        const i = k.indexOf("/", pre.length)
        if (i < 0) items.set(k, { key: k, folder: false, size: d.length, nodeId: encodeURIComponent(k) })
        else items.set(k.slice(0, i + 1), { key: k.slice(0, i + 1), folder: true, size: 0, nodeId: "d:" + k.slice(0, i + 1) })
      }
      return send(200, { items: [...items.values()], next: null })
    }
    if (p === "/api/v1/uploads/exists") return send(200, { matches: json().items.map(() => null) })
    if (p === "/api/v1/uploads/plan") { state.plans.push(json()); return send(200, { token: "tok", rejected: [] }) }
    if (p === "/api/v1/instance") return send(200, { tusUrl: `${base}/files/` })
    if (p === "/api/v1/uploads/finish") { const up = uploads.get(json().uploadUrl.split("/").pop()); files.set(up.meta.path, up.data); return send(200, {}) }
    if (p.startsWith("/api/v1/items/") && p.endsWith("/preview")) return send(200, { url: `${base}/blob/${p.split("/")[4]}` })
    if (p === "/api/v1/s3-keys" && req.method === "POST") { state.key = json(); return send(200, { id: "11111111-2222-3333-4444-555555555555", accessKeyId: "NMS3AAAA", secret: "sekret", endpoint: "http://s3", region: "us-east-1" }) }
    if (p === "/api/v1/registry/repos") return send(200, { repos: [{ fullName: "ninja/app", role: "owner", isPublic: false, archived: false, tags: 2, bytes: 4096, pushedAt: "2026-11-20T10:00:00.000Z" }] })
    if (p === "/api/v1/registry/tags" && req.method === "GET") return send(200, { scan: false, tags: state.tags.map((name) => ({ name, digest: "sha256:" + "ab".repeat(32), bytes: 10, platforms: ["linux/amd64"], pushedAt: "2026-11-20T10:00:00.000Z", immutable: false })) })
    if (p === "/api/v1/registry/tags/delete") { const t = json().tags; state.tags = state.tags.filter((x) => !t.includes(x)); return send(200, { deleted: t, skipped: [] }) }
    if (p === "/api/v1/registry/login") { state.login = json(); return send(200, { ok: true, token: "NMCRtoken", name: "CLI on " + json().host, access: "push", expiresAt: "2027-02-26T00:00:00.000Z", registry: "reg.example:5000", url: "https://reg.example", username: "nimbus" }) }
    send(404, { error: "not_found", message: `${req.method} ${p}` })
  })
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok))
  base = `http://127.0.0.1:${server.address().port}`
  return { url: base, state, files, close: () => server.close() }
}
