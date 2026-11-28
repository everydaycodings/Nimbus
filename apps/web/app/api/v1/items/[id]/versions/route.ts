import { done, withFiles } from "@/lib/api"
import * as svc from "@/lib/services/uploads"

type Ctx = { params: Promise<{ id: string }> }

// Owners and editors only; anyone else gets an empty list.
export const GET = (req: Request, { params }: Ctx) =>
  withFiles(req, async (me) =>
    Response.json({ versions: await svc.listVersions(me, (await params).id) })
  )

// Deletes every older version except ones marked keep. Answers { count }.
export const DELETE = (req: Request, { params }: Ctx) =>
  withFiles(req, async (me) =>
    done(await svc.deleteOlderVersions(me, (await params).id))
  )
