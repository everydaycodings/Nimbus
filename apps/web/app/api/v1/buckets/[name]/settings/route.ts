import { z } from "zod"

import { done, json } from "@/lib/api"
import { setCors, setLifecycle, setPublic, setQuota, type CorsRule, type LifecycleRule } from "@/lib/s3api/bucket-config"
import { bucketNamed, noBucket, withS3 } from "@/lib/s3api/cli-api"

// Any of: quotaBytes (number | null), cors (rules; [] clears), lifecycle (rules; [] clears),
// public { on, regenerate? } (answers `url`). Applied in that order; the first refusal stops it.
// The rule shapes are the web's (the server checks them). Read the current values from GET /buckets/{name} -> config.
const Body = z.object({
  quotaBytes: z.number().nullable().optional(),
  cors: z.array(z.any()).optional(),
  lifecycle: z.array(z.any()).optional(),
  public: z.object({ on: z.boolean(), regenerate: z.boolean().optional() }).optional(),
})

export const PATCH = (req: Request, { params }: { params: Promise<{ name: string }> }) =>
  withS3(req, async (me) => {
    const b = await json(req, Body)
    if (b instanceof Response) return b
    const cur = await bucketNamed(me, (await params).name)
    if (!cur) return noBucket()
    let url: string | null | undefined
    const steps: (() => Promise<{ error?: string; url?: string | null }>)[] = []
    if (b.quotaBytes !== undefined) steps.push(() => setQuota(me.id, cur.id, b.quotaBytes!))
    if (b.cors) steps.push(() => setCors(me.id, cur.id, b.cors as CorsRule[]))
    if (b.lifecycle) steps.push(() => setLifecycle(me.id, cur.id, b.lifecycle as LifecycleRule[]))
    if (b.public) steps.push(() => setPublic(me.id, cur.id, b.public!.on, b.public!.regenerate))
    for (const s of steps) {
      const r = await s()
      if (r.error) return done(r)
      if (r.url !== undefined) url = r.url
    }
    return Response.json(url === undefined ? { ok: true } : { ok: true, url })
  })
