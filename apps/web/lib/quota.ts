import "server-only"

import { and, eq, isNotNull, isNull, sql } from "drizzle-orm"

import { db } from "@/lib/db"
import { registryNamespaces, settings, user } from "@/lib/db/schema"
import { AUDIO, DOC, IMAGE, TEXT, VIDEO } from "@/lib/file-rules"
import { notify } from "@/lib/notify"
import { redis } from "@/lib/redis"
import { registryUsage } from "@/lib/registry/quota"
import { RESERVE_TTL, reservedBytes } from "@/lib/upload-rules"

export type Usage = {
  // Every stored byte: current files, older versions and the trash.
  used: number
  // Null when there's no limit.
  quota: number | null
  images: number
  videos: number
  docs: number
  other: number
  // Everything in vaults, trash included (it's ciphertext, so no kinds).
  vault: number
  // Older versions and trashed files: `used` minus the current files and transfers.
  extra: number
  // Copies held by live transfers (already part of `used`).
  transfers: number
  // Current files in folders used as S3 buckets, plus unfinished multipart parts (part of `used`).
  s3: number
  // Container registry images under the member's own registry name. Its own limit, NOT part of `used`.
  registry: number
  registryQuota: number | null
}

// What a sender's live transfers hold: not revoked, not expired (drafts count).
const transferBytes = (userId: string) =>
  db.execute<{ n: string }>(sql`
    select coalesce(sum(tf.size), 0)::text as n from transfer_files tf
    join transfers t on t.id = tf.transfer_id
    where t.sender_id = ${userId} and t.revoked_at is null and t.expires_at > now()`)

// A restored version shares its object with the one it copies, so bytes are
// counted once per S3 key.
// ponytail: summed on every call; cache per user if big accounts get slow.
export async function getUsage(userId: string): Promise<Usage> {
  const [[stored], [current], quota, [held], reg] = await Promise.all([
    db.execute<{ used: string }>(sql`
      select (coalesce(sum(size), 0) + (
        -- S3 multipart parts uploaded but not yet completed (lib/s3api/multipart.ts).
        select coalesce(sum(m.bytes), 0) from s3_multipart m
        join s3_buckets b on b.id = m.bucket_id
        join nodes bn on bn.id = b.node_id
        where bn.owner_id = ${userId}
      ))::text as used from (
        select distinct on (fv.s3_key) fv.size from file_versions fv
        join nodes n on n.id = fv.node_id
        -- Library files live on the server's disk, not in anyone's storage.
        where n.owner_id = ${userId} and n.library_id is null
      ) k`),
    db.execute<
      Record<"images" | "videos" | "docs" | "other" | "vault" | "s3", string>
    >(sql`
      with recursive s3tree as (
        select b.node_id as id from s3_buckets b
        join nodes bn on bn.id = b.node_id
        where bn.owner_id = ${userId}
        union
        select c.id from nodes c join s3tree t on c.parent_id = t.id
      ),
      f as (
        select size, case
          when vault_id is not null then 'vault'
          when id in (select id from s3tree) then 's3'
          when name ~* ${IMAGE.source} then 'images'
          when name ~* ${VIDEO.source} then 'videos'
          when name ~* ${AUDIO.source} then 'other'
          when name ~* ${DOC.source} or name ~* ${TEXT.source}
            or name ~* '\\.pdf$' then 'docs'
          -- The stored mime type only for extensions the app doesn't know.
          when mime like 'image/%' then 'images'
          when mime like 'video/%' then 'videos'
          when mime = 'application/pdf' or mime like 'text/%' then 'docs'
          else 'other' end as cat
        from nodes
        where owner_id = ${userId} and kind = 'file' and library_id is null
          and (trashed_at is null or vault_id is not null)
      )
      select
        coalesce(sum(size) filter (where cat = 'images'), 0)::text as images,
        coalesce(sum(size) filter (where cat = 'videos'), 0)::text as videos,
        coalesce(sum(size) filter (where cat = 'docs'), 0)::text as docs,
        coalesce(sum(size) filter (where cat = 'other'), 0)::text as other,
        coalesce(sum(size) filter (where cat = 'vault'), 0)::text as vault,
        (coalesce(sum(size) filter (where cat = 's3'), 0) + (
          select coalesce(sum(m.bytes), 0) from s3_multipart m
          join s3_buckets b on b.id = m.bucket_id
          join nodes bn on bn.id = b.node_id
          where bn.owner_id = ${userId}
        ))::text as s3
      from f`),
    quotaFor(userId),
    transferBytes(userId),
    ownRegistry(userId),
  ])
  const images = Number(current.images)
  const videos = Number(current.videos)
  const docs = Number(current.docs)
  const other = Number(current.other)
  const vault = Number(current.vault)
  const s3 = Number(current.s3)
  const transfers = Number(held.n)
  const used = Number(stored.used) + transfers
  return {
    used,
    quota,
    images,
    videos,
    docs,
    other,
    vault,
    extra: Math.max(0, used - transfers - images - videos - docs - other - vault - s3),
    transfers,
    s3,
    registry: reg.used,
    registryQuota: reg.quota,
  }
}

