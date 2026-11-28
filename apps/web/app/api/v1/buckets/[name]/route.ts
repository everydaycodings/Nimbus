import { z } from "zod"

import { done, json } from "@/lib/api"
import { getBucketConfig } from "@/lib/s3api/bucket-config"
import { bucketNamed, noBucket, withS3 } from "@/lib/s3api/cli-api"
import { bucketDetail, renameBucket, setQuiet, unmarkBucket } from "@/lib/s3api/manage"
import { REGION, endpoint } from "@/lib/s3api/rules"

type Ctx = { params: Promise<{ name: string }> }

// Details, with what `s3://NAME/key` needs for the files API: `nodeId` is the bucket's folder
// (parentId / ?folder= / GET /folders/{nodeId}) and `role` is the caller's (owner, editor, viewer).
export const GET = (req: Request, { params }: Ctx) =>
  withS3(req, async (me) => {
    const b = await bucketDetail(me.id, (await params).name)
    if (!b) return noBucket()
    return Response.json({ ...b, config: await getBucketConfig(me.id, b.id), endpoint: endpoint(), region: REGION })
  })

// Rename and/or quiet, in one call.
export const PATCH = (req: Request, { params }: Ctx) =>
  withS3(req, async (me) => {
    const b = await json(req, z.object({ name: z.string().optional(), quiet: z.boolean().optional() }))
    if (b instanceof Response) return b
    const cur = await bucketNamed(me, (await params).name)
    if (!cur) return noBucket()
    // Rename first: it is the step that can be refused, and then nothing has changed.
    const r = b.name !== undefined ? await renameBucket(me.id, cur.id, b.name) : { name: cur.name }
    if (!r.error && b.quiet !== undefined) await setQuiet(me.id, cur.id, b.quiet)
    return done(r)
  })

// Stops it being a bucket. The folder and its files stay in My files. Keys that named it lose it.
export const DELETE = (req: Request, { params }: Ctx) =>
  withS3(
    req,
    async (me) => {
      const cur = await bucketNamed(me, (await params).name)
      if (!cur) return noBucket()
      return done(await unmarkBucket(me.id, cur.id))
    },
    false
  )
