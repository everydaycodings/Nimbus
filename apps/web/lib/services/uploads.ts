import "server-only"

import { and, eq, isNull, sql } from "drizzle-orm"

import { db } from "@/lib/db"
import { fileVersions, nodes } from "@/lib/db/schema"
import { addToNamedAlbum } from "@/lib/services/albums"
import { applyMeta } from "@/lib/photo-meta"
import { accessOne, atLeast, folderOwner, viewable, writeRole } from "@/lib/access"
import { refusal } from "@/lib/tree-ops"
import { recordOne } from "@/lib/activity"
import { getPath, markOpened, openableFile, UUID } from "@/lib/files"
import { formatBytes, isRaw, zipName } from "@/lib/file-rules"
import { previewImageUrl } from "@/lib/image-preview"
import { officeAction, signWopi } from "@/lib/office"
import { checkStorage, spaceLeft } from "@/lib/quota"
import type { Quality } from "@/lib/playback-rules"
import { presignGet } from "@/lib/s3"
import { streamUrl } from "@/lib/video-copies"
import { freeName, signUploadToken, splitPath } from "@/lib/upload-rules"
import {
  addVersion,
  deleteUnreferenced,
  finishTusUpload,
  isOpenFolder,
  mkdirp,
  rejectReason,
  uploadLimits,
  versionsOf,
  zipTree,
} from "@/lib/uploads"
import type { Me } from "@/lib/session"

export type FinishMeta = { takenAt?: string; lat?: number; lng?: number; description?: string }

// Contract for Phase 5 uploads. The backend fills these in; the UI calls them.

export type UploadEntry = {
  // Relative to the target folder, "/"-separated: "a.jpg" or "Photos/2024/a.jpg".
  path: string
  size: number
  // An empty folder from a folder upload.
  dir?: boolean
}

export type Conflict = {
  path: string
  kind: "file" | "folder"
  // Suggested name for "Keep both", e.g. "a (1).jpg" or "Photos (1)".
  freeName: string
}

export type Plan = {
  error?: string
  // Signed, sent as tus metadata `token`. Binds the user and the target folder.
  token?: string
  // Same-name files anywhere in the upload, and same-name top-level folders.
  conflicts: Conflict[]
  // Refused before any bytes move: too big or a blocked extension.
  rejected: { path: string; reason: string }[]
}

const MAX_ENTRIES = 10_000
const GONE = "That folder is gone. Refresh and try again."
const BAD_NAME =
  "Names can't be blank, . or .., contain \\ or run past 255 characters."
const ROOT = "00000000-0000-0000-0000-000000000000"

// The owner of the folder being added to, when the user may add to it.
const parentOwner = async (userId: string, parentId: string | null) => {
  const owner = await folderOwner(userId, parentId)
  return owner && (await isOpenFolder(owner, parentId)) ? owner : null
}

