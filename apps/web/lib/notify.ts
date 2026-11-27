// The bell and its emails. Every event lands in `notifications`; email goes out
// and the bell keeps it unless the person turned that off for the kind in
// /account. Edits and file drops fold into one unread row per folder per hour,
// and only the first of those emails.
import "server-only"

import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm"

import { accessTo, visiblePath } from "@/lib/access"
import { db } from "@/lib/db"
import {
  NOTIFICATION_KINDS,
  nodes,
  notificationPrefs,
  notifications,
  ownershipTransfers,
  user,
  type NotificationKind,
} from "@/lib/db/schema"
import { appUrl, message, sendInBackground } from "@/lib/email"
import { KIND_LABEL, type Kind } from "@/lib/backup-rules"
import { publishEvent } from "@/lib/events"
import { enqueue } from "@/lib/redis"
import { SERVICE_LABEL, type Service } from "@/lib/health-rules"

type Event = {
  nodeId?: string | null
  actorId?: string | null
  data?: Record<string, string>
}

// Comments fold too, except mentions, which always get their own row.
const DIGEST: NotificationKind[] = ["edits", "file_drop", "transfer_download", "comment", "album"]

export async function notify(
  userId: string,
  kind: NotificationKind,
  e: Event = {}
) {
  if (e.actorId === userId) return
  // Folds by item, or by transfer (named in data) for downloads of a transfer.
  const fold = e.nodeId
    ? eq(notifications.nodeId, e.nodeId)
    : e.data?.transfer
      ? sql`${notifications.data}->>'transfer' = ${e.data.transfer}`
      : e.data?.album && e.data.what === "added"
        ? sql`${notifications.data}->>'album' = ${e.data.album} and ${notifications.data}->>'what' = 'added'`
        : null
  if (DIGEST.includes(kind) && fold && e.data?.what !== "mention") {
    const [bumped] = await db
      .update(notifications)
      .set({ count: sql`${notifications.count} + 1` })
      .where(
        and(
          eq(notifications.userId, userId),
          eq(notifications.kind, kind),
          fold,
          sql`coalesce(${notifications.data}->>'what', '') <> 'mention'`,
          isNull(notifications.readAt),
          gt(notifications.createdAt, sql`now() - interval '1 hour'`)
        )
      )
      .returning({ id: notifications.id })
    if (bumped) return
  }
  const [row] = await db
    .insert(notifications)
    .values({
      userId,
      kind,
      nodeId: e.nodeId ?? null,
      actorId: e.actorId ?? null,
      data: e.data ?? null,
    })
    .returning({ id: notifications.id })
  const [pref] = await db
    .select({ email: notificationPrefs.email, bell: notificationPrefs.bell })
    .from(notificationPrefs)
    .where(
      and(
        eq(notificationPrefs.userId, userId),
        eq(notificationPrefs.kind, kind)
      )
    )
  if (!pref || pref.email) await email(userId, row.id)
  // Bell off: the row was only there to word the email.
  // ponytail: with nothing unread to fold into, edits and file drops then email every time.
  if (pref && !pref.bell)
    await db.delete(notifications).where(eq(notifications.id, row.id))
  // The phone gets it when the bell would.
  else {
    await enqueue("push", { userId, id: row.id }).catch(() => {})
    await publishEvent(userId, row.id)
  }
}

// An editor changed something in a folder shared with them: tell the owner,
// about the highest folder the editor sees.
export async function notifyEdit(actorId: string, nodeId: string) {
  const [top] = await visiblePath(actorId, nodeId)
  if (!top) return
  const [n] = await db
    .select({ ownerId: nodes.ownerId })
    .from(nodes)
    .where(eq(nodes.id, top.id))
  if (n) await notify(n.ownerId, "edits", { nodeId: top.id, actorId })
}

async function email(userId: string, id: string) {
  const [n] = await describe(userId, [id])
  const [to] = await db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, userId))
  if (!n || !to) return
  sendInBackground(
    message({
      to: to.email,
      subject: n.text,
      heading: "New activity in Nimbus",
      lines: [n.text],
      action: { label: "Open Nimbus", url: appUrl(n.href) },
      footer: "Choose which emails you get under Account in Nimbus.",
    })
  )
}

