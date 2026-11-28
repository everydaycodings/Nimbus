// External libraries: the worker's `library` queue keeps Nimbus's rows in step with a folder on the server's disk.
// walk (list the folder, queue batches) -> batch (500 paths: stat, upsert rows) -> finish (what a scan no longer found
// goes Offline; album per folder). A recursive fs.watch queues batches for what changed. Rows are written inside a
// transaction that sets nimbus.library_sync = 'on', which the database trigger (drizzle/sql/library-guard.sql) requires.
import { opendir, realpath, stat } from "node:fs/promises"
import { watch, type FSWatcher } from "node:fs"
import type { TransactionSql } from "postgres"
import { join, resolve } from "node:path"
import { lookup } from "mime-types"

import { MEDIA_MIME_RE, MEDIA_NAME_RE, NOT_MEDIA_NAME_RE } from "../lib/file-rules.ts"
import { BATCH, chunk, compare, libKey, relTooLong, skipName } from "../lib/library-rules.ts"
import { enqueueDerive, enqueueLibrary, libraryQueue } from "../lib/redis.ts"
import { deleteKeys, derivedKeys, removeObjects } from "../lib/s3.ts"
import { sql } from "./indexer.ts"

type Lib = { id: string; name: string; dir: string; ownerId: string; rootNodeId: string | null; gen: number; albums: boolean }
// `partial`: the walk couldn't read some folder, so finish marks nothing offline.
type Job = { libraryId: string; gen?: number; paths?: string[]; total?: number; partial?: boolean }

const root = () => resolve(process.env.LIBRARIES_ROOT || "/libraries")
const getLib = async (id: string) =>
  (
    await sql<Lib[]>`select id, name, dir, owner_id as "ownerId", root_node_id as "rootNodeId", scan_gen as gen,
      album_per_folder as albums from libraries where id = ${id}`
  )[0]

// The library folder's real path, or why it can't be scanned.
async function libRoot(l: Lib) {
  try {
    return await realpath(join(root(), l.dir))
  } catch {
    throw new Error(`The folder ${l.dir} isn't there. Is it mounted into the app and the worker?`)
  }
}

const note = (id: string, msgs: string[]) =>
  msgs.length
    ? sql`update libraries set errors = (select coalesce(jsonb_agg(e), '[]'::jsonb) from (
        select e from jsonb_array_elements(errors || ${sql.json(msgs)}::jsonb) e limit 20) x) where id = ${id}`
    : null

const nested = (parts: string[], i: number) => parts.slice(0, i).join("/")

export async function libraryWalk({ libraryId }: Job) {
  const l = await getLib(libraryId)
  if (!l) return
  let top: string
  try {
    top = await libRoot(l)
    // Never mark everything offline because a mount went missing or came up empty.
    const d = await opendir(top)
    const first = await d.read()
    await d.close()
    if (!first) throw new Error(`The folder ${l.dir} is empty. Nothing was changed; if that is right, remove the library.`)
  } catch (e) {
    await sql`update libraries set progress = null, errors = ${sql.json([(e as Error).message])} where id = ${libraryId}`
    return
  }
  const [{ gen }] = await sql<{ gen: number }[]>`
    update libraries set scan_gen = scan_gen + 1, errors = '[]'::jsonb,
      progress = ${sql.json({ state: "scanning", seen: 0, total: null, at: Date.now() })}
    where id = ${libraryId} returning scan_gen as gen`
  let total = 0
  let buf: string[] = []
  const flush = async () => {
    if (!buf.length) return
    await enqueueLibrary("batch", { libraryId, gen, paths: buf })
    total += buf.length
    buf = []
  }
  const errors: string[] = []
  let partial = false
  const stack = [""]
  while (stack.length) {
    const rel = stack.pop()!
    try {
      for await (const d of await opendir(join(top, rel))) {
        if (skipName(d.name)) continue
        const child = rel ? `${rel}/${d.name}` : d.name
        // Symlinks are not followed: a link loop would never end, and a link out of the library is refused on read anyway.
        if (d.isDirectory()) stack.push(child)
        else if (d.isFile()) {
          if (relTooLong(child)) errors.push(`Skipped ${child}: the path is too long.`)
          else if ((buf.push(child), buf.length >= BATCH)) await flush()
        }
      }
    } catch (e) {
      partial = true
      errors.push(`Couldn't read ${rel || "the top folder"}: ${(e as Error).message}`)
    }
  }
  await flush()
  if (partial) errors.unshift("Nothing was marked offline this time: some folders couldn't be read.")
  await note(libraryId, errors.slice(0, 10))
  await sql`update libraries set progress = ${sql.json({ state: "scanning", seen: 0, total, at: Date.now() })} where id = ${libraryId}`
  await enqueueLibrary("finish", { libraryId, gen, total, partial })
}

