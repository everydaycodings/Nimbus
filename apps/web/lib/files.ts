import "server-only"

import {
  aliasedTable,
  and,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
  type SQL,
} from "drizzle-orm"
import { cookies } from "next/headers"
import { redirect } from "next/navigation"

import {
  DENSITY_COOKIE,
  LAYOUT_COOKIE,
  TILES_COOKIE,
} from "@/components/nav-styles"
import { db } from "@/lib/db"
import {
  fileVersions,
  auditEvents,
  authEvents,
  linkEvents,
  nodeOpens,
  nodeTags,
  nodes,
  settings,
  shares,
  shortcuts,
  stars,
  tags,
  user,
  type TagColor,
} from "@/lib/db/schema"
import { accessOne, accessTo, atLeast, type Access } from "@/lib/access"
export { isRaw } from "@/lib/file-rules"
import {
  JUNK,
  MEDIA_MIME_RE,
  MEDIA_NAME_RE,
  NOT_MEDIA_NAME_RE,
  UUID,
} from "@/lib/file-rules"
import { PLACE_SEP, placePattern } from "@nimbus/shared/photo-meta"
import { parsePhotoCursor, photoCursor } from "@nimbus/shared/photos"
import { decodeMentions, mentionIds } from "@nimbus/shared/comments"
import type { ScanState } from "@nimbus/shared/scan"
import type { SystemKind, TextPlace } from "@nimbus/shared/api"
import { hasDocTokens, parseDocTokens } from "@/lib/doc-search"
import { mixHits } from "@/lib/ml"
import { personHits, pictureHits } from "@/lib/services/ai-search"
import { purgeSavedLogins } from "@/lib/saved-logins"
import { getSession } from "@/lib/session"
import { getSettings } from "@/lib/signup"
import { deleteNodes } from "@/lib/uploads"

// What the browser gets for each file or folder. Dates are ISO strings so they
// cross the server/client boundary.
export type Item = {
  id: string
  kind: "file" | "folder"
  name: string
  size: number
  mime: string | null
  starred: boolean
  updatedAt: string
  trashedAt: string | null
  // Ids of the viewer's own tags on it.
  tags: string[]
  owner?: string
  ownerImage?: string | null
  // Current version of a file; thumbnails and previews are per version.
  version: string | null
  // Its thumbnail's revision: null until the browser tries, "" when it couldn't
  // make one.
  thumb: string | null
  // The viewer's access when the item isn't theirs.
  role?: "editor" | "viewer"
  // Shared with members or invited emails, and whether it has a public link.
  sharedWithPeople: boolean
  hasLink: boolean
  // A shortcut in My files to something shared with the viewer.
  shortcut?: boolean
  // Its current version's text is in the search index (or had none to read).
  indexed?: boolean
  // Open comment threads.
  comments?: number
  // A folder the app made itself; missing for everything else.
  system?: SystemKind
  // In an external library: read-only. Offline: gone from the server's disk.
  readOnly?: boolean
  offline?: boolean
  // The viewer's S3 bucket name when they use this folder as one.
  bucket?: string
  // The viewer's own Documents entry for this file, when it has one.
  doc?: "review" | "confirmed" | "dismissed" | null
  // Virus scan of its current version (null: not checked yet), and the virus when infected.
  scan?: ScanState | null
  virus?: string | null
}

export type Tag = { id: string; name: string; color: TagColor }

// File pages render alongside the layout, whose gates decide what is shown.
// They only need to know whose files to load.
export async function pageUserId() {
  const session = await getSession()
  if (!session) redirect("/sign-in")
  return session.user.id
}

export async function viewPrefs() {
  const c = await cookies()
  return {
    layout: c.get(LAYOUT_COOKIE)?.value === "list" ? "list" : "grid",
    compact: c.get(DENSITY_COOKIE)?.value === "compact",
    tiles:
      (["small", "large"] as const).find(
        (t) => t === c.get(TILES_COOKIE)?.value
      ) ?? "medium",
  } as const
}

export { UUID }

const cols = (viewer: string) => ({
  id: nodes.id,
  kind: nodes.kind,
  name: nodes.name,
  // A folder's size is everything inside it that shares its trash state.
  // ponytail: recursive sum per folder row; cache it on the node if big trees get slow.
  // Raw "nodes".x refs: Drizzle leaves ${column} unqualified here, which would
  // bind to the inner table. Coalesce, not `is not distinct from`: the planner
  // guesses that matches one row and goes quadratic (18s at 10k files vs 0.2s).
  size: sql<number>`case when "nodes".kind = 'file' then "nodes".size else (
    with recursive d as (
      select c.id, c.size from nodes c
      where c.parent_id = "nodes".id
        and coalesce(c.trashed_at, 'infinity') = coalesce("nodes".trashed_at, 'infinity')
      union all
      select n.id, n.size from nodes n join d on n.parent_id = d.id
      where coalesce(n.trashed_at, 'infinity') = coalesce("nodes".trashed_at, 'infinity')
    ) select coalesce(sum(size), 0) from d) end`.mapWith(Number),
  mime: nodes.mime,
  starred: sql<boolean>`exists (
    select 1 from stars where node_id = "nodes".id and user_id = ${viewer})`,
  updatedAt: nodes.updatedAt,
  trashedAt: nodes.trashedAt,
  tags: sql<string[]>`array(
    select nt.tag_id from node_tags nt join tags t on t.id = nt.tag_id
    where nt.node_id = "nodes".id and t.owner_id = ${viewer})`,
  system: nodes.systemKind,
  bucket: sql<string | null>`(select name from s3_buckets
    where node_id = "nodes".id and user_id = ${viewer})`,
  version: nodes.currentVersionId,
  thumb: sql<string | null>`(
    select thumb from file_versions where id = "nodes".current_version_id)`,
  sharedWithPeople: sql<boolean>`exists (
    select 1 from shares where node_id = "nodes".id and token is null)`,
  hasLink: sql<boolean>`exists (
    select 1 from shares where node_id = "nodes".id and token is not null)`,
  indexed: sql<boolean>`exists (
    select 1 from node_content
    where node_id = "nodes".id and version_id = "nodes".current_version_id)`,
  comments: sql<number>`(select count(*)::int from comments
    where node_id = "nodes".id and parent_id is null and resolved_at is null)`,
  doc: sql<Item["doc"]>`(select status from documents
    where node_id = "nodes".id and owner_id = ${viewer})`,
  scan: sql<ScanState | null>`(select scan_state from file_versions
    where id = "nodes".current_version_id)`,
  virus: sql<string | null>`(select scan_virus from file_versions
    where id = "nodes".current_version_id and scan_state = 'infected')`,
  readOnly: sql<boolean>`"nodes".library_id is not null`,
  offline: sql<boolean>`"nodes".offline_at is not null`,
})

