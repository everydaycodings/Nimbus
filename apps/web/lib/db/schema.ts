import { sql } from "drizzle-orm"
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
  vector,
  type AnyPgColumn,
} from "drizzle-orm/pg-core"

import { session, user } from "./auth-schema"
import type {
  Checks,
  Diff,
  Fingerprint,
  Kind,
  Provider,
  Retention,
  RunStatus,
  Trigger,
} from "../backup-rules"
import type { CorsRule, LifecycleRule, LifecycleRun } from "../s3api/bucket-config"
import type { ActivityType } from "../activity-rules"
import type { Outcome, Service } from "../health-rules"
import type { PasswordPolicy } from "../password-policy"
import type { Policy } from "../registry/rules"

export * from "./auth-schema"

// ponytail: random uuidv4 keys fragment indexes at scale; switch to uuidv7() on Postgres 18
const id = () => uuid("id").primaryKey().defaultRandom()
const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow()

// Vault keys never reach the server in the clear: the browser wraps the vault key
// with an Argon2id key from the passphrase (salt, kdf_iterations = t, kdf_memory = m
// in KiB) and again with a key from the recovery code. See lib/vault-crypto.ts.
export const vaults = pgTable(
  "vaults",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    salt: text("salt").notNull(),
    wrappedKey: text("wrapped_key").notNull(),
    kdfIterations: integer("kdf_iterations").notNull(),
    kdfMemory: integer("kdf_memory").notNull(),
    recoveryWrappedKey: text("recovery_wrapped_key").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("vaults_owner_id_idx").on(t.ownerId)]
)

export const nodeKind = pgEnum("node_kind", ["file", "folder"])

// Files and folders share one tree. parent_id null means the owner's root.
// Trashing stamps trashed_at on a node and every untrashed descendant with one
// timestamp, so "not trashed" is a plain column check and restore can undo exactly
// that trash. Names are unique per folder, ignoring case, among untrashed nodes.
export const nodes = pgTable(
  "nodes",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    parentId: uuid("parent_id").references((): AnyPgColumn => nodes.id, {
      onDelete: "cascade",
    }),
    vaultId: uuid("vault_id").references(() => vaults.id, {
      onDelete: "cascade",
    }),
    kind: nodeKind("kind").notNull(),
    name: text("name").notNull(),
    // Vault items: an HMAC of the lowercased name under a vault-derived key,
    // so same-named items in one folder can be refused without reading names.
    nameTag: text("name_tag"),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    mime: text("mime"),
    s3Key: text("s3_key"),
    // The version a file shows and downloads. s3_key, size and mime mirror it.
    currentVersionId: uuid("current_version_id").references(
      (): AnyPgColumn => fileVersions.id,
      { onDelete: "set null" }
    ),
    // Off: people it's shared with as editors can't share it (or anything inside) further.
    allowReshare: boolean("allow_reshare").notNull().default(true),
    trashedAt: timestamp("trashed_at", { withTimezone: true }),
    // Folders the app makes itself: "camera" | "phone_backup" | "partner" | "documents". Null for the rest.
    systemKind: text("system_kind"),
    // A Live Photo's video: the still it belongs to (the Photos timeline shows the still only).
    liveOfId: uuid("live_of_id").references((): AnyPgColumn => nodes.id, { onDelete: "set null" }),
    // A stack of near-identical photos (RAW+JPEG, burst, look-alikes, or made by hand): the Photos timeline shows its cover.
    // stackOptOut: someone unstacked it, so the worker doesn't group it again.
    stackId: uuid("stack_id").references((): AnyPgColumn => stacks.id, { onDelete: "set null" }),
    stackOptOut: boolean("stack_opt_out").notNull().default(false),
    // External library (P4): set on the library's folder and everything inside. Read-only; the scanner
    // (lib/libraries.ts) keeps these rows in step with the disk. libSeen is the scan generation that last saw it;
    // offlineAt is set when a scan no longer finds it.
    libraryId: uuid("library_id").references((): AnyPgColumn => libraries.id, { onDelete: "cascade" }),
    libSeen: integer("lib_seen"),
    offlineAt: timestamp("offline_at", { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("nodes_live_of_idx").on(t.liveOfId).where(sql`${t.liveOfId} is not null`),
    index("nodes_stack_idx").on(t.stackId).where(sql`${t.stackId} is not null`),
    index("nodes_library_id_idx")
      .on(t.libraryId)
      .where(sql`${t.libraryId} is not null`),
    // The library scanner looks its files up by lib: key.
    index("nodes_library_s3_key_idx")
      .on(t.libraryId, t.s3Key)
      .where(sql`${t.libraryId} is not null`),
    index("nodes_offline_at_idx")
      .on(t.offlineAt)
      .where(sql`${t.offlineAt} is not null`),
    index("nodes_owner_parent_idx").on(t.ownerId, t.parentId),
    index("nodes_parent_id_idx").on(t.parentId),
    index("nodes_vault_id_idx").on(t.vaultId),
    index("nodes_owner_trashed_idx")
      .on(t.ownerId)
      .where(sql`${t.trashedAt} is not null`),
    uniqueIndex("nodes_unique_name_idx")
      .on(
        t.ownerId,
        sql`coalesce(${t.parentId}, '00000000-0000-0000-0000-000000000000')`,
        sql`lower(${t.name})`
      )
      .where(sql`${t.trashedAt} is null`),
    uniqueIndex("nodes_vault_name_idx")
      .on(
        t.vaultId,
        sql`coalesce(${t.parentId}, '00000000-0000-0000-0000-000000000000')`,
        t.nameTag
      )
      .where(sql`${t.trashedAt} is null and ${t.nameTag} is not null`),
    index("nodes_owner_updated_idx").on(t.ownerId, t.updatedAt),
    // Name search (pg_trgm): substring and typo-tolerant matches.
    index("nodes_name_trgm_idx").using(
      "gin",
      sql`lower(${t.name}) gin_trgm_ops`
    ),
    check(
      "nodes_file_has_key",
      sql`(${t.kind} = 'folder') = (${t.s3Key} is null)`
    ),
    check("nodes_name_not_blank", sql`length(trim(${t.name})) > 0`),
  ]
)

// An external library: a folder on the server's disk (under LIBRARIES_ROOT) shown read-only in its owner's
// Files and Photos. `dir` is the folder's name under LIBRARIES_ROOT. scanGen counts scans; progress and errors
// are what Admin → Storage → Libraries shows.
export const libraries = pgTable("libraries", {
  id: id(),
  name: text("name").notNull(),
  dir: text("dir").notNull(),
  ownerId: text("owner_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  rootNodeId: uuid("root_node_id"),
  albumPerFolder: boolean("album_per_folder").notNull().default(false),
  scanGen: integer("scan_gen").notNull().default(0),
  lastScanAt: timestamp("last_scan_at", { withTimezone: true }),
  progress: jsonb("progress").$type<{ state: "idle" | "scanning"; seen: number; total: number | null; at: number } | null>(),
  errors: jsonb("errors").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  createdAt: createdAt(),
})

// Every upload of a file. The newest row is the current version, which nodes
// mirrors in s3_key/size/mime. Restore copies an old row to the top, so two rows
// can share an s3_key; an object is deleted only once no row points at it.
export const fileVersions = pgTable(
  "file_versions",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    s3Key: text("s3_key").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    mime: text("mime"),
    // The tus upload id, so finishing the same upload twice is a no-op.
    uploadId: text("upload_id").unique(),
    uploadedBy: text("uploaded_by").references(() => user.id, {
      onDelete: "set null",
    }),
    // Uploads through a file-drop link: the link, and the name the uploader gave.
    viaShareId: uuid("via_share_id").references((): AnyPgColumn => shares.id, {
      onDelete: "set null",
    }),
    uploaderLabel: text("uploader_label"),
    // v1, v2, … per file. Stays put when other versions are deleted.
    number: integer("number").notNull(),
    note: text("note"),
    // Kept forever: automatic pruning skips it.
    keep: boolean("keep").notNull().default(false),
    // Thumbnail at thumbs/<s3Key>.webp: null until tried, "" when the browser
    // couldn't make one, otherwise a revision that changes when it's replaced.
    thumb: text("thumb"),
    // Vault files: the file's key, wrapped by the vault key. Null outside vaults.
    encKey: text("enc_key"),
    // SHA-256 (hex) the browser computed while uploading, for spotting duplicates.
    // Null when unknown (resumed uploads, WebDAV, vaults).
    sha256: text("sha256"),
    // S3 ETag without quotes: the MD5 (hex) of the bytes, or "<md5>-<parts>" for
    // a multipart upload. Null until known (the worker fills it for bucket files).
    etag: text("etag"),
    // S3 object metadata: the Content-Type the client sent, its x-amz-meta-* headers, and
    // Cache-Control, Content-Disposition, Content-Encoding, Content-Language, Expires.
    meta: jsonb("meta").$type<{ contentType?: string; user?: Record<string, string>; headers?: Record<string, string> }>(),
    // Photos and videos: when it was taken (EXIF), else its upload time. The
    // worker fills it in; null means not looked at yet (the timeline then uses createdAt).
    takenAt: timestamp("taken_at", { withTimezone: true }),
    // Photos: where (EXIF GPS, owner-only), pixel size, and the smart groups the
    // worker found (null: not decided yet, empty: none). gpsChecked marks versions
    // the worker has read these from, since takenAt is set before it gets here.
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    width: integer("width"),
    height: integer("height"),
    gpsChecked: boolean("gps_checked").notNull().default(false),
    // Phase P2: the UTC offset the picture was taken in (minutes), a 1-5 rating, a description, where each
    // effective value (takenAt, lat/lng, rating) came from ("exif" < "xmp" < "sidecar" < "user"; see
    // @nimbus/shared/photo-meta mayOverwrite), whether its .xmp sibling was looked for, and the geoPlaces row
    // nearest its GPS (0: none within range, null: not looked up yet).
    tzOffset: integer("tz_offset"),
    rating: smallint("rating"),
    description: text("description"),
    dateSource: text("date_source"),
    gpsSource: text("gps_source"),
    ratingSource: text("rating_source"),
    // Who set the description: "user" once edited (a clear stays cleared), else the first source that filled it.
    descriptionSource: text("description_source"),
    xmpChecked: boolean("xmp_checked").notNull().default(false),
    placeId: integer("place_id"),
    // Phase P3: the Apple ContentIdentifier ('' = looked, none; null = not looked yet), a burst id, the length of a
    // short video in ms, and the Motion Photo clip taken out of a still ("motion/<s3Key>.mp4"; '' = looked, none).
    contentId: text("content_id"),
    burstId: text("burst_id"),
    durationMs: integer("duration_ms"),
    motionKey: text("motion_key"),
    // The worker has looked for a stack around this photo.
    stackChecked: boolean("stack_checked").notNull().default(false),
    smart: text("smart").array(),
    // Phase 20: what the AI service has handled for this version: "faces" and
    // "clip:<model>". A version without the mark is in that feature's backlog.
    mlDone: text("ml_done").array().notNull().default(sql`'{}'::text[]`),
    // Virus scan (ClamAV): null = not scanned yet, else clean | infected | unscannable | too_big | skipped.
    scanState: text("scan_state").$type<"clean" | "infected" | "unscannable" | "too_big" | "skipped">(),
    scanVirus: text("scan_virus"),
    scannedAt: timestamp("scanned_at", { withTimezone: true }),
    // Library files: the disk file's modified time (ms since the epoch), to see when it changed.
    srcMtime: bigint("src_mtime", { mode: "number" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("file_versions_node_number_idx").on(t.nodeId, t.number),
    index("file_versions_node_id_idx").on(t.nodeId),
    index("file_versions_s3_key_idx").on(t.s3Key),
    index("file_versions_sha256_idx")
      .on(t.sha256)
      .where(sql`${t.sha256} is not null`),
    index("file_versions_via_share_idx")
      .on(t.viaShareId)
      .where(sql`${t.viaShareId} is not null`),
    // Neighbours in time and burst members, for the stack sweep.
    index("file_versions_taken_idx").on(t.takenAt),
    index("file_versions_burst_idx")
      .on(t.burstId)
      .where(sql`${t.burstId} is not null`),
    index("file_versions_infected_idx")
      .on(t.scannedAt)
      .where(sql`${t.scanState} = 'infected'`),
    // The worker's .xmp and place-name sweeps, newest first over only what is left to do.
    index("file_versions_xmp_todo_idx")
      .on(t.createdAt.desc())
      .where(sql`${t.xmpChecked} = false`),
    index("file_versions_geocode_todo_idx")
      .on(t.createdAt.desc())
      .where(sql`${t.placeId} is null and ${t.lat} is not null`),
  ]
)

// Photos grouped under one cover in the timeline. Members are nodes.stack_id.
export const stacks = pgTable("stacks", {
  id: id(),
  ownerId: text("owner_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  coverNodeId: uuid("cover_node_id").references((): AnyPgColumn => nodes.id, { onDelete: "set null" }),
  kind: text("kind").$type<"raw" | "burst" | "similar" | "manual">().notNull(),
  createdAt: createdAt(),
})

// GeoNames cities1000 (places of 1,000+ people), loaded by scripts/geonames.ts. id is the geonameid.
export const geoPlaces = pgTable(
  "geo_places",
  {
    id: integer("id").primaryKey(),
    name: text("name").notNull(),
    admin1: text("admin1"),
    country: text("country").notNull(),
    cc: text("cc").notNull(),
    lat: real("lat").notNull(),
    lng: real("lng").notNull(),
    population: integer("population").notNull().default(0),
  },
  (t) => [index("geo_places_lat_lng_idx").on(t.lat, t.lng)]
)

export const TAG_COLORS = [
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
  "teal",
  "indigo",
  "brown",
  "gray",
] as const
export type TagColor = (typeof TAG_COLORS)[number]

// Personal colored labels, like Finder tags. Only their owner sees them, on their
// own files and on files shared with them.
export const tags = pgTable(
  "tags",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color").$type<TagColor>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("tags_owner_name_idx").on(t.ownerId, sql`lower(${t.name})`),
    check("tags_name_not_blank", sql`length(trim(${t.name})) > 0`),
    check(
      "tags_color_check",
      sql`${t.color} in ('red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'teal', 'indigo', 'brown', 'gray')`
    ),
  ]
)

export const nodeTags = pgTable(
  "node_tags",
  {
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.nodeId, t.tagId] }),
    index("node_tags_tag_id_idx").on(t.tagId),
  ]
)

export const shareRole = pgEnum("share_role", ["viewer", "editor"])

// A share is one of: a member (grantee_id), an email invite for someone without
// an account yet (grantee_email, bound to grantee_id when they sign up), or a
// public link (token). Shares are inherited by everything inside a folder; the
// highest role on any ancestor wins.
export const shares = pgTable(
  "shares",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    granteeId: text("grantee_id").references(() => user.id, {
      onDelete: "cascade",
    }),
    granteeEmail: text("grantee_email"),
    token: text("token").unique(),
    role: shareRole("role").notNull().default("viewer"),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Links only from here on.
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    name: text("name"),
    passwordHash: text("password_hash"),
    // Bumped when the password changes, so old unlock cookies stop working.
    pwRev: integer("pw_rev").notNull().default(0),
    allowView: boolean("allow_view").notNull().default(true),
    allowDownload: boolean("allow_download").notNull().default(true),
    allowUpload: boolean("allow_upload").notNull().default(false),
    // Total bytes a file-drop link takes in. Null: only the owner's quota.
    uploadCapBytes: bigint("upload_cap_bytes", { mode: "number" }),
    // File requests: what visitors read, what they must give, what they may send.
    instructions: text("instructions"),
    requireEmail: boolean("require_email").notNull().default(false),
    perVisitorFolder: boolean("per_visitor_folder").notNull().default(false),
    maxFileBytes: bigint("max_file_bytes", { mode: "number" }),
    maxFiles: integer("max_files"),
    // Categories (images, pdf, docs, video, audio) and ".ext" entries. Null: any.
    allowedTypes: text("allowed_types").array(),
    viewCount: integer("view_count").notNull().default(0),
    downloadCount: integer("download_count").notNull().default(0),
    lastOpenedAt: timestamp("last_opened_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("shares_node_id_idx").on(t.nodeId),
    index("shares_grantee_id_idx").on(t.granteeId),
    index("shares_created_by_idx").on(t.createdBy),
    uniqueIndex("shares_node_grantee_idx")
      .on(t.nodeId, t.granteeId)
      .where(sql`${t.granteeId} is not null`),
    uniqueIndex("shares_node_email_idx")
      .on(t.nodeId, sql`lower(${t.granteeEmail})`)
      .where(sql`${t.granteeEmail} is not null`),
    index("shares_grantee_email_idx")
      .on(sql`lower(${t.granteeEmail})`)
      .where(sql`${t.granteeEmail} is not null`),
    check(
      "shares_has_target",
      sql`${t.granteeId} is not null or ${t.token} is not null or ${t.granteeEmail} is not null`
    ),
  ]
)

