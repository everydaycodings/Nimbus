import { z } from "zod"

import { done, json } from "@/lib/api"
import { withS3 } from "@/lib/s3api/cli-api"
import { rotateKey } from "@/lib/s3api/manage"
import { REGION, endpoint } from "@/lib/s3api/rules"

// { graceSeconds: 0 | 3600 | 86400 | 604800 }: the old secret keeps working that long.
// Answers { id, accessKeyId, secret, endpoint, region }; the new secret is shown once.
export const POST = (req: Request, { params }: { params: Promise<{ id: string }> }) =>
  withS3(req, async (me) => {
    const b = await json(req, z.object({ graceSeconds: z.number().int().default(86_400) }))
    if (b instanceof Response) return b
    const r = await rotateKey(me.id, (await params).id, b.graceSeconds)
    return r.error ? done(r) : Response.json({ id: (await params).id, ...r, endpoint: endpoint(), region: REGION })
  })