type Row = Omit<Item, "updatedAt" | "trashedAt" | "system" | "bucket"> & {
  system: string | null
  bucket: string | null
  updatedAt: Date
  trashedAt: Date | null
}

const toItem = ({ system, bucket, readOnly, offline, ...r }: Row): Item => ({
  ...r,
  ...(readOnly ? { readOnly: true } : {}),
  ...(offline ? { offline: true } : {}),
  ...(system ? { system: system as SystemKind } : {}),
  ...(bucket ? { bucket } : {}),
  updatedAt: r.updatedAt.toISOString(),
  trashedAt: r.trashedAt?.toISOString() ?? null,
})

// Untrashed, outside any vault, owned by `ownerId`.
const live = (ownerId: string) =>
  and(
    eq(nodes.ownerId, ownerId),
    isNull(nodes.trashedAt),
    isNull(nodes.vaultId)
  )

// Apps' temporary save files stay off the web (they're for WebDAV clients).
const notJunk = sql`${nodes.name} !~* ${JUNK}`

const foldersFirst = [
  sql`${nodes.kind} = 'folder' desc`,
  sql`lower(${nodes.name})`,
]

// Someone else's items carry the viewer's role on them.
const withRole = (r: Row, role: Access): Item =>
  role === "owner" ? toItem(r) : { ...toItem(r), role }

// A folder's contents as `viewer` sees them; `ownerId` owns the whole folder.
// The viewer's own root also lists their shortcuts.
export async function listFolder(
  viewer: string,
  ownerId: string,
  parentId: string | null,
  role: Access = "owner"
) {
  const rows = await db
    .select(cols(viewer))
    .from(nodes)
    .where(
      and(
        live(ownerId),
        parentId ? eq(nodes.parentId, parentId) : isNull(nodes.parentId),
        notJunk
      )
    )
    .orderBy(...foldersFirst)
  const items = rows.map((r) => withRole(r, role))
  if (parentId || viewer !== ownerId) return items

  const linked = await db
    .select(cols(viewer))
    .from(shortcuts)
    .innerJoin(nodes, eq(nodes.id, shortcuts.nodeId))
    .where(and(eq(shortcuts.userId, viewer), isNull(nodes.trashedAt)))
  const access = await accessTo(
    viewer,
    linked.map((r) => r.id)
  )
  for (const r of linked) {
    const a = access.get(r.id)
    if (a) items.push({ ...withRole(r, a.role), shortcut: true })
  }
  return items
}

// A folder the viewer can open, with their role and its owner.
export async function getFolder(viewer: string, id: string) {
  if (!UUID.test(id)) return null
  const a = await accessOne(viewer, id)
  if (!a || a.kind !== "folder" || a.trashed) return null
  const [row] = await db
    .select({ id: nodes.id, name: nodes.name, system: nodes.systemKind })
    .from(nodes)
    .where(eq(nodes.id, id))
  if (!row) return null
  const { system, ...rest } = row
  return {
    ...rest,
    ...(system ? { system: system as SystemKind } : {}),
    ...(a.readOnly ? { readOnly: true } : {}),
    role: a.role,
    ownerId: a.ownerId,
  }
}

// The folder and everything above it, root first.
export async function getPath(id: string) {
  const rows = await db.execute<{ id: string; name: string }>(sql`
    with recursive up as (
      select id, name, parent_id, 0 as depth from nodes where id = ${id}
      union all
      select n.id, n.name, n.parent_id, up.depth + 1
      from nodes n join up on n.id = up.parent_id
    )
    select id, name from up order by depth desc`)
  return [...rows]
}

// Previews, downloads, uploads and renames count as opening something.
export async function markOpened(userId: string, nodeId: string) {
  await db
    .insert(nodeOpens)
    .values({ userId, nodeId })
    .onConflictDoUpdate({
      target: [nodeOpens.userId, nodeOpens.nodeId],
      set: { openedAt: sql`now()` },
    })
}

