import { and, eq, isNull, sql } from "drizzle-orm"

import { notFound, withFiles } from "@/lib/api"
import { db } from "@/lib/db"
import { nodes } from "@/lib/db/schema"
import { splitPath } from "@/lib/upload-rules"

// Which item is at `?p=Photos/2024/a.jpg` in My files (case-insensitive, like names are)? The CLI
// turns a typed path into an id with this. An empty path is My files: { id: null, kind: "folder" }.
export const GET = (req: Request) =>
  withFiles(req, async (me) => {
    const p = (new URL(req.url).searchParams.get("p") ?? "").replace(/^\/+|\/+$/g, "")
    const names = p ? splitPath(p) : []
    if (!names) return notFound("That path")
    let hit: { id: string | null; kind: "file" | "folder"; name: string; size: number } = {
      id: null,
      kind: "folder",
      name: "",
      size: 0,
    }
    for (const name of names) {
      const [row] = await db
        .select({ id: nodes.id, kind: nodes.kind, name: nodes.name, size: sql<number>`${nodes.size}::float8` })
        .from(nodes)
        .where(
          and(
            eq(nodes.ownerId, me.id),
            hit.id ? eq(nodes.parentId, hit.id) : isNull(nodes.parentId),
            isNull(nodes.trashedAt),
            isNull(nodes.vaultId),
            sql`lower(${nodes.name}) = lower(${name})`
          )
        )
      if (!row) return notFound("That path")
      hit = row
    }
    return Response.json(hit)
  })
