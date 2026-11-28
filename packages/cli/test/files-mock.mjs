// A small in-memory stand-in for the file routes the CLI uses (/api/v1/path, folders, tree, uploads, tus, items).
import { createHash } from "node:crypto"
import { createServer } from "node:http"

export async function startMock() {
  const nodes = new Map() // id -> { id, parent, kind, name, data, meta, album, trashed }
  const uploads = new Map() // id -> { meta, data }
  const log = []
  let seq = 0
  const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}` // the same ids in every run
  const transfers = []
  const links = [] // { id, node, token, name, expiresAt, allowDownload, request }
  let base = ""
  let clock = 1_700_000_000_000
  const pathOf = (n) => { const parts = []; for (let x = n; x; x = nodes.get(x.parent)) parts.unshift(x.name); return parts.join("/") }
  const sizeOf = (n) => (n.kind === "file" ? (n.data?.length ?? 0) : [...nodes.values()].filter((k) => k.parent === n.id && !k.trashed).reduce((a, k) => a + sizeOf(k), 0))
  const kids = (parent) => [...nodes.values()].filter((n) => n.parent === parent && !n.trashed)
  const child = (parent, name) => kids(parent).find((n) => n.name.toLowerCase() === name.toLowerCase())
  const mkdirp = (names) => {
    let parent = null
    for (const name of names) {
      let n = child(parent, name)
      if (!n) { n = { id: uid(), parent, kind: "folder", name }; nodes.set(n.id, n) }
      parent = n.id
    }
    return parent
  }
  const item = (n) => ({ id: n.id, kind: n.kind, name: n.name, size: n.data?.length ?? 0 })
  const sha = (n) => (n.data ? createHash("sha256").update(n.data).digest("hex") : null)
  const walk = (parent, prefix, out) => {
    for (const n of kids(parent).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = prefix ? `${prefix}/${n.name}` : n.name
      out.push({ id: n.id, path, kind: n.kind, size: n.data?.length ?? 0, sha256: n.kind === "file" ? sha(n) : null, versionId: n.kind === "file" ? `v-${n.id}` : null })
      if (n.kind === "folder") walk(n.id, path, out)
    }
    return out
  }
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    const u = new URL(req.url, "http://x")
    const p = u.pathname
    const send = (code, b, headers = {}) => res.writeHead(code, { "content-type": "application/json", ...headers }).end(b === undefined ? undefined : JSON.stringify(b))
    const json = () => (raw.length ? JSON.parse(raw.toString()) : {})
    log.push(`${req.method} ${p}`)
    if (p === "/api/v1/instance") return send(200, { tusUrl: `${base}/files/` })
    if (p.startsWith("/blob/")) {
      const n = nodes.get(p.slice(6))
      const range = /bytes=(\d+)-/.exec(req.headers.range ?? "")
      if (range) return res.writeHead(206, { "content-range": `bytes ${range[1]}-` }).end(n.data.subarray(Number(range[1])))
      return res.writeHead(200).end(n.data)
    }
    if (p.startsWith("/files/")) {
      const id = p.slice(7)
      if (req.method === "POST") {
        const meta = Object.fromEntries(req.headers["upload-metadata"].split(",").map((kv) => { const [k, v] = kv.split(" "); return [k, Buffer.from(v, "base64").toString()] }))
        const nid = uid()
        uploads.set(nid, { meta, length: Number(req.headers["upload-length"]), data: Buffer.alloc(0) })
        return res.writeHead(201, { location: `/files/${nid}` }).end()
      }
      const up = uploads.get(id)
      if (!up) return res.writeHead(404).end()
      if (req.method === "HEAD") return res.writeHead(200, { "upload-offset": String(up.data.length) }).end()
      if (req.method === "PATCH") {
        if (Number(req.headers["upload-offset"]) !== up.data.length) return res.writeHead(409).end()
        up.data = Buffer.concat([up.data, raw])
        return res.writeHead(204, { "upload-offset": String(up.data.length) }).end()
      }
    }
    if (req.headers.authorization !== "Bearer nmu_test") return send(401, { error: "signed-out", message: "Sign in first." })
    const m = (re) => re.exec(p)
    if (p === "/api/v1/path") {
      const names = (u.searchParams.get("p") ?? "").split("/").filter(Boolean)
      let parent = null, hit = { id: null, kind: "folder", name: "", size: 0 }
      for (const name of names) {
        const n = child(parent, name)
        if (!n) return send(404, { error: "not-found", message: "That path isn't there." })
        hit = item(n); parent = n.id
      }
      return send(200, hit)
    }
    if (p === "/api/v1/files" || m(/^\/api\/v1\/folders\/(.+)$/)) {
      const id = p === "/api/v1/files" ? null : m(/^\/api\/v1\/folders\/(.+)$/)[1]
      return send(200, { items: kids(id).map(item), total: 0, nextCursor: null, tags: [] })
    }
    if (p === "/api/v1/tree") {
      const f = u.searchParams.get("folder")
      return send(200, { entries: walk(f, "", []), truncated: false })
    }
    if (p === "/api/v1/uploads/folders") { json().paths.forEach((x) => mkdirp(x.split("/"))); return send(200, {}) }
    if (p === "/api/v1/uploads/exists") {
      const all = [...nodes.values()].filter((n) => n.kind === "file" && !n.trashed)
      return send(200, { matches: json().items.map((i) => { const h = all.find((n) => sha(n) === i.sha256); return h ? { id: h.id, path: h.name, by: "sha256" } : null }) })
    }
    if (p === "/api/v1/uploads/plan") { const b = json(); log.push(`plan purpose=${b.purpose ?? ""}`); return send(200, { token: "tok", conflicts: [], rejected: b.entries.filter((e) => e.path.endsWith(".exe")).map((e) => ({ path: e.path, reason: "Blocked type." })) }) }
    if (p === "/api/v1/uploads/finish") {
      const b = json()
      const up = uploads.get(b.uploadUrl.split("/").pop())
      if (!up || up.data.length !== up.length) return send(400, { error: "bad-request", message: "That upload hasn't finished yet." })
      const names = up.meta.path.split("/")
      const name = names.pop()
      const parent = mkdirp(names)
      let n = child(parent, name)
      if (n && up.meta.onConflict === "version") {
        n.data = up.data
        n.versions.push({ id: uid(), number: n.versions.length + 1, size: up.data.length, createdAt: new Date(clock += 1000).toISOString(), uploadedBy: "Tester", note: null, keep: false })
      } else {
        let final = name
        for (let i = 1; child(parent, final); i++) final = name.replace(/(\.[^.]*)?$/, ` (${i})$1`)
        n = { id: uid(), parent, kind: "file", name: final, data: up.data, versions: [{ id: uid(), number: 1, size: up.data.length, createdAt: new Date(clock += 1000).toISOString(), uploadedBy: "Tester", note: null, keep: false }] }
        nodes.set(n.id, n)
      }
      n.meta = b.meta; n.album = b.album
      return send(200, { nodeId: n.id, versionId: uid() })
    }
    let r
    // The CLIs must ask for the original (?download=1), never the viewer's preview.
    if ((r = m(/^\/api\/v1\/items\/([^/]+)\/preview$/))) {
      if (u.searchParams.get("download") !== "1") return send(400, { error: "bad-request", message: "Downloads must ask for ?download=1." })
      return send(200, { url: `${base}/blob/${r[1]}`, versionId: `v-${r[1]}`, sha256: sha(nodes.get(r[1])) })
    }
    if (p === "/api/v1/items/trash") { json().ids.forEach((id) => { const n = nodes.get(id); n.trashedFrom = pathOf(n); n.trashedAt = new Date(clock += 1000).toISOString(); n.trashed = true }); return send(200, {}) }
    if (p === "/api/v1/secrets/whoami") return send(200, { type: "user", name: "Tester", email: "tester@example.com" })
    const trashed = () => [...nodes.values()].filter((n) => n.trashed).sort((a, b) => (a.trashedAt < b.trashedAt ? 1 : -1))
    if (p === "/api/v1/trash") return send(200, { items: trashed().map((n) => ({ ...item(n), trashedAt: n.trashedAt, trashedFrom: n.trashedFrom })), nextCursor: null, total: trashed().length, tags: [], retentionDays: 30 })
    if (p === "/api/v1/items/restore") { json().ids.forEach((id) => { nodes.get(id).trashed = false }); return send(200, {}) }
    if (p === "/api/v1/items/delete") { json().ids.forEach((id) => nodes.delete(id)); return send(200, {}) }
    if (p === "/api/v1/trash/empty") { trashed().forEach((n) => nodes.delete(n.id)); return send(200, {}) }
    if (p === "/api/v1/tags") return send(200, { tags: [] })
    if (p === "/api/v1/search") {
      const q = (u.searchParams.get("q") ?? "").toLowerCase()
      const hits = [...nodes.values()].filter((n) => !n.trashed && n.name.toLowerCase().includes(q)).sort((a, b) => (pathOf(a) < pathOf(b) ? -1 : 1))
      return send(200, { items: hits.map((n) => ({ ...item(n), path: pathOf(n), snippet: n.kind === "file" ? `\u0001${q}\u0002 in\n${n.name}` : null })), nextCursor: null, total: hits.length, tags: [] })
    }
    if (p === "/api/v1/storage") {
      const f = u.searchParams.get("folder")
      const items = kids(f).map((n) => ({ id: n.id, kind: n.kind, name: n.name, size: sizeOf(n) }))
      return send(200, { usage: { used: 12 * 1024 ** 3, quota: 50 * 1024 ** 3, images: 3.1 * 1024 ** 3, videos: 6 * 1024 ** 3, docs: 1.2 * 1024 ** 3, other: 800 * 1024 ** 2, vault: 0, extra: 1024 ** 3, transfers: 0, s3: 0, registry: 0, registryQuota: null }, folder: { id: f, path: [], bytes: items.reduce((a, i) => a + i.size, 0), items } })
    }
    if (p === "/api/v1/items/move") { const b = json(); b.ids.forEach((id) => { nodes.get(id).parent = b.parentId }); return send(200, {}) }
    const tview = (t) => ({ id: t.id, title: t.title ?? null, status: t.status, expiresAt: "2030-01-01T00:00:00.000Z", fileCount: t.files.length, bytes: t.files.reduce((a, f) => a + f.size, 0), downloads: 0, linkToken: t.linkToken, recipients: (t.emails ?? []).map((email) => ({ email })), files: t.files })
    if (p === "/api/v1/transfers" && req.method === "GET") return send(200, { transfers: transfers.filter((t) => !t.draft).reverse().map(tview), options: { enabled: true, maxDays: 30, email: true } })
    if (p === "/api/v1/transfers" && req.method === "POST") { const b = json(); const t = { id: uid(), ...b, draft: true, status: "active", files: [], linkToken: null }; transfers.push(t); return send(200, { id: t.id }) }
    if ((r = m(/^\/api\/v1\/transfers\/([^/]+)(\/files|\/finalise|\/revoke)?$/))) {
      const t = transfers.find((x) => x.id === r[1])
      if (!t) return send(404, { error: "not-found", message: "No such transfer." })
      if (r[2] === "/files") { const b = json(); t.files.push({ id: uid(), name: b.name, size: b.size }); return send(200, { token: "tt" }) }
      if (r[2] === "/finalise") { t.draft = false; t.linkToken = t.link ? `tl${transfers.indexOf(t) + 1}` : null; return send(200, { transfer: tview(t) }) }
      if (r[2] === "/revoke") { t.status = "revoked"; return send(200, {}) }
      return send(200, { transfer: tview(t), events: [{ id: uid(), who: "Someone", kind: "download", ip: null, ua: null, detail: null, at: "2026-02-01T00:00:00.000Z" }] })
    }
    if ((r = m(/^\/api\/v1\/items\/([^/]+)\/versions$/))) {
      const n = nodes.get(r[1])
      return send(200, { versions: [...n.versions].reverse().map((v, i) => ({ ...v, current: i === 0 })) })
    }
    if ((r = m(/^\/api\/v1\/items\/([^/]+)\/links$/)) && req.method === "POST") {
      const b = json()
      const l = { id: uid(), node: r[1], token: `tok${links.length + 1}`, name: b.name ?? "", expiresAt: null, allowDownload: true, request: !!b.request, password: b.password }
      links.push(l)
      return send(200, { id: l.id })
    }
    if ((r = m(/^\/api\/v1\/items\/([^/]+)\/shares$/))) {
      const info = (l) => ({ id: l.id, token: l.token, name: l.name, expiresAt: l.expiresAt, hasPassword: !!l.password, allowView: !l.request, allowDownload: l.allowDownload && !l.request, allowUpload: l.request, viewCount: 0, downloadCount: 0 })
      return send(200, { links: links.filter((l) => l.node === r[1]).map(info) })
    }
    if (m(/^\/api\/v1\/links\/([^/]+)\/events$/)) return send(200, { events: [{ kind: "view", ip: "1.2.3.4", ua: null, detail: null, at: "2026-01-01T00:00:00.000Z" }, { kind: "download", ip: null, ua: null, detail: "a.txt", at: "2026-01-02T00:00:00.000Z" }] })
    if (p === "/api/v1/shared") return send(200, { items: [...new Set(links.map((l) => l.node))].map((id) => ({ ...item(nodes.get(id)), hasLink: true })), nextCursor: null, total: 0, tags: [] })
    if ((r = m(/^\/api\/v1\/links\/([^/]+)$/))) {
      const l = links.find((x) => x.id === r[1])
      if (req.method === "PATCH") { Object.assign(l, json()); return send(200, {}) }
      if (req.method === "DELETE") { links.splice(links.indexOf(l), 1); return send(200, {}) }
    }
    if ((r = m(/^\/api\/v1\/items\/([^/]+)$/)) && req.method === "PATCH") { nodes.get(r[1]).name = json().name; return send(200, {}) }
    send(404, { error: "not-found", message: `${req.method} ${p}` })
  })
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok))
  base = `http://127.0.0.1:${server.address().port}`
  return {
    url: base,
    log,
    links,
    // Everything live, as "kind path size" lines.
    listing: () => walk(null, "", []).map((e) => `${e.kind} ${e.path} ${e.size}`).join("\n"),
    node: (path) => { let parent = null, n; for (const name of path.split("/")) { n = child(parent, name); if (!n) return null; parent = n.id } return n },
    close: () => server.close(),
  }
}
