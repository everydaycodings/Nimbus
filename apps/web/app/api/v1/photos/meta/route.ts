import { json, withMember } from "@/lib/api"
import { photoMetaBody, updatePhotoMeta } from "@/lib/services/photo-meta"

// Date, time zone, location, rating or description of my own photos, kept even if the file or an .xmp says otherwise.
export const PATCH = (req: Request) =>
  withMember(async (me) => {
    const b = await json(req, photoMetaBody)
    if (b instanceof Response) return b
    return Response.json(await updatePhotoMeta(me, b))
  })