// Folder rows for each directory of the batch's paths, parents first. `cache` maps a relative directory to its node id.
// False when a file holds a folder's name (apart from capitals), so the file can't go in.
async function folders(tx: TransactionSql, l: Lib, gen: number, cache: Map<string, string>, rel: string) {
  const parts = rel.split("/").slice(0, -1)
  for (let i = 1; i <= parts.length; i++) {
    const dir = nested(parts, i)
    if (cache.has(dir)) continue
    const parent = cache.get(nested(parts, i - 1))!
    const name = parts[i - 1]
    const [got] = await tx<{ id: string }[]>`
      insert into nodes (owner_id, parent_id, kind, name, library_id, lib_seen)
      values (${l.ownerId}, ${parent}, 'folder', ${name}, ${l.id}, ${gen})
      on conflict do nothing returning id`
    const id =
      got?.id ??
      (
        await tx<{ id: string }[]>`
          select id from nodes where parent_id = ${parent} and lower(name) = lower(${name}) and trashed_at is null
            and kind = 'folder'`
      )[0]?.id
    if (!id) return false
    cache.set(dir, id)
  }
  return true
}

export async function libraryBatch({ libraryId, gen, paths }: Job) {
  const l = await getLib(libraryId)
  if (!l || !paths?.length) return
  const top = await libRoot(l)
  const found = new Map<string, { size: number; mtime: number }>()
  const gone: string[] = []
  const errors: string[] = []
  let dirty = false
  for (const rel of paths) {
    if (rel.split("/").some(skipName) || relTooLong(rel)) continue
    try {
      // Symlinks are not followed, as in the walk: a path through one counts as gone.
      const path = join(top, rel)
      if ((await realpath(path)) !== path) {
        gone.push(rel)
        continue
      }
      const s = await stat(path)
      if (s.isDirectory()) dirty = true
      else if (s.isFile()) found.set(rel, { size: s.size, mtime: Math.floor(s.mtimeMs) })
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") gone.push(rel)
      else errors.push(`${rel}: ${(e as Error).message}`)
    }
  }
  // A folder showed up in a watcher batch (moved in, say): a full scan sorts it out.
  if (dirty) await enqueueLibrary("walk", { libraryId }, `walk-${libraryId}`).catch(() => {})
  const currentGen = gen ?? l.gen
  const derive: string[] = []
  // Changed files: their thumbnails, previews and video copies were made from the old bytes.
  const stale: string[] = []
  await sql.begin(async (tx) => {
    await tx`select set_config('nimbus.library_sync', 'on', true)`
    const had = new Map(
      (
        await tx<{ key: string; id: string; vid: string; size: string; mtime: string | null }[]>`
          select n.s3_key as key, n.id, v.id as vid, v.size, v.src_mtime as mtime
          from nodes n join file_versions v on v.id = n.current_version_id
          where n.library_id = ${libraryId} and n.s3_key = any(${[...found.keys(), ...gone].map((r) => libKey(libraryId, r))}::text[])`
      ).map((r) => [r.key, r])
    )
    if (gone.length)
      await tx`update nodes set offline_at = now() where library_id = ${libraryId} and offline_at is null
        and s3_key = any(${gone.map((r) => libKey(libraryId, r))}::text[])`
    const cache = new Map<string, string>([["", l.rootNodeId!]])
    const same: string[] = []
    // Every file found this batch, whatever happened to it: its folders are seen too.
    const touched: string[] = []
    for (const [rel, now] of found) {
      const key = libKey(libraryId, rel)
      const row = had.get(key)
      const how = compare(row && { size: Number(row.size), mtime: Number(row.mtime) }, now)
      const name = rel.slice(rel.lastIndexOf("/") + 1)
      const mime = lookup(name) || "application/octet-stream"
      const at = new Date(now.mtime)
      if (how === "same") {
        same.push(row!.id)
        touched.push(row!.id)
      } else if (how === "changed") {
        touched.push(row!.id)
        // The version is updated in place; everything worked out from the old bytes is dropped so the sweeps redo it.
        await tx`update file_versions set size = ${now.size}, mime = ${mime}, src_mtime = ${now.mtime}, created_at = ${at},
          thumb = null, sha256 = null, etag = null, gps_checked = false, xmp_checked = false, ml_done = '{}',
          scan_state = null, scan_virus = null, scanned_at = null, width = null, height = null, smart = null,
          taken_at = case when date_source in ('user', 'sidecar') then taken_at else null end
          where id = ${row!.vid}`
        await tx`delete from node_content where version_id = ${row!.vid}`
        await tx`update nodes set size = ${now.size}, mime = ${mime}, updated_at = ${at},
          lib_seen = greatest(coalesce(lib_seen, 0), ${currentGen}), offline_at = null where id = ${row!.id}`
        await tx`delete from video_renditions where source_key = ${key}`
        stale.push(key)
        derive.push(row!.vid)
      } else {
        if (!(await folders(tx, l, currentGen, cache, rel))) {
          errors.push(`${rel}: skipped, a file in the way has the name of one of its folders.`)
          continue
        }
        const [n] = await tx<{ id: string }[]>`
          insert into nodes (owner_id, parent_id, kind, name, size, mime, s3_key, library_id, lib_seen, updated_at)
          values (${l.ownerId}, ${cache.get(rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "")!}, 'file', ${name}, ${now.size},
            ${mime}, ${key}, ${libraryId}, ${currentGen}, ${at})
          on conflict do nothing returning id`
        if (!n) {
          errors.push(`${rel}: skipped, another file in that folder has the same name apart from capitals.`)
          continue
        }
        const [v] = await tx<{ id: string }[]>`
          insert into file_versions (node_id, s3_key, size, mime, number, src_mtime, created_at)
          values (${n.id}, ${key}, ${now.size}, ${mime}, 1, ${now.mtime}, ${at}) returning id`
        await tx`update nodes set current_version_id = ${v.id} where id = ${n.id}`
        touched.push(n.id)
        derive.push(v.id)
      }
    }
    // greatest(): a batch retried after a newer scan started must not pull lib_seen back down.
    if (same.length)
      await tx`update nodes set lib_seen = greatest(coalesce(lib_seen, 0), ${currentGen}), offline_at = null where id = any(${same}::uuid[])`
    // The folders on the way to every file found are seen too, unchanged files included: a folder is offline only
    // when nothing inside it was found.
    if (touched.length)
      await tx`with recursive up as (
          select parent_id as id from nodes where id = any(${touched}::uuid[])
          union
          select n.parent_id from nodes n join up on n.id = up.id where n.parent_id is not null and n.library_id = ${libraryId}
        )
        update nodes set lib_seen = greatest(coalesce(lib_seen, 0), ${currentGen}), offline_at = null
        where id in (select id from up) and library_id = ${libraryId} and id <> ${l.rootNodeId!}`
  })
  // Removed now, before the redo is queued (a queued delete could land after the new thumbnail).
  for (const keys of chunk(stale.flatMap(derivedKeys), 1000)) await removeObjects(keys).catch(() => deleteKeys(stale))
  for (const v of derive) await enqueueDerive(v).catch(() => {})
  await note(libraryId, errors.slice(0, 5))
  if (gen)
    await sql`update libraries set progress = jsonb_set(coalesce(progress, '{}'::jsonb), '{seen}',
      to_jsonb(coalesce((progress->>'seen')::int, 0) + ${paths.length}), true) where id = ${libraryId}`
}

