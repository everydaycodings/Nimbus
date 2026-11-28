// A small in-memory stand-in for the file routes the CLI uses (/api/v1/path, folders, tree, uploads, tus, items).
import { createHash, randomUUID } from "node:crypto"
import { createServer } from "node:http"

export async function startMock() {
  const nodes = new Map() // id -> { id, parent, kind, name, data, meta, album, trashed }
  const uploads = new Map() // id -> { meta, data }
  const log = []
  let base = ""
  const kids = (parent) => [...nodes.values()].filter((n) => n.parent === parent && !n.trashed)
  const child = (parent, name) => kids(parent).find((n) => n.name.toLowerCase() === name.toLowerCase())
  const mkdirp = (names) => {
    let parent = null
    for (const name of names) {
      let n = child(parent, name)
      if (!n) { n = { id: randomUUID(), parent, kind: "folder", name }; nodes.set(n.id, n) }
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
        const nid = randomUUID()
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
      if (n && up.meta.onConflict === "version") n.data = up.data
      else {
        let final = name
        for (let i = 1; child(parent, final); i++) final = name.replace(/(\.[^.]*)?$/, ` (${i})$1`)
        n = { id: randomUUID(), parent, kind: "file", name: final, data: up.data }
        nodes.set(n.id, n)
      }
      n.meta = b.meta; n.album = b.album
      return send(200, { nodeId: n.id, versionId: randomUUID() })
    }
    let r
    // The CLIs must ask for the original (?download=1), never the viewer's preview.
    if ((r = m(/^\/api\/v1\/items\/([^/]+)\/preview$/))) {
      if (u.searchParams.get("download") !== "1") return send(400, { error: "bad-request", message: "Downloads must ask for ?download=1." })
      return send(200, { url: `${base}/blob/${r[1]}`, versionId: `v-${r[1]}`, sha256: sha(nodes.get(r[1])) })
    }
    if (p === "/api/v1/items/trash") { json().ids.forEach((id) => { nodes.get(id).trashed = true }); return send(200, {}) }
    if (p === "/api/v1/items/move") { const b = json(); b.ids.forEach((id) => { nodes.get(id).parent = b.parentId }); return send(200, {}) }
    if ((r = m(/^\/api\/v1\/items\/([^/]+)$/)) && req.method === "PATCH") { nodes.get(r[1]).name = json().name; return send(200, {}) }
    send(404, { error: "not-found", message: `${req.method} ${p}` })
  })
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok))
  base = `http://127.0.0.1:${server.address().port}`
  return {
    url: base,
    log,
    // Everything live, as "kind path size" lines.
    listing: () => walk(null, "", []).map((e) => `${e.kind} ${e.path} ${e.size}`).join("\n"),
    node: (path) => { let parent = null, n; for (const name of path.split("/")) { n = child(parent, name); if (!n) return null; parent = n.id } return n },
    close: () => server.close(),
  }
}
