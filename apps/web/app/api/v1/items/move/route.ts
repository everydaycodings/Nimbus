import { z } from "zod"

import { done, json, uuid, withFiles } from "@/lib/api"
import * as svc from "@/lib/services/files"

// Moves items into a folder (null: My files). Only within one owner's tree. `photos: true` (from Photos) takes a Live Photo's video along.
export const POST = (req: Request) =>
  withFiles(req, async (me) => {
    const b = await json(
      req,
      z.object({ ids: z.array(uuid).min(1).max(1000), parentId: uuid.nullable(), photos: z.boolean().optional() })
    )
    if (b instanceof Response) return b
    return done(await svc.moveItems(me, b.ids, b.parentId, b.photos))
  })