export async function planUpload(
  me: Me,
  parentId: string | null,
  entries: UploadEntry[],
  purpose?: "camera"
): Promise<Plan> {
  const plan: Plan = { conflicts: [], rejected: [] }
  if (!Array.isArray(entries) || entries.length > MAX_ENTRIES)
    return { ...plan, error: "Upload at most 10,000 items at a time." }
  // Uploads into a shared folder belong to, and count against, its owner.
  const owner = await parentOwner(me.id, parentId)
  if (!owner) return { ...plan, error: await refusal(me.id, [parentId], GONE) }

  const limits = await uploadLimits()
  const files: { path: string; names: string[]; size: number }[] = []
  // Top-level folders in the upload, lowercased → as typed.
  const tops = new Map<string, string>()
  // Names the upload itself puts in each of its folders, so "Keep both" avoids them.
  const batch = new Map<string, Set<string>>()
  for (const e of entries) {
    const names = splitPath(e?.path)
    if (!names) {
      plan.rejected.push({ path: String(e?.path), reason: BAD_NAME })
      continue
    }
    const path = names.join("/")
    if (names.length > 1 || e.dir) tops.set(names[0].toLowerCase(), names[0])
    const dir = names.slice(0, -1).join("/").toLowerCase()
    batch.set(
      dir,
      (batch.get(dir) ?? new Set()).add(names.at(-1)!.toLowerCase())
    )
    if (e.dir) continue
    const size = Number(e.size) || 0
    const reason = rejectReason(names.at(-1)!, size, limits)
    if (reason) plan.rejected.push({ path, reason })
    else files.push({ path, names, size })
  }

  const left = await spaceLeft(owner)
  const need = files.reduce((n, f) => n + f.size, 0)
  if (left !== null && need > left)
    return {
      ...plan,
      error: `This upload needs ${formatBytes(need)}, but only ${formatBytes(left)} is left in ${owner === me.id ? "your storage" : "the owner's storage"}.`,
    }

  // Existing untrashed nodes, keyed "<folder id or root>/<lowercased name>".
  const known = new Map<string, { id: string; kind: "file" | "folder" }>()
  const at = (folder: string | null, name: string) =>
    `${folder ?? ROOT}/${name.toLowerCase()}`
  const lookup = async (pairs: [string | null, string][]) => {
    if (!pairs.length) return
    const folders = [...new Set(pairs.map(([f]) => f ?? ROOT))]
    const names = [...new Set(pairs.map(([, n]) => n.toLowerCase()))]
    const rows = await db
      .select({
        id: nodes.id,
        parentId: nodes.parentId,
        kind: nodes.kind,
        name: nodes.name,
      })
      .from(nodes)
      .where(
        and(
          eq(nodes.ownerId, owner),
          isNull(nodes.trashedAt),
          sql`coalesce(${nodes.parentId}, ${ROOT}) in ${folders}`,
          sql`lower(${nodes.name}) in ${names}`
        )
      )
    for (const r of rows) known.set(at(r.parentId, r.name), r)
  }

  await lookup([...tops.values()].map((n) => [parentId, n]))
  const folderClashes = [...tops.values()].filter((n) =>
    known.has(at(parentId, n))
  )

  // Walk the files' paths one level at a time through existing folders.
  const fileClashes: {
    path: string
    folder: string | null
    dir: string
    name: string
  }[] = []
  const cur: (string | null | undefined)[] = files.map(() => parentId)
  for (let d = 0; ; d++) {
    const ask: [string | null, string][] = []
    files.forEach((f, i) => {
      if (cur[i] !== undefined && d < f.names.length)
        ask.push([cur[i]!, f.names[d]])
    })
    if (!ask.length) break
    await lookup(ask)
    files.forEach((f, i) => {
      if (cur[i] === undefined || d >= f.names.length) return
      const hit = known.get(at(cur[i]!, f.names[d]))
      if (d === f.names.length - 1) {
        if (hit?.kind === "file")
          fileClashes.push({
            path: f.path,
            folder: cur[i]!,
            dir: f.names.slice(0, -1).join("/").toLowerCase(),
            name: f.names[d],
          })
        cur[i] = undefined
      } else cur[i] = hit?.kind === "folder" ? hit.id : undefined
    })
  }

  // Everything already in the folders that have clashes, for "Keep both" names.
  const clashFolders = [
    ...new Set([
      ...fileClashes.map((c) => c.folder ?? ROOT),
      ...(folderClashes.length ? [parentId ?? ROOT] : []),
    ]),
  ]
  const taken = new Map<string, Set<string>>()
  if (clashFolders.length) {
    const rows = await db
      .select({
        folder: sql<string>`coalesce(${nodes.parentId}, ${ROOT})`,
        name: sql<string>`lower(${nodes.name})`,
      })
      .from(nodes)
      .where(
        and(
          eq(nodes.ownerId, owner),
          isNull(nodes.trashedAt),
          sql`coalesce(${nodes.parentId}, ${ROOT}) in ${clashFolders}`
        )
      )
    for (const r of rows)
      taken.set(r.folder, (taken.get(r.folder) ?? new Set()).add(r.name))
  }
  const takenIn = (folder: string | null, dir: string) =>
    new Set([...(taken.get(folder ?? ROOT) ?? []), ...(batch.get(dir) ?? [])])

  const topTaken = new Set([...takenIn(parentId, ""), ...tops.keys()])
  for (const name of folderClashes)
    plan.conflicts.push({
      path: name,
      kind: "folder",
      freeName: freeName(name, topTaken, true),
    })
  for (const c of fileClashes)
    plan.conflicts.push({
      path: c.path,
      kind: "file",
      freeName: freeName(c.name, takenIn(c.folder, c.dir)),
    })

  return {
    ...plan,
    token: signUploadToken(
      owner,
      parentId,
      Date.now(),
      { ...(owner === me.id ? {} : { b: me.id }), ...(purpose ? { k: purpose } : {}) }
    ),
  }
}

