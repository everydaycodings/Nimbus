import { withFiles } from "@/lib/api"
import { eventStream } from "@/lib/events"

export const dynamic = "force-dynamic"

// Server-Sent Events: `files` whenever the signed-in person's files change (an upload, rename,
// move, trash, restore or new version). The CLI's `sync --watch` re-scans on it.
export const GET = (req: Request) =>
  withFiles(req, async (me) => eventStream(req, "files:" + me.id, "files"))
