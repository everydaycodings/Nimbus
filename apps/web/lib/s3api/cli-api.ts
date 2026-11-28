// Helpers for the /api/v1/buckets routes (the CLI's `nimbus buckets`): the same checks the web page's actions make.
import "server-only"

import { fail, withScope } from "@/lib/api"
import type { Me } from "@/lib/session"
import { listBuckets, s3State } from "./manage"

const WHY = {
  unset: "The S3 API is off on this server.",
  off: "The S3 API is off on this server.",
  disabled: "An admin turned S3 off for you.",
}

// withScope for `buckets`, plus the web's "S3 is ready for this member" gate (`gate: false` for disable and revoke, which the web lets through).
export const withS3 = (req: Request, fn: (me: Me) => Promise<Response>, gate = true) =>
  withScope(req, "buckets", async (me) => {
    const s = gate ? await s3State(me.id) : "ready"
    return s === "ready" ? fn(me) : fail(403, "forbidden", WHY[s])
  })

// The member's bucket of that name (own or shared with them; names are unique per member), or a 404.
export async function bucketNamed(me: Me, name: string) {
  const [b] = await listBuckets(me.id, name)
  return b ?? null
}
export const noBucket = () => fail(404, "not-found", "No bucket with that name.")
