import { z } from "zod"

import { done, json, uuid, withMember } from "@/lib/api"
import { createStack } from "@/lib/stacks"

// A stack by hand from 2 or more of my photos; photos already in a stack move into it.
export const POST = (req: Request) =>
  withMember(async (me) => {
    const b = await json(req, z.object({ nodeIds: z.array(uuid).min(2).max(1000) }))
    if (b instanceof Response) return b
    return done(await createStack(me, b.nodeIds))
  })
