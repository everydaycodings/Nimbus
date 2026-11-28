// Live Photos and stacks for the app: the clip behind a photo, making and breaking stacks, and the trash/move of
// Photos that takes a Live Photo's video (and, on request, a whole stack) along. The worker finds them (scripts/live.ts).
import "server-only"

import { and, eq, isNull, sql } from "drizzle-orm"
import { coverOf } from "@nimbus/shared/stacks"
import { IMAGE, RAW, VIDEO } from "@nimbus/shared/file-rules"

import { accessTo, atLeast, ownerIfAll, writeRole } from "@/lib/access"
import { db } from "@/lib/db"
import { nodes } from "@/lib/db/schema"
import { UUID, openableFile, partnerMedia, photoItems } from "@/lib/files"
import { presignGet } from "@/lib/s3"
import { publicBlock } from "@/lib/scan-rules"
import type { ScanState } from "@nimbus/shared/scan"
import { getSettings } from "@/lib/signup"
import type { Me } from "@/lib/session"
import { NOT_ALLOWED, cleanIds, trashAs, type Result } from "@/lib/tree-ops"

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0]

// A short-lived URL for the clip of a Live Photo (its paired video) or a Motion Photo (the one the worker took out),
// or null. The caller has checked the viewer may open the still. An infected video is never served; for a public
// link (`pub`) the paired video must pass the same check as any shared file (clean while scanning is on). A Motion
// clip comes out of the still's own bytes, which the link has already checked.
export async function liveClip(id: string, pub = false) {
  if (!UUID.test(id)) return null
  const [r] = await db.execute<{ key: string | null; scan: ScanState | null; motion: string | null }>(sql`
    select lv.key, lv.scan, nullif(v.motion_key, '') as motion
    from nodes n join file_versions v on v.id = n.current_version_id
    left join lateral (
      select l.s3_key as key, lv.scan_state as scan from nodes l join file_versions lv on lv.id = l.current_version_id
      where l.live_of_id = n.id and l.trashed_at is null and lv.scan_state is distinct from 'infected' limit 1) lv on true
    where n.id = ${id}`)
  if (!r) return null
  const video = r.key && (!pub || !publicBlock(r.scan, (await getSettings()).avEnabled)) ? r.key : null
  const key = video ?? r.motion
  return key ? presignGet(key, "live.mp4", { inline: true, type: key === r.key ? undefined : "video/mp4" }) : null
}

export async function liveUrl(me: Me, id: string) {
  return (await openableFile(me.id, id)) ? liveClip(id) : null
}

// The ids and the Live Photo videos paired with them.
export async function withLive(rawIds: string[]) {
  const ids = cleanIds(rawIds)
  if (!ids.length) return ids
  const more = await db.execute<{ id: string }>(sql`
    select n.id from nodes n where n.live_of_id in ${ids} and n.trashed_at is null`)
  return [...new Set([...ids, ...more.map((r) => r.id)])]
}

// Restoring from the trash brings back what went with it: a still's Live Photo video, and a stack trashed whole.
// Only what was trashed in the same go (same owner, same trashed_at) and that the user may restore comes along.
export async function withTrashed(userId: string, rawIds: string[]) {
  const ids = cleanIds(rawIds)
  if (!ids.length) return ids
  const more = await db.execute<{ id: string }>(sql`
    with s as (select id, owner_id, trashed_at, stack_id from nodes where id in ${ids} and trashed_at is not null)
    select n.id from nodes n join s on n.owner_id = s.owner_id and n.trashed_at = s.trashed_at
    where n.live_of_id = s.id or n.stack_id = s.stack_id
      or n.live_of_id in (select m.id from nodes m where m.stack_id = s.stack_id)`)
  const access = await accessTo(userId, more.map((r) => r.id))
  const ok = more.filter((r) => {
    const a = access.get(r.id)
    return a && atLeast(writeRole(a), "editor")
  })
  return [...new Set([...ids, ...ok.map((r) => r.id)])]
}

// Stacks that lost members: those left with fewer than two photos are dissolved, one whose cover is gone gets the first taken.
async function repair(tx: Tx, stackIds: string[]) {
  if (!stackIds.length) return
  await tx.execute(sql`update nodes set stack_id = null where stack_id in ${stackIds}
    and (select count(*) from nodes m where m.stack_id = nodes.stack_id and m.trashed_at is null) < 2`)
  await tx.execute(sql`delete from stacks where id in ${stackIds} and not exists (select 1 from nodes where stack_id = stacks.id)`)
  await tx.execute(sql`update stacks s set cover_node_id = (
      select n.id from nodes n join file_versions v on v.id = n.current_version_id
      where n.stack_id = s.id and n.trashed_at is null order by coalesce(v.taken_at, v.created_at), n.id limit 1)
    where s.id in ${stackIds} and not exists (
      select 1 from nodes c where c.id = s.cover_node_id and c.stack_id = s.id and c.trashed_at is null)`)
}