// Every visit, download, upload and wrong password on a public link. Kept 90
// days (pruned with the trash). Also rate-limits unlocks and drops per IP.
export const linkEvents = pgTable(
  "link_events",
  {
    id: id(),
    shareId: uuid("share_id")
      .notNull()
      .references(() => shares.id, { onDelete: "cascade" }),
    kind: text("kind")
      .$type<"view" | "download" | "upload" | "unlock_fail" | "confirm">()
      .notNull(),
    ip: text("ip"),
    ua: text("ua"),
    // What was downloaded or uploaded.
    detail: text("detail"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("link_events_share_at_idx").on(t.shareId, t.at),
    index("link_events_ip_kind_at_idx").on(t.ip, t.kind, t.at),
  ]
)

// Who changed a file or folder: uploads, new versions, renames, moves, share changes, trash and restore.
// Views and downloads aren't recorded. Pruned by settings.activityRetentionDays.
export const activity = pgTable(
  "activity",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    // Null for a drop through a public link, or once the account is gone.
    actorId: text("actor_id").references(() => user.id, { onDelete: "set null" }),
    type: text("type").$type<ActivityType>().notNull(),
    // "old name" for a rename, "Ana as editor" for a share, and so on.
    detail: text("detail"),
    // What a rename or move changed from, for Restore to a point in time. Null before phase 17.
    fromName: text("from_name"),
    fromParentId: uuid("from_parent_id"),
    // A Restore to a point in time row: which one, for its Undo button. Points at point_restores,
    // declared further down, so it's a plain column.
    restoreId: uuid("restore_id"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("activity_node_at_idx").on(t.nodeId, t.at),
    index("activity_at_idx").on(t.at),
  ]
)

export const AUTH_EVENT_KINDS = [
  "added",
  "switched",
  "signed_out",
  "saved_login_used",
  "device_linked",
] as const
export type AuthEventKind = (typeof AUTH_EVENT_KINDS)[number]

// Account switching on a shared browser, shown on the admin member page. Kept
// 90 days (pruned with link events).
export const authEvents = pgTable(
  "auth_events",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").$type<AuthEventKind>().notNull(),
    ip: text("ip"),
    ua: text("ua"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("auth_events_user_at_idx").on(t.userId, t.at)]
)

// One-time QR and short-code sign-ins for phones (lib/device-link.ts). Secrets
// are stored hashed; a row lasts minutes.
export const deviceLinks = pgTable(
  "device_links",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    codeHash: text("code_hash").notNull().unique(),
    pollHash: text("poll_hash").unique(),
    status: text("status")
      .$type<"waiting" | "pending-approval" | "approved" | "denied" | "used">()
      .notNull()
      .default("waiting"),
    deviceName: text("device_name"),
    ip: text("ip"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("device_links_user_idx").on(t.userId)]
)

// What admins did: role and status changes, recovery, vault deletes, settings.
// Names are copied so the log still reads after an account is deleted. Kept a year.
export const auditEvents = pgTable(
  "audit_events",
  {
    id: id(),
    actorId: text("actor_id").references(() => user.id, {
      onDelete: "set null",
    }),
    actorName: text("actor_name").notNull(),
    action: text("action").notNull(),
    targetId: text("target_id").references(() => user.id, {
      onDelete: "set null",
    }),
    targetName: text("target_name"),
    detail: text("detail"),
    // Secrets events: the project and environment name, and where the request came from.
    projectId: uuid("project_id"),
    env: text("env"),
    ip: text("ip"),
    device: text("device"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("audit_events_at_idx").on(t.at),
    index("audit_events_project_at_idx").on(t.projectId, t.at),
    index("audit_events_target_at_idx").on(t.targetId, t.at),
  ]
)

// "Save your login info" on one browser: the cookie nimbus_saved_<id> holds a
// secret whose SHA-256 is stored here. Works for 90 days after its last use,
// and only while it's newer than the account's last password change.
export const savedLogins = pgTable(
  "saved_logins",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    secretHash: text("secret_hash").notNull(),
    ua: text("ua"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("saved_logins_user_idx").on(t.userId)]
)

// WebDAV sign-in, one per device. The token is 32 random bytes shown once; only
// its SHA-256 is kept. Stops working 90 days after its last use.
export const appPasswords = pgTable(
  "app_passwords",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    scope: text("scope").$type<"rw" | "ro">().notNull(),
    hash: text("hash").notNull().unique(),
    lastFour: text("last_four").notNull(),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    lastIp: text("last_ip"),
  },
  (t) => [
    index("app_passwords_user_idx").on(t.userId),
    check("app_passwords_scope_check", sql`${t.scope} in ('rw', 'ro')`),
  ]
)

// Where the Android app wants its pushes: a UnifiedPush endpoint is a plain URL
// the server POSTs to. One row per endpoint; registering again moves it.
export const pushEndpoints = pgTable(
  "push_endpoints",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull().unique(),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [index("push_endpoints_user_idx").on(t.userId)]
)

// Stars are per person, so shared items can be starred too.
export const stars = pgTable(
  "stars",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.nodeId] }),
    index("stars_node_id_idx").on(t.nodeId),
  ]
)

// "Add shortcut to My files": something shared with you, shown in your root.
export const shortcuts = pgTable(
  "shortcuts",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.nodeId] }),
    index("shortcuts_node_id_idx").on(t.nodeId),
  ]
)

// Ownership waits for the new owner to accept. One pending transfer per item.
export const ownershipTransfers = pgTable("ownership_transfers", {
  nodeId: uuid("node_id")
    .primaryKey()
    .references(() => nodes.id, { onDelete: "cascade" }),
  fromId: text("from_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  toId: text("to_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
})

export const NOTIFICATION_KINDS = [
  "shared",
  "access_changed",
  "access_removed",
  "file_drop",
  "edits",
  "transfer",
  // Someone downloaded a Transfer you sent (labelled "Transfers").
  "transfer_download",
  // A new thread on your file, a reply in a thread you're in, or an @mention.
  "comment",
  // Photos shared with you in an album, or added to one (folded hourly); and partner sharing.
  "album",
  "partner",
  "signup_request",
  "service_health",
  "backup",
  "app_password",
  "storage_low",
  // A phone has had no new contacts or calendar copy for 7 days.
  "phone_backup",
  // Secrets: change requests, access requests, rotation and token expiry, being added to a project.
  "secrets",
  // A document's expiry or due date is coming up (Documents).
  "document_expiring",
  // A new container registry token was made for your account.
  "registry_token",
  // Registry: a cleanup policy removed tags, a namespace is nearly out of registry storage, a scan found something (R3).
  "registry_cleanup",
  "registry_quota",
  "registry_scan",
  // An image build finished (R5): failed, stopped to protect the server, or succeeded for a manual or CLI build.
  "registry_build",
  // A saved git connection's token or key expires within 7 days (or already has).
  "registry_connection",
  // S3 access keys: made, rotated, edited, disabled, due for rotation, or about to expire.
  "s3_key",
  // Git Backup (/more/github-backup): 2+ failed runs in a row, or a connection token expiring.
  "git_backup",
  // Registry Cleanup & Mirror (/more/registry-tools): an upstream tag changed, or a rule or mirror failed twice in a row.
  "registry_mirror",
  // A conversion finished or failed (/more/convert).
  "convert_done",
  // Cloud Import (/more/import): the first import finished, or a scheduled pull failed twice in a row.
  "import_done",
  "import_failed",
  // A saved page failed to capture twice in a row (/more/archive).
  "archive_failed",
  // Server Backup (/more/server-backup): 2+ failed runs in a row.
  "server_backup",
  // ClamAV found a virus in a file (the owner and admins).
  "virus_found",
] as const
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number]
// Only admins get these, so only admins see their settings.
export const ADMIN_KINDS: NotificationKind[] = [
  "signup_request",
  "service_health",
  "backup",
]

// The bell. Edits in a shared folder fold into one unread row per folder per
// hour (`count` goes up) so a big upload is one notification, not hundreds.
export const notifications = pgTable(
  "notifications",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").$type<NotificationKind>().notNull(),
    nodeId: uuid("node_id").references(() => nodes.id, {
      onDelete: "cascade",
    }),
    actorId: text("actor_id").references(() => user.id, {
      onDelete: "set null",
    }),
    count: integer("count").notNull().default(1),
    // Kind-specific text bits: the role given, the uploader's name, …
    data: jsonb("data").$type<Record<string, string>>(),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("notifications_user_created_idx").on(t.userId, t.createdAt),
    index("notifications_user_unread_idx")
      .on(t.userId)
      .where(sql`${t.readAt} is null`),
  ]
)

// Email on or off per kind. No row: on.
export const notificationPrefs = pgTable(
  "notification_prefs",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").$type<NotificationKind>().notNull(),
    email: boolean("email").notNull(),
    bell: boolean("bell").notNull().default(true),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind] })]
)

export const SIGNUP_MODES = ["approval", "invite", "open", "closed"] as const
export type SignupMode = (typeof SIGNUP_MODES)[number]

// The bottom-right corner belongs to the upload panel.
export const TOAST_POSITIONS = [
  "top-left",
  "top-center",
  "top-right",
  "bottom-left",
  "bottom-center",
] as const
export type ToastPosition = (typeof TOAST_POSITIONS)[number]

export const EMAIL_TRANSPORTS = ["none", "smtp", "resend"] as const
export type EmailTransport = (typeof EMAIL_TRANSPORTS)[number]

