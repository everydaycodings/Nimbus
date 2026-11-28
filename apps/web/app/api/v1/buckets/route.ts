import { z } from "zod"

import { done, json, uuid } from "@/lib/api"
import { withS3 } from "@/lib/s3api/cli-api"
import { createBucketFolder, listBuckets, markBucket } from "@/lib/s3api/manage"
import { REGION, endpoint } from "@/lib/s3api/rules"

// The member's buckets (own and shared with them, with their role), and the S3 endpoint.
export const GET = (req: Request) =>
  withS3(req, async (me) =>
    Response.json({ buckets: await listBuckets(me.id), endpoint: endpoint(), region: REGION })
  )

// A new bucket folder under "S3 buckets", or (with nodeId) an existing folder marked as a bucket.
export const POST = (req: Request) =>
  withS3(req, async (me) => {
    const b = await json(req, z.object({ name: z.string(), nodeId: uuid.optional(), quiet: z.boolean().default(false) }))
    if (b instanceof Response) return b
    return done(b.nodeId ? await markBucket(me.id, b.nodeId, b.name, b.quiet) : await createBucketFolder(me.id, b.name, b.quiet))
  })
