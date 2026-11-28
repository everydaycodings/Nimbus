import { z } from "zod"

import { done, fail, json } from "@/lib/api"
import { withS3 } from "@/lib/s3api/cli-api"
import { createKey, listBuckets, listKeys } from "@/lib/s3api/manage"
import { REGION, endpoint } from "@/lib/s3api/rules"

// The member's access keys (the web's KeyRow) and the S3 endpoint. Secrets are never listed.
export const GET = (req: Request) =>
  withS3(req, async (me) => Response.json({ keys: await listKeys(me.id), endpoint: endpoint(), region: REGION }))

// A key. `buckets` are bucket names (or allBuckets). `expiry`: "never", 30, 90, 365 (days, as text) or a
// future date YYYY-MM-DD. Answers { id, accessKeyId, secret, endpoint, region }: the secret is shown once.
export const POST = (req: Request) =>
  withS3(req, async (me) => {
    const b = await json(
      req,
      z.object({
        name: z.string(),
        perms: z.array(z.string()),
        allBuckets: z.boolean().default(false),
        buckets: z.array(z.string()).default([]),
        expiry: z.string().default("never"),
        prefix: z.string().default(""),
        allowedIps: z.array(z.string()).default([]),
        rotateEveryDays: z.number().int().nullable().default(null),
      })
    )
    if (b instanceof Response) return b
    const all = await listBuckets(me.id)
    const ids = b.buckets.map((n) => all.find((x) => x.name === n)?.id)
    const missing = b.buckets.find((_, i) => !ids[i])
    if (missing !== undefined) return fail(404, "not-found", `No bucket named ${missing}.`)
    const r = await createKey(me.id, { ...b, bucketIds: ids as string[] })
    if (r.error) return done(r)
    const id = (await listKeys(me.id)).find((k) => k.accessKeyId === r.accessKeyId)?.id
    return Response.json({ id, ...r, endpoint: endpoint(), region: REGION })
  })
