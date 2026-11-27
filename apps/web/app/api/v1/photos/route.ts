import { z } from "zod"

import { query, withMember } from "@/lib/api"
import { listPhotos } from "@/lib/files"
import { monthEndCursor } from "@nimbus/shared/photos"

const photosQuery = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(500),
  cursor: z.string().max(100).optional(),
  // "2019-03": start the page at the end of that month.
  before: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  // "0": my own only, without my partner's photos.
  partner: z.enum(["0", "1"]).default("1"),
  // Mine only: at least this many stars, one place (geo place id), best rated first.
  minRating: z.coerce.number().int().min(1).max(5).optional(),
  place: z.coerce.number().int().min(1).optional(),
  sort: z.enum(["date", "rating"]).default("date"),
})

// My photos and videos plus my partner's (fromPartner), newest taken first; pass nextCursor back until it is null.
export const GET = (req: Request) =>
  withMember(async (me) => {
    const q = query(req, photosQuery)
    if (q instanceof Response) return q
    const byRating = q.sort === "rating"
    return Response.json(
      await listPhotos(me.id, q.limit, q.before && !byRating ? monthEndCursor(q.before) : q.cursor, q.partner === "1", {
        minRating: q.minRating,
        place: q.place,
        byRating,
      })
    )
  })
