// External libraries, the app's side: Admin → Storage → Libraries (list, add, scan now, remove offline, delete) and the
// daily jobs. The scan itself runs in the worker (scripts/library.ts). Every write to library rows happens inside a
// transaction that sets nimbus.library_sync = 'on', which the database trigger (drizzle/sql/library-guard.sql) demands.
import "server-only"

import { readdir, realpath } from "node:fs/promises"
import { join, resolve } from "node:path"

import { and, eq, sql, type SQL } from "drizzle-orm"

import { accessTo } from "@/lib/access"
import { db } from "@/lib/db"
import { libraries, nodes, user } from "@/lib/db/schema"
import { openableFile } from "@/lib/files"
import { formatBytes } from "@/lib/file-rules"
import { isUnder, safeDir, skipName } from "@/lib/library-rules"
import { checkStorage, spaceLeft } from "@/lib/quota"
import { enqueueDerive, enqueueLibrary } from "@/lib/redis"
import { copyObject, deleteKeys, headSize } from "@/lib/s3"
import { newKey } from "@/lib/services/transfers"
import type { Me } from "@/lib/session"
import { deleteUnreferenced, saveUploaded } from "@/lib/uploads"

export const librariesRoot = () => resolve(process.env.LIBRARIES_ROOT || "/libraries")

const sync = (tx: Pick<typeof db, "execute">) => tx.execute(sql`select set_config('nimbus.library_sync', 'on', true)`)

export type LibraryRow = {
  id: string
  name: string
  dir: string
  ownerId: string
  owner: string
  albumPerFolder: boolean
  files: number
  bytes: number
  offline: number
  lastScanAt: string | null
  progress: { state: "idle" | "scanning"; seen: number; total: number | null; at: number } | null
  errors: string[]
  // Why the folder can't be read right now: missing, or empty (a mount that didn't come up).
  problem: string | null
}

// Whether the library's folder is there and has something in it.
export async function folderProblem(dir: string) {
  try {
    const top = await realpath(join(librariesRoot(), dir))
    return (await readdir(top)).some((n) => !skipName(n)) ? null : `The folder ${dir} is empty. Is the disk mounted?`
  } catch {
    return `The folder ${dir} isn't there. Mount it into the app and the worker.`
  }
}

export async function listLibraries(): Promise<LibraryRow[]> {
  const rows = await db.execute<Omit<LibraryRow, "problem" | "lastScanAt"> & { last: Date | null }>(sql`
    select l.id, l.name, l.dir, l.owner_id as "ownerId", coalesce(nullif(u.name, ''), u.email) as owner,
      l.album_per_folder as "albumPerFolder", l.last_scan_at as last, l.progress, l.errors,
      coalesce(s.files, 0)::int as files, coalesce(s.bytes, 0)::float8 as bytes, coalesce(s.offline, 0)::int as offline
    from libraries l join "user" u on u.id = l.owner_id
    left join lateral (
      select count(*) filter (where n.kind = 'file') as files, sum(n.size) filter (where n.kind = 'file') as bytes,
        count(*) filter (where n.kind = 'file' and n.offline_at is not null) as offline
      from nodes n where n.library_id = l.id) s on true
    order by l.created_at`)
  return Promise.all(
    rows.map(async ({ last, ...r }) => ({ ...r, lastScanAt: last ? new Date(last).toISOString() : null, problem: await folderProblem(r.dir) }))
  )
}

// What the Libraries page polls: scan progress only, no counts and no disk reads.
export async function libraryProgress(): Promise<Pick<LibraryRow, "id" | "progress" | "errors" | "lastScanAt">[]> {
  const rows = await db
    .select({ id: libraries.id, progress: libraries.progress, errors: libraries.errors, last: libraries.lastScanAt })
    .from(libraries)
  return rows.map(({ last, ...r }) => ({
    ...(r as Pick<LibraryRow, "id" | "progress" | "errors">),
    lastScanAt: last ? new Date(last).toISOString() : null,
  }))
}

// Folders directly under LIBRARIES_ROOT that no library uses yet.
export async function freeFolders() {
  const used = new Set((await db.select({ dir: libraries.dir }).from(libraries)).map((l) => l.dir))
  try {
    const all = await readdir(librariesRoot(), { withFileTypes: true })
    // Mounts are often symlinks or bind mounts; a directory entry or a link to one both count.
    return all.filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !skipName(d.name) && !used.has(d.name)).map((d) => d.name).sort()
  } catch {
    return []
  }
}

export async function addLibrary(o: { name: string; dir: string; ownerId: string; albumPerFolder: boolean }) {
  const name = o.name.trim()
  if (!name || name.length > 100) return { error: "Give the library a name." }
  if (!safeDir(o.dir)) return { error: "Pick a folder." }
  const top = await realpath(join(librariesRoot(), o.dir)).catch(() => null)
  if (!top || !isUnder(await realpath(librariesRoot()), top)) return { error: `${o.dir} isn't under the libraries folder.` }
  const [owner] = await db.select({ id: user.id }).from(user).where(and(eq(user.id, o.ownerId), eq(user.status, "active")))
  if (!owner) return { error: "Pick an active member as the owner." }
  const [used] = await db.select({ id: libraries.id }).from(libraries).where(eq(libraries.dir, o.dir))
  if (used) return { error: `${o.dir} is already a library.` }
  const id = await db.transaction(async (tx) => {
    await sync(tx)
    const [lib] = await tx
      .insert(libraries)
      .values({ name, dir: o.dir, ownerId: o.ownerId, albumPerFolder: o.albumPerFolder })
      .returning({ id: libraries.id })
    // The library's folder in the owner's My files; another folder of theirs with the name gets "(Library)" added.
    const clash = await tx.execute<{ n: number }>(sql`
      select 1 as n from nodes where owner_id = ${o.ownerId} and parent_id is null and lower(name) = lower(${name}) and trashed_at is null`)
    const [root] = await tx
      .insert(nodes)
      .values({
        ownerId: o.ownerId,
        kind: "folder",
        name: clash.length ? `${name} (Library)` : name,
        systemKind: "library",
        libraryId: lib.id,
        libSeen: 0,
      })
      .returning({ id: nodes.id })
    await tx.update(libraries).set({ rootNodeId: root.id }).where(eq(libraries.id, lib.id))
    return lib.id
  })
  await scanNow(id)
  return { id }
}