// Makes these folders (mkdir -p, relative to parentId), reusing existing ones.
// Used for empty folders in a folder upload.
export async function createFolders(
  me: Me,
  parentId: string | null,
  paths: string[]
): Promise<{ error?: string }> {
  if (!Array.isArray(paths) || paths.length > MAX_ENTRIES)
    return { error: "Upload at most 10,000 items at a time." }
  const owner = await parentOwner(me.id, parentId)
  if (!owner) return { error: GONE }
  const cache = new Map<string, string>()
  for (const p of paths) {
    const names = splitPath(p)
    if (!names) return { error: BAD_NAME }
    const made = await mkdirp(db, owner, parentId, names, cache)
    if ("error" in made) return made
  }
  return {}
}

// Idempotent: turns a finished tus upload into a node or a new version. The
// tusd post-finish hook calls the same logic, so whichever runs first wins.
// `sha256` is what the browser hashed while sending; it's stored on the version
// and names another of the uploader's files with the same bytes, if any.
export async function finishUpload(
  me: Me,
  uploadUrl: string,
  sha256?: string | null,
  // The CLI's extras: what a Google Takeout sidecar says, and an album to put the photo in.
  extra?: { meta?: FinishMeta; album?: string }
): Promise<{
  error?: string
  nodeId?: string
  versionId?: string
  duplicateOf?: { id: string; path: string }
}> {
  let id = ""
  try {
    id = decodeURIComponent(
      new URL(uploadUrl, "http://x").pathname
        .split("/")
        .filter(Boolean)
        .pop() ?? ""
    )
  } catch {}
  const done = await finishTusUpload(id, { user: me.id })
  if (done.nodeId && !done.vault && !done.transfer) {
    await markOpened(me.id, done.nodeId)
    const { meta, album } = extra ?? {}
    // A sidecar (Google Takeout) beats EXIF and XMP, and never a date or place set by hand.
    if (done.versionId && meta && (meta.takenAt || meta.lat != null || meta.description)) {
      const [own] = await db.select({ id: fileVersions.id }).from(fileVersions)
        .where(and(eq(fileVersions.id, done.versionId), eq(fileVersions.uploadedBy, me.id)))
      if (own) await applyMeta(db.$client, own.id, { ...meta, takenAt: meta.takenAt ? new Date(meta.takenAt) : null }, "sidecar")
    }
    if (album) await addToNamedAlbum(me, album, done.nodeId).catch(() => {})
    if (
      done.versionId &&
      typeof sha256 === "string" &&
      /^[0-9a-f]{64}$/.test(sha256)
    ) {
      const duplicateOf = await sameBytes(
        me.id,
        done.nodeId,
        done.versionId,
        sha256
      )
      if (duplicateOf) return { ...done, duplicateOf }
    }
  }
  return done
}

// Only among the uploader's own files: in someone else's folder the path could
// name files they can't see. Versions of the same file and vaults don't count.
async function sameBytes(
  me: string,
  nodeId: string,
  versionId: string,
  sha: string
) {
  await db
    .update(fileVersions)
    .set({ sha256: sha })
    .where(
      and(
        eq(fileVersions.id, versionId),
        eq(fileVersions.uploadedBy, me),
        isNull(fileVersions.sha256)
      )
    )
  const [hit] = await db.execute<{ id: string }>(sql`
    select n.id from nodes n
    join file_versions v on v.id = n.current_version_id
    where v.sha256 = ${sha} and n.owner_id = ${me} and n.id <> ${nodeId}
      and n.trashed_at is null and n.vault_id is null
      and exists (select 1 from nodes where id = ${nodeId} and owner_id = ${me})
    limit 1`)
  if (!hit) return null
  const path = (await getPath(hit.id)).map((p) => p.name).join("/")
  return { id: hit.id, path }
}

