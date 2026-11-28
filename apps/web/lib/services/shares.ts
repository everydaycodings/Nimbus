import "server-only"

import { and, desc, eq, ilike, isNotNull, ne, or, sql } from "drizzle-orm"
import type { PgUpdateSetSource } from "drizzle-orm/pg-core"

import { accessOne, mayShare } from "@/lib/access"
import { recordOne } from "@/lib/activity"
import { db } from "@/lib/db"
import {
  linkEvents,
  nodes,
  ownershipTransfers,
  shares,
  user,
} from "@/lib/db/schema"
import { appUrl, emailEnabled, message, sendInBackground } from "@/lib/email"
import { REQUEST_TYPES } from "@/lib/file-rules"
import { UUID, infectedNode } from "@/lib/files"
import { hashLinkPassword, newLinkToken } from "@/lib/links"
import { moveDocuments } from "@/lib/doc-transfer"
import { notify } from "@/lib/notify"
import { spaceLeft } from "@/lib/quota"
import type { Me } from "@/lib/session"
import { getSettings } from "@/lib/signup"
import { freeName, signToken } from "@/lib/upload-rules"

export type Result = { error?: string }
export type Role = "viewer" | "editor"

const NOT_ALLOWED = "You can't share this. Ask its owner."
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const DAY = 24 * 60 * 60 * 1000
const isRole = (r: unknown): r is Role => r === "viewer" || r === "editor"

export type Person = {
  shareId: string
  userId: string | null
  name: string
  email: string
  image: string | null
  role: Role
  // An email invite for someone without an account yet.
  invited: boolean
  // Access that comes from a folder above, managed there.
  through: string | null
  // Owners manage every share; editors only the ones they made.
  canManage: boolean
}

export type LinkInfo = {
  id: string
  token: string
  name: string
  expiresAt: string | null
  hasPassword: boolean
  allowView: boolean
  allowDownload: boolean
  allowUpload: boolean
  uploadCapBytes: number | null
  instructions: string | null
  requireEmail: boolean
  perVisitorFolder: boolean
  maxFileBytes: number | null
  maxFiles: number | null
  allowedTypes: string[] | null
  viewCount: number
  downloadCount: number
  lastOpenedAt: string | null
  canManage: boolean
}

export type ShareState = {
  name: string
  kind: "file" | "folder"
  isOwner: boolean
  owner: { name: string; email: string; image: string | null }
  people: Person[]
  links: LinkInfo[]
  allowReshare: boolean
  publicLinks: boolean
  maxLinkDays: number | null
  requireLinkPassword: boolean
  // Email invites need sign-ups to be possible.
  canInvite: boolean
  emailOn: boolean
  transferTo: { name: string; email: string } | null
}

