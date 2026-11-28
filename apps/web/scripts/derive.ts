// Thumbnails and search text for files no browser handled: WebDAV and API
// uploads queue a "derive" job (lib/redis.ts enqueueDerive), and the minute
// sweep catches the rest. Runs in npm run worker, beside the indexer.
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import sharp from "sharp"

import { exifGps, exifTimes } from "../lib/exif.ts"
import {
  IMAGE,
  MEDIA_MIME_RE,
  MEDIA_NAME_RE,
  NOT_MEDIA_NAME_RE,
  VIDEO,
  isJunk,
  isRaw,
  previewKind,
} from "../lib/file-rules.ts"
import { applyMeta } from "../lib/photo-meta.ts"
import { readXmp } from "../lib/xmp.ts"
import { toJpeg } from "../lib/image-preview.ts"
import { nice } from "../lib/nice.ts"
import { previewKey } from "../lib/playback-rules.ts"
import { rawTags } from "../lib/raw-preview.ts"
import { mediaSrc, putObject } from "../lib/s3.ts"
import { MAX_BODY, sourceOf } from "../lib/extract.ts"
import { ocrGroups, smartRules } from "@nimbus/shared/smart-groups"
import { saveThumb } from "../lib/thumb-store.ts"
import { serverThumb, serverThumbable } from "../lib/thumbs-server.ts"
import { indexFile, read, sha256Of, sql, type IndexFile } from "./indexer.ts"

const run = promisify(execFile)

// What the worker can draw a thumbnail for: what serverThumb does, camera RAW (its embedded preview), and videos (one frame).
const canThumb = (kind: ReturnType<typeof previewKind>, name: string) =>
  serverThumbable(kind) || kind === "video" || isRaw(name)