// One row of instance-wide settings. The boolean key pins it to a single row.
export const settings = pgTable(
  "settings",
  {
    id: boolean("id").primaryKey().default(true),
    signupMode: text("signup_mode")
      .$type<SignupMode>()
      .notNull()
      .default("approval"),
    trustedDomains: text("trusted_domains").array().notNull().default([]),
    // Password accounts must turn on two-factor before they can use the app.
    require2fa: boolean("require_2fa").notNull().default(false),
    // Passkeys (sign-in and two-factor). They also need HTTPS and a domain name.
    passkeysEnabled: boolean("passkeys_enabled").notNull().default(true),
    // Everyone must add a passkey before they can use the app.
    requirePasskey: boolean("require_passkey").notNull().default(false),
    // Email, used when no EMAIL_TRANSPORT is set in env. Secrets are sealed by lib/crypto.
    emailTransport: text("email_transport")
      .$type<EmailTransport>()
      .notNull()
      .default("none"),
    emailFrom: text("email_from"),
    smtpHost: text("smtp_host"),
    smtpPort: integer("smtp_port"),
    smtpSecure: boolean("smtp_secure").notNull().default(false),
    smtpUser: text("smtp_user"),
    smtpPassword: text("smtp_password"),
    resendApiKey: text("resend_api_key"),
    // Trashed items older than this are deleted for good. Null keeps them until emptied.
    trashRetentionDays: integer("trash_retention_days"),
    // Activity feed events older than this are deleted. Null keeps them.
    activityRetentionDays: integer("activity_retention_days").default(90),
    // Uploads. Null means no limit.
    maxUploadBytes: bigint("max_upload_bytes", { mode: "number" }),
    // Web uploader speed cap per member, bytes a second. Null: no cap.
    uploadSpeedBytes: bigint("upload_speed_bytes", { mode: "number" }),
    // Storage each member gets unless they have their own. Null: unlimited.
    defaultQuotaBytes: bigint("default_quota_bytes", { mode: "number" }),
    // Largest PDF the PDF tools open for editing (Phase 18).
    maxPdfEditBytes: bigint("max_pdf_edit_bytes", { mode: "number" }).notNull().default(104857600),
    // Lowercase, without the dot.
    blockedExtensions: text("blocked_extensions").array().notNull().default([]),
    versionKeepLast: integer("version_keep_last"),
    versionMaxAgeDays: integer("version_max_age_days"),
    // Collabora (WOPI) server the browser can reach, e.g. http://localhost:9980. Null: off.
    officeUrl: text("office_url"),
    // Public links.
    publicLinksEnabled: boolean("public_links_enabled").notNull().default(true),
    maxLinkDays: integer("max_link_days"),
    requireLinkPassword: boolean("require_link_password")
      .notNull()
      .default(false),
    // Transfer (send copies of files by link or email) and Vault share links.
    transfersEnabled: boolean("transfers_enabled").notNull().default(true),
    vaultLinksEnabled: boolean("vault_links_enabled").notNull().default(true),
    // Longest a transfer may last, in days (the picker offers 1/7/30 up to this). Null: 30.
    transferMaxDays: integer("transfer_max_days"),
    // Biggest transfer, in bytes. Null: only the sender's quota.
    transferMaxBytes: bigint("transfer_max_bytes", { mode: "number" }),
    // Tesseract languages for reading text in images, joined with "+".
    ocrLangs: text("ocr_langs").notNull().default("eng"),
    // What the worker reads text from (Phase 19): off, images, images_pdfs or all.
    ocrMode: text("ocr_mode")
      .$type<"off" | "images" | "images_pdfs" | "all">()
      .notNull()
      .default("all"),
    // Video text is read from the first this-many minutes.
    ocrVideoMaxMin: integer("ocr_video_max_min").notNull().default(120),
    // {lang: "ready" | "failed: reason"}, written by the worker's language download.
    ocrLangStatus: jsonb("ocr_lang_status")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    // Phase 20, the optional nimbus-ml service. Empty URL: use the ML_URL env.
    mlUrl: text("ml_url").notNull().default(""),
    mlSpeech: boolean("ml_speech").notNull().default(false),
    mlClip: boolean("ml_clip").notNull().default(false),
    mlFaces: boolean("ml_faces").notNull().default(false),
    whisperModel: text("whisper_model").notNull().default("base"),
    clipModel: text("clip_model").notNull().default("vitb32"),
    // Faces for members who haven't chosen: on (opt-out) or off (opt-in).
    facesDefault: boolean("faces_default").notNull().default(false),
    aiAccess: text("ai_access")
      .$type<"everyone" | "chosen">()
      .notNull()
      .default("everyone"),
    // Vaults. Off stops new vaults; existing ones keep working. Null cap: no limit.
    vaultsEnabled: boolean("vaults_enabled").notNull().default(true),
    maxVaultsPerMember: integer("max_vaults_per_member"),
    // Secrets (env keys and values). Null caps: no limit.
    secretsEnabled: boolean("secrets_enabled").notNull().default(true),
    maxSecretProjectsPerMember: integer("max_secret_projects_per_member"),
    maxSecretsPerProject: integer("max_secrets_per_project"),
    // Machine tokens (nms_) and the CLI (nmu_ sign-in, downloads). Off refuses them; nothing is deleted.
    secretTokensEnabled: boolean("secret_tokens_enabled").notNull().default(true),
    secretCliEnabled: boolean("secret_cli_enabled").notNull().default(true),
    // Secrets governance (S3). Null limits: none.
    secretSharesEnabled: boolean("secret_shares_enabled").notNull().default(true),
    secretRequire2fa: boolean("secret_require_2fa").notNull().default(false),
    secretMaxIdleMinutes: integer("secret_max_idle_minutes"),
    secretUnlockMaxHours: integer("secret_unlock_max_hours"),
    secretTrashDays: integer("secret_trash_days"),
    // Secrets S6b: scan uploaded text files for leaked keys; check passwords against Have I Been Pwned.
    secretLeakScan: boolean("secret_leak_scan").notNull().default(true),
    secretHibp: boolean("secret_hibp").notNull().default(true),
    // Domain watch may probe loopback, private and link-local addresses (off: public hosts only).
    secretAllowPrivate: boolean("secret_allow_private").notNull().default(false),
    // Documents section: off hides it; docsMl lets nimbus-ml (CLIP) hint the type of scanned images.
    documentsEnabled: boolean("documents_enabled").notNull().default(true),
    // More tools (/more). Git Backup: off hides it and stops runs; nothing is deleted.
    gitBackupEnabled: boolean("git_backup_enabled").notNull().default(true),
    gitBackupMinInterval: integer("git_backup_min_interval").notNull().default(15),
    gitBackupConcurrency: integer("git_backup_concurrency").notNull().default(2),
    cleanupToolEnabled: boolean("cleanup_tool_enabled").notNull().default(true),
    registryToolsEnabled: boolean("registry_tools_enabled").notNull().default(true),
    // Website Archiver (/more/archive). The browser is a CDP websocket URL (ws://browser:3000?token=…); empty = the tool says it needs the browser service.
    archiverToolEnabled: boolean("archiver_tool_enabled").notNull().default(true),
    archiverBrowserUrl: text("archiver_browser_url"),
    // Media Converter (/more/convert). maxBytes/maxSeconds null = no cap; dailyMinutes is per member, 0 = unlimited; hwaccel: off | vaapi | nvenc.
    convertToolEnabled: boolean("convert_tool_enabled").notNull().default(true),
    convertConcurrency: integer("convert_concurrency").notNull().default(1),
    convertMaxBytes: bigint("convert_max_bytes", { mode: "number" }),
    convertMaxSeconds: integer("convert_max_seconds"),
    convertDailyMinutes: integer("convert_daily_minutes").notNull().default(0),
    // Replaced by hwaccel below; kept so old rows and the migration still have it.
    convertHwaccel: text("convert_hwaccel").$type<"off" | "vaapi" | "nvenc">().notNull().default("off"),
    // Instance-wide hardware video encoding (Admin → System): video copies, converter, thumbnails. hwaccelError: the last hardware failure (stderr tail), null when it works.
    hwaccel: text("hwaccel").$type<"off" | "vaapi" | "nvenc" | "qsv">().notNull().default("off"),
    hwaccelError: text("hwaccel_error"),
    // "Connect GitHub" OAuth app; the button shows only when both are set. Secret sealed by lib/crypto.
    githubOauthClientId: text("github_oauth_client_id"),
    githubOauthClientSecret: text("github_oauth_client_secret"),
    // Cloud Import (/more/import): off hides it and stops runs. OAuth apps for the cloud sources (secrets sealed by lib/crypto); a source's button shows only when both are set.
    importToolEnabled: boolean("import_tool_enabled").notNull().default(true),
    importGoogleClientId: text("import_google_client_id"),
    importGoogleClientSecret: text("import_google_client_secret"),
    importDropboxClientId: text("import_dropbox_client_id"),
    importDropboxClientSecret: text("import_dropbox_client_secret"),
    importOnedriveClientId: text("import_onedrive_client_id"),
    importOnedriveClientSecret: text("import_onedrive_client_secret"),
    // Server Backup (/more/server-backup): off hides it and stops runs; members off = admins only.
    serverBackupEnabled: boolean("server_backup_enabled").notNull().default(true),
    serverBackupMembers: boolean("server_backup_members").notNull().default(true),
    serverBackupMinInterval: integer("server_backup_min_interval").notNull().default(60),
    docsMl: boolean("docs_ml").notNull().default(true),
    // Where action messages (toasts) appear for everyone.
    toastPosition: text("toast_position")
      .$type<ToastPosition>()
      .notNull()
      .default("bottom-center"),
    // Several accounts signed in on one browser, switched from the account menu.
    multiAccount: boolean("multi_account").notNull().default(true),
    maxAccounts: integer("max_accounts").notNull().default(5),
    // One-tap "saved login info" on the sign-in page; owners and admins only
    // get it when the second switch is on.
    savedLogins: boolean("saved_logins").notNull().default(true),
    savedLoginsAdmins: boolean("saved_logins_admins").notNull().default(false),
    // Signing in phones by QR or short code from Account (lib/device-link.ts).
    deviceLinks: boolean("device_links").notNull().default(true),
    // Mounting files over WebDAV at /dav with app passwords.
    webdav: boolean("webdav").notNull().default(true),
    // The S3-compatible API (scripts/s3.ts, only when setup turned it on: S3API_DOMAIN).
    s3Api: boolean("s3_api").notNull().default(true),
    // Requests per second each S3 access key may make; null means no limit.
    s3RpsLimit: integer("s3_rps_limit"),
    // Members may turn on public read (/_public/<id>/) for a bucket.
    s3PublicAllowed: boolean("s3_public_allowed").notNull().default(false),
    // Size limit for buckets without their own; null means none.
    s3DefaultQuota: bigint("s3_default_quota", { mode: "number" }),
    // The container registry (scripts/registry.ts, only when setup turned it on: REGISTRY_DOMAIN).
    registry: boolean("registry").notNull().default(true),
    // Repos owners may mark public (anonymous pull). Off hides that option server-wide.
    registryPublic: boolean("registry_public").notNull().default(true),
    // Blob GETs answer 307 to a presigned URL instead of streaming.
    registryRedirect: boolean("registry_redirect").notNull().default(false),
    // Per token: requests per second and bytes per second; null means no limit.
    registryRpsLimit: integer("registry_rps_limit"),
    registryBpsLimit: bigint("registry_bps_limit", { mode: "number" }),
    // Who may create orgs.
    registryOrgCreate: text("registry_org_create").$type<"anyone" | "admins">().notNull().default("anyone"),
    // Quota for a namespace with no quota of its own; null means unlimited.
    registryDefaultQuotaBytes: bigint("registry_default_quota_bytes", { mode: "number" }),
    // Trivy scanning (needs the scan service from setup).
    registryScan: boolean("registry_scan").notNull().default(false),
    // Automated image builds (BuildKit, compose profile "build"; needs BUILDKIT_HOST).
    registryBuilds: boolean("registry_builds").notNull().default(true),
    // Builds at once, and the ceiling per build in minutes. The runner reads the concurrency on start.
    registryBuildConcurrency: integer("registry_build_concurrency").notNull().default(1),
    registryBuildTimeoutMin: integer("registry_build_timeout_min").notNull().default(60),
    // Pre-flight: a build waits while RAM is above this % or free disk is under this many GB.
    registryBuildPreflightRamPct: integer("registry_build_preflight_ram_pct").notNull().default(80),
    registryBuildMinDiskGb: integer("registry_build_min_disk_gb").notNull().default(5),
    // Live guard: a running build is stopped past these.
    registryBuildGuardRamPct: integer("registry_build_guard_ram_pct").notNull().default(90),
    registryBuildGuardDiskGb: integer("registry_build_guard_disk_gb").notNull().default(2),
    // The server's cosign key pair for signing builds (made by the runner on first use): the private
    // key and its password sealed with lib/crypto.ts, and the public key in the clear.
    registryCosignEnc: text("registry_cosign_enc"),
    registryCosignPub: text("registry_cosign_pub"),
    // Rules for new passwords and vault passphrases. Null: the owner hasn't
    // chosen, so the industry-standard defaults apply (lib/password-policy).
    passwordPolicy: jsonb("password_policy").$type<PasswordPolicy>(),
    // Photos map (Places): the tile style URL goes to a third party by default.
    mapEnabled: boolean("map_enabled").notNull().default(true),
    // When the place names (GeoNames) were last loaded; null: never.
    geonamesAt: timestamp("geonames_at", { withTimezone: true }),
    mapStyleUrl: text("map_style_url")
      .notNull()
      .default("https://tiles.openfreemap.org/styles/liberty"),
    // Thumbnails and search text the worker makes for files no browser handled.
    deriveConcurrency: integer("derive_concurrency").notNull().default(1),
    deriveMaxBytes: bigint("derive_max_bytes", { mode: "number" })
      .notNull()
      .default(200 * 1024 * 1024),
    // Virus scanning with ClamAV (the optional clamav compose profile). Over avMaxBytes a file is "too big to scan".
    avEnabled: boolean("av_enabled").notNull().default(false),
    avMaxBytes: bigint("av_max_bytes", { mode: "number" }).notNull().default(1024 * 1024 * 1024),
    // Data-saver video copies (720p and 480p) the worker makes. Off until an admin
    // turns them on. Cap: total bytes of all copies; null: no cap.
    videoCopies: boolean("video_copies").notNull().default(false),
    videoCopyCapBytes: bigint("video_copy_cap_bytes", { mode: "number" }),
    // One OpenID Connect provider, used when no OIDC_ISSUER is set in env. The
    // secret is sealed by lib/crypto. Null issuer: off.
    oidcName: text("oidc_name"),
    oidcIssuer: text("oidc_issuer"),
    oidcClientId: text("oidc_client_id"),
    oidcClientSecret: text("oidc_client_secret"),
    // Only OIDC sign-in, except the owner's password.
    oidcOnly: boolean("oidc_only").notNull().default(false),
    // OIDC sign-in skips Nimbus two-factor: the provider asks for its own.
    oidcTrustMfa: boolean("oidc_trust_mfa").notNull().default(false),
    // Health checks (Admin → Health). Null interval: no scheduled checks.
    healthIntervalMin: integer("health_interval_min").default(5),
    healthFailures: integer("health_failures").notNull().default(2),
    healthRetentionDays: integer("health_retention_days").notNull().default(30),
    healthDisabled: text("health_disabled")
      .$type<Service>()
      .array()
      .notNull()
      .default([]),
    // Per-service overrides of DEFAULT_SLOW_MS in lib/health-rules.
    healthSlowMs: jsonb("health_slow_ms")
      .$type<Partial<Record<Service, number>>>()
      .notNull()
      .default({}),
    // Backups (Admin → Backups). Off until an admin turns each kind on.
    backupDbEnabled: boolean("backup_db_enabled").notNull().default(false),
    backupDbIntervalH: integer("backup_db_interval_h").notNull().default(6),
    backupDbStart: text("backup_db_start").notNull().default("03:00"),
    backupFilesEnabled: boolean("backup_files_enabled")
      .notNull()
      .default(false),
    backupFilesIntervalH: integer("backup_files_interval_h")
      .notNull()
      .default(24),
    backupFilesStart: text("backup_files_start").notNull().default("02:00"),
    backupTz: text("backup_tz").notNull().default("UTC"),
    backupPaused: boolean("backup_paused").notNull().default(false),
    backupRetention: jsonb("backup_retention")
      .$type<Retention>()
      .notNull()
      // In jsonb's own key order, so "Changed" (lib/signup isModified) compares equal.
      .default({ days: 30, mode: "tiered", hours: 48, weeks: 12, months: 12 }),
    // Files purged from Nimbus stay in the backup this long.
    backupFilesGraceDays: integer("backup_files_grace_days")
      .notNull()
      .default(30),
    backupFilesEncrypt: boolean("backup_files_encrypt")
      .notNull()
      .default(true),
    backupFilesConcurrency: integer("backup_files_concurrency")
      .notNull()
      .default(4),
    backupFilesSamplePct: integer("backup_files_sample_pct")
      .notNull()
      .default(1),
    backupRetryAttempts: integer("backup_retry_attempts").notNull().default(1),
    backupRetryDelayMin: integer("backup_retry_delay_min")
      .notNull()
      .default(15),
    // Null: no shrink warning.
    backupShrinkWarnPct: integer("backup_shrink_warn_pct").default(20),
    // Which events email the admins. Empty: none.
    backupAlerts: text("backup_alerts")
      .$type<"failure" | "warning" | "stale">()
      .array()
      .notNull()
      .default(["failure", "warning"]),
    // Where backups go, used when no BACKUP_S3_BUCKET is set in env. Keys are
    // sealed by lib/crypto. Null bucket: not set up.
    backupProvider: text("backup_provider").$type<Provider>(),
    backupEndpoint: text("backup_endpoint"),
    backupRegion: text("backup_region"),
    backupBucket: text("backup_bucket"),
    backupFolder: text("backup_folder").notNull().default("nimbus"),
    backupPathStyle: boolean("backup_path_style").notNull().default(false),
    backupAccessKey: text("backup_access_key"),
    backupSecretKey: text("backup_secret_key"),
    // Where backup_objects' copies are. A different destination starts the mirror over.
    backupMirrorAt: text("backup_mirror_at"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("settings_single_row", sql`${t.id}`),
    check(
      "settings_signup_mode_check",
      sql`${t.signupMode} in ('approval', 'invite', 'open', 'closed')`
    ),
    check(
      "settings_email_transport_check",
      sql`${t.emailTransport} in ('none', 'smtp', 'resend')`
    ),
    check(
      "settings_trash_retention_positive",
      sql`${t.trashRetentionDays} is null or ${t.trashRetentionDays} > 0`
    ),
    check(
      "settings_health_positive",
      sql`(${t.healthIntervalMin} is null or ${t.healthIntervalMin} > 0) and ${t.healthFailures} > 0 and ${t.healthRetentionDays} > 0`
    ),
  ]
)

const bytea = customType<{ data: Buffer }>({ dataType: () => "bytea" })
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" })

// Text found inside a file, for search. Only the current version is indexed: a
// row whose version_id isn't the node's current one is stale. An empty body
// means there was nothing to read.
export const nodeContent = pgTable(
  "node_content",
  {
    nodeId: uuid("node_id")
      .primaryKey()
      .references(() => nodes.id, { onDelete: "cascade" }),
    versionId: uuid("version_id").notNull(),
    body: text("body").notNull(),
    tsv: tsvector("tsv")
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('simple', body)`),
    // How the text was read: text, pdf, docx, sheet or ocr.
    source: text("source").notNull(),
    // The languages the text was read with, to re-read when they change.
    ocrLangs: text("ocr_langs"),
    // Why the text couldn't be read; the sweep doesn't retry the version.
    ocrFailed: text("ocr_failed"),
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("node_content_tsv_idx").using("gin", t.tsv)]
)

// Where text sits in a file (Phase 19): a PDF page, a video moment or an image
// line with its box. Rows of a stale version_id are ignored.
export const nodeTextParts = pgTable(
  "node_text_parts",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    versionId: uuid("version_id").notNull(),
    kind: text("kind").$type<"page" | "time" | "line">().notNull(),
    page: integer("page"),
    tMs: integer("t_ms"),
    // [x, y, w, h] as 0-1 fractions of the image.
    box: jsonb("box").$type<[number, number, number, number]>(),
    // Phase 20: where the text came from. Speech parts are kind "time" with an end.
    source: text("source").$type<"ocr" | "speech">().notNull().default("ocr"),
    endMs: integer("end_ms"),
    body: text("body").notNull(),
    tsv: tsvector("tsv")
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('simple', body)`),
  },
  (t) => [
    index("node_text_parts_node_idx").on(t.nodeId),
    index("node_text_parts_tsv_idx").using("gin", t.tsv),
  ]
)

// What was said in a video or audio file (Phase 20), by the nimbus-ml service.
// Its lines are in node_text_parts (source "speech"). noSpeech: nothing to hear.
export const nodeSpeech = pgTable(
  "node_speech",
  {
    nodeId: uuid("node_id")
      .primaryKey()
      .references(() => nodes.id, { onDelete: "cascade" }),
    versionId: uuid("version_id").notNull(),
    lang: text("lang"),
    // The Whisper model it was made with, to redo it when the admin picks another.
    model: text("model").notNull(),
    body: text("body").notNull(),
    tsv: tsvector("tsv")
      .notNull()
      .generatedAlwaysAs(sql`to_tsvector('simple', body)`),
    noSpeech: boolean("no_speech").notNull().default(false),
    failed: text("failed"),
    indexedAt: timestamp("indexed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("node_speech_tsv_idx").using("gin", t.tsv)]
)

// What a picture looks like (Phase 20, CLIP): one row per photo, or per sampled
// video frame (t_ms). Needs the pgvector extension; the migration skips it without.
export const nodeEmbeddings = pgTable(
  "node_embeddings",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    versionId: uuid("version_id").notNull(),
    tMs: integer("t_ms"),
    model: text("model").notNull(),
    vec: vector("vec", { dimensions: 512 }).notNull(),
  },
  (t) => [
    index("node_embeddings_node_idx").on(t.nodeId),
    index("node_embeddings_vec_idx").using("hnsw", t.vec.op("vector_cosine_ops")),
  ]
)

// People found in an owner's own photos (Phase 20). Never shared across accounts.
export const people = pgTable(
  "people",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name"),
    hidden: boolean("hidden").notNull().default(false),
    // Off: no "With X" memory cards for this person.
    memories: boolean("memories").notNull().default(true),
    coverFaceId: uuid("cover_face_id"),
    // Mean of the person's face vectors, normalised; the match target for new faces.
    centroid: vector("centroid", { dimensions: 128 }),
    createdAt: createdAt(),
  },
  (t) => [index("people_owner_idx").on(t.ownerId)]
)

export const faces = pgTable(
  "faces",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    versionId: uuid("version_id").notNull(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    personId: uuid("person_id").references(() => people.id, {
      onDelete: "set null",
    }),
    // "Is this X?": a near match that isn't joined yet.
    suggestPersonId: uuid("suggest_person_id").references(() => people.id, {
      onDelete: "set null",
    }),
    // People this face was said not to be.
    rejected: uuid("rejected").array().notNull().default(sql`'{}'::uuid[]`),
    // [x, y, w, h] as 0-1 fractions of the image. Null with vec: a photo tagged by hand
    // ("Add to person") where no face was found.
    box: jsonb("box").$type<[number, number, number, number]>(),
    score: doublePrecision("score").notNull(),
    vec: vector("vec", { dimensions: 128 }),
  },
  (t) => [
    index("faces_node_idx").on(t.nodeId),
    index("faces_owner_person_idx").on(t.ownerId, t.personId),
    index("faces_vec_idx").using("hnsw", t.vec.op("vector_cosine_ops")),
  ]
)

// When each person last opened something, for Recent.
export const nodeOpens = pgTable(
  "node_opens",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    openedAt: timestamp("opened_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.nodeId] }),
    index("node_opens_user_idx").on(t.userId, t.openedAt),
  ]
)

// Admin-made sign-up links. Using one creates an active account, skipping approval.
export const invites = pgTable(
  "invites",
  {
    id: id(),
    token: text("token").notNull().unique(),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    maxUses: integer("max_uses"),
    uses: integer("uses").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "invites_max_uses_positive",
      sql`${t.maxUses} is null or ${t.maxUses} > 0`
    ),
  ]
)

export type User = typeof user.$inferSelect
export type Role = "owner" | "admin" | "member"
export type Status = "pending" | "active" | "rejected"

// One row per service per health check run. The latest row is the current
// state; the run of rows before it decides degraded vs down (lib/health-rules).
export const healthChecks = pgTable(
  "health_checks",
  {
    id: id(),
    service: text("service").$type<Service>().notNull(),
    outcome: text("outcome").$type<Outcome>().notNull(),
    // Null when nothing was timed (off, or checked without a request).
    latencyMs: integer("latency_ms"),
    // What was probed, or what went wrong.
    detail: text("detail").notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("health_checks_service_idx").on(t.service, t.checkedAt.desc()),
    index("health_checks_checked_idx").on(t.checkedAt),
    check(
      "health_checks_outcome_check",
      sql`${t.outcome} in ('ok', 'slow', 'fail', 'off')`
    ),
  ]
)

