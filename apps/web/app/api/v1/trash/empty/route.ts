import { withFiles } from "@/lib/api"
import * as svc from "@/lib/services/files"

// Deletes everything in my trash for good.
export const POST = (req: Request) =>
  withFiles(req, async (me) => {
    await svc.emptyTrash(me)
    return Response.json({})
  })