export type Version = {
  id: string
  // v1, v2, … in upload order.
  number: number
  size: number
  mime: string | null
  createdAt: string
  uploadedBy: string | null
  note: string | null
  // Kept forever: automatic pruning skips it.
  keep: boolean
  current: boolean
}

const GONE_VERSION = "That version is gone. Refresh and try again."

export async function listVersions(me: Me, nodeId: string): Promise<Version[]> {
  if (!(await editsFile(me.id, nodeId))) return []
  const rows = await versionsOf(nodeId)
  return rows.map((v) => ({
    id: v.id,
    number: v.number,
    size: v.size,
    mime: v.mime,
    createdAt: v.createdAt.toISOString(),
    uploadedBy: v.uploadedBy,
    note: v.note,
    keep: v.keep,
    current: v.current,
  }))
}

// Points the file at this version, older or newer. Nothing is copied or lost,
// so switching back is the same call with the other version.
export async function makeCurrent(
  me: Me,
  versionId: string
): Promise<{ error?: string }> {
  const v = await editableVersion(me.id, versionId)
  if (!v) return { error: GONE_VERSION }
  if (v.current) return {}
  await db
    .update(nodes)
    .set({
      currentVersionId: v.id,
      s3Key: v.s3Key,
      size: v.size,
      mime: v.mime,
      updatedAt: new Date(),
    })
    .where(eq(nodes.id, v.nodeId))
  await recordOne(v.nodeId, me.id, "version", "Switched version")
  return {}
}

export async function deleteVersion(
  me: Me,
  versionId: string
): Promise<{ error?: string }> {
  const v = await editableVersion(me.id, versionId)
  if (!v) return { error: GONE_VERSION }
  if (v.current)
    return { error: "Make another version current before deleting this one." }
  await db.delete(fileVersions).where(eq(fileVersions.id, v.id))
  await deleteUnreferenced([v.s3Key])
  await checkStorage(v.ownerId)
  return {}
}

// Storage report: every older version of a file, except ones kept forever.
export async function deleteOlderVersions(
  me: Me,
  nodeId: string
): Promise<{ error?: string; count?: number }> {
  if (!(await editsFile(me.id, nodeId)))
    return { error: "That file is gone. Refresh and try again." }
  const gone = await db.execute<{ s3_key: string; owner_id: string }>(sql`
    delete from file_versions v using nodes n
    where v.node_id = n.id and n.id = ${nodeId}
      and v.id <> n.current_version_id and not v.keep
    returning v.s3_key, n.owner_id`)
  await deleteUnreferenced(gone.map((g) => g.s3_key))
  if (gone[0]) await checkStorage(gone[0].owner_id)
  return { count: gone.length }
}

export async function setVersionNote(
  me: Me,
  versionId: string,
  raw: string
): Promise<{ error?: string }> {
  const note = String(raw ?? "").trim()
  if (note.length > 200) return { error: "Keep notes under 200 characters." }
  const v = await editableVersion(me.id, versionId)
  if (!v) return { error: GONE_VERSION }
  await db
    .update(fileVersions)
    .set({ note: note || null })
    .where(eq(fileVersions.id, v.id))
  return {}
}

export async function setVersionKeep(
  me: Me,
  versionId: string,
  keep: boolean
): Promise<{ error?: string }> {
  const v = await editableVersion(me.id, versionId)
  if (!v) return { error: GONE_VERSION }
  await db
    .update(fileVersions)
    .set({ keep: Boolean(keep) })
    .where(eq(fileVersions.id, v.id))
  return {}
}