export const scanNow = (id: string) => enqueueLibrary("walk", { libraryId: id }, `walk-${id}`)

// Deletes library nodes matching `where`, with their rows, derived thumbnails and copies. The disk files stay.
async function purge(offline: SQL) {
  // Never a folder that still holds something online, however deep: deleting it would cascade to those files.
  const where = sql`(${offline}) and not exists (
    with recursive d as (
      select c.id, c.offline_at from nodes c where c.parent_id = nodes.id
      union all
      select c.id, c.offline_at from nodes c join d on c.parent_id = d.id)
    select 1 from d where d.offline_at is null)`
  const keys = await db.transaction(async (tx) => {
    await sync(tx)
    const rows = await tx.execute<{ s3_key: string }>(sql`
      with recursive t as (
        select id from nodes where ${where}
        union select n.id from nodes n join t on n.parent_id = t.id)
      select distinct s3_key from file_versions where node_id in (select id from t)`)
    await tx.delete(nodes).where(sql`id in (select id from nodes where ${where})`)
    return rows.map((r) => r.s3_key)
  })
  await deleteUnreferenced(keys)
  return keys.length
}

// Admin → "Remove offline files".
export const removeOffline = (id: string) =>
  purge(sql`library_id = ${id} and offline_at is not null and id <> (select root_node_id from libraries where id = ${id})`)

// The daily job: gone from the disk for over 30 days.
export const purgeOfflineOld = () =>
  purge(sql`library_id is not null and offline_at < now() - interval '30 days'
    and id not in (select root_node_id from libraries where root_node_id is not null)`)

// Removes the library and everything Nimbus made from it; never touches the disk.
export async function deleteLibrary(id: string) {
  const [lib] = await db.select({ name: libraries.name }).from(libraries).where(eq(libraries.id, id))
  if (!lib) return null
  const keys = await db.transaction(async (tx) => {
    await sync(tx)
    const rows = await tx.execute<{ s3_key: string }>(sql`
      select distinct v.s3_key from file_versions v join nodes n on n.id = v.node_id where n.library_id = ${id}`)
    // The library's folder first (its children go with it), then the library row.
    await tx.delete(nodes).where(eq(nodes.libraryId, id))
    await tx.delete(libraries).where(eq(libraries.id, id))
    return rows.map((r) => r.s3_key)
  })
  await deleteUnreferenced(keys)
  return lib.name
}

export async function scanAll() {
  for (const l of await db.select({ id: libraries.id }).from(libraries)) await scanNow(l.id).catch(() => {})
}

// What a member's Storage page shows: library bytes, not counted against their quota.
export async function libraryBytes(userId: string) {
  const [r] = await db.execute<{ n: number }>(sql`
    select coalesce(sum(size), 0)::float8 as n from nodes where owner_id = ${userId} and library_id is not null and kind = 'file'`)
  return r.n
}

// "Copy to My files": real copies of library files at the top of the member's own files (counted against their
// storage, like any upload). The bytes stream from disk through copyObject (lib/s3.ts); a name already there is kept
// by adding " (2)".
export async function copyOut(me: Me, ids: string[]): Promise<{ error?: string; copied?: number }> {
  const list = Array.isArray(ids) ? ids.slice(0, 200) : []
  const access = await accessTo(me.id, list)
  const ok = list.filter((id) => {
    const a = access.get(id)
    return a && a.kind === "file" && a.readOnly && a.role === "owner" && !a.trashed
  })
  const opened = (await Promise.all(ok.map((id) => openableFile(me.id, id)))).flatMap((f) => (f ? [f] : []))
  // Offline files have nothing to copy.
  const sized = await Promise.all(opened.map(async (f) => ({ ...f, size: await headSize(f.key) })))
  const files = sized.flatMap((f) => (f.size === null ? [] : [{ ...f, size: f.size }]))
  if (!files.length) return { error: "Those files aren't available." }
  const need = files.reduce((n, f) => n + f.size, 0)
  const left = await spaceLeft(me.id)
  if (left !== null && need > left)
    return { error: `This needs ${formatBytes(need)}, but only ${formatBytes(left)} is left in your storage.` }
  const copies: { key: string; f: (typeof files)[number] }[] = []
  try {
    for (const f of files) {
      const key = newKey()
      await copyObject(f.key, key)
      copies.push({ key, f })
    }
    const versions = await db.transaction(async (tx) => {
      const out: string[] = []
      for (const { key, f } of copies) {
        const r = await saveUploaded(tx, {
          ownerId: me.id,
          parentId: null,
          name: f.name,
          version: { s3Key: key, size: f.size, mime: f.mime, uploadedBy: me.id },
          onConflict: "keep",
        })
        if (r.error) throw new Error(r.error)
        if (r.versionId) out.push(r.versionId)
      }
      return out
    })
    await checkStorage(me.id)
    for (const v of versions) await enqueueDerive(v).catch(() => {})
    return { copied: copies.length }
  } catch (e) {
    console.error("[library] copy failed", e)
    await deleteKeys(copies.map((c) => c.key))
    return { error: "Couldn't copy the files. Try again." }
  }
}
