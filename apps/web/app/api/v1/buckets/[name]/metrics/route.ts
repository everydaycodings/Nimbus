import { z } from "zod"

import { query } from "@/lib/api"
import { bucketNamed, noBucket, withS3 } from "@/lib/s3api/cli-api"
import { storageTrend, top, totals, usage } from "@/lib/s3api/stats"

// The Metrics tab: ?range=24h|7d|30d|1y (default 7d) -> { range, points (usage per step), totals,
// storage (30 daily sizes), topKeys, topIps, topAgents } (the tops and storage always cover 30 days).
export const GET = (req: Request, { params }: { params: Promise<{ name: string }> }) =>
  withS3(req, async (me) => {
    const q = query(req, z.object({ range: z.enum(["24h", "7d", "30d", "1y"]).default("7d") }))
    if (q instanceof Response) return q
    const b = await bucketNamed(me, (await params).name)
    if (!b) return noBucket()
    const scope = { userId: me.id, bucketId: b.id }
    const [points, tot, storage, topKeys, topIps, topAgents] = await Promise.all([
      usage(scope, q.range),
      totals(scope, q.range),
      storageTrend(me.id, b.id),
      top(scope, "key", "30d"),
      top(scope, "ip", "30d"),
      top(scope, "agent", "30d"),
    ])
    return Response.json({ range: q.range, points, totals: tot, storage, topKeys, topIps, topAgents })
  })