// A frame one second in (the first frame for clips shorter than that), as JPEG. Software decode: always works.
async function videoFrame(url: string) {
  for (const ss of ["1", "0"]) {
    const { stdout } = await run(
      ...nice("ffmpeg", ["-nostdin", "-hide_banner", "-loglevel", "error", "-ss", ss, "-i", url, "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "3", "pipe:1"]),
      { encoding: "buffer", maxBuffer: 64 * 1024 ** 2, timeout: 2 * 60_000 }
    ).catch(() => ({ stdout: Buffer.alloc(0) }))
    if (stdout.length) return stdout
  }
  return null
}

type Row = IndexFile & { thumb: string | null; indexed: boolean }

// Current, untrashed, outside vaults; the node mirrors its current version.
const files = () => sql`
  select n.id, n.current_version_id as v, n.name, n.mime, n.size, n.s3_key as key,
    v.thumb, c.node_id is not null as indexed
  from nodes n
  join file_versions v on v.id = n.current_version_id
  left join node_content c on c.node_id = n.id and c.version_id = n.current_version_id
  where n.kind = 'file' and n.trashed_at is null and n.vault_id is null`

const limits = () =>
  sql<{ max: string }[]>`
    select derive_max_bytes as max from settings`

// Skips anything a browser already did: a thumbnail that's no longer null, or text.
async function deriveRow(f: Row) {
  const kind = previewKind(f.mime, f.name)
  const thumb = f.thumb === null && canThumb(kind, f.name)
  // Videos are read by the indexer's sweep, from a URL, not here.
  const index = !f.indexed && sourceOf(kind) !== null
  if (!thumb && !index) return
  // A video's frame is read from a URL; nothing is downloaded.
  if (thumb && kind === "video") {
    const frame = await videoFrame(await mediaSrc(f.key, f.name, { expiresIn: 3600 }))
    await saveThumb(sql, f.key, frame && (await serverThumb(frame, "image")))
    if (!index) return
  }
  const size = Number(f.size)
  // Text needs only its start; images and PDFs are read whole.
  const end =
    kind === "text" || kind === "markdown" || kind === "csv"
      ? Math.min(size, MAX_BODY * 4)
      : size
  const bytes = end
    ? await read(f.key, end).catch(async (e: Error) => {
        // Gone from the bucket: give up, or the sweep retries it forever.
        if (e.name === "NoSuchKey" && thumb) await saveThumb(sql, f.key, null)
        throw e
      })
    : new Uint8Array()
  if (thumb && kind !== "video") {
    if (isRaw(f.name)) {
      // The 1920 px preview the viewer shows is kept too, so opening a RAW file is quick.
      const jpg = await toJpeg(bytes, f.name).catch(() => null)
      if (jpg) await putObject(previewKey(f.key), jpg, "image/jpeg")
      await saveThumb(sql, f.key, jpg && (await serverThumb(jpg, "image")))
    } else await saveThumb(sql, f.key, await serverThumb(bytes, kind!))
  }
  if (index) await indexFile(f, bytes)
}

export async function derive(versionId: string) {
  const [{ max }] = await limits()
  const [f] = await sql<
    Row[]
  >`${files()} and n.current_version_id = ${versionId}`
  // Videos are read by URL, so the size limit (for files read whole) doesn't apply.
  if (!f || isJunk(f.name) || (Number(f.size) > Number(max) && !VIDEO.test(f.name))) return
  await deriveRow(f)
}

// Up to 5 thumbnails a minute that neither a browser nor a job made (files from
// before this, a job that gave up). Two minutes old, so a browser uploading it
// gets there first.
// ponytail: rescans every video and audio file each run; filter by kind in SQL if that gets slow.
export async function deriveMisses() {
  const [{ max }] = await limits()
  const rows = await sql<Row[]>`${files()}
    and v.thumb is null and (n.size <= ${max} or n.name ~* ${VIDEO.source})
    and v.created_at < now() - interval '2 minutes'
    order by n.updated_at desc`
  const todo = rows
    .filter(
      (f) => !isJunk(f.name) && canThumb(previewKind(f.mime, f.name), f.name)
    )
    .slice(0, 5)
  for (const f of todo)
    await deriveRow(f).catch((e: Error) =>
      console.error(`${f.name}: ${e.message}`)
    )
  return todo.length
}

// For up to 50 photo and video versions a sweep, newest first: new uploads within a minute,
// and the whole library over time (the backfill, for versions with gps_checked = false).
// Sets taken_at (EXIF date, else upload time, never overwriting one), the GPS, pixel size and
// smart groups, then gps_checked, so a version is read once. Videos have no EXIF; they keep
// the upload time and land in the Videos group.
// ponytail: only the first 512 KB is read, so an EXIF block placed later is missed.
export async function exifMisses() {
  const rows = await sql<
    {
      id: string
      key: string
      name: string
      mime: string | null
      size: string
      created: Date
      path: string | null
    }[]
  >`select v.id, v.s3_key as key, n.name, v.mime, v.size, v.created_at as created,
      (with recursive up as (
        select id, parent_id, name, 0 as d from nodes where id = n.parent_id
        union all
        select p.id, p.parent_id, p.name, up.d + 1 from nodes p join up on p.id = up.parent_id
      ) select string_agg(name, '/' order by d desc) from up) as path
    from file_versions v join nodes n on n.id = v.node_id
    where v.gps_checked = false and v.enc_key is null and n.vault_id is null
      and (n.name ~* ${MEDIA_NAME_RE}
        or (v.mime ~ ${MEDIA_MIME_RE} and n.name !~* ${NOT_MEDIA_NAME_RE}))
    order by v.created_at desc limit 50`
  for (const f of rows) {
    let taken: Date | null = null
    let offset: number | null = null
    let gps: { lat: number; lng: number } | null = null
    let width: number | null = null
    let height: number | null = null
    if (isRaw(f.name) && Number(f.size) > 0) {
      // sharp can't read RAW; exiftool can. ponytail: the first 8 MB only, so a file with its tags at the end keeps the upload time.
      try {
        ;({ taken, offset, gps, width, height } = await rawTags(await read(f.key, Math.min(Number(f.size), 8 * 1024 ** 2)), f.name))
      } catch (e) {
        const err = e as Error
        if (err.name !== "NoSuchKey") {
          console.error(`${f.name}: ${err.message}`)
          continue
        }
      }
    } else if (IMAGE.test(f.name) && Number(f.size) > 0) {
      try {
        const head = await read(f.key, Math.min(Number(f.size), 512 * 1024))
        const meta = await sharp(head, { limitInputPixels: false }).metadata()
        ;({ taken, offset } = meta.exif ? exifTimes(meta.exif) : { taken: null, offset: null })
        gps = meta.exif ? exifGps(meta.exif) : null
        // EXIF orientation 5-8 turns the picture on its side.
        const turned = (meta.orientation ?? 1) >= 5
        width = (turned ? meta.height : meta.width) ?? null
        height = (turned ? meta.width : meta.height) ?? null
      } catch (e) {
        // Gone from the bucket or not readable as an image: keep the upload time.
        // Anything else (S3 down) tries again next sweep.
        const err = e as Error
        if (err.name !== "NoSuchKey" && !/^Input|unsupported|corrupt/i.test(err.message)) {
          console.error(`${f.name}: ${err.message}`)
          continue
        }
      }
    }
    // Photos the name rules can't place: the indexer's OCR text decides, once it has it.
    const smart =
      smartRules({
        name: f.name,
        path: f.path ?? "",
        mime: f.mime,
        width,
        height,
        camera: Boolean(taken || gps),
      }) ??
      (await sql<{ body: string }[]>`
        select body from node_content where version_id = ${f.id} and ocr_failed is null and source = 'ocr'`
      ).map((c) => ocrGroups(c.body))[0] ??
      null
    // EXIF is the lowest source: it never replaces an XMP, sidecar or user value, and no GPS keeps what is there.
    await applyMeta(sql, f.id, { takenAt: taken, tzOffset: offset, ...gps }, "exif")
    await sql`update file_versions set
      taken_at = coalesce(taken_at, ${taken ?? f.created}),
      width = ${width}, height = ${height}, smart = ${smart}::text[], gps_checked = true
      where id = ${f.id}`
  }
  return rows.length
}

// Versions saved without a hash (only the browser and the app's uploader send one) get it here,
// so folder sync and skip-by-hash can tell when a file really changed.
// ponytail: a version whose object is gone is skipped until restart, then tried once more.
const unhashable = new Set<string>()
export async function hashMisses() {
  const rows = await sql<{ id: string; key: string }[]>`
    select v.id, v.s3_key as key from file_versions v join nodes n on n.id = v.node_id
    where v.sha256 is null and v.enc_key is null and n.vault_id is null
      and not (v.id = any(${[...unhashable]}::uuid[]))
    order by v.created_at desc limit 20`
  for (const v of rows) {
    try {
      await sql`update file_versions set sha256 = ${await sha256Of(v.key)} where id = ${v.id} and sha256 is null`
    } catch (e) {
      const err = e as Error
      if (err.name === "NoSuchKey") unhashable.add(v.id)
      else console.error(`hash ${v.id}: ${err.message}`)
    }
  }
  return rows.length
}

// The owner's personal tag with this name (made when missing), applied to the node.
async function tagNode(ownerId: string, nodeId: string, name: string) {
  await sql`insert into tags (owner_id, name, color) values (${ownerId}, ${name}, 'gray') on conflict do nothing`
  await sql`insert into node_tags (node_id, tag_id)
    select ${nodeId}, id from tags where owner_id = ${ownerId} and lower(name) = lower(${name}) on conflict do nothing`
}

// For up to 50 current photo versions a sweep that haven't been checked: an .xmp sidecar next to the photo gives its
// date + zone, GPS, rating (1-5), description and keywords (the owner's tags). Read only, never written back; XMP
// outranks EXIF and loses to a sidecar from Takeout or the user's own edit (lib/photo-meta applyMeta).
// An .xmp uploaded or changed in the last 2 minutes sends its photo through again.
// Versions that will never need an .xmp read (not a current version, trashed, vault, not media) are marked checked
// as they come up, so the unchecked set (indexed) stays small. Only an exiftool or storage failure is tried again, 3 times.
// ponytail: the reset scans nodes by name, so a library with millions of files wants an index on (parent_id, lower(name)).
const xmpTries = new Map<string, number>()
export async function xmpMisses() {
  // A brand-new version may not be its file's current one yet, so it waits 5 minutes before counting as "not current".
  await sql`update file_versions set xmp_checked = true where id in (
    select v.id from file_versions v left join nodes n on n.id = v.node_id and n.current_version_id = v.id
    where v.xmp_checked = false and (n.id is not null or v.created_at < now() - interval '5 minutes')
      and not coalesce(v.enc_key is null and n.vault_id is null and n.trashed_at is null
        and (n.name ~* ${MEDIA_NAME_RE} or (v.mime ~ ${MEDIA_MIME_RE} and n.name !~* ${NOT_MEDIA_NAME_RE})), false)
    order by v.created_at desc limit 1000)`
  await sql`update file_versions v set xmp_checked = false
    from nodes n, nodes x
    where v.xmp_checked and v.id = n.current_version_id and x.kind = 'file' and x.trashed_at is null
      and x.updated_at > now() - interval '2 minutes' and x.name ~* '\\.xmp$'
      and x.owner_id = n.owner_id and x.parent_id is not distinct from n.parent_id and n.vault_id is null
      and lower(x.name) in (lower(n.name) || '.xmp', lower(regexp_replace(n.name, '\\.[^.]+$', '')) || '.xmp')`
  const rows = await sql<{ id: string; node: string; owner: string; xkey: string | null; xsize: string | null }[]>`
    select v.id, n.id as node, n.owner_id as owner, x.s3_key as xkey, x.size as xsize
    from file_versions v
    join nodes n on n.id = v.node_id and n.current_version_id = v.id
    left join lateral (
      select s.s3_key, s.size from nodes s
      where s.kind = 'file' and s.trashed_at is null and s.owner_id = n.owner_id and s.parent_id is not distinct from n.parent_id
        and lower(s.name) in (lower(n.name) || '.xmp', lower(regexp_replace(n.name, '\\.[^.]+$', '')) || '.xmp')
      order by lower(s.name) = lower(n.name) || '.xmp' desc limit 1) x on true
    where v.xmp_checked = false and v.enc_key is null and n.vault_id is null and n.trashed_at is null
      and (n.name ~* ${MEDIA_NAME_RE} or (v.mime ~ ${MEDIA_MIME_RE} and n.name !~* ${NOT_MEDIA_NAME_RE}))
    order by v.created_at desc limit 50`
  for (const f of rows) {
    if (f.xkey && Number(f.xsize) > 0 && Number(f.xsize) <= 2 * 1024 ** 2) {
      const dir = await mkdtemp(join(tmpdir(), "nimbus-xmp-"))
      // Reading the object or running exiftool may work next time; a bad file, value or tag won't.
      let retryable = true
      try {
        await writeFile(join(dir, "s.xmp"), await read(f.xkey, Number(f.xsize)))
        const x = await readXmp(join(dir, "s.xmp"))
        retryable = false
        await applyMeta(sql, f.id, { takenAt: x.taken, tzOffset: x.offset, ...x.gps, rating: x.rating, description: x.description }, "xmp")
        for (const k of x.keywords) await tagNode(f.owner, f.node, k)
      } catch (e) {
        const err = e as Error
        if (err.name !== "NoSuchKey") {
          console.error(`xmp ${f.id}: ${err.message}`)
          const tries = (xmpTries.get(f.id) ?? 0) + 1
          if (retryable && !(err instanceof SyntaxError) && tries < 3) {
            xmpTries.set(f.id, tries)
            continue
          }
        }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
    xmpTries.delete(f.id)
    await sql`update file_versions set xmp_checked = true where id = ${f.id}`
  }
  return rows.length
}

// Gives up to 200 versions with GPS (any version, so none is left waiting forever) the nearest GeoNames place (half a
// degree around the point, nearest as @nimbus/shared/photo-meta nearestPlace measures it), or 0 when there is none.
// An empty place list (not loaded yet) leaves them alone, so they look again once it is.
export async function geocodeMisses() {
  const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from (select 1 from geo_places limit 1) t`
  if (!n) return 0
  const rows = await sql`update file_versions f set place_id = coalesce(p.gid, 0) from (
      select v.id, (select g.id from geo_places g
        where g.lat between v.lat - 0.5 and v.lat + 0.5 and g.lng between v.lng - 0.5 and v.lng + 0.5
        order by power((g.lng - v.lng) * cos(radians(v.lat)), 2) + power(g.lat - v.lat, 2) limit 1) as gid
      from file_versions v where v.place_id is null and v.lat is not null and v.lng is not null
      order by v.created_at desc limit 200) p
    where f.id = p.id returning f.id`
  return rows.length
}