const MEDIA = sql`(n.name ~* ${MEDIA_NAME_RE} or (n.mime ~ ${MEDIA_MIME_RE} and n.name !~* ${NOT_MEDIA_NAME_RE}))`

export async function libraryFinish(job: Job) {
  const { libraryId, gen, partial } = job
  const l = await getLib(libraryId)
  if (!l) return
  // A batch of this scan still waiting (a retry, say) would find its files after they were marked offline: finish after it.
  const waiting = await libraryQueue.getJobs(["waiting", "prioritized", "delayed", "active"])
  if (waiting.some((j) => j?.name === "batch" && j.data?.libraryId === libraryId && j.data?.gen === gen)) {
    await enqueueLibrary("finish", job, undefined, 30_000)
    return
  }
  await sql.begin(async (tx) => {
    await tx`select set_config('nimbus.library_sync', 'on', true)`
    if (!partial)
      await tx`update nodes set offline_at = now() where library_id = ${libraryId} and id <> ${l.rootNodeId!}
        and lib_seen < ${gen!} and offline_at is null`
    await tx`update nodes set lib_seen = ${gen!} where id = ${l.rootNodeId!}`
    if (l.albums) {
      // One album per folder that holds photos or videos directly; items follow the folder, offline ones drop out.
      await tx`insert into albums (owner_id, name, source_folder_id)
        select ${l.ownerId}, f.name, f.id from nodes f
        where f.library_id = ${libraryId} and f.kind = 'folder' and f.offline_at is null
          and not exists (select 1 from albums a where a.source_folder_id = f.id)
          and exists (select 1 from nodes n where n.parent_id = f.id and n.kind = 'file' and n.offline_at is null and ${MEDIA})`
      await tx`insert into album_items (album_id, node_id)
        select a.id, n.id from albums a join nodes n on n.parent_id = a.source_folder_id
        where a.owner_id = ${l.ownerId} and n.library_id = ${libraryId} and n.kind = 'file' and n.offline_at is null and ${MEDIA}
        on conflict do nothing`
      await tx`delete from album_items ai using albums a, nodes n
        where ai.album_id = a.id and n.id = ai.node_id and a.source_folder_id = n.parent_id
          and n.library_id = ${libraryId} and n.offline_at is not null`
    }
  })
  await sql`update libraries set last_scan_at = now(), progress = ${sql.json({ state: "idle", seen: 0, total: null, at: Date.now() })}
    where id = ${libraryId}`
}