export async function getShareState(
  me: Me,
  nodeId: string
): Promise<ShareState | null> {
  if (typeof nodeId !== "string" || !UUID.test(nodeId)) return null
  const a = await mayShare(me.id, nodeId)
  if (!a) return null
  const isOwner = a.role === "owner"

  const [[node], direct, inherited, links, settings, emailOn, [transfer]] =
    await Promise.all([
      db
        .select({
          name: nodes.name,
          kind: nodes.kind,
          allowReshare: nodes.allowReshare,
          owner: user.name,
          ownerEmail: user.email,
          ownerImage: user.image,
        })
        .from(nodes)
        .innerJoin(user, eq(user.id, nodes.ownerId))
        .where(eq(nodes.id, nodeId)),
      db
        .select({
          shareId: shares.id,
          userId: shares.granteeId,
          granteeEmail: shares.granteeEmail,
          name: user.name,
          email: user.email,
          image: user.image,
          role: shares.role,
          createdBy: shares.createdBy,
        })
        .from(shares)
        .leftJoin(user, eq(user.id, shares.granteeId))
        .where(
          and(
            eq(shares.nodeId, nodeId),
            or(isNotNull(shares.granteeId), isNotNull(shares.granteeEmail))
          )
        )
        .orderBy(shares.createdAt),
      db.execute<{
        share_id: string
        user_id: string
        name: string
        email: string
        image: string | null
        role: Role
        through: string
      }>(sql`
        with recursive up as (
          select id, parent_id, name from nodes where id = (
            select parent_id from nodes where id = ${nodeId})
          union all
          select n.id, n.parent_id, n.name from nodes n join up on n.id = up.parent_id
        )
        select s.id as share_id, u.id as user_id, u.name, u.email, u.image,
          s.role, up.name as through
        from up join shares s on s.node_id = up.id
        join "user" u on u.id = s.grantee_id`),
      db
        .select()
        .from(shares)
        .where(and(eq(shares.nodeId, nodeId), isNotNull(shares.token)))
        .orderBy(shares.createdAt),
      getSettings(),
      emailEnabled(),
      db
        .select({ name: user.name, email: user.email })
        .from(ownershipTransfers)
        .innerJoin(user, eq(user.id, ownershipTransfers.toId))
        .where(eq(ownershipTransfers.nodeId, nodeId)),
    ])
  if (!node) return null

  const people: Person[] = direct.map((p) => ({
    shareId: p.shareId,
    userId: p.userId,
    name: p.name ?? p.granteeEmail ?? "",
    email: p.email ?? p.granteeEmail ?? "",
    image: p.image,
    role: p.role,
    invited: !p.userId,
    through: null,
    canManage: isOwner || p.createdBy === me.id,
  }))
  const seen = new Set(people.map((p) => p.userId))
  for (const p of inherited)
    if (!seen.has(p.user_id)) {
      seen.add(p.user_id)
      people.push({
        shareId: p.share_id,
        userId: p.user_id,
        name: p.name,
        email: p.email,
        image: p.image,
        role: p.role,
        invited: false,
        through: p.through,
        canManage: false,
      })
    }

  return {
    name: node.name,
    kind: node.kind,
    isOwner,
    owner: { name: node.owner, email: node.ownerEmail, image: node.ownerImage },
    people,
    links: links.map((l) => ({
      id: l.id,
      token: l.token!,
      name: l.name ?? "Link",
      expiresAt: l.expiresAt?.toISOString() ?? null,
      hasPassword: Boolean(l.passwordHash),
      allowView: l.allowView,
      allowDownload: l.allowDownload,
      allowUpload: l.allowUpload,
      uploadCapBytes: l.uploadCapBytes,
      instructions: l.instructions,
      requireEmail: l.requireEmail,
      perVisitorFolder: l.perVisitorFolder,
      maxFileBytes: l.maxFileBytes,
      maxFiles: l.maxFiles,
      allowedTypes: l.allowedTypes,
      viewCount: l.viewCount,
      downloadCount: l.downloadCount,
      lastOpenedAt: l.lastOpenedAt?.toISOString() ?? null,
      canManage: isOwner || l.createdBy === me.id,
    })),
    allowReshare: node.allowReshare,
    publicLinks: settings.publicLinksEnabled,
    maxLinkDays: settings.maxLinkDays,
    requireLinkPassword: settings.requireLinkPassword,
    canInvite: settings.signupMode !== "closed",
    emailOn,
    transferTo: transfer ?? null,
  }
}

// Active members matching a name or email, for the add-people field.
export async function findMembers(me: Me, q: string) {
  const term = String(q ?? "").trim()
  if (term.length < 2) return []
  const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
  return db
    .select({
      id: user.id,
      name: user.name,
      email: user.email,
      image: user.image,
    })
    .from(user)
    .where(
      and(
        eq(user.status, "active"),
        ne(user.id, me.id),
        or(ilike(user.name, like), ilike(user.email, like))
      )
    )
    .orderBy(user.name)
    .limit(8)
}

