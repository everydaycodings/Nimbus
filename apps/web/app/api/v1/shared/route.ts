import { listResponse, withFiles } from "@/lib/api"
import { listShared, listSharedByMe } from "@/lib/files"

// ?by=me lists what I shared; otherwise what was shared with me.
export const GET = (req: Request) =>
  withFiles(req, async (me) => {
    const byMe = new URL(req.url).searchParams.get("by") === "me"
    return listResponse(
      me,
      req,
      byMe ? await listSharedByMe(me.id) : await listShared(me.id)
    )
  })