export type Notification = {
  id: string
  kind: NotificationKind
  text: string
  href: string
  read: boolean
  createdAt: string
  nodeId: string | null
  // A transfer still waiting for an answer.
  pending: boolean
}

const S3_KEY_WHAT: Record<string, string> = {
  created: "was made for your account",
  rotated: "got a new secret",
  edited: "was changed",
  disabled: "was disabled",
  enabled: "was enabled again",
}

function s3KeyText(d: Record<string, string>) {
  const key = `The S3 access key “${d.name ?? "unnamed"}”`
  if (d.what === "rotation_due") return `${key} is due for rotation. Rotate its secret in S3 buckets, Access keys.`
  if (d.what === "expiring")
    return `${key} ${d.days === "0" ? "expires today" : `expires in ${d.days ?? "a few"} day${d.days === "1" ? "" : "s"}`}. Edit its expiry or make a new key in S3 buckets.`
  if (d.by === "admin") return `${key} ${S3_KEY_WHAT[d.what] ?? "changed"} by an administrator.`
  return `${key} ${S3_KEY_WHAT[d.what] ?? "changed"}${d.ip ? ` from ${d.ip}` : ""}. Revoke it in S3 buckets if it wasn't you.`
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`

// Notifications as sentences, newest first.
async function describe(userId: string, ids?: string[]) {
  const rows = await db
    .select({
      id: notifications.id,
      kind: notifications.kind,
      nodeId: notifications.nodeId,
      count: notifications.count,
      data: notifications.data,
      readAt: notifications.readAt,
      createdAt: notifications.createdAt,
      actor: sql<string | null>`(select coalesce(nullif(name, ''), email)
        from "user" where id = ${notifications.actorId})`,
      name: nodes.name,
      kindOf: nodes.kind,
      parentId: nodes.parentId,
      ownerId: nodes.ownerId,
    })
    .from(notifications)
    .leftJoin(nodes, eq(nodes.id, notifications.nodeId))
    .where(
      and(
        eq(notifications.userId, userId),
        ids ? inArray(notifications.id, ids) : undefined
      )
    )
    .orderBy(desc(notifications.createdAt))
    .limit(50)
  const access = await accessTo(
    userId,
    rows.flatMap((r) => [r.nodeId, r.parentId].filter((x) => x !== null))
  )
  const offers = new Set(
    (
      await db
        .select({ nodeId: ownershipTransfers.nodeId })
        .from(ownershipTransfers)
        .where(eq(ownershipTransfers.toId, userId))
    ).map((o) => o.nodeId)
  )
  return rows.map((r): Notification => {
    const who = r.actor ?? "Someone"
    const item = `“${r.name ?? "an item"}”`
    const d = r.data ?? {}
    const text = {
      shared: `${who} shared ${item} with you as ${d.role ?? "viewer"}`,
      access_changed: `${who} made you ${d.role ?? "viewer"} of ${item}`,
      access_removed: `${who} removed your access to ${d.name ? `“${d.name}”` : item}`,
      file_drop: `${d.uploader || "Someone"} uploaded ${plural(r.count, "file")} to ${item} through ${d.link ? `the link “${d.link}”` : "a link"}`,
      edits: `${who} made ${plural(r.count, "change")} in ${item}`,
      transfer: `${who} wants to make you the owner of ${item}`,
      signup_request: `${d.who ?? who} asked to join Nimbus`,
      service_health: `${SERVICE_LABEL[d.service as Service] ?? "A service"} ${d.state === "up" ? "is working again" : d.state === "warn" ? `needs a look: ${d.detail ?? ""}` : "is down"}`,
      app_password: d.s3
        ? `A new S3 access key “${d.name ?? "unnamed"}” was made for your account${d.ip ? ` from ${d.ip}` : ""}. Revoke it in S3 buckets if it wasn't you.`
        : `A new app password “${d.name ?? "unnamed"}” was made for your account${d.ip ? ` from ${d.ip}` : ""}. Revoke it in Account if it wasn't you.`,
      s3_key: s3KeyText(d),
      git_backup:
        d.event === "expiring"
          ? `The git connection “${d.name ?? "unnamed"}” ${d.days === "0" ? "has expired" : `expires in ${d.days} days`}. Replace its token so backups keep running.`
          : `Git Backup “${d.job ?? "unnamed"}” failed ${d.streak ?? "2"} times in a row${d.error ? `: ${d.error}` : ""}`,
      import_done: `Import “${d.name ?? "unnamed"}” finished: ${d.files ?? "0"} file${d.files === "1" ? "" : "s"} brought into Nimbus${d.skipped && d.skipped !== "0" ? `, ${d.skipped} already there` : ""}`,
      import_failed: `Import “${d.name ?? "unnamed"}” failed ${d.streak ?? "2"} times in a row${d.error ? `: ${d.error}` : ""}`,
      convert_done: d.error ? `Couldn't convert “${d.name ?? "a file"}”: ${d.error}` : `“${d.name ?? "A file"}” is converted${d.to ? ` to ${d.to}` : ""}`,
      backup: `${KIND_LABEL[d.backup as Kind] ?? "A"} backup ${d.event === "stale" ? "hasn't succeeded in a while" : d.event === "warning" ? "finished with a warning" : "failed"}`,
      transfer_download:
        r.count > 1
          ? `Your transfer “${d.title || "Untitled"}” was downloaded ${r.count} times`
          : `${d.who || "Someone"} downloaded your transfer “${d.title || "Untitled"}”`,
      comment:
        r.count > 1
          ? `${r.count} new comments on ${item}`
          : `${who} ${d.what === "mention" ? "mentioned you on" : d.what === "reply" ? "replied on" : "commented on"} ${item}${d.quote ? `: “${d.quote}”` : ""}`,
      album:
        d.what === "added"
          ? `${who} added photos to the album “${d.name ?? "Album"}”`
          : `${who} shared the album “${d.name ?? "Album"}” with you as ${d.role ?? "viewer"}`,
      partner:
        d.what === "accepted"
          ? `${who} accepted your photos${d.back ? " and shared theirs with you" : ""}`
          : `${who} wants to share their photos with you`,
      storage_low: `${r.actor ? `${who} reminded you: your` : "Your"} storage is ${d.percent ?? 90}% full. See what's using it.`,
      phone_backup: `${d.device ?? "Your phone"} hasn't backed up contacts or calendar for 7 days`,
      document_expiring: `“${r.name ?? "A document"}” ${d.what === "expired" ? "has expired" : d.days === "0" ? "expires today" : d.days === "1" ? "expires tomorrow" : `expires in ${d.days ?? "a few"} days`}`,
      registry_token: `A new registry token “${d.name ?? "unnamed"}” was made for your account${d.ip ? ` from ${d.ip}` : ""}. Revoke it in Registry if it wasn't you.`,
      registry_cleanup: `Registry cleanup removed ${d.tags ?? "0"} tag${d.tags === "1" ? "" : "s"}${Number(d.untagged) ? ` and ${d.untagged} untagged image${d.untagged === "1" ? "" : "s"}` : ""} from ${d.name ?? "your namespace"}. They stay in the trash for 7 days.`,
      registry_quota: `Registry storage for ${d.name ?? "your namespace"} is ${d.percent ?? 90}% full. Delete old images or ask an admin for more.`,
      registry_scan: `A registry scan found ${d.critical ?? "some"} critical vulnerabilit${d.critical === "1" ? "y" : "ies"} in ${d.name ?? "an image"}`,
      registry_connection: `The ${d.name ?? "git"} connection ${Number(d.days) > 0 ? `expires in ${d.days} day${d.days === "1" ? "" : "s"}` : "has expired"}. Replace its token in Registry, Access.`,
      registry_build: `Build of ${d.name ?? "an image"} ${d.status === "success" ? "finished" : d.status === "stopped" ? "was stopped to protect the server" : d.status === "cancelled" ? "was cancelled" : "failed"}${d.reason ? `: ${d.reason}` : ""}`,
      registry_mirror:
        d.event === "changed"
          ? `Mirror “${d.name ?? "unnamed"}”: ${d.tags ?? "a tag"} changed upstream and was copied to ${d.target ?? "its repo"}`
          : `Registry ${d.what ?? "mirror"} “${d.name ?? "unnamed"}” failed ${d.streak ?? "2"} times in a row${d.error ? `: ${d.error}` : ""}`,
      server_backup: `Server backup “${d.job ?? "unnamed"}” failed ${d.streak ?? "2"} times in a row${d.error ? `: ${d.error}` : ""}`,
      archive_failed: `Couldn't archive “${d.name ?? "a page"}” ${d.streak ?? "2"} times in a row${d.error ? `: ${d.error}` : ""}`,
      virus_found: `${d.name ? `“${d.name}”` : item} contains a virus${d.virus ? ` (${d.virus})` : ""} and was quarantined`,
      secrets: d.text ?? "Something needs a look in Secrets",
    }[r.kind]
    const seen = r.nodeId ? access.get(r.nodeId) : undefined
    // Opens the file with its comments: in its folder when they can see that, else from Shared.
    const parentSeen = r.parentId ? access.get(r.parentId) : undefined
    const href =
      r.kind === "comment" && seen
        ? `${parentSeen ? `/folders/${r.parentId}` : seen.role === "owner" ? "/" : "/shared"}?open=${r.nodeId}&comments=1`
        : r.kind === "secrets"
        ? (d.href ?? "/secrets")
        : r.kind === "album"
        ? `/photos/albums/${d.album}`
        : r.kind === "partner"
        ? "/account#partner"
        : r.kind === "signup_request"
        ? "/admin/approvals"
        : r.kind === "service_health"
          ? `/admin/system/health#health-${d.service}`
          : r.kind === "backup"
            ? `/admin/system/backups/history?run=${d.run}`
          : r.kind === "app_password"
            ? d.s3
              ? "/buckets"
              : "/account#connect"
          : r.kind === "storage_low"
            ? "/storage"
          : r.kind === "s3_key"
            ? "/buckets?tab=keys"
          : r.kind === "git_backup"
            ? (d.href ?? "/more/github-backup")
          : r.kind === "registry_mirror"
            ? (d.href ?? "/more/registry-tools")
          : r.kind === "import_done" || r.kind === "import_failed"
            ? (d.href ?? "/more/import")
          : r.kind === "convert_done"
            ? "/more/convert"
          : r.kind === "server_backup"
            ? (d.href ?? "/more/server-backup")
          : r.kind === "archive_failed"
            ? `/more/archive/${d.id}`
          : r.kind === "registry_build" || r.kind === "registry_connection"
            ? (d.href ?? "/registry")
          : r.kind === "registry_token" || r.kind === "registry_cleanup" || r.kind === "registry_quota" || r.kind === "registry_scan"
            ? "/registry"
          : r.kind === "phone_backup"
            ? `/account/phone-backup/${d.id}`
          : r.kind === "document_expiring"
            ? `/documents?open=${r.nodeId}`
          : r.kind === "transfer_download"
            ? "/transfers"
          : r.kind === "virus_found"
            ? (d.href ?? "/")
          : !seen
            ? "/shared"
            : r.kindOf === "folder"
              ? `/folders/${r.nodeId}`
              : r.parentId && seen.role === "owner"
                ? `/folders/${r.parentId}`
                : seen.role === "owner"
                  ? "/"
                  : "/shared"
    return {
      id: r.id,
      kind: r.kind,
      text,
      href,
      read: Boolean(r.readAt),
      createdAt: r.createdAt.toISOString(),
      nodeId: r.nodeId,
      pending: r.kind === "transfer" && offers.has(r.nodeId!),
    }
  })
}

export const listNotifications = (userId: string) => describe(userId)

export async function unreadCount(userId: string) {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(notifications)
    .where(and(eq(notifications.userId, userId), isNull(notifications.readAt)))
  return row?.n ?? 0
}

// Where each kind of notification goes; both channels are on until turned off.
export async function channelPrefs(userId: string) {
  const rows = await db
    .select({
      kind: notificationPrefs.kind,
      email: notificationPrefs.email,
      bell: notificationPrefs.bell,
    })
    .from(notificationPrefs)
    .where(eq(notificationPrefs.userId, userId))
  const by = new Map(rows.map((r) => [r.kind, r]))
  return NOTIFICATION_KINDS.map((kind) => ({
    kind,
    email: by.get(kind)?.email ?? true,
    bell: by.get(kind)?.bell ?? true,
  }))
}