// Shares with a member, or invites an email that has no account yet.
export async function shareWith(
  me: Me,
  nodeId: string,
  target: string,
  role: Role
): Promise<Result> {
  if (!isRole(role) || typeof target !== "string")
    return { error: "Pick a role." }
  const a = await mayShare(me.id, nodeId)
  if (!a) return { error: NOT_ALLOWED }

  const [member] = await db
    .select({ id: user.id, name: user.name, status: user.status, email: user.email })
    .from(user)
    .where(
      UUID.test(target) || !target.includes("@")
        ? eq(user.id, target)
        : sql`lower(${user.email}) = lower(${target.trim()})`
    )
  if (member) {
    if (member.id === a.ownerId) return { error: "They already own it." }
    if (member.id === me.id) return { error: "You already have access." }
    if (member.status !== "active")
      return { error: "That account isn't approved yet." }
    const [existing] = await db
      .select({ id: shares.id, role: shares.role })
      .from(shares)
      .where(and(eq(shares.nodeId, nodeId), eq(shares.granteeId, member.id)))
    if (existing) {
      if (existing.role === role) return {}
      return setShareRole(me, existing.id, role)
    }
    await db
      .insert(shares)
      .values({ nodeId, granteeId: member.id, role, createdBy: me.id })
    await recordOne(nodeId, me.id, "share", `Shared with ${member.name} as ${role}`)
    await notify(member.id, "shared", {
      nodeId,
      actorId: me.id,
      data: { role },
    })
    return {}
  }

  const email = target.trim().toLowerCase()
  if (!EMAIL.test(email)) return { error: "Pick someone or type an email." }
  const settings = await getSettings()
  if (settings.signupMode === "closed")
    return {
      error:
        "Sign-ups are closed on this Nimbus, so only members can be added.",
    }
  if (!(await emailEnabled()))
    return {
      error:
        "This Nimbus can't send email, so invites can't reach anyone. Ask them to sign up first.",
    }
  const [row] = await db
    .insert(shares)
    .values({ nodeId, granteeEmail: email, role, createdBy: me.id })
    .onConflictDoNothing()
    .returning({ id: shares.id })
  if (!row) return { error: "They're already invited." }
  await recordOne(nodeId, me.id, "share", `Invited ${email} as ${role}`)
  const [n] = await db
    .select({ name: nodes.name })
    .from(nodes)
    .where(eq(nodes.id, nodeId))
  const token = signToken("share-invite", { s: row.id, e: email }, 30 * DAY)
  sendInBackground(
    message({
      to: email,
      subject: `${me.name} shared “${n.name}” with you on Nimbus`,
      heading: `${me.name} shared “${n.name}” with you`,
      lines: [
        `${me.name} (${me.email}) shared “${n.name}” with you as ${role}.`,
        "Create your account to open it. This invite works for 30 days.",
      ],
      action: {
        label: "Join and open",
        url: appUrl(`/invite/share/${token}`),
      },
    })
  )
  return {}
}

// The share if the user may manage it.
async function manageable(userId: string, shareId: string) {
  if (typeof shareId !== "string" || !UUID.test(shareId)) return null
  const [s] = await db
    .select({
      id: shares.id,
      nodeId: shares.nodeId,
      granteeId: shares.granteeId,
      createdBy: shares.createdBy,
      token: shares.token,
      name: nodes.name,
    })
    .from(shares)
    .innerJoin(nodes, eq(nodes.id, shares.nodeId))
    .where(eq(shares.id, shareId))
  if (!s) return null
  const a = await mayShare(userId, s.nodeId)
  if (!a || (a.role !== "owner" && s.createdBy !== userId)) return null
  return s
}

export async function setShareRole(
  me: Me,
  shareId: string,
  role: Role
): Promise<Result> {
  if (!isRole(role)) return { error: "Pick a role." }
  const s = await manageable(me.id, shareId)
  if (!s || s.token) return { error: NOT_ALLOWED }
  await db.update(shares).set({ role }).where(eq(shares.id, s.id))
  await recordOne(s.nodeId, me.id, "share", `Changed someone's access to ${role}`)
  if (s.granteeId)
    await notify(s.granteeId, "access_changed", {
      nodeId: s.nodeId,
      actorId: me.id,
      data: { role },
    })
  return {}
}

export async function removeShare(me: Me, shareId: string): Promise<Result> {
  const s = await manageable(me.id, shareId)
  if (!s) return { error: NOT_ALLOWED }
  await db.delete(shares).where(eq(shares.id, s.id))
  await recordOne(s.nodeId, me.id, "share", s.token ? "Removed a link" : "Removed someone's access")
  if (s.granteeId)
    await notify(s.granteeId, "access_removed", {
      nodeId: s.nodeId,
      actorId: me.id,
      data: { name: s.name },
    })
  return {}
}