// What the viewer opened last, theirs or shared with them, newest first.
export async function listRecent(viewer: string) {
  const rows = await db
    .select(cols(viewer))
    .from(nodeOpens)
    .innerJoin(nodes, eq(nodes.id, nodeOpens.nodeId))
    .where(
      and(
        eq(nodeOpens.userId, viewer),
        isNull(nodes.trashedAt),
        isNull(nodes.vaultId),
        notJunk
      )
    )
    .orderBy(desc(nodeOpens.openedAt))
    .limit(50)
  return withAccess(viewer, rows)
}

// A photo or video of the viewer's plus, for the merged timeline, a partner's (see
// lib/services/partners). Others' photos carry `owner` (their name) and `role: "viewer"`.
export type PhotoRow = Item & {
  takenAt: string
  fromPartner?: boolean
  folderId: string | null
  // A Live Photo's video (a node id), a Motion Photo's clip, and the stack it covers or belongs to with its size.
  liveVideoId?: string | null
  motion?: boolean
  stackId?: string | null
  stackCount?: number
}

export const photoWhen = sql`date_trunc('milliseconds', coalesce(${fileVersions.takenAt}, ${fileVersions.createdAt}))`
const isMedia = sql`(${nodes.name} ~* ${MEDIA_NAME_RE} or (${nodes.mime} ~ ${MEDIA_MIME_RE} and ${nodes.name} !~* ${NOT_MEDIA_NAME_RE}))`

// What the timeline leaves out: a Live Photo's video (while its still is around) and a stack's other members
// (while its cover is, and the cover is a photo or video the timeline shows: not a Live Photo's video). They stay in
// Files, and in albums that hold them.
const notHidden = sql`("nodes".live_of_id is null or not exists (
    select 1 from nodes s where s.id = "nodes".live_of_id and s.trashed_at is null))
  and ("nodes".stack_id is null or not exists (
    select 1 from stacks k join nodes c on c.id = k.cover_node_id
    where k.id = "nodes".stack_id and c.id <> "nodes".id and c.trashed_at is null and c.live_of_id is null
      and (c.name ~* ${MEDIA_NAME_RE} or (c.mime ~ ${MEDIA_MIME_RE} and c.name !~* ${NOT_MEDIA_NAME_RE}))))`

// The viewer's own live media, and `extra` to narrow it (smart group, a day, ...).
// A library photo is shown once: when the owner also uploaded the same bytes, the upload is the one in the timeline.
const notLibraryTwin = sql`("nodes".library_id is null or not exists (
  select 1 from nodes u join file_versions uv on uv.id = u.current_version_id
  where u.owner_id = "nodes".owner_id and u.library_id is null and u.trashed_at is null and u.vault_id is null
    and uv.sha256 is not null
    and uv.sha256 = (select sha256 from file_versions where id = "nodes".current_version_id)))`

export const ownMedia = (viewer: string) =>
  and(live(viewer), eq(nodes.kind, "file"), notJunk, isMedia, notHidden, notLibraryTwin)

// Media of partners who share with the viewer and haven't been hidden, from their `since` on.
// `members`: a stack's other photos too (the strip under the viewer), which the timeline hides.
export const partnerMedia = (viewer: string, members = false) =>
  and(
    isNull(nodes.trashedAt),
    isNull(nodes.vaultId),
    eq(nodes.kind, "file"),
    notJunk,
    isMedia,
    members ? undefined : notHidden,
    sql`exists (select 1 from partners p where p.owner_id = "nodes".owner_id
      and p.partner_id = ${viewer} and p.status = 'active' and not p.hidden
      and (p.since is null or ${photoWhen} >= p.since))`
  )

