import { z } from "zod"

import { json, withMember } from "@/lib/api"
import { updatePhotoMeta } from "@/lib/services/photo-meta"

const body = z
  .object({
    ids: z.array(z.string()).min(1).max(5000),
    takenAt: z.string().datetime().optional(),
    shiftMinutes: z.number().int().min(-5_256_000).max(5_256_000).optional(),
    tzOffset: z.number().int().min(-720).max(840).nullable().optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    clearLocation: z.boolean().optional(),
    rating: z.number().int().min(0).max(5).optional(),
  })
  .refine((b) => !(b.takenAt && b.shiftMinutes), "Send takenAt or shiftMinutes, not both.")
  .refine((b) => (b.lat === undefined) === (b.lng === undefined), "Send lat and lng together.")

// Date, time zone, location or rating of my own photos, kept even if the file or an .xmp says otherwise.
export const PATCH = (req: Request) =>
  withMember(async (me) => {
    const b = await json(req, body)
    if (b instanceof Response) return b
    return Response.json(await updatePhotoMeta(me, b))
  })
