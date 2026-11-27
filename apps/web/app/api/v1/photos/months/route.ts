import { z } from "zod"

import { query, withMember } from "@/lib/api"
import { photoMonths } from "@/lib/files"

const q = z.object({ partner: z.enum(["0", "1"]).default("1") })

// Photos per month, newest first: what the timeline scrubber is drawn from.
export const GET = (req: Request) =>
  withMember(async (me) => {
    const p = query(req, q)
    if (p instanceof Response) return p
    return Response.json({ months: await photoMonths(me.id, p.partner === "1") })
  })
