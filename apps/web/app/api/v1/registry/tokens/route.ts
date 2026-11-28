// Registry (docker) tokens. GET: yours. POST {name, access: pull|push|delete, repos?: ["ns/name"] (omit: all), expiry: never|30|90|365}: the token comes back once.
import { fail } from "@/lib/api"
import { body, out, reg } from "@/lib/registry/cli"
import { createToken, listRepos, listTokens } from "@/lib/registry/manage"

export const dynamic = "force-dynamic"

export const GET = (req: Request) => reg(req, async (me) => Response.json({ tokens: await listTokens(me.id) }))

export const POST = (req: Request) =>
  reg(req, async (me) => {
    const b = await body(req)
    const names = Array.isArray(b.repos) ? b.repos.map(String) : []
    const mine = new Map((await listRepos(me.id)).map((r) => [r.fullName, r.id]))
    const bad = names.find((n) => !mine.has(n))
    if (bad) return fail(404, "not_found", `No repository ${bad}.`)
    return out(await createToken(me.id, { name: String(b.name ?? ""), access: String(b.access ?? ""), allRepos: !names.length, repoIds: names.map((n) => mine.get(n)!), expiry: String(b.expiry ?? "") }))
  })
