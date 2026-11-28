import { done, withFiles } from "@/lib/api"
import * as svc from "@/lib/services/transfers"

// Opens the draft and emails its recipients. Safe to call twice.
export const POST = (
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) => withFiles(req, async (me) => done(await svc.finaliseTransfer(me, (await params).id)))