// Every backup attempt, kept after its file is deleted (deleted_at) as history.
export const backupRuns = pgTable(
  "backup_runs",
  {
    id: id(),
    kind: text("kind").$type<Kind>().notNull(),
    trigger: text("trigger").$type<Trigger>().notNull(),
    // A retry's first attempt, or the run a re-verify checked.
    sourceRunId: uuid("source_run_id").references(
      (): AnyPgColumn => backupRuns.id,
      { onDelete: "set null" }
    ),
    attempt: integer("attempt").notNull().default(1),
    actorId: text("actor_id").references(() => user.id, {
      onDelete: "set null",
    }),
    status: text("status").$type<RunStatus>().notNull().default("running"),
    // What it's doing now, while running.
    step: text("step"),
    startedAt: timestamp("started_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    // Database dumps: the object in the backup bucket.
    s3Key: text("s3_key"),
    // Dump size, or bytes copied this run for files.
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    sha256: text("sha256"),
    dbSizeBytes: bigint("db_size_bytes", { mode: "number" }),
    // Files: objects copied/removed/sampled, and the mirror's size after.
    stats: jsonb("stats").$type<Record<string, number>>().notNull().default({}),
    checks: jsonb("checks").$type<Checks>().notNull().default({}),
    // The live database at dump time, for re-verifying the file later.
    fingerprint: jsonb("fingerprint").$type<Fingerprint>(),
    diffs: jsonb("diffs").$type<Diff[]>().notNull().default([]),
    error: text("error"),
    pinned: boolean("pinned").notNull().default(false),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    alertedAt: timestamp("alerted_at", { withTimezone: true }),
  },
  (t) => [
    index("backup_runs_kind_idx").on(t.kind, t.startedAt.desc()),
    // One run of each kind at a time.
    uniqueIndex("backup_runs_one_running")
      .on(t.kind)
      .where(sql`${t.status} = 'running'`),
    check("backup_runs_kind_check", sql`${t.kind} in ('db', 'files')`),
    check(
      "backup_runs_status_check",
      sql`${t.status} in ('running', 'ok', 'warning', 'failed', 'skipped')`
    ),
  ]
)

// Append-only: notes, pins and unpins on a run.
export const backupNotes = pgTable(
  "backup_notes",
  {
    id: id(),
    runId: uuid("run_id")
      .notNull()
      .references(() => backupRuns.id, { onDelete: "cascade" }),
    userId: text("user_id").references(() => user.id, { onDelete: "set null" }),
    kind: text("kind").$type<"note" | "pin" | "unpin">().notNull(),
    body: text("body").notNull().default(""),
    createdAt: createdAt(),
  },
  (t) => [
    index("backup_notes_run_idx").on(t.runId, t.createdAt),
    check(
      "backup_notes_kind_check",
      sql`${t.kind} in ('note', 'pin', 'unpin')`
    ),
  ]
)

// What the file mirror holds: one row per object copied to the backup bucket.
// gone_at: Nimbus no longer has it; the copy is deleted after the grace days.
export const backupObjects = pgTable(
  "backup_objects",
  {
    key: text("key").primaryKey(),
    size: bigint("size", { mode: "number" }).notNull(),
    sha256: text("sha256").notNull(),
    encrypted: boolean("encrypted").notNull(),
    copiedAt: timestamp("copied_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    goneAt: timestamp("gone_at", { withTimezone: true }),
  },
  (t) => [index("backup_objects_gone_idx").on(t.goneAt)]
)

// Re-auth for sensitive backup actions, per session: an emailed code while
// waiting, then verified_until once proven.
export const backupReauth = pgTable("backup_reauth", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => session.id, { onDelete: "cascade" }),
  codeHash: text("code_hash"),
  codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }),
  codeSentAt: timestamp("code_sent_at", { withTimezone: true }),
  attempts: integer("attempts").notNull().default(0),
  verifiedUntil: timestamp("verified_until", { withTimezone: true }),
})

// Transfer: copies of files sent by link or email, deleted at expiry (hourly
// purge). Their bytes count against the sender's quota until then.
export const transfers = pgTable(
  "transfers",
  {
    id: id(),
    senderId: text("sender_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    title: text("title"),
    message: text("message"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    passwordHash: text("password_hash"),
    // Full downloads allowed (a zip, or the first file download in a visit). Null: no limit.
    downloadLimit: integer("download_limit"),
    downloads: integer("downloads").notNull().default(0),
    // Files are still being added (device uploads); recipients can't open it yet.
    draft: boolean("draft").notNull().default(true),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("transfers_sender_idx").on(t.senderId),
    index("transfers_expires_idx").on(t.expiresAt),
  ]
)

export const transferFiles = pgTable(
  "transfer_files",
  {
    id: id(),
    transferId: uuid("transfer_id")
      .notNull()
      .references(() => transfers.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    mime: text("mime"),
    s3Key: text("s3_key").notNull(),
    // Thumbnail at thumbs/<s3Key>.webp when one was made.
    thumb: boolean("thumb").notNull().default(false),
    // tus upload id, so finishing twice adds the file once.
    uploadId: text("upload_id").unique(),
    // Virus scan, as on file_versions (null: not checked yet).
    scanState: text("scan_state").$type<"clean" | "infected" | "unscannable" | "too_big" | "skipped">(),
    scanVirus: text("scan_virus"),
    scannedAt: timestamp("scanned_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("transfer_files_transfer_idx").on(t.transferId)]
)

// One link per emailed recipient, plus one with email null for "copy link".
export const transferRecipients = pgTable(
  "transfer_recipients",
  {
    id: id(),
    transferId: uuid("transfer_id")
      .notNull()
      .references(() => transfers.id, { onDelete: "cascade" }),
    email: text("email"),
    token: text("token").notNull().unique(),
    downloads: integer("downloads").notNull().default(0),
    lastAt: timestamp("last_at", { withTimezone: true }),
  },
  (t) => [index("transfer_recipients_transfer_idx").on(t.transferId)]
)

// Views, downloads and wrong passwords, like link_events.
export const transferEvents = pgTable(
  "transfer_events",
  {
    id: id(),
    recipientId: uuid("recipient_id")
      .notNull()
      .references(() => transferRecipients.id, { onDelete: "cascade" }),
    kind: text("kind")
      .$type<"view" | "download" | "unlock_fail" | "save">()
      .notNull(),
    ip: text("ip"),
    ua: text("ua"),
    detail: text("detail"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("transfer_events_recipient_at_idx").on(t.recipientId, t.at),
    index("transfer_events_ip_kind_at_idx").on(t.ip, t.kind, t.at),
  ]
)

// Vault share links: no data is copied. The browser re-wraps each shared file's
// key under a fresh link key and seals a manifest ({path,size,mime,versionId,
// fileKey}[]) with it. The link key travels in the URL's # (never sent here), or
// is wrapped by a passphrase (kdf_salt + wrapped_link_key). Deleting the row
// (Revoke) deletes the wrapped keys with it.
export const vaultLinks = pgTable(
  "vault_links",
  {
    id: id(),
    token: text("token").notNull().unique(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    vaultId: uuid("vault_id")
      .notNull()
      .references(() => vaults.id, { onDelete: "cascade" }),
    manifest: text("manifest").notNull(),
    kdfSalt: text("kdf_salt"),
    kdfIterations: integer("kdf_iterations"),
    kdfMemory: integer("kdf_memory"),
    wrappedLinkKey: text("wrapped_link_key"),
    // Sealed with the vault key, so only the owner's list can show what it is.
    label: text("label").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    viewCount: integer("view_count").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index("vault_links_owner_idx").on(t.ownerId)]
)

// Which ciphertexts a vault link may fetch. A version deleted later drops out.
export const vaultLinkVersions = pgTable(
  "vault_link_versions",
  {
    linkId: uuid("link_id")
      .notNull()
      .references(() => vaultLinks.id, { onDelete: "cascade" }),
    versionId: uuid("version_id")
      .notNull()
      .references(() => fileVersions.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.linkId, t.versionId] })]
)

// Threads on files. A reply's parent is the thread's first comment; threads are one level deep.
// Kept across versions and with the file on ownership transfer (they hang off the node).
// Deleting a comment that has replies keeps a stub (body null, deletedAt set).
export const comments = pgTable(
  "comments",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    parentId: uuid("parent_id").references((): AnyPgColumn => comments.id, {
      onDelete: "cascade",
    }),
    authorId: text("author_id").references(() => user.id, {
      onDelete: "set null",
    }),
    body: text("body"),
    // Mentioned user ids, kept so an edit only notifies the newly mentioned.
    mentions: text("mentions").array().notNull().default(sql`'{}'`),
    // Optional anchors: a point in a video or audio file, or a page of a PDF or document.
    atSeconds: integer("at_seconds"),
    page: integer("page"),
    // On a thread's first comment only.
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by").references(() => user.id, {
      onDelete: "set null",
    }),
    editedAt: timestamp("edited_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("comments_node_idx").on(t.nodeId, t.createdAt),
    index("comments_parent_idx").on(t.parentId),
    index("comments_body_fts_idx").using(
      "gin",
      sql`to_tsvector('simple', coalesce(${t.body}, ''))`
    ),
  ]
)

export const commentReactions = pgTable(
  "comment_reactions",
  {
    commentId: uuid("comment_id")
      .notNull()
      .references(() => comments.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    emoji: text("emoji").notNull(),
  },
  (t) => [primaryKey({ columns: [t.commentId, t.userId, t.emoji] })]
)

// Albums point at photos, which stay where they are. Members of an album see its photos
// (lib/access accessTo); contributors may add their own.
export const albums = pgTable(
  "albums",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    coverNodeId: uuid("cover_node_id").references(() => nodes.id, {
      onDelete: "set null",
    }),
    // Library "album per folder": the library folder this album mirrors.
    sourceFolderId: uuid("source_folder_id").references((): AnyPgColumn => nodes.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("albums_owner_idx").on(t.ownerId),
    index("albums_source_folder_idx")
      .on(t.sourceFolderId)
      .where(sql`${t.sourceFolderId} is not null`),
  ]
)

export const albumItems = pgTable(
  "album_items",
  {
    albumId: uuid("album_id")
      .notNull()
      .references(() => albums.id, { onDelete: "cascade" }),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    addedBy: text("added_by").references(() => user.id, { onDelete: "set null" }),
    addedAt: timestamp("added_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.albumId, t.nodeId] }),
    index("album_items_node_idx").on(t.nodeId),
  ]
)

// A person (grantee_id) or a public link (token, with expiry and password like shares).
export const albumShares = pgTable(
  "album_shares",
  {
    id: id(),
    albumId: uuid("album_id")
      .notNull()
      .references(() => albums.id, { onDelete: "cascade" }),
    granteeId: text("grantee_id").references(() => user.id, {
      onDelete: "cascade",
    }),
    token: text("token").unique(),
    role: text("role").$type<"viewer" | "contributor">().notNull().default("viewer"),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    passwordHash: text("password_hash"),
    pwRev: integer("pw_rev").notNull().default(0),
    allowDownload: boolean("allow_download").notNull().default(true),
    viewCount: integer("view_count").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    index("album_shares_album_idx").on(t.albumId),
    index("album_shares_grantee_idx").on(t.granteeId),
    uniqueIndex("album_shares_album_grantee_idx")
      .on(t.albumId, t.granteeId)
      .where(sql`${t.granteeId} is not null`),
    check(
      "album_shares_has_target",
      sql`${t.granteeId} is not null or ${t.token} is not null`
    ),
  ]
)

// Partner sharing: `ownerId` shares their photos (all, or taken on/after `since`) with
// `partnerId`, who merges them into their timeline unless `hidden`.
export const partners = pgTable(
  "partners",
  {
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    partnerId: text("partner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    since: timestamp("since", { withTimezone: true }),
    status: text("status").$type<"pending" | "active">().notNull().default("pending"),
    hidden: boolean("hidden").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.ownerId, t.partnerId] }),
    index("partners_partner_idx").on(t.partnerId),
  ]
)

// What a member keeps out of "On this day": one photo, a day ("MM-DD") or a folder.
export const memoryHides = pgTable(
  "memory_hides",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"photo" | "day" | "folder">().notNull(),
    nodeId: uuid("node_id").references(() => nodes.id, { onDelete: "cascade" }),
    day: text("day"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("memory_hides_node_idx")
      .on(t.userId, t.nodeId)
      .where(sql`${t.nodeId} is not null`),
    uniqueIndex("memory_hides_day_idx")
      .on(t.userId, t.day)
      .where(sql`${t.day} is not null`),
  ]
)

// Data-saver copies of a video: one row per source object (s3_key, which versions share)
// and size. "skipped": the original already is that size (or smaller) in H.264.
// The object is renditions/<source_key>.<height>.mp4. Not counted against quota.
export const videoRenditions = pgTable(
  "video_renditions",
  {
    id: id(),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    sourceKey: text("source_key").notNull(),
    height: integer("height").notNull(),
    key: text("key"),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    status: text("status")
      .$type<"pending" | "done" | "skipped" | "failed">()
      .notNull()
      .default("pending"),
    // The original's video codec as ffprobe names it (h264, hevc ...).
    codec: text("codec"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("video_renditions_source_idx").on(t.sourceKey, t.height),
    index("video_renditions_node_idx").on(t.nodeId),
  ]
)

// Where a member left off in a long video or audio file, synced across their devices.
export const playbackPositions = pgTable(
  "playback_positions",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    positionSec: doublePrecision("position_sec").notNull(),
    durationSec: doublePrecision("duration_sec").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.nodeId] })]
)

// How to put back what one Restore to a point in time changed, for its Undo (7 days).
export type PointRestoreUndo =
  | { kind: "retrash"; nodeId: string }
  | { kind: "name"; nodeId: string; name: string }
  | { kind: "parent"; nodeId: string; parentId: string | null; name: string }
  | { kind: "version"; nodeId: string; versionId: string }

export const pointRestores = pgTable(
  "point_restores",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Null: all of My files.
    folderId: uuid("folder_id").references(() => nodes.id, { onDelete: "cascade" }),
    at: timestamp("at", { withTimezone: true }).notNull(),
    undo: jsonb("undo").$type<PointRestoreUndo[]>().notNull(),
    createdAt: createdAt(),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
  },
  (t) => [index("point_restores_owner_idx").on(t.ownerId, t.createdAt)]
)

// Phase 18: a saved signature and initials per account, placed on PDFs. PNG as base64 (small, capped by the API).
export const signatures = pgTable(
  "signatures",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"signature" | "initials">().notNull(),
    png: text("png").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.kind] })]
)

// Phase 18: contacts and calendar backup, one row per phone. The phone reports what it has on and when it last
// wrote a copy; the daily job sends a bell after 7 days without one. Files live in My files → Phone backup → <device>.
export const phoneBackups = pgTable(
  "phone_backups",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    deviceName: text("device_name").notNull(),
    folderId: uuid("folder_id").references(() => nodes.id, { onDelete: "set null" }),
    contacts: boolean("contacts").notNull().default(false),
    calendar: boolean("calendar").notNull().default(false),
    lastContactsAt: timestamp("last_contacts_at", { withTimezone: true }),
    lastCalendarAt: timestamp("last_calendar_at", { withTimezone: true }),
    staleNotifiedAt: timestamp("stale_notified_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("phone_backups_user_device_idx").on(t.userId, t.deviceName)]
)

// ---- Documents ---------------------------------------------------------------
// A view over normal files (like Photos): PDFs and scans the worker found, or the owner marked,
// with type, sender, date, amount and expiry. Status: review (guessed), confirmed, dismissed ("Not a document").

// Presets have a null owner and a `key` the extractor guesses; the rest are the member's own.
export const docTypes = pgTable(
  "doc_types",
  {
    id: id(),
    ownerId: text("owner_id").references(() => user.id, { onDelete: "cascade" }),
    key: text("key"),
    name: text("name").notNull(),
    // Days before the expiry or due date to remind. Null: no reminder.
    remindDays: integer("remind_days"),
  },
  (t) => [
    uniqueIndex("doc_types_owner_name_idx").on(sql`coalesce(${t.ownerId}, '')`, sql`lower(${t.name})`),
    check("doc_types_remind_days_check", sql`${t.remindDays} between 0 and 3650`),
  ]
)

export const docSenders = pgTable(
  "doc_senders",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Lowercase words that, found in a document's text, mean this sender.
    patterns: text("patterns").array().notNull().default([]),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("doc_senders_owner_name_idx").on(t.ownerId, sql`lower(${t.name})`)]
)

export const documents = pgTable(
  "documents",
  {
    nodeId: uuid("node_id")
      .primaryKey()
      .references(() => nodes.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // The file version the guesses came from; null until the worker has read it.
    versionId: uuid("version_id"),
    status: text("status").$type<"review" | "confirmed" | "dismissed">().notNull().default("review"),
    source: text("source").$type<"auto" | "manual">().notNull().default("auto"),
    typeId: uuid("type_id").references(() => docTypes.id, { onDelete: "set null" }),
    senderId: uuid("sender_id").references(() => docSenders.id, { onDelete: "set null" }),
    docDate: date("doc_date", { mode: "string" }),
    amount: numeric("amount", { precision: 14, scale: 2, mode: "number" }),
    currency: text("currency"),
    expiresAt: date("expires_at", { mode: "string" }),
    // Overrides the type's lead time.
    remindDays: integer("remind_days"),
    remindedAt: timestamp("reminded_at", { withTimezone: true }),
    notes: text("notes"),
    fields: jsonb("fields").$type<Record<string, string>>().notNull().default({}),
    // What the extractor and CLIP thought: {type, sender, confidence, clip, ...}.
    guess: jsonb("guess").$type<Record<string, unknown>>().notNull().default({}),
    dupOf: uuid("dup_of").references(() => nodes.id, { onDelete: "set null" }),
    // Fields the owner has set by hand ("type", "sender", "date", "amount", "expiry"): the worker never guesses over them.
    touched: text("touched").array().notNull().default([]),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("documents_remind_days_check", sql`${t.remindDays} between 0 and 3650`),
    index("documents_dup_of_idx").on(t.dupOf),
    index("documents_sender_idx").on(t.senderId),
    index("documents_type_idx").on(t.typeId),
    index("documents_owner_status_idx").on(t.ownerId, t.status),
    index("documents_owner_expires_idx").on(t.ownerId, t.expiresAt),
    index("documents_owner_date_idx").on(t.ownerId, t.docDate),
  ]
)

// Folders whose files all count as documents, or (ignore) whose files never do unless marked by hand.
export const docWatch = pgTable(
  "doc_watch",
  {
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    ignore: boolean("ignore").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.ownerId, t.nodeId] })]
)

// ---- Secrets -----------------------------------------------------------------
// Values are sealed with the project's data key, which SECRETS_ROOT_KEY wraps
// (lib/secrets/kms.ts). Key names, comments and tags stay readable so they can
// be searched; values never are.

// Per-member Secrets preferences: idle auto-lock, optional PIN, failed-unlock lockout.
export const secretSettings = pgTable("secret_settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  lockMinutes: integer("lock_minutes").notNull().default(15),
  pinHash: text("pin_hash"),
  fails: integer("fails").notNull().default(0),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
})