// Saves a version as its own file next to the original, named "report (v3).pdf".
// It shares the stored object, so it takes no extra space.
export async function copyVersion(
  me: Me,
  versionId: string
): Promise<{ error?: string; name?: string }> {
  const v = await editableVersion(me.id, versionId)
  if (!v) return { error: GONE_VERSION }
  if (v.trashedAt) return { error: "Restore the file from the trash first." }
  const dot = v.name.lastIndexOf(".")
  const [base, ext] =
    dot > 0 ? [v.name.slice(0, dot), v.name.slice(dot)] : [v.name, ""]
  const wanted = `${base} (v${v.number})${ext}`
  const name = await db.transaction(async (tx) => {
    const taken = await tx
      .select({ name: sql<string>`lower(${nodes.name})` })
      .from(nodes)
      .where(
        and(
          eq(nodes.ownerId, v.ownerId),
          v.parentId ? eq(nodes.parentId, v.parentId) : isNull(nodes.parentId),
          isNull(nodes.trashedAt)
        )
      )
    const names = new Set(taken.map((t) => t.name))
    const free = names.has(wanted.toLowerCase())
      ? freeName(wanted, names)
      : wanted
    const [node] = await tx
      .insert(nodes)
      .values({
        ownerId: v.ownerId,
        parentId: v.parentId,
        kind: "file",
        name: free,
        size: v.size,
        mime: v.mime,
        s3Key: v.s3Key,
      })
      .returning({ id: nodes.id })
    const copy = await addVersion(tx, node.id, {
      s3Key: v.s3Key,
      size: v.size,
      mime: v.mime,
      thumb: v.thumb,
      uploadedBy: me.id,
    })
    await tx
      .update(nodes)
      .set({ currentVersionId: copy.id })
      .where(eq(nodes.id, node.id))
    return free
  })
  return { name }
}

export type ZipManifest = {
  name: string
  entries: { path: string; url: string; size: number; modified: string }[]
  // Empty folders, so the zip keeps the tree.
  dirs: string[]
}

// For the in-browser zip fallback: presigned URLs for everything under `ids`.
export async function zipManifest(me: Me, ids: string[]): Promise<ZipManifest> {
  const clean = Array.isArray(ids)
    ? ids.filter((id) => UUID.test(id)).slice(0, 1000)
    : []
  const tree = await zipTree(await viewable(me.id, clean))
  if (!tree) return { name: zipName(), entries: [], dirs: [] }
  return {
    name: tree.name,
    entries: await Promise.all(
      tree.files.map(async (f) => ({
        path: f.path,
        url: await presignGet(f.key, f.path.split("/").pop()!, {
          expiresIn: 12 * 3600,
        }),
        size: f.size,
        modified: f.modified.toISOString(),
      }))
    ),
    dirs: tree.dirs,
  }
}

// Owners and editors manage a file's versions.
async function editsFile(userId: string, nodeId: string) {
  if (typeof nodeId !== "string" || !UUID.test(nodeId)) return false
  const a = await accessOne(userId, nodeId)
  return a?.kind === "file" && atLeast(writeRole(a), "editor")
}

// The version if the user can manage its file, with what the actions need.
async function editableVersion(userId: string, versionId: string) {
  if (typeof versionId !== "string" || !UUID.test(versionId)) return null
  const [v] = await db
    .select({
      id: fileVersions.id,
      nodeId: fileVersions.nodeId,
      number: fileVersions.number,
      s3Key: fileVersions.s3Key,
      size: fileVersions.size,
      mime: fileVersions.mime,
      thumb: fileVersions.thumb,
      name: nodes.name,
      ownerId: nodes.ownerId,
      parentId: nodes.parentId,
      trashedAt: nodes.trashedAt,
      current: sql<boolean>`${fileVersions.id} = ${nodes.currentVersionId}`,
    })
    .from(fileVersions)
    .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
    .where(eq(fileVersions.id, versionId))
  return v && (await editsFile(userId, v.nodeId)) ? v : null
}