// Photos matching `cond`, newest taken first, paged by (time, id) so uploads between pages
// don't shift the list. The caller has already decided the viewer may see what `cond` matches;
// the sharing facts of items that aren't the viewer's are dropped.
// ponytail: the match is by name or mime only (a .pdf labelled image/* counts); no index beyond owner/parent.
export async function photoItems(
  viewer: string,
  cond: SQL | undefined,
  limit: number,
  cursor?: string,
  // Best rated first (then newest); paged by offset, since the (time, id) cursor no longer fits.
  byRating = false
) {
  const c = byRating ? null : parsePhotoCursor(cursor)
  const offset = byRating ? Math.min(Math.max(0, Math.floor(Number(cursor)) || 0), 1_000_000) : 0
  const rows = await db
    .select({
      ...cols(viewer),
      takenAt: sql<string>`to_char(${photoWhen} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      ownerId: nodes.ownerId,
      folderId: nodes.parentId,
      liveVideoId: sql<string | null>`(select l.id from nodes l where l.live_of_id = "nodes".id and l.trashed_at is null limit 1)`,
      motion: sql<boolean>`coalesce(${fileVersions.motionKey}, '') <> ''`,
      stackId: nodes.stackId,
      stackCount: sql<number>`case when "nodes".stack_id is null then 0 else (
        select count(*)::int from nodes m where m.stack_id = "nodes".stack_id and m.trashed_at is null) end`,
      ownerName: sql<string>`(select coalesce(nullif(name, ''), email) from "user" where id = "nodes".owner_id)`,
    })
    .from(nodes)
    .innerJoin(fileVersions, eq(fileVersions.id, nodes.currentVersionId))
    .where(
      and(
        cond,
        c
          ? sql`(${photoWhen}, ${nodes.id}) < (${new Date(c.ms).toISOString()}::timestamptz, ${c.id}::uuid)`
          : undefined
      )
    )
    .orderBy(...(byRating ? [sql`${fileVersions.rating} desc nulls last`] : []), desc(photoWhen), desc(nodes.id))
    .limit(limit + 1)
    .offset(offset)
  const [{ total }] = await db
    .select({ total: sql<number>`count(*)`.mapWith(Number) })
    .from(nodes)
    .innerJoin(fileVersions, eq(fileVersions.id, nodes.currentVersionId))
    .where(cond)
  const page = rows.slice(0, limit).map(({ ownerId, ownerName, liveVideoId, motion, stackId, stackCount, ...r }): PhotoRow => {
    const item = {
      ...toItem(r),
      takenAt: r.takenAt,
      folderId: r.folderId,
      ...(liveVideoId ? { liveVideoId } : {}),
      ...(motion ? { motion } : {}),
      ...(stackId ? { stackId, stackCount } : {}),
    }
    return ownerId === viewer
      ? item
      : {
          ...item,
          owner: ownerName,
          role: "viewer",
          sharedWithPeople: false,
          hasLink: false,
        }
  })
  const last = page[page.length - 1]
  return {
    items: page,
    total,
    nextCursor:
      rows.length > limit && last ? (byRating ? String(offset + limit) : photoCursor(last.takenAt, last.id)) : null,
  }
}

export const photoWhere = (viewer: string, partners = true) =>
  partners ? or(ownMedia(viewer), partnerMedia(viewer)) : ownMedia(viewer)

// How many photos per month ("2019-03", UTC), newest month first: the timeline scrubber's map.
export async function photoMonths(viewer: string, partners = true) {
  const m = sql<string>`to_char(${photoWhen} at time zone 'UTC', 'YYYY-MM')`
  return db
    .select({ m, n: sql<number>`count(*)`.mapWith(Number) })
    .from(nodes)
    .innerJoin(fileVersions, eq(fileVersions.id, nodes.currentVersionId))
    .where(photoWhere(viewer, partners))
    .groupBy(m)
    .orderBy(desc(m))
}

// The viewer's own photos and videos (the Photos timeline), plus their partners' (marked
// `fromPartner`) unless left out.
export async function listPhotos(
  viewer: string,
  limit: number,
  cursor?: string,
  partners = true,
  // Mine only: at least this many stars, a place (geo_places id), best rated first.
  filter: { minRating?: number; place?: number; byRating?: boolean } = {}
) {
  const mine = filter.minRating || filter.place || filter.byRating
  const cond = and(
    mine ? ownMedia(viewer) : photoWhere(viewer, partners),
    filter.minRating ? gte(fileVersions.rating, filter.minRating) : undefined,
    filter.place ? eq(fileVersions.placeId, filter.place) : undefined
  )
  const r = await photoItems(viewer, cond, limit, cursor, filter.byRating)
  return {
    ...r,
    items: r.items.map((i) => (i.owner ? { ...i, fromPartner: true } : i)),
  }
}

// Rows the viewer can still see, with their role.
async function withAccess(viewer: string, rows: Row[]) {
  const access = await accessTo(
    viewer,
    rows.map((r) => r.id)
  )
  return rows.flatMap((r) => {
    const a = access.get(r.id)
    return a ? [withRole(r, a.role)] : []
  })
}

// Each item's path relative to My files, names joined with "/", item last: id -> "Photos/2024/a.jpg".
async function relPaths(ids: string[], ownerId: string) {
  if (!ids.length) return new Map<string, string>()
  const rows = await db.execute<{ leaf: string; path: string }>(sql`
    with recursive up as (
      select id as leaf, parent_id, name::text as path from nodes
      where owner_id = ${ownerId} and id = any(${`{${ids.join(",")}}`}::uuid[])
      union all
      select up.leaf, n.parent_id, n.name || '/' || up.path
      from up join nodes n on n.id = up.parent_id
    )
    select leaf, path from up where parent_id is null`)
  return new Map(rows.map((r) => [r.leaf, r.path]))
}

export type Hit = Item & {
  // Where it sits relative to My files ("Photos/2024/a.jpg"); only on my own files.
  path?: string
  // The folder it's in, as the viewer knows it.
  where: string
  // Its name matched; otherwise only its text did.
  byName: boolean
  // Text around the match, with \u0001…\u0002 around the matched words.
  snippet: string | null
  // The snippet is from a comment, not the file's text.
  inComment?: boolean
  // Best places in the file's text (pages, video moments, image lines), and the matches beyond them.
  places?: TextPlace[]
  moreCount?: number
  // Found by what it looks like or who's in it, not by words.
  match?: "picture" | "person"
  // Its Documents fields, for the chips on a result.
  docInfo?: { type: string | null; sender: string | null; amount: number | null; currency: string | null; date: string | null }
}

// Everything the viewer can see, newest first, for search's filters with no text.
// The list route filters and pages it in memory, like its other lists.
export async function browseItems(viewer: string): Promise<Hit[]> {
  const found = await db.execute<{ id: string; where: string | null }>(sql`
    with recursive shared as (
      select n.id from nodes n
      join shares s on s.node_id = n.id and s.grantee_id = ${viewer}
      where n.trashed_at is null and n.vault_id is null
      union
      select c.id from nodes c join shared on c.parent_id = shared.id
      where c.trashed_at is null
    )
    select n.id,
      case
        when n.owner_id = ${viewer} then coalesce(p.name, 'My files')
        when exists (select 1 from shares
          where node_id = n.id and grantee_id = ${viewer}) then 'Shared with me'
        else p.name
      end as where
    from nodes n
    left join nodes p on p.id = n.parent_id
    where n.trashed_at is null and n.vault_id is null and n.name !~* ${JUNK}
      and (n.owner_id = ${viewer} or n.id in (select id from shared))
    order by n.updated_at desc`)
  if (!found.length) return []
  const order = new Map(found.map((f, i) => [f.id, { where: f.where, i }]))
  const rows = await db
    .select(cols(viewer))
    .from(nodes)
    .where(
      inArray(
        nodes.id,
        found.map((f) => f.id)
      )
    )
  const items = (await withAccess(viewer, rows)).sort((a, b) => order.get(a.id)!.i - order.get(b.id)!.i)
  const paths = await relPaths(items.map((i) => i.id), viewer)
  return items
    .map((item) => ({
      ...item,
      path: paths.get(item.id),
      where: order.get(item.id)!.where ?? "",
      byName: true,
      snippet: null,
    }))
}

// Names (substring or close spelling) and file text, across the viewer's own
// files and everything shared with them. Trash and vaults stay out.
// ponytail: word_similarity scans every visible name; switch to the %> operator
// (which uses nodes_name_trgm_idx) if one account holds millions of items.
export async function searchItems(
  viewer: string,
  raw: string,
  limit = 50,
  // `found`: where to look (all when empty); `places`: how many places per file.
  // `picture: "thin"`: look-alike and person hits only when under 5 other results (quick search).
  {
    found: where = [],
    places = 3,
    picture = "always",
  }: { found?: string[]; places?: number; picture?: "always" | "thin" } = {}
): Promise<Hit[]> {
  const all = !where.length
  const inName = all || where.includes("name")
  const inText = all || where.includes("text")
  const inSpeech = all || where.includes("speech")
  const inPicture = all || where.includes("picture")
  const inComments = all || where.includes("comments")
  // "has:comments" keeps files with comments; alone, it lists them all.
  const hasComments = /(^|\s)has:comments(?=\s|$)/i.test(raw)
  // type:, sender:, amount>, year: and expires: keep documents with those fields.
  // (Only when Documents is on; off, they are just words.)
  const docsOn = (await getSettings()).documentsEnabled
  const noComments = raw.replace(/(^|\s)has:comments(?=\s|$)/gi, " ")
  const { rest, tokens } = docsOn ? parseDocTokens(noComments) : { rest: noComments.replace(/\s+/g, " ").trim(), tokens: {} }
  const q = rest.slice(0, 200)
  const onDocs = hasDocTokens(tokens)
  if (!q && !hasComments && !onDocs) return []
  const like = (v: string) => `%${v.toLowerCase().replace(/[%_\\]/g, "\\$&")}%`
  const placeLike = placePattern(q)
  const docWhere = [
    tokens.type && sql`(lower(dt.name) like ${like(tokens.type)} or dt.key = ${tokens.type.toLowerCase()})`,
    tokens.sender && sql`lower(ds.name) like ${like(tokens.sender)}`,
    tokens.minAmount !== undefined && sql`dd.amount >= ${tokens.minAmount}`,
    tokens.maxAmount !== undefined && sql`dd.amount <= ${tokens.maxAmount}`,
    tokens.year && sql`extract(year from dd.doc_date) = ${tokens.year}`,
    tokens.expires === "soon" &&
      sql`dd.expires_at between (now() at time zone 'UTC')::date and (now() at time zone 'UTC')::date + coalesce(dd.remind_days, dt.remind_days, 30)`,
    tokens.expires === "expired" && sql`dd.expires_at < (now() at time zone 'UTC')::date`,
    tokens.expires === "any" && sql`dd.expires_at is not null`,
  ].filter(Boolean) as SQL[]
  // What's shared with the viewer: files they were given and everything inside shared folders.
  const visible = sql`shared as (
      select n.id from nodes n
      join shares s on s.node_id = n.id and s.grantee_id = ${viewer}
        and (s.expires_at is null or s.expires_at > now())
      where n.trashed_at is null and n.vault_id is null
      union
      select c.id from nodes c join shared on c.parent_id = shared.id
      where c.trashed_at is null
    )`
  const found = await db.execute<{
    id: string
    where: string | null
    by_name: boolean
    snippet: string | null
    in_comment: boolean
  }>(sql`
    with recursive ${visible}, q as (
      select websearch_to_tsquery('simple', ${q}) as tq, lower(replace(${q}, '"', '')) as s
    ), scored as (
      select n.id, n.owner_id, n.parent_id,
        case
          when not ${inName} then null
          when strpos(lower(n.name), q.s) > 0 then 2 + similarity(q.s, lower(n.name))
          when word_similarity(q.s, lower(n.name)) >= 0.4 then word_similarity(q.s, lower(n.name))
        end as name_score,
        case when ${inText} and c.tsv @@ q.tq then 0.4 + ts_rank(c.tsv, q.tq) end as text_score,
        case when ${inSpeech} and sp.tsv @@ q.tq and sp.version_id = n.current_version_id
          then 0.35 + ts_rank(sp.tsv, q.tq) end as speech_score,
        case when ${inComments} then 0.3 + cm.score end as comment_score, cm.body as comment_body,
        -- A photo's place name or description (the place comes from its GPS, so only the owner's search sees it).
        -- A place matches on a word start (3+ characters) and ranks below a name match.
        case when ${inName} and n.owner_id = ${viewer} and length(q.s) > 1 and (
          (' ' || regexp_replace(lower(gp.name), ${PLACE_SEP}, ' ', 'g')) like ${placeLike}
          or (' ' || regexp_replace(lower(gp.admin1), ${PLACE_SEP}, ' ', 'g')) like ${placeLike}
          or (' ' || regexp_replace(lower(gp.country), ${PLACE_SEP}, ' ', 'g')) like ${placeLike}
          or to_tsvector('simple', coalesce(cv.description, '')) @@ q.tq) then 0.9 end as place_score
      from nodes n
      cross join q
      left join file_versions cv on cv.id = n.current_version_id
      left join geo_places gp on gp.id = cv.place_id
      left join node_content c
        on c.node_id = n.id and c.version_id = n.current_version_id
      left join node_speech sp on sp.node_id = n.id
      left join lateral (
        select ts_rank(to_tsvector('simple', coalesce(k.body, '')), q.tq) as score, k.body
        from comments k
        where k.node_id = n.id and k.deleted_at is null
          and to_tsvector('simple', coalesce(k.body, '')) @@ q.tq
        order by 1 desc limit 1
      ) cm on true
      where n.trashed_at is null and n.vault_id is null and n.name !~* ${JUNK}
        and (n.owner_id = ${viewer} or n.id in (select id from shared))
        and (not ${hasComments} or exists (
          select 1 from comments k where k.node_id = n.id and k.deleted_at is null))
        and (not ${onDocs} or exists (
          select 1 from documents dd
          left join doc_types dt on dt.id = dd.type_id
          left join doc_senders ds on ds.id = dd.sender_id
          where dd.node_id = n.id and dd.status <> 'dismissed'
            and (n.owner_id = ${viewer} or dd.status = 'confirmed')
            and ${docWhere.length ? sql.join(docWhere, sql` and `) : sql`true`}))
    ), top as (
      select * from scored
      where name_score is not null or text_score is not null or speech_score is not null or comment_score is not null or place_score is not null
      order by greatest(name_score, text_score, speech_score, comment_score, place_score) desc
      limit ${limit}
    )
    select top.id, (top.name_score is not null or top.place_score is not null) as by_name,
      case
        when top.owner_id = ${viewer} then coalesce(p.name, 'My files')
        when exists (select 1 from shares
          where node_id = top.id and grantee_id = ${viewer}) then 'Shared with me'
        else p.name
      end as where,
      top.text_score is null and top.speech_score is null and top.comment_score is not null as in_comment,
      case
        when top.text_score is not null then ts_headline('simple', c.body, q.tq,
          'StartSel=' || chr(1) || ', StopSel=' || chr(2) || ', MaxFragments=1, MaxWords=18, MinWords=6')
        when top.speech_score is not null then ts_headline('simple', sp.body, q.tq,
          'StartSel=' || chr(1) || ', StopSel=' || chr(2) || ', MaxFragments=1, MaxWords=18, MinWords=6')
        when top.comment_score is not null then ts_headline('simple', top.comment_body, q.tq,
          'StartSel=' || chr(1) || ', StopSel=' || chr(2) || ', MaxFragments=1, MaxWords=18, MinWords=6')
      end as snippet
    from top
    cross join q
    left join nodes p on p.id = top.parent_id
    left join node_content c on c.node_id = top.id
    left join node_speech sp on sp.node_id = top.id
    order by greatest(top.name_score, top.text_score, top.speech_score, top.comment_score, top.place_score) desc`)
  // Look-alike pictures and named people come after the text matches.
  const extra =
    q && (inPicture || all) && (picture === "always" || found.length < 5)
      ? await Promise.all([
          personHits(viewer, q, 30),
          inPicture ? pictureHits(viewer, q, 30, visible) : [],
        ])
      : [[], []]
  const [peopleIds, pictures] = extra as [string[], { id: string; tMs: number | null }[]]
  const tMs = new Map(pictures.map((p) => [p.id, p.tMs]))
  const mixed = mixHits(
    found.map((f) => ({ id: f.id })),
    peopleIds.map((id) => ({ id })),
    pictures.map((p) => ({ id: p.id })),
    limit
  )
  const matchOf = new Map(mixed.map((m) => [m.id, m.match]))
  if (!mixed.length) return []
  const extraWhere = new Map<string, string | null>()
  const extraIds = mixed.filter((m) => m.match).map((m) => m.id)
  if (extraIds.length)
    for (const r of await db.execute<{ id: string; where: string | null }>(sql`
      select n.id, case
          when n.owner_id = ${viewer} then coalesce(p.name, 'My files')
          when exists (select 1 from shares where node_id = n.id and grantee_id = ${viewer}) then 'Shared with me'
          else p.name end as where
      from nodes n left join nodes p on p.id = n.parent_id
      where n.id in (${sql.join(extraIds.map((i) => sql`${i}`), sql`, `)})`))
      extraWhere.set(r.id, r.where)
  // Mentions in a comment snippet read as names.
  const ids = [
    ...new Set(found.flatMap((f) => (f.in_comment && f.snippet ? mentionIds(f.snippet) : []))),
  ]
  const names = new Map(
    ids.length
      ? (
          await db
            .select({ id: user.id, name: sql<string>`coalesce(nullif(${user.name}, ''), ${user.email})` })
            .from(user)
            .where(inArray(user.id, ids))
        ).map((u) => [u.id, u.name])
      : []
  )
  const meta = new Map(found.map((f, i) => [f.id, { ...f, i }]))
  const rank = new Map(mixed.map((m, i) => [m.id, i]))
  // Where the words sit in each file that has positions (pages, moments, image lines).
  const textIds = found.filter((f) => !f.in_comment && f.snippet).map((f) => f.id)
  const spots = new Map<string, { list: TextPlace[]; total: number }>()
  if (places > 0 && (inText || inSpeech) && q && textIds.length) {
    const parts = await db.execute<{
      node_id: string
      kind: TextPlace["kind"]
      source: "ocr" | "speech"
      page: number | null
      t_ms: number | null
      box: [number, number, number, number] | null
      snippet: string
      total: string
    }>(sql`
      with q as (select websearch_to_tsquery('simple', ${q}) as tq), ranked as (
        select p.*, count(*) over (partition by p.node_id) as total,
          row_number() over (partition by p.node_id order by ts_rank(p.tsv, q.tq) desc, p.page, p.t_ms) as rn
        from node_text_parts p
        join nodes n on n.id = p.node_id and n.current_version_id = p.version_id
        cross join q
        where p.node_id in (${sql.join(textIds.map((i) => sql`${i}`), sql`, `)}) and p.tsv @@ q.tq
          and (p.source = 'ocr' and ${inText} or p.source = 'speech' and ${inSpeech})
      )
      select r.node_id, r.kind, r.source, r.page, r.t_ms, r.box, r.total,
        ts_headline('simple', r.body, q.tq,
          'StartSel=' || chr(1) || ', StopSel=' || chr(2) || ', MaxFragments=1, MaxWords=18, MinWords=6') as snippet
      from ranked r cross join q where r.rn <= ${places}
      order by r.node_id, r.rn`)
    for (const p of parts) {
      const e = spots.get(p.node_id) ?? { list: [], total: Number(p.total) }
      e.list.push({
        kind: p.kind,
        source: p.source,
        ...(p.page !== null && { page: p.page }),
        ...(p.t_ms !== null && { tMs: p.t_ms }),
        ...(p.box && { box: p.box }),
        snippet: p.snippet,
      })
      spots.set(p.node_id, e)
    }
  }
  const rows = await db
    .select(cols(viewer))
    .from(nodes)
    .where(
      inArray(
        nodes.id,
        mixed.map((m) => m.id)
      )
    )
  const docs = new Map<string, NonNullable<Hit["docInfo"]>>()
  for (const r of docsOn ? await db.execute<{ id: string } & NonNullable<Hit["docInfo"]>>(sql`
    select d.node_id as id, t.name as type, s.name as sender, d.amount::float8 as amount, d.currency, d.doc_date::text as date
    from documents d join nodes dn on dn.id = d.node_id
    left join doc_types t on t.id = d.type_id left join doc_senders s on s.id = d.sender_id
    where d.status <> 'dismissed' and (dn.owner_id = ${viewer} or d.status = 'confirmed')
      and d.node_id in (${sql.join(mixed.map((m) => sql`${m.id}`), sql`, `)})`) : [])
    docs.set(r.id, { type: r.type, sender: r.sender, amount: r.amount, currency: r.currency, date: r.date })
  const paths = await relPaths(mixed.map((m) => m.id), viewer)
  return (await withAccess(viewer, rows))
    .sort((a, b) => rank.get(a.id)! - rank.get(b.id)!)
    .map((hit): Hit => {
      const item = docs.has(hit.id) ? { ...hit, docInfo: docs.get(hit.id) } : hit
      const m = meta.get(item.id)
      // A look-alike or person match, not found by words.
      if (!m)
        return {
          ...item,
          path: paths.get(item.id),
          where: extraWhere.get(item.id) ?? "",
          byName: false,
          snippet: null,
          match: matchOf.get(item.id),
          ...(tMs.get(item.id) != null && {
            places: [{ kind: "time", source: "picture", tMs: tMs.get(item.id)!, snippet: "" }],
            moreCount: 0,
          }),
        }
      return {
        ...item,
        path: paths.get(item.id),
        where: m.where ?? "",
        byName: m.by_name,
        snippet:
          m.in_comment && m.snippet
            ? decodeMentions(m.snippet, (id) => names.get(id))
            : m.snippet,
        inComment: m.in_comment,
        ...(spots.has(item.id) && {
          places: spots.get(item.id)!.list,
          moreCount: spots.get(item.id)!.total - spots.get(item.id)!.list.length,
        }),
      }
    })
}

// Starred items the viewer can still see, theirs or shared with them.
export async function listStarred(viewer: string) {
  const rows = await db
    .select(cols(viewer))
    .from(stars)
    .innerJoin(nodes, eq(nodes.id, stars.nodeId))
    .where(
      and(
        eq(stars.userId, viewer),
        isNull(nodes.trashedAt),
        isNull(nodes.vaultId)
      )
    )
    .orderBy(...foldersFirst)
  return withAccess(viewer, rows)
}

// Items carrying one of the viewer's tags that they can still see.
export async function listByTag(viewer: string, tagId: string) {
  const rows = await db
    .select(cols(viewer))
    .from(nodeTags)
    .innerJoin(nodes, eq(nodes.id, nodeTags.nodeId))
    .where(
      and(
        eq(nodeTags.tagId, tagId),
        isNull(nodes.trashedAt),
        isNull(nodes.vaultId)
      )
    )
    .orderBy(...foldersFirst)
  return withAccess(viewer, rows)
}

// Only what was trashed directly: a folder's contents went with it and come back with it.
export async function listTrash(ownerId: string) {
  const parent = aliasedTable(nodes, "parent")
  const rows = await db
    .select(cols(ownerId))
    .from(nodes)
    .leftJoin(parent, eq(parent.id, nodes.parentId))
    .where(
      and(
        eq(nodes.ownerId, ownerId),
        isNotNull(nodes.trashedAt),
        isNull(nodes.vaultId),
        sql`${parent.trashedAt} is distinct from ${nodes.trashedAt}`
      )
    )
    .orderBy(desc(nodes.trashedAt))
  const paths = await relPaths((rows as Row[]).map((r) => r.id), ownerId)
  return (rows as Row[]).map((r) => ({ ...toItem(r), trashedFrom: paths.get(r.id) ?? r.name }))
}

export async function listShared(userId: string) {
  const rows = await db
    .select({
      ...cols(userId),
      owner: user.name,
      ownerImage: user.image,
      shareRole: shares.role,
    })
    .from(shares)
    .innerJoin(nodes, eq(nodes.id, shares.nodeId))
    .innerJoin(user, eq(user.id, nodes.ownerId))
    .where(
      and(
        eq(shares.granteeId, userId),
        isNull(nodes.trashedAt),
        or(isNull(shares.expiresAt), gt(shares.expiresAt, sql`now()`))
      )
    )
    .orderBy(desc(shares.createdAt))
  return rows.map(({ shareRole, ...r }) => withRole(r, shareRole))
}

// The owner's items with a person share or a public link that still works.
export async function listSharedByMe(ownerId: string) {
  const rows = await db
    .select(cols(ownerId))
    .from(nodes)
    .where(
      and(
        live(ownerId),
        sql`exists (select 1 from shares where node_id = "nodes".id
          and (expires_at is null or expires_at > now()))`
      )
    )
    .orderBy(...foldersFirst)
  return rows.map(toItem)
}

export async function getTrashRetention() {
  const [row] = await db
    .select({ days: settings.trashRetentionDays })
    .from(settings)
  return row?.days ?? null
}

// Deletes trash older than the admin's retention for everyone, and link and
// account events older than 90 days, admin audit events older than a year, and expired saved logins. The worker runs it hourly (/api/jobs).
export async function purgeExpiredTrash() {
  await db
    .delete(linkEvents)
    .where(sql`${linkEvents.at} < now() - interval '90 days'`)
  await db
    .delete(authEvents)
    .where(sql`${authEvents.at} < now() - interval '90 days'`)
  await db
    .delete(auditEvents)
    .where(sql`${auditEvents.at} < now() - interval '1 year'`)
  await purgeSavedLogins()
  const days = await getTrashRetention()
  if (!days) return
  await deleteNodes(
    sql`${nodes.trashedAt} < now() - make_interval(days => ${days}::int)`
  )
}

export async function listTags(ownerId: string): Promise<Tag[]> {
  return db
    .select({ id: tags.id, name: tags.name, color: tags.color })
    .from(tags)
    .where(eq(tags.ownerId, ownerId))
    .orderBy(sql`lower(${tags.name})`)
}

// A file the user can open: theirs or shared with them, at its current version
// or, for its owner and editors, an older one. Only the owner opens trashed files.
export async function openableFile(
  userId: string,
  id: string,
  v?: string | null
) {
  if (!UUID.test(id) || (v && !UUID.test(v))) return null
  const a = await accessOne(userId, id)
  if (!a || a.kind !== "file" || (a.trashed && a.role !== "owner")) return null
  const [{ scan, ...row }] = await db
    .select({
      name: nodes.name,
      ownerId: nodes.ownerId,
      versionId: nodes.currentVersionId,
      key: nodes.s3Key,
      mime: nodes.mime,
      scan: sql<string | null>`(select scan_state from file_versions where id = "nodes".current_version_id)`,
    })
    .from(nodes)
    .where(eq(nodes.id, id))
  // A file with a virus in it can't be opened, previewed, downloaded or cast, here or anywhere that asks here.
  if (!row?.key) return null
  const mine = a.role === "owner"
  if (!v || v === row.versionId)
    return scan === "infected" ? null : { ...row, key: row.key, mine, role: a.role }
  if (!atLeast(a.role, "editor")) return null
  const [ver] = await db
    .select({ key: fileVersions.s3Key, mime: fileVersions.mime, scan: fileVersions.scanState })
    .from(fileVersions)
    .where(and(eq(fileVersions.id, v), eq(fileVersions.nodeId, id)))
  return ver && ver.scan !== "infected" ? { ...row, key: ver.key, mime: ver.mime, versionId: v, mine, role: a.role } : null
}

// Is this file's current version infected? For the paths that serve bytes without openableFile.
export async function infectedNode(nodeId: string) {
  const [row] = await db.execute<{ bad: boolean }>(sql`
    select exists (select 1 from nodes n join file_versions v on v.id = n.current_version_id
      where n.id = ${nodeId} and v.scan_state = 'infected') as bad`)
  return Boolean(row?.bad)
}

// One item as `viewer` would see it in a list. Callers check access.
export async function getItem(viewer: string, id: string) {
  if (!UUID.test(id)) return null
  const [row] = await db
    .select(cols(viewer))
    .from(nodes)
    .where(eq(nodes.id, id))
  return row ? toItem(row) : null
}
