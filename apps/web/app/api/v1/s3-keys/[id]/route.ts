import { z } from "zod"

import { done, fail, json, uuid } from "@/lib/api"
import { withS3 } from "@/lib/s3api/cli-api"
import { listKeys, revokeKey, setKeyDisabled } from "@/lib/s3api/manage"
import { activity, usage } from "@/lib/s3api/stats"

type Ctx = { params: Promise<{ id: string }> }

// One key and its last week: { key, points (hourly requests), rows (the last 10 calls) }.
export const GET = (req: Request, { params }: Ctx) =>
  withS3(req, async (me) => {
    const { id } = await params
    const key = (await listKeys(me.id)).find((k) => k.id === id)
    if (!key) return fail(404, "not-found", "No key with that id.")
    const scope = { userId: me.id, keyId: id }
    const [points, recent] = await Promise.all([usage(scope, "7d"), activity(scope, {}, undefined, 10)])
    return Response.json({ key, points, rows: recent.rows })
  })

// { disabled: true | false }. Allowed even when S3 was turned off for the member, like the web.
export const PATCH = (req: Request, { params }: Ctx) =>
  withS3(
    req,
    async (me) => {
      const b = await json(req, z.object({ disabled: z.boolean() }))
      if (b instanceof Response) return b
      return done(await setKeyDisabled(me.id, (await params).id, b.disabled))
    },
    false
  )

export const DELETE = (req: Request, { params }: Ctx) =>
  withS3(
    req,
    async (me) => {
      const { id } = await params
      if (!uuid.safeParse(id).success) return fail(404, "not-found", "No key with that id.")
      return done(await revokeKey(me.id, id))
    },
    false
  )
