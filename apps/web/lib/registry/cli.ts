// Shared bits of the /api/v1/registry/** routes (`nimbus registry …`): the `registry` scope, the same
// "ready" gate the web actions use, repo addressing as ?repo=ns/name, and { error } results as HTTP errors.
import "server-only"

import { fail, withScope } from "@/lib/api"
import { serverUrl } from "@/lib/secrets/cli-api"
import type { Me } from "@/lib/session"

import type { Actor } from "./access"
import { registryState, readableRepo, type RegistryState } from "./manage"
import { splitName } from "./rules"

const WHY: Record<Exclude<RegistryState, "ready" | "unclaimed">, string> = {
  unset: "The container registry isn't turned on on this server.",
  off: "An admin turned the registry off.",
  disabled: "An admin turned the registry off for you.",
}

// withScope(registry) plus the registryState gate. `claim`: also let a member without a name through.
export const reg = (req: Request, fn: (me: Me) => Promise<Response>, claim = false) =>
  withScope(req, "registry", async (me) => {
    const s = await registryState(me.id)
    if (s === "unclaimed" && !claim) return fail(403, "forbidden", `Pick your registry name at ${serverUrl(req)}/registry first.`)
    if (s !== "ready" && s !== "unclaimed") return fail(403, "forbidden", WHY[s])
    return fn(me)
  })

// A service's { error } as 403 (role), 404 (gone) or 400; else the result with ok.
export function out<T extends { error?: string }>(r: T, ok: object = {}) {
  if (!r.error) return Response.json({ ...ok, ...r, ok: true })
  const m = r.error
  if (/only read|need (write|admin)|^You can't|^Only (an|the)|can't (create|add)/.test(m)) return fail(403, "forbidden", m)
  if (/isn't here|doesn't exist|already gone|^No such/.test(m)) return fail(404, "not_found", m)
  return fail(400, "bad_request", m)
}

// ?repo=ns/name (or the same in a JSON body), as a readable repo. A Response when it can't be used.
export async function repoFor(me: Me, name: unknown) {
  if (typeof name !== "string" || !splitName(name)) return fail(400, "bad_request", "repo must be namespace/name.")
  const r = await readableRepo(me.id, name)
  return r ? { ...r, fullName: name } : fail(404, "not_found", "That repository isn't here, or you can't open it.")
}
export const repoQuery = (me: Me, req: Request) => repoFor(me, new URL(req.url).searchParams.get("repo"))

// A body that may not be JSON: {} then, and the field checks answer.
export const body = (req: Request) => req.json().catch(() => ({})) as Promise<Record<string, unknown>>

// The registry actor for a `nmu_` login token (like New repository on the web: the member's whole reach), or null for other bearers.
export async function loginActor(req: Request): Promise<Actor | Response | null> {
  if (!/^Bearer\s+nmu_/i.test(req.headers.get("authorization") ?? "")) return null
  let actor: Actor | null = null
  const r = await reg(req, async (me) => {
    actor = { userId: me.id, tokenId: null, access: "delete", allRepos: true, repoIds: [] }
    return new Response(null)
  })
  return actor ?? r
}