export const library = (name: string, data: Job) =>
  name === "walk" ? libraryWalk(data) : name === "batch" ? libraryBatch(data) : libraryFinish(data)

// Live updates: one recursive fs.watch per library, changes batched for 5 seconds. Only the worker that takes
// the `library` queue runs this. ponytail: watchers are re-read from the table every minute; a full inotify table
// (fs.inotify.max_user_watches) fails the watch, which is noted on the library, and the nightly scan covers it.
const watchers = new Map<string, { w: FSWatcher; dir: string }>()
const pending = new Map<string, Set<string>>()
let timer: NodeJS.Timeout | undefined

function flushWatch() {
  timer = undefined
  for (const [libraryId, set] of pending) {
    for (const paths of chunk([...set])) enqueueLibrary("batch", { libraryId, paths }).catch(() => {})
    set.clear()
  }
  pending.clear()
}

export async function watchLibraries() {
  const libs = await sql<{ id: string; dir: string }[]>`select id, dir from libraries where root_node_id is not null`
  const ids = new Set(libs.map((l) => l.id))
  for (const [id, { w }] of watchers) {
    if (!ids.has(id)) {
      w.close()
      watchers.delete(id)
    }
  }
  for (const l of libs) {
    if (watchers.get(l.id)?.dir === l.dir) continue
    try {
      const w = watch(join(root(), l.dir), { recursive: true }, (_, file) => {
        const rel = file?.toString()
        if (!rel || rel.split("/").some(skipName)) return
        if (!pending.has(l.id)) pending.set(l.id, new Set())
        pending.get(l.id)!.add(rel)
        timer ??= setTimeout(flushWatch, 5000)
      })
      w.on("error", () => {
        w.close()
        watchers.delete(l.id)
      })
      watchers.set(l.id, { w, dir: l.dir })
    } catch (e) {
      await note(l.id, [`Live updates are off (${(e as Error).message}). The nightly scan still runs; raising fs.inotify.max_user_watches helps.`])
    }
  }
}
