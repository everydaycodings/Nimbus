import { eq } from "drizzle-orm"

import { AdminPage } from "@/components/admin/setting"
import { LibrariesView } from "@/components/admin/libraries-view"
import { db } from "@/lib/db"
import { user } from "@/lib/db/schema"
import { freeFolders, listLibraries, librariesRoot } from "@/lib/libraries"

export const metadata = { title: "Libraries · Admin · Nimbus" }

export default async function LibrariesPage() {
  const [libraries, folders, owners] = await Promise.all([
    listLibraries(),
    freeFolders(),
    db
      .select({ id: user.id, name: user.name, email: user.email })
      .from(user)
      .where(eq(user.status, "active"))
      .orderBy(user.name),
  ])
  return (
    <AdminPage
      title="Libraries"
      description="Folders on this server's disk shown in a member's Photos and Files. They are read-only: Nimbus never changes, moves or deletes what's on the disk, and doesn't count it against their storage."
      wide
    >
      <LibrariesView
        initial={libraries}
        folders={folders}
        owners={owners.map((o) => ({ id: o.id, label: o.name ? `${o.name} · ${o.email}` : o.email }))}
        root={librariesRoot()}
      />
    </AdminPage>
  )
}
