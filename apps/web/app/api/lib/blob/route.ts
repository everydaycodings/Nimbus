import { lookup } from "mime-types"

import { parseLibKey } from "@/lib/library-rules"
import { getRange } from "@/lib/s3"
import { readToken } from "@/lib/upload-rules"

const say = (status: number, headers?: HeadersInit) => new Response(null, { status, headers })

// A library file's bytes, with Range, for the address presignGet (lib/s3.ts) hands out. The signed token is the
// only access check: it names the file, how to present it and when it stops working (the AI service reads it
// too, so there is no session).
export async function GET(req: Request) {
  const t = readToken<{ exp: number; k: string; d?: string; y?: string }>("lib-blob", new URL(req.url).searchParams.get("t"))
  if (!t || t.exp < Date.now()) return say(403)
  const rel = parseLibKey(t.k)?.rel
  if (!rel) return say(404)
  const headers: Record<string, string> = {
    "Content-Type": t.y || lookup(rel) || "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  }
  if (t.d) headers["Content-Disposition"] = t.d
  const range = req.headers.get("range") ?? undefined
  try {
    const r = await getRange(t.k, range)
    if (r.contentRange) headers["Content-Range"] = r.contentRange
    if (r.length !== undefined) headers["Content-Length"] = String(r.length)
    return new Response(r.body, { status: r.contentRange && range ? 206 : 200, headers })
  } catch (e) {
    const name = (e as { name?: string }).name
    if (name === "InvalidRange") return say(416, { "Content-Range": "bytes */*" })
    if (name === "NoSuchKey" || name === "AccessDenied") return say(404)
    throw e
  }
}

export async function HEAD(req: Request) {
  const r = await GET(req)
  await r.body?.cancel()
  return new Response(null, { status: r.status, headers: r.headers })
}
