// Live Photos, Motion Photos and stacks, found by paced sweeps in the worker (like exifMisses): liveMisses reads
// the ids out of stills and short videos, pairMisses joins a still with its video, stackMisses groups RAW+JPEG,
// bursts and look-alikes. The rules are in @nimbus/shared/stacks. exiftool runs niced (lib/exiftool.ts).
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"

import { IMAGE, RAW } from "../lib/file-rules.ts"
import { exiftool } from "../lib/exiftool.ts"
import { motionKey } from "../lib/playback-rules.ts"
import { putObject } from "../lib/s3.ts"
import {
  LIVE_MAX_MS,
  LIVE_STILL,
  LIVE_VIDEO,
  SIMILAR_MS,
  burstFromName,
  closePairs,
  groupStacks,
  isMotion,
  isMp4,
  motionName,
  motionTail,
  pickPairs,
  stem,
  type Cand,
  type StackRow,
} from "@nimbus/shared/stacks"
import { read, sql } from "./indexer.ts"

const STILL = LIVE_STILL.source
const VIDEO = LIVE_VIDEO.source
const PHOTO = `(${IMAGE.source})|(${RAW.source})`
const MAX_CLIP_READ = 64 * 1024 ** 2
const TAGS = ["-ContentIdentifier", "-BurstUUID", "-Duration", "-MotionPhoto", "-MicroVideo", "-MicroVideoOffset", "-MotionPhotoVideo", "-EmbeddedVideoFile", "-DirectoryItemSemantic", "-DirectoryItemLength"]

