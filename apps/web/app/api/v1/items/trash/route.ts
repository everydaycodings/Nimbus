import { z } from "zod"

import { done, json, uuid, withFiles } from "@/lib/api"
import * as svc from "@/lib/services/files"

// Moves items to the trash. Editors' trash lands in the owner's trash. Undo with POST /items/restore.
// `photos: true` (from Photos): a Live Photo's video goes with its still; `all: true` also takes every photo in the stacks.
export const POST = (req: Request) =>
  withFiles(req, async (me) => {
    const b = await json(req, z.object({ ids: z.array(uuid).min(1).max(1000), photos: z.boolean().optional(), all: z.boolean().optional() }))
    if (b instanceof Response) return b
    return done(await svc.trashItems(me, b.ids, b.photos || b.all ? { all: b.all } : undefined))
  })
