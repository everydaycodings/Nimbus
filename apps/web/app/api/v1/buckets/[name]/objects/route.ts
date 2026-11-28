import { z } from "zod"

import { fail, query } from "@/lib/api"
import { bucketNamed, noBucket, withS3 } from "@/lib/s3api/cli-api"
import { listObjects } from "@/lib/s3api/manage"

// One page (100) of keys under ?prefix= (empty or ending in "/"; folders show as one entry each),
// after ?cursor= (the previous `next`). Items: { key, folder, size, etag, at, nodeId, versions }.
export const GET = (req: Request, { params }: { params: Promise<{ name: string }> }) =>
  withS3(req, async (me) => {
    const q = query(req, z.object({ prefix: z.string().default(""), cursor: z.string().default("") }))
    if (q instanceof Response) return q
    if (q.prefix && !q.prefix.endsWith("/")) return fail(400, "bad-request", "The prefix must end with /.")
    const b = await bucketNamed(me, (await params).name)
    if (!b) return noBucket()
    const r = await listObjects(me.id, b.id, q.prefix.replace(/^\/+/, ""), q.cursor)
    return r ? Response.json(r) : fail(404, "not-found", "Its folder is in the trash or no longer shared with you.")
  })
