import { z } from "zod"

import { fail, query } from "@/lib/api"
import { bucketNamed, noBucket, withS3 } from "@/lib/s3api/cli-api"
import { activity } from "@/lib/s3api/stats"

// Newest first: { rows, next }. ?cursor= is the previous `next`; ?limit= 1 to 200 (default 50).
// ?since=ISO keeps only newer rows (how `--follow` polls); ?op=, ?errorsOnly=1 filter.
export const GET = (req: Request, { params }: { params: Promise<{ name: string }> }) =>
  withS3(req, async (me) => {
    const q = query(
      req,
      z.object({
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
        since: z.string().datetime().optional(),
        op: z.string().max(40).optional(),
        errorsOnly: z.enum(["1", "true"]).optional(),
      })
    )
    if (q instanceof Response) return q
    const b = await bucketNamed(me, (await params).name)
    if (!b) return noBucket()
    // A cursor the database can't read is the caller's mistake (the web's moreActivity catches it too).
    const r = await activity({ userId: me.id, bucketId: b.id }, { op: q.op, errorsOnly: !!q.errorsOnly }, q.cursor, q.limit).catch(() => null)
    if (!r) return fail(400, "bad-request", "That cursor isn't valid.")
    // ponytail: filtered after the page is read; a follow poll asks for a small limit so it holds.
    if (q.since) r.rows = r.rows.filter((x) => Date.parse(x.at) > Date.parse(q.since!))
    return Response.json(r)
  })
