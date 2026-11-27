import { and, eq, inArray } from "drizzle-orm"
import { NextResponse } from "next/server"

import { limitIp } from "@/lib/api"
import { db } from "@/lib/db"
import { fileVersions } from "@/lib/db/schema"
import { UUID } from "@/lib/file-rules"
import { openLink } from "@/lib/links"

// The file-drop page asks here whether the files it just sent are checked. Only versions that came through
// this link are answered, and only with "clean", "infected" or another finished state; unchecked ones are left out.
export async function GET(req: Request, { params }: { params: Promise<{ token: string }> }) {
  const limited = await limitIp("link")
  if (limited) return limited
  const link = await openLink((await params).token)
  if (!link?.allowUpload) return NextResponse.json({ states: {} }, { status: 404 })
  const ids = (new URL(req.url).searchParams.get("ids") ?? "").split(",").filter((id) => UUID.test(id)).slice(0, 50)
  const rows = ids.length
    ? await db
        .select({ id: fileVersions.id, state: fileVersions.scanState })
        .from(fileVersions)
        .where(and(inArray(fileVersions.id, ids), eq(fileVersions.viaShareId, link.id)))
    : []
  return NextResponse.json({ states: Object.fromEntries(rows.flatMap((r) => (r.state ? [[r.id, r.state]] : []))) })
}