// The server-enforced unlock: one row per signed-in session, slid forward by
// every Secrets request and dead after lock_minutes of nothing.
export const secretUnlocks = pgTable("secret_unlocks", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => session.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  unlockedAt: timestamp("unlocked_at", { withTimezone: true }),
  lastActiveAt: timestamp("last_active_at", { withTimezone: true }),
  challenge: text("challenge"),
  challengeExpiresAt: timestamp("challenge_expires_at", { withTimezone: true }),
})

export const secretProjects = pgTable("secret_projects", {
  id: id(),
  name: text("name").notNull(),
  // Lowercase, unique: how the CLI and REST API name the project.
  slug: text("slug").notNull().unique(),
  description: text("description"),
  // The project data key, wrapped by SECRETS_ROOT_KEY. Rotating the root key re-wraps this.
  wrappedKey: text("wrapped_key").notNull(),
  createdBy: text("created_by").references(() => user.id, {
    onDelete: "set null",
  }),
  createdAt: createdAt(),
})

// role is admin | developer | viewer; S1 only creates admins (the creator).
export const secretMembers = pgTable(
  "secret_members",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").$type<"admin" | "developer" | "viewer">().notNull().default("admin"),
    // Environments a developer or viewer can see; null is all of them (admins always see all).
    envIds: uuid("env_ids").array(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.userId] }),
    index("secret_members_user_idx").on(t.userId),
  ]
)

export const secretEnvs = pgTable(
  "secret_envs",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Lowercase, used in ${env.KEY} references and the API.
    slug: text("slug").notNull(),
    position: integer("position").notNull().default(0),
    // Bumped on every write here (the API's ETag and watch).
    version: integer("version").notNull().default(1),
    // Protected: edits become change requests that `approvalsRequired` approvers
    // (approverIds, or the project's admins when null) must approve first.
    protected: boolean("protected").notNull().default(false),
    approvalsRequired: integer("approvals_required").notNull().default(1),
    approverIds: text("approver_ids").array(),
    adminBypass: boolean("admin_bypass").notNull().default(false),
  },
  (t) => [uniqueIndex("secret_envs_slug_idx").on(t.projectId, t.slug)]
)

export const secretFolders = pgTable(
  "secret_folders",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    envId: uuid("env_id")
      .notNull()
      .references(() => secretEnvs.id, { onDelete: "cascade" }),
    parentId: uuid("parent_id").references((): AnyPgColumn => secretFolders.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
  },
  (t) => [index("secret_folders_env_idx").on(t.envId)]
)

// deleted_at set = in the project's trash. Key names are unique per folder among live secrets.
export const secrets = pgTable(
  "secrets",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    envId: uuid("env_id")
      .notNull()
      .references(() => secretEnvs.id, { onDelete: "cascade" }),
    folderId: uuid("folder_id").references(() => secretFolders.id, {
      onDelete: "set null",
    }),
    key: text("key").notNull(),
    valueEnc: text("value_enc").notNull(),
    comment: text("comment"),
    type: text("type"),
    rotationAt: timestamp("rotation_at", { withTimezone: true }),
    // The rotation_at the reminder went out for, so it fires once per date.
    rotationNotifiedFor: timestamp("rotation_notified_for", { withTimezone: true }),
    version: integer("version").notNull().default(1),
    createdBy: text("created_by").references(() => user.id, {
      onDelete: "set null",
    }),
    updatedBy: text("updated_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: text("deleted_by").references(() => user.id, {
      onDelete: "set null",
    }),
  },
  (t) => [
    uniqueIndex("secrets_root_key_idx")
      .on(t.envId, t.key)
      .where(sql`${t.folderId} is null and ${t.deletedAt} is null`),
    uniqueIndex("secrets_folder_key_idx")
      .on(t.envId, t.folderId, t.key)
      .where(sql`${t.folderId} is not null and ${t.deletedAt} is null`),
    index("secrets_project_idx").on(t.projectId),
  ]
)

// One row per change (create, update, delete, restore, import), for the history UI in S3.
export const secretVersions = pgTable(
  "secret_versions",
  {
    id: id(),
    secretId: uuid("secret_id")
      .notNull()
      .references(() => secrets.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    valueEnc: text("value_enc").notNull(),
    comment: text("comment"),
    type: text("type"),
    action: text("action").notNull(),
    // The key and folder at that moment (null on rows from before S3).
    key: text("key"),
    folderId: uuid("folder_id"),
    changedBy: text("changed_by").references(() => user.id, {
      onDelete: "set null",
    }),
    createdAt: createdAt(),
  },
  (t) => [index("secret_versions_secret_idx").on(t.secretId, t.version)]
)

// A member's own value for a key, used only for them (not in exports or other members' views).
export const secretOverrides = pgTable(
  "secret_overrides",
  {
    secretId: uuid("secret_id")
      .notNull()
      .references(() => secrets.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    valueEnc: text("value_enc").notNull(),
  },
  (t) => [primaryKey({ columns: [t.secretId, t.userId] })]
)

export const secretTags = pgTable(
  "secret_tags",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
  },
  (t) => [uniqueIndex("secret_tags_name_idx").on(t.projectId, t.name)]
)

export const secretTagLinks = pgTable(
  "secret_tag_links",
  {
    secretId: uuid("secret_id")
      .notNull()
      .references(() => secrets.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => secretTags.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.secretId, t.tagId] })]
)

// ---- Secrets S2: machine tokens, CLI sign-in, server push, webhooks ----

// Machine tokens (nms_…): only the sha256 is kept. Scoped to some environments and a folder path.
export const secretTokens = pgTable(
  "secret_tokens",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    hash: text("hash").notNull().unique(),
    prefix: text("prefix").notNull(),
    envIds: uuid("env_ids").array().notNull(),
    path: text("path").notNull().default(""),
    access: text("access").$type<"ro" | "rw">().notNull().default("ro"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    ipAllow: text("ip_allow").array(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    lastIp: text("last_ip"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    // 7 or 1: the last "expires soon" notice sent.
    warnedDays: integer("warned_days"),
    // KMS operations this token may call: kms:encrypt, kms:decrypt, kms:sign, kms:verify.
    scopes: text("scopes").array().notNull().default(sql`'{}'::text[]`),
  },
  (t) => [index("secret_tokens_project_idx").on(t.projectId)]
)

// CLI sign-ins (nmu_…): act as the member, hash only.
export const secretCliTokens = pgTable(
  "secret_cli_tokens",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    hash: text("hash").notNull().unique(),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    lastIp: text("last_ip"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    // What the sign-in may do: "secrets" and/or "files" (the file commands).
    scopes: text("scopes").array().notNull().default(sql`'{secrets}'::text[]`),
  },
  (t) => [index("secret_cli_tokens_user_idx").on(t.userId)]
)

// The device-code login (lib/secrets/tokens.ts). status: pending | approved | denied | used.
export const secretDeviceCodes = pgTable("secret_device_codes", {
  id: id(),
  codeHash: text("code_hash").notNull().unique(),
  pollHash: text("poll_hash").notNull().unique(),
  deviceName: text("device_name").notNull(),
  ip: text("ip"),
  status: text("status").notNull().default("pending"),
  userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
  // Asked for at start; becomes the token's scopes.
  scopes: text("scopes").array().notNull().default(sql`'{secrets}'::text[]`),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
})

// Where an environment's .env is pushed over SSH. keyId (a stored SSH key) wins over keyEnc.
export const secretPushTargets = pgTable("secret_push_targets", {
  envId: uuid("env_id")
    .primaryKey()
    .references(() => secretEnvs.id, { onDelete: "cascade" }),
  host: text("host").notNull(),
  port: integer("port").notNull().default(22),
  username: text("username").notNull(),
  path: text("path").notNull(),
  keyEnc: text("key_enc"),
  keyId: uuid("key_id").references((): AnyPgColumn => secretSshKeys.id, { onDelete: "set null" }),
  hostKey: text("host_key"),
  postCommand: text("post_command"),
  auto: boolean("auto").notNull().default(false),
  lastAt: timestamp("last_at", { withTimezone: true }),
  lastOk: boolean("last_ok"),
  lastMessage: text("last_message"),
})

export const secretWebhooks = pgTable(
  "secret_webhooks",
  {
    id: id(),
    envId: uuid("env_id")
      .notNull()
      .references(() => secretEnvs.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    secretEnc: text("secret_enc").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index("secret_webhooks_env_idx").on(t.envId)]
)

export const secretWebhookDeliveries = pgTable(
  "secret_webhook_deliveries",
  {
    id: id(),
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => secretWebhooks.id, { onDelete: "cascade" }),
    event: text("event").notNull(),
    payload: text("payload").notNull(),
    status: text("status").notNull().default("pending"),
    httpStatus: integer("http_status"),
    message: text("message"),
    attempts: integer("attempts").notNull().default(0),
    createdAt: createdAt(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (t) => [index("secret_webhook_deliveries_hook_idx").on(t.webhookId, t.createdAt)]
)

// ---- Secrets S3: governance ----

export type CrChange = {
  // The secret's id when it exists; the key and folder path name it otherwise.
  id?: string
  folder: string
  key: string
  action: "set" | "delete"
  // The secret's version when the request was made (0 = didn't exist): a merge refuses when it moved.
  base: number
  valueEnc?: string
  comment?: string | null
  type?: string | null
  rotationAt?: string | null
  tags?: string[]
}

// An edit to a protected environment, held until enough approvers say yes.
export const secretChangeRequests = pgTable(
  "secret_change_requests",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    envId: uuid("env_id")
      .notNull()
      .references(() => secretEnvs.id, { onDelete: "cascade" }),
    authorId: text("author_id").references(() => user.id, { onDelete: "set null" }),
    authorName: text("author_name").notNull(),
    source: text("source").notNull(),
    note: text("note"),
    changes: jsonb("changes").$type<CrChange[]>().notNull(),
    status: text("status").$type<"open" | "merged" | "rejected" | "closed">().notNull().default("open"),
    createdAt: createdAt(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by").references(() => user.id, { onDelete: "set null" }),
  },
  (t) => [index("secret_cr_project_idx").on(t.projectId, t.status)]
)

export const secretReviews = pgTable(
  "secret_reviews",
  {
    requestId: uuid("request_id")
      .notNull()
      .references(() => secretChangeRequests.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    decision: text("decision").$type<"approve" | "reject">().notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.requestId, t.userId] })]
)

// A flat thread on a secret or on a change request (Phase 14's comments hang off files).
export const secretComments = pgTable(
  "secret_comments",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    secretId: uuid("secret_id").references(() => secrets.id, { onDelete: "cascade" }),
    requestId: uuid("request_id").references(() => secretChangeRequests.id, { onDelete: "cascade" }),
    authorId: text("author_id").references(() => user.id, { onDelete: "set null" }),
    body: text("body").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("secret_comments_secret_idx").on(t.secretId), index("secret_comments_request_idx").on(t.requestId)]
)

// Temporary access to an environment: approved until expires_at, then gone.
export const secretAccessRequests = pgTable(
  "secret_access_requests",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    envId: uuid("env_id")
      .notNull()
      .references(() => secretEnvs.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").$type<"developer" | "viewer">().notNull(),
    minutes: integer("minutes").notNull(),
    reason: text("reason").notNull(),
    status: text("status").$type<"pending" | "approved" | "denied" | "revoked">().notNull().default("pending"),
    decidedBy: text("decided_by").references(() => user.id, { onDelete: "set null" }),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    expiredNotified: boolean("expired_notified").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("secret_access_project_idx").on(t.projectId, t.status), index("secret_access_user_idx").on(t.userId, t.status)]
)

// One-time share links: the text sealed with the server key, only the token's hash kept.
export const secretShares = pgTable(
  "secret_shares",
  {
    id: id(),
    tokenHash: text("token_hash").notNull().unique(),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    label: text("label"),
    valueEnc: text("value_enc"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    maxViews: integer("max_views").notNull().default(1),
    views: integer("views").notNull().default(0),
    passwordHash: text("password_hash"),
    fails: integer("fails").notNull().default(0),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    firstViewedAt: timestamp("first_viewed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("secret_shares_user_idx").on(t.createdBy, t.createdAt)]
)

// Keys every environment must have, with an optional shape for the value.
export const secretRequiredKeys = pgTable(
  "secret_required_keys",
  {
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    kind: text("kind").$type<"any" | "url" | "int" | "regex">().notNull().default("any"),
    pattern: text("pattern"),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.key] })]
)

// S4 SSH. Keys: private key (and passphrase) sealed with the project key.
export const secretSshKeys = pgTable(
  "secret_ssh_keys",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").notNull(),
    publicKey: text("public_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    comment: text("comment"),
    privateEnc: text("private_enc").notNull(),
    passphraseEnc: text("passphrase_enc"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("secret_ssh_keys_project_idx").on(t.projectId)]
)

// Host entries. useCa: sign in with a fresh certificate from the project's SSH CA.
export const secretSshHosts = pgTable(
  "secret_ssh_hosts",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    host: text("host").notNull(),
    port: integer("port").notNull().default(22),
    username: text("username").notNull(),
    keyId: uuid("key_id").references(() => secretSshKeys.id, { onDelete: "set null" }),
    useCa: boolean("use_ca").notNull().default(false),
    jumpHostId: uuid("jump_host_id").references((): AnyPgColumn => secretSshHosts.id, { onDelete: "set null" }),
    hostKey: text("host_key"),
    createdAt: createdAt(),
  },
  (t) => [index("secret_ssh_hosts_project_idx").on(t.projectId)]
)

// One CA per project (ed25519), private key sealed with the project key.
export const secretSshCas = pgTable("secret_ssh_cas", {
  projectId: uuid("project_id")
    .primaryKey()
    .references(() => secretProjects.id, { onDelete: "cascade" }),
  publicKey: text("public_key").notNull(),
  fingerprint: text("fingerprint").notNull(),
  privateEnc: text("private_enc").notNull(),
  nextSerial: integer("next_serial").notNull().default(1),
  createdAt: createdAt(),
  rotatedAt: timestamp("rotated_at", { withTimezone: true }),
})

export const secretSshCerts = pgTable(
  "secret_ssh_certs",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    serial: integer("serial").notNull(),
    keyId: text("key_id").notNull(),
    principals: text("principals").notNull(),
    publicFingerprint: text("public_fingerprint").notNull(),
    caFingerprint: text("ca_fingerprint").notNull(),
    issuedBy: text("issued_by").references(() => user.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("secret_ssh_certs_project_idx").on(t.projectId, t.createdAt)]
)

// S5 PKI. Private keys are sealed with the project key; certificates themselves are public.
export const secretCas = pgTable(
  "secret_cas",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    parentId: uuid("parent_id").references((): AnyPgColumn => secretCas.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    certPem: text("cert_pem").notNull(),
    keyEnc: text("key_enc").notNull(),
    subject: text("subject").notNull(),
    notAfter: timestamp("not_after", { withTimezone: true }).notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("secret_cas_project_idx").on(t.projectId)]
)

export const secretCertTemplates = pgTable(
  "secret_cert_templates",
  {
    id: id(),
    caId: uuid("ca_id")
      .notNull()
      .references(() => secretCas.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").$type<"server" | "client">().notNull(),
    sanPatterns: jsonb("san_patterns").$type<string[]>().notNull(),
    maxTtlDays: integer("max_ttl_days").notNull(),
  },
  (t) => [index("secret_cert_templates_ca_idx").on(t.caId)]
)

// The certificate store: uploaded, issued by a private CA, or issued by ACME.
// acme: how to renew it (account, challenge, DNS credential, auto-renew).
export const secretCerts = pgTable(
  "secret_certs",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    source: text("source").$type<"upload" | "ca" | "acme">().notNull(),
    certPem: text("cert_pem").notNull(),
    chainPem: text("chain_pem").notNull().default(""),
    keyEnc: text("key_enc"),
    subject: text("subject").notNull(),
    issuer: text("issuer").notNull(),
    serial: text("serial").notNull(),
    sans: jsonb("sans").$type<string[]>().notNull(),
    keyType: text("key_type").notNull(),
    fingerprint: text("fingerprint").notNull(),
    notBefore: timestamp("not_before", { withTimezone: true }).notNull(),
    notAfter: timestamp("not_after", { withTimezone: true }).notNull(),
    caId: uuid("ca_id").references(() => secretCas.id, { onDelete: "set null" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokeReason: integer("revoke_reason"),
    acme: jsonb("acme").$type<{ accountId: string; domains: string[]; challenge: "http-01" | "dns-01" | "manual"; credId: string | null; autoRenew: boolean; failedAt?: string }>(),
    warnedDays: integer("warned_days"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("secret_certs_project_idx").on(t.projectId), index("secret_certs_ca_idx").on(t.caId)]
)

export const secretAcmeAccounts = pgTable(
  "secret_acme_accounts",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    directory: text("directory").notNull(),
    email: text("email").notNull(),
    keyEnc: text("key_enc").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("secret_acme_accounts_dir_idx").on(t.projectId, t.directory)]
)

export const secretDnsCreds = pgTable(
  "secret_dns_creds",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    provider: text("provider").$type<"cloudflare" | "route53" | "digitalocean">().notNull(),
    credEnc: text("cred_enc").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("secret_dns_creds_project_idx").on(t.projectId)]
)

// One ACME order in flight. challenges holds what to publish (and the HTTP-01 tokens
// the public route answers with); certId is set when it ends in a certificate.
export const secretAcmeOrders = pgTable(
  "secret_acme_orders",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    accountId: uuid("account_id")
      .notNull()
      .references(() => secretAcmeAccounts.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    domains: jsonb("domains").$type<string[]>().notNull(),
    challenge: text("challenge").$type<"http-01" | "dns-01" | "manual">().notNull(),
    credId: uuid("cred_id").references(() => secretDnsCreds.id, { onDelete: "set null" }),
    autoRenew: boolean("auto_renew").notNull().default(true),
    status: text("status").$type<"working" | "awaiting" | "issued" | "failed">().notNull(),
    error: text("error"),
    orderEnc: text("order_enc"),
    keyEnc: text("key_enc"),
    challenges: jsonb("challenges").$type<{ domain: string; type: string; token: string; keyAuth: string; record?: { name: string; value: string }; url: string }[]>().notNull().default([]),
    renewCertId: uuid("renew_cert_id").references(() => secretCerts.id, { onDelete: "cascade" }),
    certId: uuid("cert_id").references(() => secretCerts.id, { onDelete: "set null" }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("secret_acme_orders_project_idx").on(t.projectId, t.createdAt)]
)

export const secretWatches = pgTable(
  "secret_watches",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    host: text("host").notNull(),
    port: integer("port").notNull().default(443),
    subject: text("subject"),
    issuer: text("issuer"),
    notAfter: timestamp("not_after", { withTimezone: true }),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    error: text("error"),
    warnedDays: integer("warned_days"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("secret_watches_target_idx").on(t.projectId, t.host, t.port)]
)

// Typed items. Everything but the name, kind and expiry is in dataEnc (sealed JSON);
// a small file lives there too (base64, 1 MB max), so it rides along with DB backups.
export const secretItems = pgTable(
  "secret_items",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"login" | "api_key" | "db" | "note" | "file">().notNull(),
    name: text("name").notNull(),
    dataEnc: text("data_enc").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    warnedDays: integer("warned_days"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("secret_items_project_idx").on(t.projectId)]
)

// ---- Secrets S6a: dynamic database credentials and rotation -----------------

export type DbEngine = "postgres" | "mysql" | "redis" | "mongodb"

// A database Nimbus can create short-lived users on. The admin login is sealed; the
// role template (creation and revoke statements with {{username}} {{password}}
// {{expiry}}) lives here too, one per connection.
export const secretDbConnections = pgTable(
  "secret_db_connections",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    engine: text("engine").$type<DbEngine | "registry-pull">().notNull(),
    host: text("host").notNull(),
    port: integer("port").notNull(),
    // Postgres/MySQL database, Mongo auth database; empty for Redis.
    database: text("database").notNull().default(""),
    tls: boolean("tls").notNull().default(false),
    adminEnc: text("admin_enc").notNull(),
    createSql: text("create_sql").notNull(),
    revokeSql: text("revoke_sql").notNull(),
    defaultTtl: integer("default_ttl").notNull(),
    maxTtl: integer("max_ttl").notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("secret_db_connections_name_idx").on(t.projectId, t.name)]
)

// One issued user. The password stays sealed so an admin can reveal it again until it ends.
export const secretDbLeases = pgTable(
  "secret_db_leases",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => secretDbConnections.id, { onDelete: "cascade" }),
    username: text("username").notNull(),
    passwordEnc: text("password_enc").notNull(),
    issuedBy: text("issued_by").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    // The last revoke attempt's error, so a failed one is retried by the sweep and shown.
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [index("secret_db_leases_conn_idx").on(t.connectionId, t.createdAt)]
)

// A secret whose value Nimbus changes on the database. alternate mode swaps between
// username and usernameB (both must exist) and also writes the user name to usernameKey.
export const secretRotations = pgTable(
  "secret_rotations",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    secretId: uuid("secret_id")
      .notNull()
      .references(() => secrets.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => secretDbConnections.id, { onDelete: "cascade" }),
    username: text("username").notNull(),
    usernameB: text("username_b"),
    usernameKey: text("username_key"),
    // Which of the two the secret holds now (alternate mode).
    active: text("active"),
    intervalDays: integer("interval_days"),
    nextAt: timestamp("next_at", { withTimezone: true }),
    lastAt: timestamp("last_at", { withTimezone: true }),
    error: text("error"),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("secret_rotations_secret_idx").on(t.secretId)]
)