export async function setAllowReshare(
  me: Me,
  nodeId: string,
  on: boolean
): Promise<Result> {
  const a = await accessOne(me.id, nodeId)
  if (a?.role !== "owner") return { error: "Only the owner can change this." }
  await db
    .update(nodes)
    .set({ allowReshare: Boolean(on) })
    .where(eq(nodes.id, nodeId))
  return {}
}

// Expiry as an ISO date, capped by the admin's maximum. Undefined: no change.
export async function linkExpiry(raw: string | null | undefined) {
  const { maxLinkDays } = await getSettings()
  const cap = maxLinkDays ? new Date(Date.now() + maxLinkDays * DAY) : null
  if (raw === undefined) return { value: undefined }
  if (raw === null || raw === "") {
    if (cap)
      return {
        error: `Links on this Nimbus expire within ${maxLinkDays} days.`,
      }
    return { value: null }
  }
  const at = new Date(raw)
  if (Number.isNaN(at.getTime())) return { error: "Pick a valid date." }
  if (at.getTime() <= Date.now()) return { error: "Pick a date in the future." }
  if (cap && at > cap)
    return { error: `Links on this Nimbus expire within ${maxLinkDays} days.` }
  return { value: at }
}

export async function createLink(
  me: Me,
  nodeId: string,
  // request: an upload-only link (a file request), folders only.
  opts: { name?: string; password?: string; request?: boolean } = {}
): Promise<Result & { id?: string }> {
  const a = await mayShare(me.id, nodeId)
  if (!a) return { error: NOT_ALLOWED }
  if (a.kind === "file" && (await infectedNode(nodeId)))
    return { error: "This file contains a virus and can't be shared." }
  if (opts.request && a.kind !== "folder")
    return { error: "Only folders can take file requests." }
  const settings = await getSettings()
  if (!settings.publicLinksEnabled)
    return { error: "Your admin turned public links off." }
  const password = String(opts.password ?? "")
  if (settings.requireLinkPassword && !password)
    return { error: "Links on this Nimbus need a password." }
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(shares)
    .where(and(eq(shares.nodeId, nodeId), isNotNull(shares.token)))
  const [row] = await db
    .insert(shares)
    .values({
      nodeId,
      token: newLinkToken(),
      createdBy: me.id,
      name:
        String(opts.name ?? "")
          .trim()
          .slice(0, 80) || (opts.request ? "File request" : `Link ${n + 1}`),
      ...(opts.request && { allowView: false, allowUpload: true }),
      passwordHash: password ? await hashLinkPassword(password) : null,
      expiresAt: settings.maxLinkDays
        ? new Date(Date.now() + settings.maxLinkDays * DAY)
        : null,
    })
    .returning({ id: shares.id })
  await recordOne(nodeId, me.id, "share", "Created a link")
  return { id: row.id }
}

export type LinkPatch = {
  name?: string
  expiresAt?: string | null
  // "" removes it.
  password?: string
  allowView?: boolean
  allowDownload?: boolean
  allowUpload?: boolean
  uploadCapBytes?: number | null
  instructions?: string | null
  requireEmail?: boolean
  perVisitorFolder?: boolean
  maxFileBytes?: number | null
  maxFiles?: number | null
  allowedTypes?: string[] | null
}

