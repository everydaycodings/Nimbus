import { z } from "zod"

import { done, json } from "@/lib/api"
import { bucketNamed, noBucket, withS3 } from "@/lib/s3api/cli-api"
import { presign } from "@/lib/s3api/manage"

// A link to one object, signed with one of the member's own keys: { url }. 1 second to 7 days.
export const POST = (req: Request, { params }: { params: Promise<{ name: string }> }) =>
  withS3(req, async (me) => {
    const b = await json(req, z.object({ key: z.string(), seconds: z.number().int() }))
    if (b instanceof Response) return b
    const cur = await bucketNamed(me, (await params).name)
    if (!cur) return noBucket()
    return done(await presign(me.id, cur.id, b.key, b.seconds))
  })