// A short-lived direct S3 URL for the previewer. PDFs come inline so the
// browser's viewer can show them; everything else is read by fetch or media
// elements, which ignore the disposition.
// `open`: someone is looking at it (Recent), not just drawing its thumbnail.
export async function previewUrl(
  me: Me,
  id: string,
  v?: string | null,
  open = false,
  quality: Quality | null = null
): Promise<string | null> {
  const file = await openableFile(me.id, id, v)
  if (!file) return null
  if (open) await markOpened(me.id, id)
  // Camera RAW: the browser can't draw it, so it gets the JPEG preview.
  if (isRaw(file.name)) return previewImageUrl(file, 3600)
  const pdf = file.mime === "application/pdf"
  // A video's data-saver copy, or the original when it has none.
  if (quality) return streamUrl(file, quality, { inline: pdf })
  return presignGet(file.key, file.name, {
    inline: pdf,
    type: pdf ? "application/pdf" : undefined,
  })
}

// The original bytes, for the CLIs' download (never a RAW's JPEG preview or a video copy), with the served
// version's id and SHA-256 so a resumed download can tell its part file came from another version.
export async function downloadUrl(me: Me, id: string, v?: string | null) {
  const file = await openableFile(me.id, id, v)
  if (!file?.versionId) return null
  const [ver] = await db.select({ sha256: fileVersions.sha256 }).from(fileVersions).where(eq(fileVersions.id, file.versionId))
  return { url: await presignGet(file.key, file.name), versionId: file.versionId, sha256: ver?.sha256 ?? null }
}

// Collabora's viewer for an office file, or null to use the built-in viewers.
export async function officeFrame(
  me: Me,
  id: string,
  v?: string | null
): Promise<{ action: string; token: string } | null> {
  const file = await openableFile(me.id, id, v)
  if (!file) return null
  const action = await officeAction(file.name, id)
  if (action) await markOpened(me.id, id)
  return action ? { action, token: signWopi(me.id, id, v ?? null) } : null
}

export type ExistsQuery = {
  // Hex SHA-256 of the file; only matches files whose finishUpload sent one.
  sha256?: string
  // With `name`: a file called that in `parentId` (null: My files).
  name?: string
  size?: number
  parentId?: string | null
}

export type ExistsMatch = {
  id: string
  path: string
  by: "sha256" | "name"
  // `name` matches only: it has the same size too.
  sameSize?: boolean
}

// For each query, the file I already have, or null. Only my own live files
// outside vaults. A backup asks before sending, so a new phone's IMG_0001.jpg
// isn't quietly stacked as a version of an old photo's name.
export async function findExisting(
  me: Me,
  items: ExistsQuery[]
): Promise<(ExistsMatch | null)[]> {
  const out: (ExistsMatch | null)[] = []
  for (const q of items.slice(0, 200)) {
    let hit: { id: string; size: number } | undefined
    let by: ExistsMatch["by"] = "sha256"
    if (q.sha256 && /^[0-9a-f]{64}$/.test(q.sha256))
      [hit] = await db.execute<{ id: string; size: number }>(sql`
        select n.id, n.size::float8 as size from nodes n
        join file_versions v on v.id = n.current_version_id
        where v.sha256 = ${q.sha256} and n.owner_id = ${me.id}
          and n.trashed_at is null and n.vault_id is null limit 1`)
    if (!hit && q.name && (q.parentId === null || q.parentId === undefined || UUID.test(q.parentId))) {
      by = "name"
      ;[hit] = await db
        .select({ id: nodes.id, size: sql<number>`${nodes.size}::float8` })
        .from(nodes)
        .where(
          and(
            eq(nodes.ownerId, me.id),
            eq(nodes.kind, "file"),
            isNull(nodes.trashedAt),
            isNull(nodes.vaultId),
            q.parentId ? eq(nodes.parentId, q.parentId) : isNull(nodes.parentId),
            sql`lower(${nodes.name}) = lower(${q.name})`
          )
        )
    }
    out.push(
      hit
        ? {
            id: hit.id,
            path: (await getPath(hit.id)).map((p) => p.name).join("/"),
            by,
            ...(by === "name" && { sameSize: hit.size === q.size }),
          }
        : null
    )
  }
  return out
}