export async function updateLink(
  me: Me,
  shareId: string,
  patch: LinkPatch
): Promise<Result> {
  const s = await manageable(me.id, shareId)
  if (!s?.token) return { error: NOT_ALLOWED }
  const set: PgUpdateSetSource<typeof shares> = {}
  if (patch.name !== undefined) {
    const name = String(patch.name).trim().slice(0, 80)
    if (!name) return { error: "Give the link a name." }
    set.name = name
  }
  const exp = await linkExpiry(patch.expiresAt)
  if (exp.error) return { error: exp.error }
  if (exp.value !== undefined) set.expiresAt = exp.value
  if (patch.password !== undefined) {
    const pw = String(patch.password)
    if (!pw && (await getSettings()).requireLinkPassword)
      return { error: "Links on this Nimbus need a password." }
    if (pw && pw.length < 4) return { error: "Use at least 4 characters." }
    set.passwordHash = pw ? await hashLinkPassword(pw) : null
    set.pwRev = sql`${shares.pwRev} + 1`
  }
  for (const k of ["allowView", "allowDownload", "allowUpload"] as const)
    if (patch[k] !== undefined) set[k] = Boolean(patch[k])
  if (patch.uploadCapBytes !== undefined) {
    const cap = patch.uploadCapBytes
    if (cap !== null && !(Number.isFinite(cap) && cap > 0))
      return { error: "Enter a size above zero, or leave it blank." }
    set.uploadCapBytes = cap === null ? null : Math.round(cap)
  }
  for (const k of ["requireEmail", "perVisitorFolder"] as const)
    if (patch[k] !== undefined) set[k] = Boolean(patch[k])
  if (patch.instructions !== undefined)
    set.instructions = String(patch.instructions ?? "").trim().slice(0, 2000) || null
  for (const k of ["maxFileBytes", "maxFiles"] as const) {
    const v = patch[k]
    if (v === undefined) continue
    if (v !== null && !(Number.isFinite(v) && v > 0))
      return { error: "Enter a number above zero, or leave it blank." }
    set[k] = v === null ? null : Math.round(v)
  }
  if (patch.allowedTypes !== undefined) {
    const list = (Array.isArray(patch.allowedTypes) ? patch.allowedTypes : [])
      .map((t) => String(t).trim().toLowerCase())
      .map((t) => (t in REQUEST_TYPES || t.startsWith(".") ? t : `.${t}`))
      .filter((t) => /^(\.[a-z0-9]{1,10}|[a-z]+)$/.test(t))
      .slice(0, 30)
    set.allowedTypes = list.length ? [...new Set(list)] : null
  }
  if (set.allowView === false && set.allowUpload === false)
    return { error: "A link has to show the files or take uploads." }
  await db.update(shares).set(set).where(eq(shares.id, s.id))
  await recordOne(s.nodeId, me.id, "share", "Changed a link")
  return {}
}

export async function deleteLink(me: Me, shareId: string): Promise<Result> {
  const s = await manageable(me.id, shareId)
  if (!s?.token) return { error: NOT_ALLOWED }
  await db.delete(shares).where(eq(shares.id, s.id))
  await recordOne(s.nodeId, me.id, "share", "Removed a link")
  return {}
}

export type LinkEvent = {
  kind: string
  ip: string | null
  ua: string | null
  detail: string | null
  at: string
}

export async function listLinkEvents(
  me: Me,
  shareId: string,
  limit = 20
): Promise<LinkEvent[]> {
  const s = await manageable(me.id, shareId)
  if (!s?.token) return []
  const rows = await db
    .select()
    .from(linkEvents)
    .where(eq(linkEvents.shareId, s.id))
    .orderBy(desc(linkEvents.at))
    .limit(Math.min(Math.max(1, Number(limit) || 20), 500))
  return rows.map((r) => ({
    kind: r.kind,
    ip: r.ip,
    ua: r.ua,
    detail: r.detail,
    at: r.at.toISOString(),
  }))
}

// Asks a member to take over an item. Nothing moves until they accept.
export async function offerOwnership(
  me: Me,
  nodeId: string,
  toUserId: string
): Promise<Result> {
  const a = await accessOne(me.id, nodeId)
  if (a?.role !== "owner" || a.trashed)
    return { error: "Only the owner can hand this over." }
  if (a.readOnly) return { error: "Files in a library can't be handed over. An admin can give the library to someone else." }
  const [to] = await db
    .select({ id: user.id, status: user.status })
    .from(user)
    .where(eq(user.id, String(toUserId)))
  if (!to || to.status !== "active" || to.id === me.id)
    return { error: "Pick another active member." }
  await db
    .insert(ownershipTransfers)
    .values({ nodeId, fromId: me.id, toId: to.id })
    .onConflictDoUpdate({
      target: ownershipTransfers.nodeId,
      set: { toId: to.id, createdAt: new Date() },
    })
  await notify(to.id, "transfer", { nodeId, actorId: me.id })
  return {}
}