// Stacks the nodes belong to.
const stacksOf = async (tx: Tx, ids: string[]) =>
  (await tx.execute<{ id: string }>(sql`select distinct stack_id as id from nodes where id in ${ids} and stack_id is not null`)).map((r) => r.id)

// A stack by hand from two or more of my photos. A picked photo that covers a stack brings the whole stack.
export async function createStack(me: Me, rawIds: string[]): Promise<Result & { id?: string }> {
  const picked = [...new Set(rawIds.filter((i) => UUID.test(i)))].slice(0, 1000)
  const rows = picked.length
    ? await db.execute<{ id: string; name: string; ms: number }>(sql`
        select n.id, n.name, extract(epoch from coalesce(v.taken_at, v.created_at))::float8 * 1000 as ms
        from nodes n join file_versions v on v.id = n.current_version_id
        where (n.id in ${picked} or n.stack_id in (select stack_id from nodes where id in ${picked} and stack_id is not null))
          and n.owner_id = ${me.id} and n.kind = 'file' and n.trashed_at is null
          and n.vault_id is null and n.live_of_id is null`)
    : []
  // Photos and videos only, so the cover is always one the timeline shows (or its members would vanish).
  const media = (n: string) => IMAGE.test(n) || RAW.test(n) || VIDEO.test(n)
  if (picked.length < 2 || !picked.every((i) => rows.some((r) => r.id === i)) || !rows.every((r) => media(r.name)))
    return { error: "Pick at least two of your own photos." }
  const ids = rows.map((r) => r.id)
  return db.transaction(async (tx) => {
    const old = await stacksOf(tx, ids)
    const [{ id }] = await tx.execute<{ id: string }>(sql`
      insert into stacks (owner_id, cover_node_id, kind) values
        (${me.id}, ${coverOf(rows.map((r) => ({ id: r.id, name: r.name, takenMs: r.ms })))}, 'manual') returning id`)
    await tx.execute(sql`update nodes set stack_id = ${id}, stack_opt_out = false where id in ${ids}`)
    await repair(tx, old)
    return { id }
  })
}

// Takes the stack apart. Its photos aren't grouped again by the worker.
export async function unstack(me: Me, id: string): Promise<Result> {
  if (!UUID.test(id)) return { error: "That stack isn't available." }
  const done = await db.transaction(async (tx) => {
    const [s] = await tx.execute<{ id: string }>(sql`select id from stacks where id = ${id} and owner_id = ${me.id}`)
    if (!s) return false
    await tx.execute(sql`update nodes set stack_id = null, stack_opt_out = true where stack_id = ${id}`)
    await tx.execute(sql`delete from stacks where id = ${id}`)
    return true
  })
  return done ? {} : { error: "That stack isn't available." }
}

export async function setCover(me: Me, id: string, cover: string): Promise<Result> {
  if (!UUID.test(id) || !UUID.test(cover)) return { error: "That stack isn't available." }
  const r = await db.execute(sql`update stacks set cover_node_id = ${cover}
    where id = ${id} and owner_id = ${me.id}
      and exists (select 1 from nodes where id = ${cover} and stack_id = ${id} and trashed_at is null)`)
  return r.count ? {} : { error: "That stack isn't available." }
}

// A stack's photos, first taken first, and its cover. A partner's stack shows what the partner shares (read-only).
export async function stackMembers(me: Me, id: string) {
  if (!UUID.test(id)) return null
  const [s] = await db.execute<{ cover: string | null; owner: string }>(
    sql`select cover_node_id as cover, owner_id as owner from stacks where id = ${id}`
  )
  if (!s) return null
  const mine = s.owner === me.id
  const { items } = await photoItems(
    me.id,
    and(eq(nodes.stackId, id), mine ? and(eq(nodes.ownerId, me.id), isNull(nodes.trashedAt), isNull(nodes.vaultId)) : partnerMedia(me.id, true)),
    500
  )
  if (!mine && !items.length) return null
  return { items: items.reverse(), cover: s.cover, mine }
}

// Trash from Photos: a Live Photo's video goes with its still. `all`: whole stacks go; otherwise the photos leave
// their stacks first, so a stack keeps a cover or, with one photo left, dissolves.
export async function trashPhotos(me: Me, rawIds: string[], all = false): Promise<Result> {
  const ids = cleanIds(rawIds)
  const owner = await ownerIfAll(me.id, ids, "editor")
  if (!owner) return { error: NOT_ALLOWED }
  let take = await withLive(ids)
  if (all) {
    const members = await db.execute<{ id: string }>(sql`
      select id from nodes where trashed_at is null and stack_id in (select stack_id from nodes where id in ${ids} and stack_id is not null)`)
    take = await withLive([...take, ...members.map((m) => m.id)])
    return trashAs(me.id, take)
  }
  // Trash first, then leave the stacks and repair them in one go: a failure halfway leaves no stack without its photos.
  const r = await trashAs(me.id, take)
  if (r.error) return r
  await db.transaction(async (tx) => {
    const stacks = await stacksOf(tx, take)
    await tx.execute(sql`update nodes set stack_id = null where id in ${take} and stack_id is not null`)
    await repair(tx, stacks)
  })
  return r
}