// ---- Secrets S6b: KMS keys, leak findings, root key rotation ----------------

// A named key in a project's KMS. kind: aes (encrypt/decrypt), ed25519 or p256 (sign/verify).
export const secretKmsKeys = pgTable(
  "secret_kms_keys",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => secretProjects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").$type<"aes" | "ed25519" | "p256">().notNull(),
    // Disabled keys refuse every operation, old versions included.
    state: text("state").$type<"enabled" | "disabled">().notNull().default("enabled"),
    latest: integer("latest").notNull().default(1),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("secret_kms_keys_name_idx").on(t.projectId, t.name)]
)

// Key material per version, sealed with the project data key. publicKey is PEM for the asymmetric kinds.
export const secretKmsVersions = pgTable(
  "secret_kms_versions",
  {
    keyId: uuid("key_id")
      .notNull()
      .references(() => secretKmsKeys.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    materialEnc: text("material_enc").notNull(),
    publicKey: text("public_key"),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.keyId, t.version] })]
)

// A suspected secret in one of a member's files. Only a hash and a masked preview are kept.
export const secretLeaks = pgTable(
  "secret_leaks",
  {
    id: id(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    rule: text("rule").notNull(),
    line: integer("line").notNull(),
    masked: text("masked").notNull(),
    hash: text("hash").notNull(),
    status: text("status").$type<"open" | "dismissed" | "false_positive" | "moved">().notNull().default("open"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("secret_leaks_node_hash_idx").on(t.nodeId, t.hash), index("secret_leaks_owner_idx").on(t.ownerId, t.status)]
)

// Hashes a member marked "false positive": never reported again, in any file.
export const secretLeakAllow = pgTable(
  "secret_leak_allow",
  {
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    hash: text("hash").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.hash] })]
)

// One row (id 1): which root key is in use, since when, and the re-wrap job's progress.
export const secretRootKey = pgTable("secret_root_key", {
  id: integer("id").primaryKey().default(1),
  fingerprint: text("fingerprint").notNull(),
  since: timestamp("since", { withTimezone: true }).notNull().defaultNow(),
  running: boolean("running").notNull().default(false),
  total: integer("total").notNull().default(0),
  done: integer("done").notNull().default(0),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  error: text("error"),
})

// S3 API (lib/s3api). A bucket is a folder its member marked; the name is unique
// per member, since the access key already says whose buckets are meant. The
// folder can be one shared with them; access is checked on every request.
export const s3Buckets = pgTable(
  "s3_buckets",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    nodeId: uuid("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Skips thumbnails, indexing, edit notifications and Recent for files that come in over S3.
    quiet: boolean("quiet").notNull().default(false),
    // Largest size of the bucket's files; null falls back to settings.s3DefaultQuota.
    quotaBytes: bigint("quota_bytes", { mode: "number" }),
    // The random part of the /_public/<id>/ URL; null while public read is off.
    publicId: text("public_id").unique(),
    cors: jsonb("cors").$type<CorsRule[]>(),
    lifecycle: jsonb("lifecycle").$type<LifecycleRule[]>(),
    lifecycleLastRun: jsonb("lifecycle_last_run").$type<LifecycleRun>(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("s3_buckets_user_name_idx").on(t.userId, t.name),
    uniqueIndex("s3_buckets_user_node_idx").on(t.userId, t.nodeId),
    index("s3_buckets_node_idx").on(t.nodeId),
  ]
)

// S3 access keys. SigV4 needs the secret itself to check a signature, so it's
// sealed with lib/crypto.ts (AES-256-GCM under BETTER_AUTH_SECRET) instead of hashed.
export const s3Keys = pgTable(
  "s3_keys",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    accessKeyId: text("access_key_id").notNull().unique(),
    secretEnc: text("secret_enc").notNull(),
    access: text("access").$type<"rw" | "ro">().notNull(),
    // Off: only the buckets in s3_key_buckets.
    allBuckets: boolean("all_buckets").notNull().default(true),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    lastIp: text("last_ip"),
    // What the key may do: list, read, write, delete. `access` is the old rw/ro switch, kept in step but no longer read.
    perms: text("perms").array().notNull().default(sql`'{list,read,write,delete}'`),
    // Limits the key to object keys starting with this.
    prefix: text("prefix"),
    // IPv4/IPv6 addresses or CIDR ranges; null or empty means anywhere.
    allowedIps: text("allowed_ips").array(),
    // After a rotation the old secret still signs until secretPrevUntil.
    secretPrevEnc: text("secret_prev_enc"),
    secretPrevUntil: timestamp("secret_prev_until", { withTimezone: true }),
    rotatedAt: timestamp("rotated_at", { withTimezone: true }),
    rotateEveryDays: integer("rotate_every_days"),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    rotateNotifiedAt: timestamp("rotate_notified_at", { withTimezone: true }),
    expiryNotifiedAt: timestamp("expiry_notified_at", { withTimezone: true }),
  },
  (t) => [
    index("s3_keys_user_idx").on(t.userId),
    check("s3_keys_access_check", sql`${t.access} in ('rw', 'ro')`),
  ]
)

export const s3KeyBuckets = pgTable(
  "s3_key_buckets",
  {
    keyId: uuid("key_id")
      .notNull()
      .references(() => s3Keys.id, { onDelete: "cascade" }),
    bucketId: uuid("bucket_id")
      .notNull()
      .references(() => s3Buckets.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.keyId, t.bucketId] })]
)

// Multipart uploads in progress. Parts go straight to the backing store's own
// multipart upload under backing_key; Complete turns it into a file version.
// The worker aborts ones older than 7 days.
export const s3Multipart = pgTable(
  "s3_multipart",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    bucketId: uuid("bucket_id")
      .notNull()
      .references(() => s3Buckets.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    backingKey: text("backing_key").notNull(),
    backingUploadId: text("backing_upload_id").notNull(),
    // Bytes of the parts so far, counted against the folder owner's quota.
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    meta: jsonb("meta").$type<{ contentType?: string; user?: Record<string, string>; headers?: Record<string, string> }>(),
    createdAt: createdAt(),
  },
  (t) => [
    index("s3_multipart_bucket_idx").on(t.bucketId),
    index("s3_multipart_created_idx").on(t.createdAt),
  ]
)

// S3 request counts per bucket, key and hour ('h'), or per day ('d') once rolled up after
// 30 days. Written by the worker from Redis counters. key_id has no foreign key: revoking
// a key keeps its history (the page shows "Deleted key"); null would mean a request no key made.
export const s3Usage = pgTable(
  "s3_usage",
  {
    id: id(),
    bucketId: uuid("bucket_id")
      .notNull()
      .references(() => s3Buckets.id, { onDelete: "cascade" }),
    keyId: uuid("key_id"),
    hour: timestamp("hour", { withTimezone: true }).notNull(),
    granularity: text("granularity").$type<"h" | "d">().notNull(),
    reads: bigint("reads", { mode: "number" }).notNull().default(0),
    writes: bigint("writes", { mode: "number" }).notNull().default(0),
    lists: bigint("lists", { mode: "number" }).notNull().default(0),
    deletes: bigint("deletes", { mode: "number" }).notNull().default(0),
    bytesIn: bigint("bytes_in", { mode: "number" }).notNull().default(0),
    bytesOut: bigint("bytes_out", { mode: "number" }).notNull().default(0),
    e4xx: bigint("e4xx", { mode: "number" }).notNull().default(0),
    e5xx: bigint("e5xx", { mode: "number" }).notNull().default(0),
    // Requests per user-agent family and per client address (the busiest 20).
    agents: jsonb("agents").$type<Record<string, number>>().notNull().default(sql`'{}'`),
    ips: jsonb("ips").$type<Record<string, number>>().notNull().default(sql`'{}'`),
  },
  (t) => [
    unique("s3_usage_row_idx").on(t.bucketId, t.keyId, t.hour, t.granularity).nullsNotDistinct(),
    index("s3_usage_hour_idx").on(t.hour),
    check("s3_usage_granularity_check", sql`${t.granularity} in ('h', 'd')`),
  ]
)

// Writes and failed requests, kept 30 days.
export const s3Activity = pgTable(
  "s3_activity",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    bucketId: uuid("bucket_id")
      .notNull()
      .references(() => s3Buckets.id, { onDelete: "cascade" }),
    keyId: uuid("key_id"),
    at: timestamp("at", { withTimezone: true }).notNull(),
    op: text("op").notNull(),
    objectKey: text("object_key"),
    status: integer("status").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    ip: text("ip"),
    agent: text("agent"),
  },
  (t) => [index("s3_activity_bucket_idx").on(t.bucketId, t.at), index("s3_activity_key_idx").on(t.keyId, t.at)]
)

// A bucket's size once a day, for the storage trend.
export const s3StorageDaily = pgTable(
  "s3_storage_daily",
  {
    bucketId: uuid("bucket_id")
      .notNull()
      .references(() => s3Buckets.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    bytes: bigint("bytes", { mode: "number" }).notNull(),
    objects: bigint("objects", { mode: "number" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.bucketId, t.day] })]
)

// Container registry (lib/registry). A namespace is the first path part
// (registry.example.com/<namespace>/<repo>): one per user (ref_id = user id) or org
// (ref_id = registry_orgs.id). Its name is unique across both, lowercase.
export const registryNamespaces = pgTable(
  "registry_namespaces",
  {
    id: id(),
    name: text("name").notNull(),
    kind: text("kind").$type<"user" | "org">().notNull(),
    refId: text("ref_id").notNull(),
    // Null follows settings.registry_default_quota_bytes.
    quotaBytes: bigint("quota_bytes", { mode: "number" }),
    // Cleanup policy for every repo without its own. Null: none.
    policy: jsonb("policy").$type<Policy>(),
    // Image policy (max Critical/High, age, signed, blocked licenses, block pulls). Null: none.
    imagePolicy: jsonb("image_policy").$type<{ maxCritical?: number | null; maxHigh?: number | null; maxAgeDays?: number | null; requireSigned?: boolean; blockedLicenses?: string[]; blockPulls?: boolean }>(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("registry_namespaces_name_idx").on(sql`lower(${t.name})`),
    uniqueIndex("registry_namespaces_ref_idx").on(t.kind, t.refId),
    check("registry_namespaces_kind_check", sql`${t.kind} in ('user', 'org')`),
  ]
)

export const registryOrgs = pgTable("registry_orgs", {
  id: id(),
  displayName: text("display_name").notNull(),
  createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
  createdAt: createdAt(),
})

export const registryOrgMembers = pgTable(
  "registry_org_members",
  {
    orgId: uuid("org_id")
      .notNull()
      .references(() => registryOrgs.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").$type<"owner" | "write" | "read">().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.orgId, t.userId] }),
    index("registry_org_members_user_idx").on(t.userId),
    check("registry_org_members_role_check", sql`${t.role} in ('owner', 'write', 'read')`),
  ]
)

export const registryRepos = pgTable(
  "registry_repos",
  {
    id: id(),
    namespaceId: uuid("namespace_id")
      .notNull()
      .references(() => registryNamespaces.id, { onDelete: "cascade" }),
    // The part after the namespace, may contain slashes.
    name: text("name").notNull(),
    isPublic: boolean("is_public").notNull().default(false),
    // Glob (e.g. "v*") of tags that can't be overwritten or deleted; null: none.
    immutablePattern: text("immutable_pattern"),
    // Null inherits the namespace policy.
    policy: jsonb("policy").$type<Policy>(),
    readme: text("readme"),
    blockCritical: boolean("block_critical").notNull().default(false),
    // Archived: read-only (pulls work, pushes and deletes are refused).
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    // Short description; follows the image label until someone types one.
    description: varchar("description", { length: 100 }),
    descriptionCustom: boolean("description_custom").notNull().default(false),
    // Secret in the build status badge URL of a private repository; null until someone makes one.
    badgeToken: text("badge_token"),
    createdAt: createdAt(),
    // Soft delete (registry trash); purged after 7 days.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("registry_repos_ns_name_idx").on(t.namespaceId, t.name)]
)

// Per-repo access for a member who isn't in the org (or needs more than their org role).
export const registryRepoCollaborators = pgTable(
  "registry_repo_collaborators",
  {
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: text("role").$type<"read" | "write" | "admin">().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.repoId, t.userId] }),
    index("registry_repo_collaborators_user_idx").on(t.userId),
    check("registry_repo_collaborators_role_check", sql`${t.role} in ('read', 'write', 'admin')`),
  ]
)

export const registryTeams = pgTable(
  "registry_teams",
  {
    id: id(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => registryOrgs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("registry_teams_org_name_idx").on(t.orgId, sql`lower(${t.name})`)]
)

export const registryTeamMembers = pgTable(
  "registry_team_members",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => registryTeams.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.userId] }), index("registry_team_members_user_idx").on(t.userId)]
)

export const registryTeamRepos = pgTable(
  "registry_team_repos",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => registryTeams.id, { onDelete: "cascade" }),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    role: text("role").$type<"read" | "write" | "admin">().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.repoId] }),
    index("registry_team_repos_repo_idx").on(t.repoId),
    check("registry_team_repos_role_check", sql`${t.role} in ('read', 'write', 'admin')`),
  ]
)