export async function cancelOwnershipOffer(me: Me, nodeId: string): Promise<Result> {
  if (typeof nodeId !== "string" || !UUID.test(nodeId)) return {}
  await db
    .delete(ownershipTransfers)
    .where(
      and(
        eq(ownershipTransfers.nodeId, nodeId),
        eq(ownershipTransfers.fromId, me.id)
      )
    )
  return {}
}

// The new owner takes the item into their My files with everything inside it.
// The old owner keeps edit access. Everything moves or nothing does.
export async function answerOwnership(
  me: Me,
  nodeId: string,
  accept: boolean
): Promise<Result> {
  if (typeof nodeId !== "string" || !UUID.test(nodeId)) return {}
  const [offer] = await db
    .select()
    .from(ownershipTransfers)
    .where(
      and(
        eq(ownershipTransfers.nodeId, nodeId),
        eq(ownershipTransfers.toId, me.id)
      )
    )
  if (!offer) return { error: "That offer was withdrawn." }
  if (!accept) {
    await db
      .delete(ownershipTransfers)
      .where(eq(ownershipTransfers.nodeId, nodeId))
    return {}
  }

  const [node] = await db
    .select({
      name: nodes.name,
      ownerId: nodes.ownerId,
      trashedAt: nodes.trashedAt,
    })
    .from(nodes)
    .where(eq(nodes.id, nodeId))
  if (!node || node.trashedAt || node.ownerId !== offer.fromId) {
    await db
      .delete(ownershipTransfers)
      .where(eq(ownershipTransfers.nodeId, nodeId))
    return { error: "That item isn't available any more." }
  }
  const [{ bytes }] = await db.execute<{ bytes: string }>(sql`
    with recursive t as (
      select id from nodes where id = ${nodeId}
      union all
      select n.id from nodes n join t on n.parent_id = t.id
    )
    select coalesce(sum(size), 0)::text as bytes from (
      select distinct on (fv.s3_key) fv.size from file_versions fv
      where fv.node_id in (select id from t)
    ) k`)
  const left = await spaceLeft(me.id)
  if (left !== null && Number(bytes) > left)
    return { error: "You don't have enough space for this." }

  await db.transaction(async (tx) => {
    const taken = await tx
      .select({ name: sql<string>`lower(${nodes.name})` })
      .from(nodes)
      .where(
        and(
          eq(nodes.ownerId, me.id),
          sql`${nodes.parentId} is null and ${nodes.trashedAt} is null`
        )
      )
    const names = new Set(taken.map((t) => t.name))
    const name = names.has(node.name.toLowerCase())
      ? freeName(node.name, names, true)
      : node.name
    await tx.execute(sql`
      with recursive t as (
        select id from nodes where id = ${nodeId}
        union all
        select n.id from nodes n join t on n.parent_id = t.id
      )
      update nodes set owner_id = ${me.id} where id in (select id from t)`)
    await moveDocuments(tx, nodeId, me.id)
    await tx
      .update(nodes)
      .set({ parentId: null, name, updatedAt: new Date() })
      .where(eq(nodes.id, nodeId))
    // Their own access goes; the old owner becomes an editor.
    await tx
      .delete(shares)
      .where(and(eq(shares.nodeId, nodeId), eq(shares.granteeId, me.id)))
    await tx
      .insert(shares)
      .values({
        nodeId,
        granteeId: offer.fromId,
        role: "editor",
        createdBy: me.id,
      })
      .onConflictDoUpdate({
        target: [shares.nodeId, shares.granteeId],
        targetWhere: sql`${shares.granteeId} is not null`,
        set: { role: "editor" },
      })
    await tx
      .delete(ownershipTransfers)
      .where(eq(ownershipTransfers.nodeId, nodeId))
  })
  await notify(offer.fromId, "access_changed", {
    nodeId,
    actorId: me.id,
    data: { role: "editor" },
  })
  return {}
}