async function withFile<T>(bytes: Uint8Array, name: string, fn: (file: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "nimbus-live-"))
  try {
    const file = join(dir, `in${extname(name)}`)
    await writeFile(file, bytes)
    return await fn(file)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const tagsOf = async (file: string) => (JSON.parse((await exiftool(["-j", "-n", "-m", ...TAGS, file])).toString())[0] ?? {}) as Record<string, unknown>

// The clip inside a Motion Photo: the bytes at the end of the file when its XMP says how many (a ranged read), else
// exiftool's own extraction from the whole file.
async function clipOf(key: string, name: string, size: number, tags: Record<string, unknown>) {
  const tail = motionTail(tags)
  if (tail && tail < size && tail <= MAX_CLIP_READ) {
    const t = await read(key, size, size - tail)
    if (isMp4(t)) return t
  }
  if (size > MAX_CLIP_READ) return null
  const bytes = await read(key, size)
  return withFile(bytes, name, async (file) => {
    for (const tag of ["MotionPhotoVideo", "EmbeddedVideoFile"]) {
      const b = await exiftool(["-b", "-m", `-${tag}`, file]).catch(() => null)
      if (b && isMp4(b)) return b
    }
    return null
  })
}

// How much of a video is read for its tags; one whose length isn't in there (its moov box at the end) is read whole.
const VIDEO_HEAD = 4 * 1024 ** 2
const triedLive = new Map<string, number>()

// Up to 50 current stills and short videos a sweep, newest first, that haven't been read (content_id null):
// ContentIdentifier, burst id and a video's length; a Motion Photo's clip goes to S3 (motion/<key>.mp4).
// A file exiftool can't read is marked looked at; storage or exiftool failures are tried 3 times.
// ponytail: only the first 512 KB of a still is read, so a Samsung clip that no XMP flag or Pixel name gives away is missed.
export async function liveMisses() {
  const rows = await sql<{ id: string; key: string; name: string; size: string }[]>`
    select v.id, v.s3_key as key, n.name, v.size
    from file_versions v join nodes n on n.current_version_id = v.id
    where v.content_id is null and v.enc_key is null and n.vault_id is null and n.trashed_at is null and n.offline_at is null
      and (n.name ~* ${STILL} or (n.name ~* ${VIDEO} and v.size <= ${MAX_CLIP_READ}))
      and v.size > 0
    order by v.created_at desc limit 50`
  for (const f of rows) {
    const video = LIVE_VIDEO.test(f.name)
    const size = Number(f.size)
    try {
      const head = Math.min(size, video ? VIDEO_HEAD : 512 * 1024)
      let tags = await withFile(await read(f.key, head), f.name, tagsOf)
      if (video && tags.Duration === undefined && head < size) tags = await withFile(await read(f.key, size), f.name, tagsOf)
      let motion = ""
      if (!video && (isMotion(tags) || motionName(f.name))) {
        const clip = await clipOf(f.key, f.name, size, tags)
        if (clip) {
          await putObject(motionKey(f.key), clip, "video/mp4")
          motion = motionKey(f.key)
        }
      }
      const out = { tags, motion }
      const burst = burstFromName(f.name)
      const dur = Number(out.tags.Duration)
      await sql`update file_versions set
        content_id = ${String(out.tags.ContentIdentifier ?? "")},
        burst_id = ${out.tags.BurstUUID ? String(out.tags.BurstUUID) : (burst?.id ?? null)},
        duration_ms = ${video && Number.isFinite(dur) ? Math.round(dur * 1000) : null},
        motion_key = ${video ? null : out.motion}
        where id = ${f.id}`
      triedLive.delete(f.id)
    } catch (e) {
      const err = e as Error
      // Gone from the bucket, or nothing exiftool can read (empty or broken output): mark it looked at. Anything else
      // (S3 or exiftool down) tries again next sweep, 3 times in all.
      const tries = (triedLive.get(f.id) ?? 0) + 1
      if (err.name !== "NoSuchKey") console.error(`live ${f.name}: ${err.message}`)
      if (err.name === "NoSuchKey" || err instanceof SyntaxError || tries >= 3) {
        triedLive.delete(f.id)
        await sql`update file_versions set content_id = '' where id = ${f.id}`
      } else triedLive.set(f.id, tries)
    }
  }
  return rows.length
}

// Joins unpaired short videos (or any video that has a ContentIdentifier) to the still they belong to: nodes.live_of_id.
// Run after liveMisses read something, and once at start, so a still uploaded after its video still finds it.
// ponytail: looks at the 200 newest unpaired candidates; older ones wait for newer ones to pair or go.
export async function pairMisses() {
  const videos = await sql<(Cand & { parent: string | null })[]>`
    select n.id, n.owner_id as owner, n.parent_id as parent, n.name, v.content_id as "contentId", v.duration_ms as "durationMs"
    from nodes n join file_versions v on v.id = n.current_version_id
    where n.live_of_id is null and n.stack_id is null and n.kind = 'file' and n.trashed_at is null and n.vault_id is null
      and n.name ~* ${VIDEO} and v.content_id is not null
      and (v.duration_ms <= ${LIVE_MAX_MS} or v.content_id <> '')
    order by n.created_at desc limit 200`
  if (!videos.length) return 0
  const zero = "00000000-0000-0000-0000-000000000000"
  const stills = await sql<Cand[]>`
    select n.id, n.owner_id as owner, n.parent_id as parent, n.name, v.content_id as "contentId"
    from nodes n join file_versions v on v.id = n.current_version_id
    where n.kind = 'file' and n.trashed_at is null and n.vault_id is null and n.name ~* ${STILL}
      and n.owner_id = any(${videos.map((v) => v.owner)}::text[])
      and coalesce(n.parent_id, ${zero}::uuid) = any(${videos.map((v) => v.parent ?? zero)}::uuid[])
      and (lower(regexp_replace(n.name, '\\.[^.]+$', '')) = any(${videos.map((v) => stem(v.name))}::text[])
        or (v.content_id <> '' and v.content_id = any(${videos.map((v) => v.contentId ?? "")}::text[])))
      and not exists (select 1 from nodes l where l.live_of_id = n.id and l.trashed_at is null)`
  const pairs = pickPairs(videos, stills)
  for (const [video, still] of pairs) await sql`update nodes set live_of_id = ${still} where id = ${video} and live_of_id is null`
  return pairs.size
}

type Neighbour = StackRow & { burst: string | null }

// Photos around `seed` (within 3 s in its folder, and its burst), not stacked and not opted out; 200 at most.
const around = (seed: { owner: string; parent: string | null; ms: number; burst: string | null }) => sql<Neighbour[]>`
  select n.id, n.owner_id as owner, n.parent_id as parent, n.name, extract(epoch from v.taken_at)::float8 * 1000 as "takenMs",
    v.burst_id as "burstId", v.burst_id as burst
  from file_versions v join nodes n on n.current_version_id = v.id
  where n.stack_id is null and not n.stack_opt_out and n.trashed_at is null and n.vault_id is null and n.live_of_id is null
    and n.name ~* ${PHOTO} and n.owner_id = ${seed.owner}
    and (
      (v.taken_at between ${new Date(seed.ms - SIMILAR_MS).toISOString()}::timestamptz and ${new Date(seed.ms + SIMILAR_MS).toISOString()}::timestamptz
        and n.parent_id is not distinct from ${seed.parent}::uuid)
      ${seed.burst ? sql`or v.burst_id = ${seed.burst}` : sql``})
  limit 200`

// Photos CLIP finds near-identical (cosine over 0.95), among pairs taken seconds apart. Nothing without embeddings (AI off).
async function lookAlikes(pairs: [string, string][]) {
  if (!pairs.length) return new Set<string>()
  const close = await sql<{ a: string; b: string }[]>`
    select p.a, p.b from unnest(${pairs.map((p) => p[0])}::uuid[], ${pairs.map((p) => p[1])}::uuid[]) as p(a, b)
    join nodes na on na.id = p.a join node_embeddings ea on ea.node_id = p.a and ea.version_id = na.current_version_id and ea.t_ms is null
    join nodes nb on nb.id = p.b join node_embeddings eb on eb.node_id = p.b and eb.version_id = nb.current_version_id and eb.t_ms is null
    where ea.model = eb.model and ea.vec <=> eb.vec < 0.05`.catch(() => [])
  return new Set(close.map((c) => (c.a < c.b ? `${c.a}|${c.b}` : `${c.b}|${c.a}`)))
}

// Up to 50 read photos a sweep (10 minutes old, so CLIP has had its go) that nobody has looked
// around: stacks RAW+JPEG, burst members and look-alikes with the neighbours that fit, then marks those looked around.
// A burst or run is followed outwards (up to 6 steps) so a chain is one stack. A stack's kind and cover: see groupStacks.
// ponytail: look-alikes need a taken_at within 3 s, so a JPEG with no EXIF date (upload time) never joins its RAW's stack.
export async function stackMisses() {
  const seeds = await sql<{ id: string; owner: string; parent: string | null; ms: number; burst: string | null }[]>`
    select n.id, n.owner_id as owner, n.parent_id as parent, extract(epoch from v.taken_at)::float8 * 1000 as ms, v.burst_id as burst
    from file_versions v join nodes n on n.current_version_id = v.id
    where not v.stack_checked and (v.content_id is not null or n.name !~* ${STILL}) and v.gps_checked and v.taken_at is not null
      and v.enc_key is null and n.vault_id is null and n.trashed_at is null and n.stack_id is null and n.live_of_id is null
      and n.name ~* ${PHOTO}
      and v.created_at < now() - interval '10 minutes'
    order by v.created_at desc limit 50`
  if (!seeds.length) return 0
  // Every photo looked around is marked checked at the end; the walk stops at 2,000 photos.
  const rows = new Map<string, Neighbour>()
  const looked = new Set<string>()
  let frontier: { id: string; owner: string; parent: string | null; ms: number; burst: string | null }[] = seeds
  for (let i = 0; i < 6 && frontier.length && rows.size < 2000; i++) {
    const next: typeof frontier = []
    for (const s of frontier) {
      if (rows.size >= 2000) break
      looked.add(s.id)
      for (const r of await around(s))
        if (!rows.has(r.id)) {
          rows.set(r.id, { ...r, burstCover: Boolean(burstFromName(r.name)?.cover) })
          next.push({ id: r.id, owner: r.owner, parent: r.parent, ms: r.takenMs, burst: r.burst })
        }
    }
    frontier = next
  }
  const list = [...rows.values()]
  const groups = groupStacks(list, await lookAlikes(closePairs(list)))
  for (const g of groups)
    await sql.begin(async (tx) => {
      const owner = rows.get(g.ids[0])!.owner
      // Still free to stack: not stacked, trashed, opted out or paired as a Live Photo's video since we looked.
      const free = await tx<{ id: string }[]>`select id from nodes where id = any(${g.ids}::uuid[])
        and stack_id is null and trashed_at is null and not stack_opt_out and live_of_id is null for update`
      if (free.length < g.ids.length) return
      const [{ id }] = await tx<{ id: string }[]>`insert into stacks (owner_id, cover_node_id, kind) values (${owner}, ${g.cover}, ${g.kind}) returning id`
      await tx`update nodes set stack_id = ${id} where id = any(${g.ids}::uuid[])`
    })
  // (Not one under 10 minutes old: CLIP may not have seen it yet.)
  await sql`update file_versions set stack_checked = true where created_at < now() - interval '10 minutes'
    and id in (select current_version_id from nodes where id = any(${[...looked]}::uuid[]))`
  return seeds.length
}
