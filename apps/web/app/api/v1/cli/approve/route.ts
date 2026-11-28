import { z } from "zod"

import { fail, json, sameSiteJson, withMember } from "@/lib/api"
import { audit } from "@/lib/audit"
import { answerDevice, lookupDevice, tokenPolicy } from "@/lib/secrets/tokens"

// Approve or refuse a `nimbus login` code. Needs a signed-in member only, not Secrets.
// Only this site's own page may ask (sameSiteJson), so another site can't approve a code with the member's cookie.
export const POST = (req: Request) =>
  withMember(async (me) => {
    const refused = sameSiteJson(req)
    if (refused) return refused
    const b = await json(req, z.object({ code: z.string().max(20), allow: z.boolean() }))
    if (b instanceof Response) return b
    if (!(await tokenPolicy()).cli) return fail(403, "forbidden", "An admin turned the CLI off.")
    const d = await lookupDevice(b.code)
    if (!(await answerDevice(me.id, b.code, b.allow))) return fail(409, "gone", "That code expired or was already answered.")
    await audit(b.allow ? "secrets_cli_approve" : "secrets_cli_deny", { detail: d?.deviceName })
    return Response.json({ ok: true })
  })
