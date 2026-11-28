import { z } from "zod"

import { done, json, notFound, uuid, withMember } from "@/lib/api"
import { setCover, stackMembers, unstack } from "@/lib/stacks"

type Ctx = { params: Promise<{ id: string }> }

// The stack's photos, first taken first, and which one is the cover. Mine, or a partner's (read-only).
export const GET = (_: Request, { params }: Ctx) =>
  withMember(async (me) => {
    const r = await stackMembers(me, (await params).id)
    return r ? Response.json(r) : notFound("That stack")
  })

export const PATCH = (req: Request, { params }: Ctx) =>
  withMember(async (me) => {
    const b = await json(req, z.object({ coverNodeId: uuid }))
    if (b instanceof Response) return b
    return done(await setCover(me, (await params).id, b.coverNodeId))
  })

// Takes the stack apart; the photos stay as they are and aren't grouped again.
export const DELETE = (_: Request, { params }: Ctx) =>
  withMember(async (me) => done(await unstack(me, (await params).id)))
