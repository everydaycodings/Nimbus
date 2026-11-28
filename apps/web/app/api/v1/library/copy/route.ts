import { z } from "zod"

import { done, json, uuid, withMember } from "@/lib/api"
import { copyOut } from "@/lib/libraries"

const body = z.object({ ids: z.array(uuid).min(1).max(200) })

// "Copy to My files" for files in an external library: real copies at the top of my own files, counted against my storage.
export const POST = (req: Request) =>
  withMember(async (me) => {
    const b = await json(req, body)
    if (b instanceof Response) return b
    return done(await copyOut(me, b.ids))
  })
