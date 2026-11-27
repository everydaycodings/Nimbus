import { listResponse, withFiles } from "@/lib/api"
import { listFolder } from "@/lib/files"

// My files, top level: folders first, then files, plus shortcuts.
export const GET = (req: Request) =>
  withFiles(req, async (me) => listResponse(me, req, await listFolder(me.id, me.id, null)))