// The member's own registry name (orgs are shared, so they aren't anyone's personal usage).
async function ownRegistry(userId: string): Promise<{ used: number; quota: number | null }> {
  const [ns] = await db
    .select({ id: registryNamespaces.id, own: registryNamespaces.quotaBytes, fallback: settings.registryDefaultQuotaBytes, role: user.role })
    .from(registryNamespaces)
    .leftJoin(settings, sql`true`)
    .innerJoin(user, eq(user.id, registryNamespaces.refId))
    .where(and(eq(registryNamespaces.kind, "user"), eq(registryNamespaces.refId, userId)))
  if (!ns) return { used: 0, quota: null }
  return { used: await registryUsage(ns.id), quota: ns.role === "owner" ? null : (ns.own ?? ns.fallback ?? null) }
}

// The owner runs the server, so they're never limited.
export async function quotaFor(userId: string) {
  const [row] = await db
    .select({
      role: user.role,
      own: user.quotaBytes,
      fallback: settings.defaultQuotaBytes,
    })
    .from(user)
    .leftJoin(settings, sql`true`)
    .where(eq(user.id, userId))
  if (!row || row.role === "owner") return null
  return row.own ?? row.fallback ?? null
}

// Stored bytes per owner, counted the same way as getUsage().used.
export async function usedByOwner(ids: string[]) {
  if (!ids.length) return new Map<string, number>()
  const rows = await db.execute<{ owner: string; used: string }>(sql`
    select owner, sum(size)::text as used from (
      select distinct on (n.owner_id, fv.s3_key) n.owner_id as owner, fv.size
      from file_versions fv join nodes n on n.id = fv.node_id
      where n.owner_id in ${ids}
    ) k group by owner`)
  const held = await db.execute<{ owner: string; used: string }>(sql`
    select t.sender_id as owner, sum(tf.size)::text as used
    from transfer_files tf join transfers t on t.id = tf.transfer_id
    where t.sender_id in ${ids} and t.revoked_at is null and t.expires_at > now()
    group by t.sender_id`)
  const used = new Map(rows.map((r) => [r.owner, Number(r.used)]))
  for (const r of held)
    used.set(r.owner, (used.get(r.owner) ?? 0) + Number(r.used))
  return used
}

// Bytes left, or null when unlimited.
export async function spaceLeft(userId: string) {
  const { used, quota } = await getUsage(userId)
  return quota === null ? null : Math.max(0, quota - used)
}

// Space held for tus uploads still in flight (see reservedBytes), so parallel
// uploads can't overshoot the quota together. Keyed by whose storage they fill.
const reserveKey = (ownerId: string) => `reserve:${ownerId}`

export async function reserved(ownerId: string) {
  return reservedBytes(await redis.hgetall(reserveKey(ownerId)))
}

export async function reserve(ownerId: string, uploadId: string, size: number) {
  await redis
    .multi()
    .hset(reserveKey(ownerId), uploadId, `${size}:${Date.now()}`)
    .pexpire(reserveKey(ownerId), RESERVE_TTL)
    .exec()
}

export async function release(ownerId: string, uploadId: string) {
  await redis.hdel(reserveKey(ownerId), uploadId).catch(() => {})
}

// Every upload id still holding space, for the orphan sweep.
export async function reservedIds() {
  const ids = new Set<string>()
  for await (const keys of redis.scanStream({ match: "reserve:*" }))
    for (const k of keys as string[])
      for (const id of await redis.hkeys(k)) ids.add(id)
  return ids
}

// The web uploader's speed cap for this account in bytes a second, or null.
export async function speedCap(userId: string) {
  const [row] = await db
    .select({ own: user.uploadSpeedBytes, fallback: settings.uploadSpeedBytes })
    .from(user)
    .leftJoin(settings, sql`true`)
    .where(eq(user.id, userId))
  return row?.own ?? row?.fallback ?? null
}

// Warns once (bell and email) when an account reaches 90% of its quota, and
// re-arms when it drops under 85%. Call after uploads land and after deletes.
export async function checkStorage(userId: string) {
  const quota = await quotaFor(userId)
  const used = quota === null ? 0 : (await getUsage(userId)).used
  if (quota !== null && used >= quota * 0.9) {
    const [first] = await db
      .update(user)
      .set({ storageWarnedAt: new Date() })
      .where(and(eq(user.id, userId), isNull(user.storageWarnedAt)))
      .returning({ id: user.id })
    if (first)
      await notify(userId, "storage_low", {
        data: {
          percent: String(Math.min(100, Math.floor((used / quota) * 100))),
        },
      })
  } else if (quota === null || used < quota * 0.85)
    await db
      .update(user)
      .set({ storageWarnedAt: null })
      .where(and(eq(user.id, userId), isNotNull(user.storageWarnedAt)))
}

// The hourly purge re-checks everyone warned, so a warning re-arms once space is freed.
export async function recheckWarned() {
  const rows = await db
    .select({ id: user.id })
    .from(user)
    .where(isNotNull(user.storageWarnedAt))
  for (const r of rows) await checkStorage(r.id)
}