// A repo's old name after a rename or move: it keeps answering reads until expiresAt.
export const registryRepoAliases = pgTable(
  "registry_repo_aliases",
  {
    id: id(),
    namespaceId: uuid("namespace_id")
      .notNull()
      .references(() => registryNamespaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [uniqueIndex("registry_repo_aliases_ns_name_idx").on(t.namespaceId, sql`lower(${t.name})`), index("registry_repo_aliases_repo_idx").on(t.repoId)]
)

// Activity log for a namespace and its repos (kept 90 days). The repo is kept as null when it's purged.
export const registryEvents = pgTable(
  "registry_events",
  {
    id: id(),
    namespaceId: uuid("namespace_id")
      .notNull()
      .references(() => registryNamespaces.id, { onDelete: "cascade" }),
    repoId: uuid("repo_id").references(() => registryRepos.id, { onDelete: "set null" }),
    actorId: text("actor_id").references(() => user.id, { onDelete: "set null" }),
    actorName: text("actor_name").notNull(),
    action: text("action").notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    ip: text("ip"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("registry_events_ns_idx").on(t.namespaceId, t.at.desc()), index("registry_events_repo_idx").on(t.repoId, t.at.desc())]
)

// Layers and configs, stored once by digest at registry/b/<uuid> in the main bucket.
export const registryBlobs = pgTable("registry_blobs", {
  digest: text("digest").primaryKey(),
  key: text("key").notNull(),
  size: bigint("size", { mode: "number" }).notNull(),
  createdAt: createdAt(),
})

// Which repos hold a blob: authorizes reads and cross-repo mounts, counts quota.
export const registryRepoBlobs = pgTable(
  "registry_repo_blobs",
  {
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    digest: text("digest")
      .notNull()
      .references(() => registryBlobs.digest, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.repoId, t.digest] }), index("registry_repo_blobs_digest_idx").on(t.digest)]
)

export const registryManifests = pgTable(
  "registry_manifests",
  {
    id: id(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    digest: text("digest").notNull(),
    mediaType: text("media_type").notNull(),
    artifactType: text("artifact_type"),
    // Digest of the manifest this one refers to (referrers API).
    subject: text("subject"),
    // The exact bytes pushed (limit 4 MB), so the digest stays valid.
    bytes: bytea("bytes").notNull(),
    size: integer("size").notNull(),
    // Index children's platforms, e.g. ["linux/amd64", "linux/arm64"].
    platforms: jsonb("platforms").$type<string[]>(),
    annotations: jsonb("annotations").$type<Record<string, string>>(),
    createdAt: createdAt(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("registry_manifests_repo_digest_idx").on(t.repoId, t.digest),
    index("registry_manifests_subject_idx").on(t.repoId, t.subject),
  ]
)

// What a manifest names: a blob (config, layer) or a child manifest. GC follows these.
export const registryManifestRefs = pgTable(
  "registry_manifest_refs",
  {
    manifestId: uuid("manifest_id")
      .notNull()
      .references(() => registryManifests.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"blob" | "manifest">().notNull(),
    digest: text("digest").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.manifestId, t.kind, t.digest] }),
    index("registry_manifest_refs_digest_idx").on(t.digest),
  ]
)

export const registryTags = pgTable(
  "registry_tags",
  {
    id: id(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    digest: text("digest").notNull(),
    pushedBy: text("pushed_by").references(() => user.id, { onDelete: "set null" }),
    pushedAt: timestamp("pushed_at", { withTimezone: true }).notNull().defaultNow(),
    lastPulledAt: timestamp("last_pulled_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("registry_tags_repo_name_idx").on(t.repoId, t.name).where(sql`${t.deletedAt} is null`),
    index("registry_tags_repo_digest_idx").on(t.repoId, t.digest),
  ]
)

// Blob uploads in progress: an S3 multipart upload plus the sha256 state, so
// PATCH can continue across requests and PUT checks the digest without re-reading.
export const registryUploads = pgTable(
  "registry_uploads",
  {
    id: id(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    s3Key: text("s3_key").notNull(),
    s3UploadId: text("s3_upload_id").notNull(),
    parts: jsonb("parts").$type<{ n: number; etag: string }[]>().notNull().default([]),
    offset: bigint("offset", { mode: "number" }).notNull().default(0),
    // hash-wasm sha256 save() output, base64.
    hashState: text("hash_state"),
    // Bytes under 5 MB not yet uploaded as a part, staged as a temp object.
    tailKey: text("tail_key"),
    tailSize: integer("tail_size").notNull().default(0),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("registry_uploads_repo_idx").on(t.repoId), index("registry_uploads_updated_idx").on(t.updatedAt)]
)

// Registry tokens (NMCR…), sent as the Basic password. Sealed with lib/crypto.ts
// so they can be shown again; the secret is compared after decrypting.
export const registryTokens = pgTable(
  "registry_tokens",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // The NMCR… id part used as the lookup key.
    prefix: text("prefix").notNull().unique(),
    secretEnc: text("secret_enc").notNull(),
    access: text("access").$type<"pull" | "push" | "delete">().notNull(),
    // Off: only the repos in registry_token_repos.
    allRepos: boolean("all_repos").notNull().default(true),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    lastIp: text("last_ip"),
  },
  (t) => [
    index("registry_tokens_user_idx").on(t.userId),
    check("registry_tokens_access_check", sql`${t.access} in ('pull', 'push', 'delete')`),
  ]
)

export const registryTokenRepos = pgTable(
  "registry_token_repos",
  {
    tokenId: uuid("token_id")
      .notNull()
      .references(() => registryTokens.id, { onDelete: "cascade" }),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.tokenId, t.repoId] })]
)

export const registryPullsDaily = pgTable(
  "registry_pulls_daily",
  {
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    tag: text("tag").notNull(),
    day: date("day").notNull(),
    count: integer("count").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.repoId, t.tag, t.day] })]
)

// Pull-through sources, set by admins. Cached copies live under mirror/<name>/….
export const registryUpstreams = pgTable("registry_upstreams", {
  id: id(),
  // The path part: mirror/<name>/<repo>.
  name: text("name").notNull().unique(),
  url: text("url").notNull(),
  username: text("username"),
  passwordEnc: text("password_enc"),
  // Cached tags and blobs expire after this many days without a pull.
  ttlDays: integer("ttl_days").notNull().default(30),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: createdAt(),
})

export const registryScans = pgTable(
  "registry_scans",
  {
    id: id(),
    manifestId: uuid("manifest_id")
      .notNull()
      .references(() => registryManifests.id, { onDelete: "cascade" }),
    status: text("status").$type<"pending" | "running" | "done" | "failed">().notNull().default("pending"),
    critical: integer("critical").notNull().default(0),
    high: integer("high").notNull().default(0),
    medium: integer("medium").notNull().default(0),
    low: integer("low").notNull().default(0),
    report: jsonb("report"),
    // Trivy's package list (capped at 20k) and the OS it found; null until the image is scanned again.
    packages: jsonb("packages"),
    packagesTruncated: boolean("packages_truncated").notNull().default(false),
    os: jsonb("os").$type<{ family: string; name: string }>(),
    error: text("error"),
    scannedAt: timestamp("scanned_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("registry_scans_manifest_idx").on(t.manifestId)]
)

// Base-image advice, cached 24 h per image (lib/registry/advice.ts).
export const registryAdvice = pgTable(
  "registry_advice",
  {
    id: id(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    digest: text("digest").notNull(),
    result: jsonb("result").notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("registry_advice_repo_digest_idx").on(t.repoId, t.digest)]
)

// Webhooks for a namespace (repoId null) or one repo.
export const registryHooks = pgTable(
  "registry_hooks",
  {
    id: id(),
    namespaceId: uuid("namespace_id")
      .notNull()
      .references(() => registryNamespaces.id, { onDelete: "cascade" }),
    repoId: uuid("repo_id").references(() => registryRepos.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    // Sealed with lib/crypto.ts.
    secretEnc: text("secret_enc").notNull(),
    events: jsonb("events").$type<("push" | "delete" | "scan" | "build")[]>().notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [index("registry_hooks_ns_idx").on(t.namespaceId)]
)

export const registryHookDeliveries = pgTable(
  "registry_hook_deliveries",
  {
    id: id(),
    hookId: uuid("hook_id")
      .notNull()
      .references(() => registryHooks.id, { onDelete: "cascade" }),
    event: text("event").notNull(),
    payload: jsonb("payload").notNull(),
    status: integer("status"),
    error: text("error"),
    attempts: integer("attempts").notNull().default(0),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("registry_hook_deliveries_hook_idx").on(t.hookId, t.createdAt)]
)

// ---- Automated builds (lib/registry/builds.ts, scripts/registry-build.ts) ----------------------

// Where a repo's builds come from; one per repo. url: "owner/name" for GitHub, the clone URL for git.
// A saved git credential (GitHub token, GitLab/Gitea/git token, SSH key) owned by a user's or an org's namespace.
// Build sources point at it; replacing the secret updates every source that uses it. secretEnc is sealed with
// lib/crypto.ts: the token, or the private key for provider "ssh".
export const registryGitConnections = pgTable(
  "registry_git_connections",
  {
    id: id(),
    namespaceId: uuid("namespace_id")
      .notNull()
      .references(() => registryNamespaces.id, { onDelete: "cascade" }),
    provider: text("provider").$type<"github" | "gitlab" | "gitea" | "git" | "ssh">().notNull(),
    name: text("name").notNull(),
    username: text("username"),
    // The account the token belongs to (a GitHub login).
    account: text("account"),
    host: text("host"),
    secretEnc: text("secret_enc").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    // The 7-day warning went out; cleared when the secret is replaced.
    warnedAt: timestamp("warned_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("registry_git_connections_name_idx").on(t.namespaceId, sql`lower(${t.name})`),
    check("registry_git_connections_provider_check", sql`${t.provider} in ('github', 'gitlab', 'gitea', 'git', 'ssh')`),
  ]
)

export const registryBuildSources = pgTable("registry_build_sources", {
  id: id(),
  repoId: uuid("repo_id")
    .notNull()
    .unique()
    .references(() => registryRepos.id, { onDelete: "cascade" }),
  kind: text("kind").$type<"github" | "git" | "upload">().notNull(),
  url: text("url"),
  // Sealed with lib/crypto.ts: the GitHub token, or JSON {username?, token?, sshKey?} for git.
  credentialEnc: text("credential_enc"),
  // A saved connection supplies the credential instead. Deleted: connectionId goes null and connectionLost is set.
  connectionId: uuid("connection_id").references(() => registryGitConnections.id, { onDelete: "set null" }),
  connectionLost: boolean("connection_lost").notNull().default(false),
  webhookSecretEnc: text("webhook_secret_enc"),
  githubHookId: bigint("github_hook_id", { mode: "number" }),
  lastDeliveryAt: timestamp("last_delivery_at", { withTimezone: true }),
  createdAt: createdAt(),
})

export const registryBuildRules = pgTable(
  "registry_build_rules",
  {
    id: id(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    sourceType: text("source_type").$type<"branch" | "tag">().notNull(),
    pattern: text("pattern").notNull(),
    tags: text("tags").array().notNull(),
    dockerfile: text("dockerfile").notNull().default("Dockerfile"),
    context: text("context").notNull().default("."),
    buildArgs: jsonb("build_args").$type<{ key: string; value: string }[]>().notNull().default([]),
    secretRefs: jsonb("secret_refs").$type<{ id: string; projectId: string; env: string; key: string }[]>().notNull().default([]),
    platforms: text("platforms").array().notNull().default([]),
    failOnCritical: boolean("fail_on_critical").notNull().default(false),
    schedule: text("schedule"),
    enabled: boolean("enabled").notNull().default(true),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [index("registry_build_rules_repo_idx").on(t.repoId), check("registry_build_rules_type_check", sql`${t.sourceType} in ('branch', 'tag')`)]
)

export const registryBuilds = pgTable(
  "registry_builds",
  {
    id: id(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    ruleId: uuid("rule_id").references(() => registryBuildRules.id, { onDelete: "set null" }),
    trigger: text("trigger").$type<"push" | "tag" | "manual" | "schedule" | "cli" | "upload">().notNull(),
    ref: text("ref"),
    commit: text("commit"),
    status: text("status").$type<"queued" | "waiting" | "running" | "success" | "failed" | "cancelled" | "stopped">().notNull().default("queued"),
    reason: text("reason"),
    tags: text("tags").array().notNull().default([]),
    digest: text("digest"),
    // What the runner needs, frozen at start: {rule fields, tarKey?, sourceKind, ...}. No secret values.
    spec: jsonb("spec").$type<Record<string, unknown>>().notNull().default({}),
    logKey: text("log_key"),
    logTail: text("log_tail").notNull().default(""),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("registry_builds_repo_idx").on(t.repoId, t.createdAt),
    check("registry_builds_status_check", sql`${t.status} in ('queued', 'waiting', 'running', 'success', 'failed', 'cancelled', 'stopped')`),
  ]
)

// ---- Git Backup (/more/github-backup, lib/gitbackup/) -------------------------------------------

// A git host token kept for backups only. secretEnc is sealed with lib/crypto.ts. host: base URL for
// self-hosted servers (null = the provider's cloud). Jobs may instead use a Registry connection.
export const gitBackupConnections = pgTable(
  "git_backup_connections",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: text("provider").$type<"github" | "gitlab" | "gitea" | "forgejo">().notNull(),
    name: text("name").notNull(),
    account: text("account"),
    host: text("host"),
    // "pat" or "oauth".
    via: text("via").$type<"pat" | "oauth">().notNull().default("pat"),
    secretEnc: text("secret_enc").notNull(),
    last4: text("last4").notNull(),
    scopes: text("scopes").array().notNull().default([]),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    warnedAt: timestamp("warned_at", { withTimezone: true }),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("git_backup_connections_name_idx").on(t.userId, sql`lower(${t.name})`),
    check("git_backup_connections_provider_check", sql`${t.provider} in ('github', 'gitlab', 'gitea', 'forgejo')`),
  ]
)

// One backup job: a connection + repos + one S3 destination + a schedule.
export const gitBackupJobs = pgTable(
  "git_backup_jobs",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Exactly one of these is set.
    connectionId: uuid("connection_id").references(() => gitBackupConnections.id, { onDelete: "restrict" }),
    registryConnectionId: uuid("registry_connection_id").references(() => registryGitConnections.id, { onDelete: "restrict" }),
    destKind: text("dest_kind").$type<"nimbus" | "s3">().notNull(),
    // Nimbus S3: the bucket and the scoped key made for this job.
    bucketId: uuid("bucket_id").references(() => s3Buckets.id, { onDelete: "set null" }),
    keyId: uuid("key_id").references(() => s3Keys.id, { onDelete: "set null" }),
    // External S3 (also filled for Nimbus S3 so the runner treats both the same). Secret sealed.
    s3Endpoint: text("s3_endpoint"),
    s3Region: text("s3_region"),
    s3Bucket: text("s3_bucket"),
    s3AccessKey: text("s3_access_key"),
    s3SecretEnc: text("s3_secret_enc"),
    s3PathStyle: boolean("s3_path_style").notNull().default(true),
    prefix: text("prefix").notNull().default("git-backup"),
    intervalMin: integer("interval_min").notNull().default(60),
    keepLast: integer("keep_last").notNull().default(10),
    lfs: boolean("lfs").notNull().default(true),
    paused: boolean("paused").notNull().default(false),
    // Owners (user or org logins) whose new repos join automatically.
    autoOwners: text("auto_owners").array().notNull().default([]),
    webhookEnabled: boolean("webhook_enabled").notNull().default(false),
    webhookSecretEnc: text("webhook_secret_enc"),
    failStreak: integer("fail_streak").notNull().default(0),
    alertedAt: timestamp("alerted_at", { withTimezone: true }),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastStatus: text("last_status").$type<"ok" | "partial" | "failed">(),
    createdAt: createdAt(),
  },
  (t) => [
    index("git_backup_jobs_user_idx").on(t.userId),
    check("git_backup_jobs_dest_check", sql`${t.destKind} in ('nimbus', 's3')`),
    check("git_backup_jobs_conn_check", sql`(${t.connectionId} is null) <> (${t.registryConnectionId} is null)`),
  ]
)

// A repo in a job. refsHash: sha256 of the sorted `git ls-remote` output at the last snapshot.
export const gitBackupRepos = pgTable(
  "git_backup_repos",
  {
    id: id(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => gitBackupJobs.id, { onDelete: "cascade" }),
    owner: text("owner").notNull(),
    name: text("name").notNull(),
    cloneUrl: text("clone_url").notNull(),
    private: boolean("private").notNull().default(true),
    // Null: the job's interval.
    intervalMin: integer("interval_min"),
    autoAdded: boolean("auto_added").notNull().default(false),
    refsHash: text("refs_hash"),
    status: text("status").$type<"pending" | "ok" | "error" | "gone">().notNull().default("pending"),
    lastError: text("last_error"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastBackupAt: timestamp("last_backup_at", { withTimezone: true }),
    nextDueAt: timestamp("next_due_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("git_backup_repos_job_repo_idx").on(t.jobId, sql`lower(${t.owner})`, sql`lower(${t.name})`),
    index("git_backup_repos_due_idx").on(t.nextDueAt),
    check("git_backup_repos_status_check", sql`${t.status} in ('pending', 'ok', 'error', 'gone')`),
  ]
)

// One uploaded archive. key: object key of the .tar.gz; manifest.json sits next to it.
export const gitBackupSnapshots = pgTable(
  "git_backup_snapshots",
  {
    id: id(),
    repoId: uuid("repo_id")
      .notNull()
      .references(() => gitBackupRepos.id, { onDelete: "cascade" }),
    runId: uuid("run_id"),
    key: text("key").notNull(),
    // HEAD of the default branch at snapshot time.
    sha: text("sha").notNull(),
    refs: integer("refs").notNull().default(0),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    lfs: boolean("lfs").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("git_backup_snapshots_repo_idx").on(t.repoId, t.createdAt)]
)

// One run of a job (scheduled, manual, webhook or first). results: per-repo outcome list.
export const gitBackupRuns = pgTable(
  "git_backup_runs",
  {
    id: id(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => gitBackupJobs.id, { onDelete: "cascade" }),
    trigger: text("trigger").$type<"schedule" | "manual" | "webhook" | "first">().notNull(),
    force: boolean("force").notNull().default(false),
    status: text("status").$type<"running" | "ok" | "partial" | "failed">().notNull().default("running"),
    checked: integer("checked").notNull().default(0),
    changed: integer("changed").notNull().default(0),
    failed: integer("failed").notNull().default(0),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    results: jsonb("results")
      .$type<{ repoId: string; repo: string; outcome: "skipped" | "backed_up" | "failed" | "gone"; error?: string; size?: number; snapshotId?: string }[]>()
      .notNull()
      .default([]),
    startedAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("git_backup_runs_job_idx").on(t.jobId, t.startedAt),
    // One running run per job, so a tick and a webhook racing can't both start one.
    uniqueIndex("git_backup_runs_one_running_idx").on(t.jobId).where(sql`${t.status} = 'running'`),
  ]
)

// Registry Cleanup & Mirror (/more/registry-tools). A rule trims tags and untagged images of one repo
// (repoId) or of every repo the member manages whose "namespace/name" matches `pattern`, on an interval.
export const registryRules = pgTable(
  "registry_rules",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Exactly one of these is set.
    repoId: uuid("repo_id").references(() => registryRepos.id, { onDelete: "cascade" }),
    pattern: text("pattern"),
    keepLast: integer("keep_last"),
    olderThanDays: integer("older_than_days"),
    keepRegex: text("keep_regex"),
    deleteUntagged: boolean("delete_untagged").notNull().default(false),
    intervalMin: integer("interval_min").notNull().default(1440),
    enabled: boolean("enabled").notNull().default(true),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastStatus: text("last_status").$type<"ok" | "failed">(),
    failStreak: integer("fail_streak").notNull().default(0),
    alertedAt: timestamp("alerted_at", { withTimezone: true }),
    nextDueAt: timestamp("next_due_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    index("registry_rules_user_idx").on(t.userId),
    index("registry_rules_due_idx").on(t.nextDueAt),
    check("registry_rules_scope_check", sql`(${t.repoId} is null) <> (${t.pattern} is null)`),
  ]
)

// Copies tags of an upstream image into a Nimbus repo. `upstream`: "alpine", "ghcr.io/org/app", "host:5000/x/y".
// `tags`: comma-separated names or globs; at most `cap` of them (newest by version order) are mirrored.
// lastDigests: tag -> digest at the last run, so an unchanged tag is skipped. The password is sealed by lib/crypto.
export const registryMirrors = pgTable(
  "registry_mirrors",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    upstream: text("upstream").notNull(),
    tags: text("tags").notNull().default("latest"),
    cap: integer("cap").notNull().default(5),
    targetRepoId: uuid("target_repo_id")
      .notNull()
      .references(() => registryRepos.id, { onDelete: "cascade" }),
    username: text("username"),
    passwordEnc: text("password_enc"),
    intervalMin: integer("interval_min").notNull().default(1440),
    enabled: boolean("enabled").notNull().default(true),
    lastDigests: jsonb("last_digests").$type<Record<string, string>>().notNull().default({}),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastStatus: text("last_status").$type<"ok" | "failed">(),
    failStreak: integer("fail_streak").notNull().default(0),
    alertedAt: timestamp("alerted_at", { withTimezone: true }),
    nextDueAt: timestamp("next_due_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [index("registry_mirrors_user_idx").on(t.userId), index("registry_mirrors_due_idx").on(t.nextDueAt)]
)

// History of rule and mirror runs. refId is the rule or mirror (no foreign key: history outlives it); label its name then.
export const registryToolRuns = pgTable(
  "registry_tool_runs",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"rule" | "mirror">().notNull(),
    refId: uuid("ref_id").notNull(),
    label: text("label").notNull(),
    trigger: text("trigger").$type<"schedule" | "manual">().notNull(),
    status: text("status").$type<"running" | "ok" | "failed">().notNull().default("running"),
    // Tags and images removed (rule) or tags copied (mirror).
    changed: integer("changed").notNull().default(0),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    lines: jsonb("lines").$type<string[]>().notNull().default([]),
    error: text("error"),
    startedAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("registry_tool_runs_user_idx").on(t.userId, t.startedAt),
    // One running run per rule or mirror, so a tick and a manual run racing can't both start one.
    uniqueIndex("registry_tool_runs_one_running_idx").on(t.refId).where(sql`${t.status} = 'running'`),
  ]
)

// ---- Media Converter (/more/convert) ----
// A member's own presets; the built-in ones are constants in lib/convert/rules.ts.
export const convertPresets = pgTable(
  "convert_presets",
  {
    id: id(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    preset: jsonb("preset").$type<import("../convert/rules").Preset>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("convert_presets_user_name_idx").on(t.userId, sql`lower(${t.name})`)]
)

// One conversion. preset is a copy of what ran; seconds is the media length once the worker has probed it (the daily quota counts it).
export const convertJobs = pgTable(
  "convert_jobs",
  {
    id: id(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    status: text("status").$type<"queued" | "running" | "done" | "failed" | "cancelled">().notNull().default("queued"),
    progress: integer("progress").notNull().default(0),
    etaSec: integer("eta_sec"),
    inputNodeId: uuid("input_node_id").references(() => nodes.id, { onDelete: "set null" }),
    inputName: text("input_name").notNull(),
    outputNodeId: uuid("output_node_id").references(() => nodes.id, { onDelete: "set null" }),
    outputName: text("output_name"),
    presetName: text("preset_name").notNull(),
    preset: jsonb("preset").$type<import("../convert/rules").Preset>().notNull(),
    seconds: integer("seconds"),
    watchId: uuid("watch_id"),
    error: text("error"),
    createdAt: createdAt(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("convert_jobs_user_idx").on(t.userId, t.createdAt),
    index("convert_jobs_input_idx").on(t.inputNodeId),
  ]
)

// New files in this folder (not its subfolders) are converted with the preset.
export const convertWatches = pgTable(
  "convert_watches",
  {
    id: id(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    folderNodeId: uuid("folder_node_id").notNull().references(() => nodes.id, { onDelete: "cascade" }),
    presetName: text("preset_name").notNull(),
    preset: jsonb("preset").$type<import("../convert/rules").Preset>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("convert_watches_folder_preset_idx").on(t.folderNodeId, t.presetName)]
)

// ---- Cloud Import (/more/import) ----
// A saved source. configEnc is the sealed rclone remote (JSON of rclone options, token included); root is a path prefix
// inside it (an S3 bucket). error is why the last check failed.
export const importConnections = pgTable(
  "import_connections",
  {
    id: id(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    provider: text("provider").$type<"gdrive" | "gphotos" | "dropbox" | "onedrive" | "s3" | "webdav" | "sftp">().notNull(),
    label: text("label").notNull(),
    account: text("account"),
    root: text("root").notNull().default(""),
    configEnc: text("config_enc").notNull(),
    lastChecked: timestamp("last_checked", { withTimezone: true }),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("import_connections_label_idx").on(t.userId, sql`lower(${t.label})`)]
)

// One import: a source (a connection and the folders picked, or Takeout zips picked in Files), a target folder, options and a schedule.
// intervalMin null = once. sources: remote folder paths, or node ids for kind "takeout".
export const importJobs = pgTable(
  "import_jobs",
  {
    id: id(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").$type<"rclone" | "takeout">().notNull().default("rclone"),
    connectionId: uuid("connection_id").references(() => importConnections.id, { onDelete: "restrict" }),
    sources: text("sources").array().notNull().default(sql`'{}'::text[]`),
    targetNodeId: uuid("target_node_id").references(() => nodes.id, { onDelete: "set null" }),
    options: jsonb("options").$type<import("../import/rules").ImportOptions>().notNull(),
    intervalMin: integer("interval_min"),
    paused: boolean("paused").notNull().default(false),
    estFiles: integer("est_files"),
    estBytes: bigint("est_bytes", { mode: "number" }),
    failStreak: integer("fail_streak").notNull().default(0),
    alertedAt: timestamp("alerted_at", { withTimezone: true }),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastStatus: text("last_status").$type<"ok" | "partial" | "failed" | "cancelled">(),
    nextDueAt: timestamp("next_due_at", { withTimezone: true }),
    // The "import finished" bell rings once, after the first run that brings files over.
    doneNotified: boolean("done_notified").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("import_jobs_user_idx").on(t.userId), index("import_jobs_due_idx").on(t.nextDueAt)]
)

export const importRuns = pgTable(
  "import_runs",
  {
    id: id(),
    jobId: uuid("job_id").notNull().references(() => importJobs.id, { onDelete: "cascade" }),
    trigger: text("trigger").$type<"first" | "manual" | "schedule">().notNull(),
    status: text("status").$type<"running" | "ok" | "partial" | "failed" | "cancelled">().notNull().default("running"),
    filesTotal: integer("files_total").notNull().default(0),
    filesDone: integer("files_done").notNull().default(0),
    filesSkipped: integer("files_skipped").notNull().default(0),
    filesFailed: integer("files_failed").notNull().default(0),
    bytesTotal: bigint("bytes_total", { mode: "number" }).notNull().default(0),
    bytesDone: bigint("bytes_done", { mode: "number" }).notNull().default(0),
    // The first failures (capped), for History.
    errors: text("errors").array().notNull().default(sql`'{}'::text[]`),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("import_runs_job_idx").on(t.jobId, t.startedAt),
    uniqueIndex("import_runs_one_running_idx").on(t.jobId).where(sql`${t.status} = 'running'`),
  ]
)

// What a job has looked at, by its path at the source: a file that is here is never brought over twice, even if the member
// moved or deleted the copy. A failed row is tried again on the next run.
export const importItems = pgTable(
  "import_items",
  {
    id: id(),
    jobId: uuid("job_id").notNull().references(() => importJobs.id, { onDelete: "cascade" }),
    sourcePath: text("source_path").notNull(),
    sourceId: text("source_id"),
    nodeId: uuid("node_id").references(() => nodes.id, { onDelete: "set null" }),
    size: bigint("size", { mode: "number" }).notNull().default(0),
    mtime: timestamp("mtime", { withTimezone: true }),
    status: text("status").$type<"imported" | "skipped" | "failed">().notNull(),
    error: text("error"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("import_items_path_idx").on(t.jobId, t.sourcePath), index("import_items_node_idx").on(t.nodeId)]
)

// ---- Website Archiver (/more/archive) ----
// A saved page. intervalMin null = captured by hand only. folderNodeId null = the member's default folder (archivePrefs), else "Web archive".
// cookieDomain: which saved cookie to send (null = the one matching the page's host). lastStatus: running | ok | unchanged | failed.
export const archivePages = pgTable(
  "archive_pages",
  {
    id: id(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    title: text("title").notNull().default(""),
    site: text("site").notNull(),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    folderNodeId: uuid("folder_node_id").references(() => nodes.id, { onDelete: "set null" }),
    intervalMin: integer("interval_min"),
    nextDueAt: timestamp("next_due_at", { withTimezone: true }),
    cookieDomain: text("cookie_domain"),
    lastStatus: text("last_status").$type<"running" | "ok" | "unchanged" | "failed">(),
    lastError: text("last_error"),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    runningAt: timestamp("running_at", { withTimezone: true }),
    failStreak: integer("fail_streak").notNull().default(0),
    alertedAt: timestamp("alerted_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("archive_pages_user_url_idx").on(t.userId, t.url), index("archive_pages_due_idx").on(t.nextDueAt)]
)

// One kept capture: the four files (a file the member deleted leaves null) and the hash of the reader text that decided it was new.
export const archiveSnapshots = pgTable(
  "archive_snapshots",
  {
    id: id(),
    pageId: uuid("page_id").notNull().references(() => archivePages.id, { onDelete: "cascade" }),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
    title: text("title").notNull().default(""),
    textHash: text("text_hash").notNull(),
    htmlNodeId: uuid("html_node_id").references(() => nodes.id, { onDelete: "set null" }),
    pdfNodeId: uuid("pdf_node_id").references(() => nodes.id, { onDelete: "set null" }),
    pngNodeId: uuid("png_node_id").references(() => nodes.id, { onDelete: "set null" }),
    textNodeId: uuid("text_node_id").references(() => nodes.id, { onDelete: "set null" }),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
  },
  (t) => [index("archive_snapshots_page_idx").on(t.pageId, t.capturedAt)]
)

// A member's cookies for one site, as a Cookie header sealed with lib/crypto.
export const archiveCookies = pgTable(
  "archive_cookies",
  {
    id: id(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    valueEnc: text("value_enc").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("archive_cookies_user_domain_idx").on(t.userId, t.domain)]
)

// The member's default archive folder.
export const archivePrefs = pgTable("archive_prefs", {
  userId: text("user_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  folderNodeId: uuid("folder_node_id").references(() => nodes.id, { onDelete: "set null" }),
})

// Server Backup (/more/server-backup). A host is a server Nimbus reaches over SSH with its own ed25519 key (mode "ssh"),
// one that runs nimbus-agent.sh and pushes (mode "agent"), or this Nimbus server itself (isSelf, admins only).
export const serverBackupHosts = pgTable(
  "server_backup_hosts",
  {
    id: id(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    host: text("host").notNull().default(""),
    port: integer("port").notNull().default(22),
    username: text("username").notNull().default("root"),
    // The OpenSSH private key, sealed by lib/crypto; the public half is shown for authorized_keys.
    privateKeyEnc: text("private_key_enc"),
    publicKey: text("public_key"),
    // "ssh-ed25519 AAAA…" recorded on the first good test; a later mismatch blocks runs.
    hostKey: text("host_key"),
    mode: text("mode").$type<"ssh" | "agent">().notNull().default("ssh"),
    // sha256 of the agent's token (shown once).
    agentTokenHash: text("agent_token_hash"),
    isSelf: boolean("is_self").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    index("server_backup_hosts_user_idx").on(t.userId),
    uniqueIndex("server_backup_hosts_label_idx").on(t.userId, sql`lower(${t.label})`),
    uniqueIndex("server_backup_hosts_agent_idx").on(t.agentTokenHash).where(sql`${t.agentTokenHash} is not null`),
  ]
)

export const serverBackupJobs = pgTable(
  "server_backup_jobs",
  {
    id: id(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    hostId: uuid("host_id").notNull().references(() => serverBackupHosts.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    paths: text("paths").array().notNull().default(sql`'{}'::text[]`),
    excludes: text("excludes").array().notNull().default(sql`'{}'::text[]`),
    volumes: text("volumes").array().notNull().default(sql`'{}'::text[]`),
    stopContainers: boolean("stop_containers").notNull().default(false),
    preHook: text("pre_hook").notNull().default(""),
    postHook: text("post_hook").notNull().default(""),
    destKind: text("dest_kind").$type<"nimbus" | "s3">().notNull(),
    bucketId: uuid("bucket_id").references(() => s3Buckets.id, { onDelete: "set null" }),
    keyId: uuid("key_id").references(() => s3Keys.id, { onDelete: "set null" }),
    s3Endpoint: text("s3_endpoint"),
    s3Region: text("s3_region"),
    s3Bucket: text("s3_bucket"),
    s3AccessKey: text("s3_access_key"),
    s3SecretEnc: text("s3_secret_enc"),
    s3PathStyle: boolean("s3_path_style").notNull().default(true),
    prefix: text("prefix").notNull().default("server-backup"),
    // The restic repository password, sealed; shown once after the wizard.
    resticPasswordEnc: text("restic_password_enc").notNull(),
    retention: jsonb("retention").$type<{ daily: number; weekly: number; monthly: number }>().notNull().default({ daily: 7, weekly: 4, monthly: 12 }),
    intervalMin: integer("interval_min").notNull().default(1440),
    nextDueAt: timestamp("next_due_at", { withTimezone: true }).notNull().defaultNow(),
    paused: boolean("paused").notNull().default(false),
    failStreak: integer("fail_streak").notNull().default(0),
    alertedAt: timestamp("alerted_at", { withTimezone: true }),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastStatus: text("last_status").$type<"ok" | "failed">(),
    createdAt: createdAt(),
  },
  (t) => [
    index("server_backup_jobs_user_idx").on(t.userId),
    index("server_backup_jobs_due_idx").on(t.nextDueAt),
    uniqueIndex("server_backup_jobs_name_idx").on(t.userId, sql`lower(${t.name})`),
    check("server_backup_jobs_dest_check", sql`${t.destKind} in ('nimbus', 's3')`),
  ]
)

export const serverBackupRuns = pgTable(
  "server_backup_runs",
  {
    id: id(),
    jobId: uuid("job_id").notNull().references(() => serverBackupJobs.id, { onDelete: "cascade" }),
    trigger: text("trigger").$type<"schedule" | "manual" | "first" | "agent">().notNull(),
    status: text("status").$type<"running" | "ok" | "failed">().notNull().default("running"),
    // 0..1 while restic reports it; stage names what it is doing.
    progress: doublePrecision("progress"),
    stage: text("stage").notNull().default("starting"),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    files: bigint("files", { mode: "number" }).notNull().default(0),
    snapshotId: text("snapshot_id"),
    error: text("error"),
    logTail: text("log_tail").notNull().default(""),
    startedAt: createdAt(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("server_backup_runs_job_idx").on(t.jobId, t.startedAt),
    uniqueIndex("server_backup_runs_one_running_idx").on(t.jobId).where(sql`${t.status} = 'running'`),
  ]
)

// Cached from `restic snapshots --json` after each run. kind: "tar" = one tar per source made by the SSH pull
// (browsed through the tar); "files" = real files from the push agent.
export const serverBackupSnapshots = pgTable(
  "server_backup_snapshots",
  {
    id: id(),
    jobId: uuid("job_id").notNull().references(() => serverBackupJobs.id, { onDelete: "cascade" }),
    resticId: text("restic_id").notNull(),
    takenAt: timestamp("taken_at", { withTimezone: true }).notNull(),
    source: text("source").notNull().default(""),
    kind: text("kind").$type<"tar" | "files">().notNull().default("tar"),
    paths: text("paths").array().notNull().default(sql`'{}'::text[]`),
    bytes: bigint("bytes", { mode: "number" }),
    addedBytes: bigint("added_bytes", { mode: "number" }),
  },
  (t) => [uniqueIndex("server_backup_snapshots_idx").on(t.jobId, t.resticId), index("server_backup_snapshots_time_idx").on(t.jobId, t.takenAt)]
)
