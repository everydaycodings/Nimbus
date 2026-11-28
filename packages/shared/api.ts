// Types for the private /api/v1 that the Android app calls. Plain types only,
// no runtime imports, so the app can use it as `@nimbus/shared/api`.
// Routes and bodies are listed in apps/web/app/api/v1/README.md.
// Dates are ISO 8601 strings. Sizes are bytes.

// ---- Basics ----

/** Every non-2xx answer. `error` is a stable code, `message` is plain language to show. */
export type ApiError = {
  error:
    | "signed-out" // 401: no or expired token
    | "gated" // 403: account must finish a step first, see GET /me `gate`
    | "bad-request" // 400: malformed input
    | "refused" // 400: understood, but not allowed or not possible
    | "forbidden" // 403: not yours to change
    | "not-found" // 404: gone, or you can't see it
    | (string & {})
  message: string
}

/** Many mutations answer 200 with this when there's nothing else to say. */
export type Empty = Record<string, never>
export type Role = "owner" | "editor" | "viewer"
export type TagColor =
  | "red"
  | "orange"
  | "yellow"
  | "green"
  | "blue"
  | "purple"
  | "pink"
  | "teal"
  | "indigo"
  | "brown"
  | "gray"

export type Gate =
  | "temporary-password"
  | "confirm-email"
  | "pending"
  | "rejected"
  | "two-factor"
  /** The admin requires a passkey and this account has none. */
  | "passkey"

export type Tag = { id: string; name: string; color: TagColor }

// ---- Public: GET /instance ----

export type Instance = {
  app: "nimbus"
  apiVersion: number
  /** Nimbus server version; older servers omit it. */
  version?: string
  providers: {
    google: boolean
    github: boolean
    oidc: { name: string } | null
    /** Only the one OIDC provider is offered. */
    only: boolean
  }
  signupMode: "approval" | "invite" | "open" | "closed"
  /** Sign-in by QR or short code from the web's Account page. */
  deviceLinks: boolean
  /** Passkeys can be used here (HTTPS with a domain, and the admin allows them). Older servers omit it. */
  passkeys?: boolean
  /** Vault share links are on; older servers omit it (no links there). */
  vaultLinks?: boolean
  /** The Places map: off, or on with the MapLibre style URL. Older servers omit it (no map). */
  map?: MapConfig
  passwordPolicy: {
    min: number
    lower: boolean
    upper: boolean
    digit: boolean
    symbol: boolean
    exclude: string
  } | null
  email: boolean
  /** The tus endpoint to upload to. */
  tusUrl: string
  /** null: no limit. */
  maxUploadBytes: number | null
  blockedExtensions: string[]
  /** Largest PDF the editor opens, in bytes; older servers omit it (no PDF editing). */
  maxPdfEditBytes?: number
  /** Which AI features the admin turned on (Phase 20); older servers omit it. See `Me.ai` for what this account may use. */
  ai?: { speech: boolean; picture: boolean; faces: boolean }
}

// ---- GET /me ----

export type Usage = {
  used: number
  /** null: no limit. */
  quota: number | null
  images: number
  videos: number
  docs: number
  other: number
  vault: number
  /** Older versions and trashed files. */
  extra: number
  /** Copies held by live transfers (already part of `used`). */
  transfers: number
  /** Files in folders used as S3 buckets (already part of `used`). */
  s3: number
  /** Container registry images under the member's own registry name; its own limit, not part of `used`. */
  registry: number
  registryQuota: number | null
}

export type Me = {
  id: string
  name: string
  email: string
  image: string | null
  role: "owner" | "admin" | "member"
  canAdmin: boolean
  twoFactor: boolean
  hasPassword: boolean
  vaultsEnabled: boolean
  /** The step this account must finish first, or null. */
  gate: Gate | null
  usage: Usage | null
  /** The upload speed cap in bytes a second, which clients keep to; null: none. Missing on older servers. */
  uploadSpeedBytes?: number | null
  /** AI features this account can use (Phase 20); older servers omit it. */
  ai?: AiFlags
}

/** Each is true only when the admin turned it on and this account is allowed it. `facesOn`: face grouping is on for me (`faces` must also be true). */
export type AiFlags = { speech: boolean; picture: boolean; faces: boolean; facesOn: boolean }

// ---- Items and lists ----

export type Item = {
  id: string
  kind: "file" | "folder"
  name: string
  size: number
  mime: string | null
  starred: boolean
  updatedAt: string
  trashedAt: string | null
  /** Ids of my own tags on it. */
  tags: string[]
  /** Set on items in the shared-with-me list. */
  owner?: string
  ownerImage?: string | null
  /** Trash list only: where it sat in My files ("Photos/2024/a.jpg"; a top-level item is just its name). */
  trashedFrom?: string
  /** Current version id; thumbnails and previews are per version. */
  version: string | null
  /** Thumbnail revision: null until one is made, "" when it couldn't be. */
  thumb: string | null
  /** Present when the item isn't mine. */
  role?: "editor" | "viewer"
  sharedWithPeople: boolean
  hasLink: boolean
  /** A shortcut in My files to something shared with me. */
  shortcut?: boolean
  /** Its current version's text is in the search index. */
  indexed?: boolean
  /** Open comment threads on a file. Missing on older servers. */
  comments?: number
  /** A folder Nimbus made by itself (photo backup, phone backup, partner photos). Missing for everything else. */
  system?: SystemKind
  /** Virus scan of its current version (null: not checked yet). Missing on older servers. */
  scan?: import("./scan").ScanState | null
  /** The virus found, when scan is "infected". */
  virus?: string | null
  /** In an external library: read-only (no rename, move, trash, upload or edit). Missing for everything else. */
  readOnly?: boolean
  /** A library file no longer on the server's disk. Only Details works. */
  offline?: boolean
}

export type SystemKind = "camera" | "phone_backup" | "partner" | "documents" | "library"

export type TypeKey =
  | "folder"
  | "image"
  | "video"
  | "doc"
  | "pdf"
  | "audio"
  | "code"
  | "archive"
  | "other"

/** Query for every list route (files, folders/{id}, recent, starred, shared, trash, tags/{id}, search). */
export type ListQuery = {
  type?: TypeKey
  modified?: "today" | "week" | "month" | "year"
  /** small < 1 MB, medium 1 to 100 MB, large 100 MB to 1 GB, huge > 1 GB. */
  size?: "small" | "medium" | "large" | "huge"
  tag?: string
  /** "rank" keeps the server's order (recent, search relevance). */
  sort?: "rank" | "name" | "date" | "size"
  /** Default: asc for name, desc for date and size. */
  order?: "asc" | "desc"
  /** 1 to 1000, default 500. */
  limit?: number
  /** `nextCursor` from the previous page. */
  cursor?: number | string
}

export type ListResponse<T extends Item = Item> = {
  items: T[]
  /** Items matching the filters, across all pages. */
  total: number
  nextCursor: string | null
  /** My tags, for filter chips. */
  tags: Tag[]
}

export type PathStep = { id: string; name: string; system?: SystemKind }

export type FolderResponse = ListResponse & {
  /** `readOnly`: inside an external library, so nothing can be added here. */
  folder: { id: string; name: string; role: Role; ownerId: string; system?: SystemKind; readOnly?: boolean }
  /** Root first, as far as I may see; ends with the folder itself. */
  path: PathStep[]
}
export type TrashResponse = ListResponse & { retentionDays: number | null }
export type TagResponse = ListResponse & { tag: Tag; count: number }

/** One place text was found in a file. box = x,y,w,h as 0-1 fractions; snippet uses \u0001/\u0002 markers. */
export type TextPlace = {
  kind: "page" | "time" | "line"
  /** Where the words came from: ocr (on screen or in a picture), speech (said), picture (a look-alike frame). Missing on older servers: ocr. */
  source?: "ocr" | "speech" | "picture"
  page?: number
  tMs?: number
  box?: [number, number, number, number]
  snippet: string
}
export type FileTextResponse = { parts: TextPlace[] }
export type FileTextStatus = {
  state: "done" | "waiting" | "failed" | "off" | "none"
  failed?: string
  /** First ~2000 characters of the text. */
  preview: string
  readAt?: string
  canReread: boolean
}

export type Hit = Item & {
  /** Search hits in my own files: the path relative to My files, "Photos/2024/a.jpg". Missing on shared hits. */
  path?: string
  /** The folder it's in as I know it, "My files" or "Shared with me". */
  where: string
  byName: boolean
  /** Text around the match, with \u0001 and \u0002 around the matched words. */
  snippet: string | null
  /** The snippet is from a comment on it, not its text. Missing on older servers. */
  inComment?: boolean
  /** Up to 3 best places in the file (1 for quick search), when its text has positions. */
  places?: TextPlace[]
  /** Matching places beyond `places`. */
  moreCount?: number
  /** "picture": looks like the words ("Looks like"); "person": a named person is in it. Missing: a name, text or speech match. */
  match?: "picture" | "person"
}
export type SearchResponse = ListResponse<Hit>
export type QuickSearchResponse = { items: Hit[] }
export type OcrLangsResponse = { langs: string }

export type ItemResponse = { item: Item | null; details: Details }
export type Details = {
  owner: string
  createdAt: string
  /** null inside someone else's folder where the path isn't mine to see. */
  location: string[] | null
  /** Folder it's in; null at the top of My files or when that folder isn't visible to me. */
  parentId: string | null
  role: Role
  /** Id of the current version (null for a folder); an editor compares it to see if the file changed under it. */
  version: string | null
  contents: { folders: number; files: number; bytes: number } | null
  /** Number of shares; null unless I own it. */
  shares: number | null
  /** Date, place and rating of my own photo (owner only; null otherwise). Older servers omit it. */
  photo: PhotoMeta | null
}

/** A photo's date taken (wall-clock time written as UTC), the UTC offset it was taken in (minutes), rating 1-5, description,
 * where date, location and rating came from ("exif" | "xmp" | "sidecar" | "user"), its position and place name. Owner only. */
export type PhotoMeta = {
  takenAt: string | null
  tzOffset: number | null
  rating: number | null
  description: string | null
  dateSource: string | null
  gpsSource: string | null
  lat: number | null
  lng: number | null
  place: { city: string; admin1: string | null; country: string } | null
}
/** `PATCH /photos/meta` (owner only, my own photos): one of `takenAt` (ISO, wall-clock as UTC) or `shiftMinutes`; `tzOffset`
 * minutes (null clears); `lat` + `lng` or `clearLocation`; `rating` 1-5 (0 clears); `description` (null or "" clears).
 * Answers { updated }. */
export type PhotoMetaRequest = {
  ids: string[]
  takenAt?: string
  shiftMinutes?: number
  tzOffset?: number | null
  lat?: number
  lng?: number
  clearLocation?: boolean
  rating?: number
  description?: string | null
}
export type PhotoMetaResponse = { updated: number }
/** `GET /photos/places/cities`: my photos by country, then city (biggest first); `cover` is the newest photo there.
 * Photos of one city: `GET /photos?place=<placeId>`. */
export type CityPlaces = {
  cc: string
  country: string
  count: number
  cities: { placeId: number; city: string; admin1: string | null; count: number; cover: { id: string; version: string | null; thumb: string | null } }[]
}
export type CitiesResponse = { countries: CityPlaces[] }
/** `GET /photos/trips`: runs of 15+ photos in one city away from home within 14 days; `ids` go to an album. */
export type TripSuggestion = { city: string; from: string; to: string; ids: string[] }
export type TripsResponse = { trips: TripSuggestion[] }

// ---- File operations ----

export type CreateFolderRequest = { parentId: string | null; name: string }
export type CreateFolderResponse = { id: string }
export type RenameRequest = { name: string }
export type MoveRequest = { ids: string[]; parentId: string | null }
export type StarRequest = { ids: string[]; starred: boolean }
export type IdsRequest = { ids: string[] }
export type PickerResponse = { folders: { id: string; name: string; system?: SystemKind }[] }
export type ShortcutRequest = { nodeId: string }

// ---- Signatures (PDF editor) ----

export type SignatureKind = "signature" | "initials"
/** PNG as base64, null when none is saved. */
export type SignaturesResponse = { signature: string | null; initials: string | null }
export type SaveSignatureRequest = { kind: SignatureKind; png: string }

// ---- Tags ----

export type TagsResponse = { tags: Tag[] }
export type CreateTagRequest = {
  name: string
  color: TagColor
  applyTo?: string[]
}
export type CreateTagResponse = { tag?: Tag }
export type UpdateTagRequest = { name?: string; color?: TagColor }
/** `merge` set: another tag has that name; ask, then POST /tags/{id}/merge. */
export type UpdateTagResponse = { merge?: string }
export type MergeTagRequest = { into: string }
export type TagSnapshot = { tag: Tag; nodeIds: string[] }
export type ApplyTagRequest = { ids: string[]; tagId: string; on: boolean }

// ---- Versions ----

export type Version = {
  id: string
  /** v1, v2, … in upload order. */
  number: number
  size: number
  mime: string | null
  createdAt: string
  /** Display name of the uploader. */
  uploadedBy: string | null
  note: string | null
  keep: boolean
  current: boolean
}
export type VersionsResponse = { versions: Version[] }
export type DeleteOlderResponse = { count: number }
export type UpdateVersionRequest = { note?: string; keep?: boolean }
export type CopyVersionResponse = { name: string }

// ---- Activity ----

export type ActivityType = "upload" | "version" | "rename" | "move" | "share" | "trash" | "restore" | "comment"
export type ActivityEvent = {
  id: string
  type: ActivityType
  /** "old → new" for a rename, who and what for a share. */
  detail: string | null
  at: string
  /** Null: a drop through a public link, or the account is gone. */
  actorId: string | null
  actorName: string | null
  nodeId: string
  /** The item's name now; tells a folder's children apart. */
  name: string
  /** A "Restored to…" entry: the time it went back to; `undoId` while the owner can still undo it (7 days). */
  restore?: { at: string; undoId: string | null } | null
}
/** `?offset=` pages it (`limit` 1 to 50, default 50); `total` is every event there is. */
export type ActivityResponse = { events: ActivityEvent[]; total?: number }

// ---- Restore to a point in time ----

export type RestoreItem = { id: string; name: string; kind: "file" | "folder"; detail: string | null }
export type RestoreGroups = {
  at: string
  /** Back from the Trash. */
  trash: RestoreItem[]
  /** Files pointed back at an older version. */
  versions: RestoreItem[]
  renames: RestoreItem[]
  moves: RestoreItem[]
  /** Can't be put back; `detail` says why. */
  blocked: RestoreItem[]
}
/** `untracked`: items whose renames or moves came before they were recorded, so they stay as they are. */
export type RestorePreviewResponse = RestoreGroups & { untracked: number }
/** `id` undoes it (absent when nothing changed). */
export type RestoreApplyResponse = RestoreGroups & { id?: string }
export type RestoreWindowResponse = { earliest: string | null }
export type RestoreUndoResponse = { undone: number; skipped: number }

// ---- Comments ----

/** Mentions in `body` are "<@userId>"; see @nimbus/shared/comments. */
export type Comment = {
  id: string
  authorId: string | null
  /** Null once deleted: a stub kept for the thread's replies. */
  body: string | null
  /** Optional anchors, on a thread's first comment: a point in a video or audio file, a PDF page. */
  atSeconds: number | null
  page: number | null
  createdAt: string
  editedAt: string | null
  reactions: { emoji: string; count: number; mine: boolean }[]
}
export type CommentThread = Comment & {
  resolvedAt: string | null
  resolvedBy: string | null
  replies: Comment[]
}
export type CommentPerson = {
  id: string
  name: string
  image: string | null
  /** Has access now, so can be @mentioned. Past authors without access are listed for their names. */
  mentionable: boolean
}
export type CommentsResponse = {
  /** My user id, to tell my own comments apart. */
  me: string
  /** Oldest first. */
  threads: CommentThread[]
  people: CommentPerson[]
  /** Owner or editor: may delete anyone's comment and resolve any thread. */
  canModerate: boolean
  /** False on a trashed file. */
  canComment: boolean
}
/** POST /files/{id}/comments. Anchors are ignored on replies. */
export type NewComment = { body: string; parentId?: string; atSeconds?: number; page?: number }
/** PATCH /comments/{id}: an edit of your own comment, or resolving a thread. */
export type CommentPatch = { body?: string; resolved?: boolean }

// ---- Uploads ----

export type UploadEntry = {
  /** Relative to the target folder, "/"-separated: "a.jpg" or "Photos/2024/a.jpg". */
  path: string
  size: number
  /** An empty folder from a folder upload. */
  dir?: boolean
}
export type PlanUploadRequest = {
  parentId: string | null
  entries: UploadEntry[]
}
export type Conflict = {
  path: string
  kind: "file" | "folder"
  /** Name for "Keep both", e.g. "a (1).jpg" or "Photos (1)". */
  freeName: string
}
/**
 * `error` set (HTTP 200): nothing is planned, show it. Otherwise `token` goes
 * into the tus metadata and `rejected` entries must not be sent.
 */
export type Plan = {
  error?: string
  token?: string
  conflicts: Conflict[]
  rejected: { path: string; reason: string }[]
}
export type CreateFoldersRequest = { parentId: string | null; paths: string[] }
export type FinishUploadRequest = {
  /** The tus Location URL, or its last path segment as `uploadId`. */
  uploadUrl?: string
  uploadId?: string
  sha256?: string | null
  /** The CLI's `--takeout`: from a sidecar. Sets the date taken and position. */
  meta?: { takenAt?: string; lat?: number; lng?: number; description?: string }
  /** The CLI's `--album-per-folder`: my album of this name (made on first use). */
  album?: string
}
export type FinishUploadResponse = {
  nodeId?: string
  versionId?: string
  /** Same bytes already in my files elsewhere (only when sha256 was sent). */
  duplicateOf?: { id: string; path: string }
}
export type ExistsQuery = {
  /** Lowercase hex SHA-256. Matches only files finished with a sha256. */
  sha256?: string
  /** With `name` (and `parentId`, null/omitted: My files): a file of that name. */
  name?: string
  size?: number
  parentId?: string | null
}
export type ExistsMatch = {
  id: string
  path: string
  by: "sha256" | "name"
  /** `name` matches only. */
  sameSize?: boolean
}
export type ExistsRequest = { items: ExistsQuery[] }
export type ExistsResponse = { matches: (ExistsMatch | null)[] }

/**
 * Metadata for a normal (non-Vault) tus upload. Send as tus `Upload-Metadata`.
 * `onConflict`: "version" makes it a new version of the same-named file there;
 * anything else (use "rename") keeps both under a free name. To skip a file,
 * don't upload it. To keep both for a folder, replace the folder's name in
 * `path` with the conflict's `freeName`.
 */
export type TusMetadata = {
  filename: string
  filetype: string
  token: string
  path: string
  onConflict: "version" | "rename"
}
/** Metadata for a Vault tus upload; `filename`, `nameTag` and `encKey` are sealed. */
export type VaultTusMetadata = {
  filename: string
  nameTag: string
  token: string
  encKey: string
  /** Vault node id this replaces. */
  replaces?: string
}

export type ZipManifest = {
  name: string
  entries: { path: string; url: string; size: number; modified: string }[]
  /** Empty folders, so the zip keeps the tree. */
  dirs: string[]
}

// ---- Previews ----

export type PreviewResponse = {
  url: string
  /** Data-saver sizes ready for this file, biggest first (`?quality=` takes them). Empty for anything but videos with copies. */
  copies?: number[]
}
/** POST `access_token=<token>&access_token_ttl=0` as a form into a WebView at `action`. */
export type OfficeResponse = {
  office: { action: string; token: string } | null
}

// ---- Sharing ----

export type Person = {
  shareId: string
  userId: string | null
  name: string
  email: string
  image: string | null
  role: "viewer" | "editor"
  /** An email invite for someone without an account yet. */
  invited: boolean
  /** Name of the folder above that gives them access, if inherited. */
  through: string | null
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
  /** The admin allows public links. */
  publicLinks: boolean
  maxLinkDays: number | null
  requireLinkPassword: boolean
  /** Email invites need sign-ups to be possible. */
  canInvite: boolean
  emailOn: boolean
  transferTo: { name: string; email: string } | null
}
export type Member = {
  id: string
  name: string
  email: string
  image: string | null
}
export type MembersResponse = { members: Member[] }
export type ShareWithRequest = {
  /** A member's user id, or an email address. */
  target: string
  role: "viewer" | "editor"
}
export type ReshareRequest = { allowReshare: boolean }
export type SetShareRoleRequest = { role: "viewer" | "editor" }
export type CreateLinkRequest = {
  name?: string
  password?: string
  /** An upload-only link (a file request); folders only. */
  request?: boolean
}
export type CreateLinkResponse = { id: string }
export type UpdateLinkRequest = {
  name?: string
  /** ISO date; null removes it. */
  expiresAt?: string | null
  /** "" removes the password. */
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
export type LinkEvent = {
  kind: string
  ip: string | null
  ua: string | null
  detail: string | null
  at: string
}
export type LinkEventsResponse = { events: LinkEvent[] }
export type OfferOwnershipRequest = { to: string }
export type AnswerOwnershipRequest = { accept: boolean }

// ---- Notifications ----

export type NotificationKind =
  | "shared"
  | "access_changed"
  | "access_removed"
  | "file_drop"
  | "edits"
  | "transfer"
  | "signup_request"
  | "service_health"
  | "backup"
  | "app_password"
  | "storage_low"
  | "transfer_download"
  | "comment"
  | "album"
  | "partner"
  | "phone_backup"
  | "secrets"
  | "document_expiring"
  | "registry_token"
  | "registry_cleanup"
  | "registry_quota"
  | "registry_scan"
  | "registry_build"
  | "registry_connection"
  | "s3_key"
  | "git_backup"
  | "registry_mirror"
  | "convert_done"
  | "archive_failed"
  | "server_backup"
  | "virus_found"
  | "import_done"
  | "import_failed"
export type Notification = {
  id: string
  kind: NotificationKind
  text: string
  /** A web path. */
  href: string
  read: boolean
  createdAt: string
  nodeId: string | null
  /** An ownership transfer still waiting for my answer. */
  pending: boolean
}
export type NotificationsResponse = {
  items: Notification[]
  unread: number
  /** How many unread ones are new shares. */
  shared: number
}
export type MarkReadRequest = { ids?: string[] }

// ---- Account ----

export type NotificationPref = {
  kind: NotificationKind
  email: boolean
  bell: boolean
}
export type AppPassword = {
  id: string
  name: string
  scope: "rw" | "ro"
  lastFour: string
  createdAt: string
  lastUsedAt: string | null
  lastIp: string | null
}
export type PasskeyItem = { id: string; name: string; createdAt: string }
export type AccountResponse = {
  profile: {
    id: string
    name: string
    email: string
    image: string | null
    emailVerified: boolean
  }
  /** "credential", "google", "github", or the OIDC provider's id. */
  linkedProviders: string[]
  hasPassword: boolean
  twoFactor: boolean
  /** The admin requires two-factor, so it can't be turned off. */
  require2fa: boolean
  /** The address app passwords sign in to. */
  webdavUrl: string
  notificationPrefs: NotificationPref[]
  vaultLockMinutes: number
  appPasswordsEnabled: boolean
  appPasswords: AppPassword[]
  /** Passkeys are managed on Better Auth's /passkey endpoints; `reason` says why they're off. */
  passkeys: { available: boolean; reason: string | null; items: PasskeyItem[] }
}
export type ChangePasswordRequest = { current: string; next: string }
export type OkResponse = { ok: true }
export type NotificationPrefsRequest = {
  prefs: Partial<Record<NotificationKind, { email: boolean; bell: boolean }>>
}
export type VaultLockRequest = { minutes: 5 | 15 | 30 | 60 }
export type AvatarsResponse = {
  /** Paths on this server, e.g. "/avatars/03.webp". */
  presets: string[]
  /** The photo kept from sign-up, or null. */
  provider: string | null
  current: string | null
}
/** A preset path from `presets`, or "provider". */
export type PickAvatarRequest = { choice: string }
export type CreateAppPasswordRequest = { name: string; scope: "rw" | "ro" }
/** The only time the password is shown. */
export type CreateAppPasswordResponse = { password: string }

// ---- Storage ----

export type ReportRow = {
  id: string
  kind: "file" | "folder"
  name: string
  mime: string | null
  size: number
  parentId: string | null
  /** The folder it's in, "" at the top. */
  where: string
  /** Old versions only. */
  versions?: number
  keep?: number
}
export type StorageReport = {
  usage: Usage
  largest: ReportRow[]
  old: ReportRow[]
  /** Copies held for Transfers until they expire. */
  transfers: { bytes: number; count: number }
  /** Data-saver copies of my videos; they don't count against my quota. */
  videoCopies: { bytes: number; count: number }
  trash: { bytes: number; count: number; top: ReportRow[] }
  folder: {
    id: string | null
    path: PathStep[]
    bytes: number
    items: ReportRow[]
  }
}

// ---- Vaults ----

export type VaultSummary = {
  id: string
  name: string
  items: number
  bytes: number
  createdAt: string
}
export type VaultsResponse = {
  vaults: VaultSummary[]
  canCreate: boolean
  /** Why not, when canCreate is false. */
  why: string | null
}
export type VaultKeys = {
  salt: string
  wrapped: string
  recoveryWrapped: string
  kdf: { t: number; m: number }
}
export type CreateVaultRequest = VaultKeys & { name: string }
export type VaultResponse = VaultKeys & { id: string; name: string }
export type UpdateVaultKeyRequest = {
  salt: string
  wrapped: string
  kdf: { t: number; m: number }
}
export type VaultNode = {
  id: string
  parentId: string | null
  kind: "file" | "folder"
  /** Sealed. */
  name: string
  size: number
  updatedAt: string
  trashedAt: string | null
  /** The file's wrapped key. */
  encKey: string | null
  /** The version that key belongs to; share links list it. */
  versionId: string | null
  /** Has its name tag; send tags for the ones that don't. */
  tagged: boolean
}
export type VaultTreeResponse = { nodes: VaultNode[] }
export type VaultTagsRequest = { tags: { id: string; tag: string }[] }
export type VaultFolderInput = {
  /** Your handle for it; later folders may name it as `parent`. */
  key: string
  parent: string | null
  name: string
  tag: string
}
export type CreateVaultFoldersRequest = { folders: VaultFolderInput[] }
export type CreateVaultFoldersResponse = { ids: Record<string, string> }
export type RenameVaultNodeRequest = { name: string; tag: string }
export type VaultIdsRequest = { ids: string[] }
export type MoveVaultNodesRequest = {
  ids: string[]
  parentId: string | null
}
export type RestoreVaultNodesResponse = { kept?: number }
export type PlanVaultUploadRequest = {
  groups: { parentId: string | null; sizes: number[] }[]
}
export type PlanVaultUploadResponse = { tokens: string[] }
export type VaultLink = {
  id: string
  token: string
  /** Sealed with the vault key (a {n, t} name). */
  label: string
  createdAt: string
  expiresAt: string | null
  viewCount: number
  passphrase: boolean
  files: number
}
export type VaultLinksResponse = { links: VaultLink[] }
/** `manifest` is sealed with the link key, `label` with the vault key; see vault-crypto.ts. */
export type CreateVaultLinkRequest = {
  manifest: string
  label: string
  versionIds: string[]
  expiresInDays: 1 | 7 | 30 | null
  /** Passphrase mode: the link key wrapped by Argon2id(passphrase). */
  passphrase?: { salt: string; kdf: { t: number; m: number }; wrapped: string }
}
export type CreateVaultLinkResponse = { id: string; token: string }
export type VaultFileResponse = { url: string; encKey: string; size: number }

// ---- Push ----

export type PushRequest = { endpoint: string }
/** What the server POSTs to a registered endpoint. No file names. */
export type PushPayload = { app: "nimbus"; id: string; text: string }

// ---- Folder sync (Phase 11) ----

export type TreeEntry = {
  id: string
  /** Relative to the folder asked about, `/`-separated. */
  path: string
  kind: "file" | "folder"
  size: number
  modified: string
  /** Current version's SHA-256; null for folders and for files finished without one. */
  sha256: string | null
  versionId: string | null
}
/** `truncated`: over 50,000 items, so the list is incomplete and must not drive deletes. */
export type TreeResponse = { entries: TreeEntry[]; truncated: boolean }

// ---- Photos (Phase 10) ----

/** A photo or video of mine, with when it was taken (EXIF, else uploaded) as an ISO time. */
export type PhotoItem = Item & {
  takenAt: string
  /** The folder it's in (for "hide this folder" from memories). */
  folderId?: string | null
  /** A partner's photo merged into my timeline (`owner` is their name, `role` viewer). */
  fromPartner?: boolean
  /** Live Photo: the id of its video (hidden from the timeline). Play it with `GET /items/{id}/live` on this photo's id. */
  liveVideoId?: string | null
  /** Motion Photo: it carries a clip, also played with `GET /items/{id}/live`. */
  motion?: boolean
  /** In a stack: its id and how many photos it holds. The timeline lists the stack's cover only (`GET /stacks/{id}` for the rest). */
  stackId?: string | null
  stackCount?: number
}
/** `GET /stacks/{id}`: the photos of a stack, first taken first, and the cover's id. `mine` false: a partner's stack (read-only). */
export type StackResponse = { items: PhotoItem[]; cover: string | null; mine?: boolean }
/** `GET /photos?limit=&cursor=&partner=`: newest taken first. `total` counts every page. */
export type PhotosResponse = { items: PhotoItem[]; total: number; nextCursor: string | null }

/** `GET /photos/months?partner=`: photos per month ("2019-03", UTC), newest first. `GET /photos?before=2019-03` starts a page at the end of that month. */
export type PhotoMonthsResponse = { months: { m: string; n: number }[] }

// ---- Transfer (Phase 13b) ----

/** A draft (still being filled) never appears in lists. */
export type TransferStatus = "active" | "expired" | "revoked" | "closed"
export type TransferFile = { id: string; name: string; size: number }
export type TransferRecipient = {
  id: string
  /** null: the copy-link. */
  email: string | null
  downloads: number
  lastAt: string | null
}
export type Transfer = {
  id: string
  title: string | null
  message: string | null
  status: TransferStatus
  expiresAt: string
  hasPassword: boolean
  downloadLimit: number | null
  /** Full downloads so far. */
  downloads: number
  fileCount: number
  bytes: number
  createdAt: string
  /** Token of the copy-link (open it at `<server>/t/<token>`), null without one. */
  linkToken: string | null
  files: TransferFile[]
  recipients: TransferRecipient[]
}
export type TransferEvent = {
  id: string
  /** The recipient's email, or "Someone" for the copy-link. */
  who: string
  kind: "view" | "download" | "unlock_fail" | "save"
  ip: string | null
  ua: string | null
  detail: string | null
  at: string
}
/** What the sender may pick, from the admin's settings. */
export type TransferOptions = {
  enabled: boolean
  /** Longest expiry in days; the picker offers 1, 7 and 30 up to it. */
  maxDays: number
  maxBytes: number | null
  /** Email is set up, so recipients can be mailed. */
  email: boolean
}
export type TransfersResponse = { transfers: Transfer[]; options: TransferOptions }
export type CreateTransferRequest = {
  /** Files and folders of mine to copy in; device files are added after. */
  nodeIds: string[]
  title?: string
  message?: string
  days: number
  password?: string
  downloadLimit?: number | null
  emails?: string[]
  /** Also make a link to copy. */
  link?: boolean
}
export type CreateTransferResponse = { id: string }
export type TransferResponse = { transfer: Transfer; events: TransferEvent[] }
export type TransferFileTokenRequest = { name: string; size: number }
/** tus metadata `token`; then POST /uploads/finish with the upload URL. */
export type TransferFileTokenResponse = { token: string }

// ---- Photos extras (Phase 15) ----
// GPS never leaves the server except as `PlacePoint`s to the photo's owner.

export type MapConfig = { enabled: boolean; styleUrl: string }

export type SmartGroup = "screenshots" | "documents" | "receipts" | "videos"

/** `GET /photos/memories?date=YYYY-MM-DD` (the client's today): this month and day in past years, newest year first. Hidden ones left out. */
export type MemoryYear = { year: number; yearsAgo: number; items: PhotoItem[]; /** The city most of them were taken in ("Ooty, 2023"); missing when no place is known. */ place?: string }
export type MemoriesResponse = {
  date: string
  years: MemoryYear[]
  /** "With Priya, 2024" cards (Phase 20, up to 2); older servers omit it. */
  people?: PersonMemory[]
}
/** A named person with 6+ photos in a past year. Hidden with the same `memory_hides` as other memories. */
export type PersonMemory = { personId: string; name: string; year: number; yearsAgo: number; items: PhotoItem[] }

/** What I keep out of memories: one photo, a day (`day` is "MM-DD") or a folder. */
export type MemoryHide = {
  id: string
  kind: "photo" | "day" | "folder"
  nodeId: string | null
  /** The photo's or folder's name; null for a day or when it's gone. */
  name: string | null
  day: string | null
  createdAt: string
}
export type MemoryHidesResponse = { hides: MemoryHide[] }
export type NewMemoryHide = { kind: "photo" | "day" | "folder"; nodeId?: string; day?: string }

/** My own photos with a location. */
export type PlacePoint = {
  id: string
  lat: number
  lng: number
  takenAt: string
  version: string | null
  thumb: string | null
}
/** `GET /photos/places?bbox=west,south,east,north`; `items=1` returns the photos inside instead (up to 200, newest first). */
export type PlacesResponse = { points: PlacePoint[] }
export type PlacesItemsResponse = { items: PhotoItem[]; total: number }

export type AlbumRole = "owner" | "contributor" | "viewer"
export type Album = {
  id: string
  name: string
  ownerId: string
  ownerName: string
  /** What I can do: owner, contributor (add my photos) or viewer. */
  role: AlbumRole
  count: number
  /** The cover photo (a node id) with its current version and thumbnail revision. */
  cover: { id: string; version: string | null; thumb: string | null } | null
  /** Shared with people or a link. */
  shared: boolean
  createdAt: string
  updatedAt: string
}
export type AlbumsResponse = { albums: Album[] }
/** A photo in an album; `addedBy` is a user id, and `canRemove` says if I may take it out. */
export type AlbumPhoto = PhotoItem & { addedBy: string | null; canRemove: boolean }
export type AlbumResponse = { album: Album; items: AlbumPhoto[] }
export type NewAlbum = { name: string; nodeIds?: string[] }
export type AlbumPatch = { name?: string; coverNodeId?: string | null }
/** POST and DELETE `/albums/{id}/items`. Contributors may add only their own photos and remove what they added. */
export type AlbumItemsRequest = { nodeIds: string[] }
export type AlbumPerson = {
  shareId: string
  userId: string
  name: string
  email: string
  image: string | null
  role: "viewer" | "contributor"
}
export type AlbumLink = {
  shareId: string
  token: string
  name: string | null
  expiresAt: string | null
  hasPassword: boolean
  allowDownload: boolean
  views: number
}
export type AlbumSharesResponse = { people: AlbumPerson[]; links: AlbumLink[] }
export type NewAlbumShare = { userId: string; role: "viewer" | "contributor" }
export type AlbumLinkRequest = { name?: string; password?: string }
/** PATCH `/albums/{id}/shares/{shareId}`: `role` for a person; the rest for a link (`password: ""` removes it). */
export type AlbumSharePatch = {
  role?: "viewer" | "contributor"
  name?: string
  expiresAt?: string | null
  password?: string
  allowDownload?: boolean
}

/** Partner sharing. `outgoing`: I share with them; `incoming`: they share with me. */
export type PartnerPerson = { id: string; name: string; email: string; image: string | null }
export type PartnerShare = {
  person: PartnerPerson
  status: "pending" | "active"
  /** Photos taken on or after this (ISO); null: all. */
  since: string | null
  /** Incoming only: I hide their photos from my timeline. */
  hidden: boolean
}
export type PartnerResponse = {
  outgoing: PartnerShare | null
  incoming: PartnerShare[]
}
/** POST `/partner`: invite a member to see my photos. */
export type PartnerInvite = { userId: string; since?: string | null }
/**
 * PATCH `/partner`. `userId` is the other person.
 * Mine: `since` (change from when), `stop: true`. Theirs: `accept: true` (`shareBack`: also share mine with them),
 * `decline: true`, `hidden`.
 */
export type PartnerPatch = {
  userId: string
  since?: string | null
  stop?: boolean
  accept?: boolean
  shareBack?: boolean
  decline?: boolean
  hidden?: boolean
}
/** POST `/partner/save`: copy a partner's photos into my files under "Photos/From <name>" (counts against my quota). */
export type PartnerSaveRequest = { nodeIds: string[] }
export type PartnerSaveResponse = { saved: number; folderId: string }

/** POST `/library/copy`: copy files of an external library into my files (top level, counts against my quota). */
export type LibraryCopyRequest = { ids: string[] }
export type LibraryCopyResponse = { copied: number }

// ---- Playback ----

/** `?quality=` on `/items/{id}/preview`, `/api/files/{id}/download` and a public link's `/s/{token}/download/{id}` (and `/a/`): a video's data-saver copy, else the original. */
export type VideoQuality = 480 | 720

/** GET `/files/{id}/playback`. */
export type PlaybackInfo = {
  /** An admin has data-saver copies on. */
  copiesEnabled: boolean
  /** I may tap "Make data-saver copy" (copies on, my video). POST `/files/{id}/copy`. */
  canMakeCopy: boolean
  /** Skipped sizes (the original is already that small in H.264) aren't listed. */
  copies: { height: VideoQuality; status: "pending" | "done" | "failed"; size: number }[]
  /** What Cast sends: the original, the 720p copy, a ~1920 px JPEG preview (photos), or nothing yet ("none": show "can't be cast yet" and Make copy). */
  cast: "original" | "copy" | "preview" | "none"
}

/** POST `/files/{id}/copy` (owner only). 400 when copies are off or the size limit is reached. */
export type MakeCopyResponse = { status: "pending" | "done" }

/** GET `/files/{id}/cast?duration=<seconds>`. Call again to refresh before `expiresAt`. */
export type CastUrlResponse = {
  /** Presigned storage URL. The bucket needs CORS (GET from any origin) for Cast. */
  url: string
  expiresAt: string
  quality: "original" | "preview" | VideoQuality
  contentType: string
  kind: "video" | "audio" | "image"
  /** Audio cover art, or a video's poster thumbnail: absolute, signed, CORS open, valid as long as `url`. Omitted when there is none. */
  artUrl?: string
}
/** Photos: `url` is a ~1920 px JPEG (`quality: "preview"`, `contentType: "image/jpeg"`), HEIC and camera RAW included. */
/** 409 from `/files/{id}/cast` when a video needs a copy that isn't ready. */
export type CastNoCopy = { error: "no-copy"; message: string; canMakeCopy: boolean }

/** GET `/files/{id}/subtitles`. */
export type SubtitleTrack = {
  /** `s:<file id>` (a .srt/.vtt beside the video), `e:<n>` (inside it) or `t:speech` (the auto transcript, labelled like "Auto (Hindi)"). */
  id: string
  label: string
  source: "sidecar" | "embedded" | "speech"
  /** Absolute WebVTT URL with a signed token, valid 12 hours, usable by a TV without signing in. */
  url: string
}
export type SubtitlesResponse = { tracks: SubtitleTrack[] }

export type PlaybackPosition = {
  /** Seconds. */
  position: number
  duration: number
  updatedAt: string
}
/** GET `/files/{id}/position`. */
export type PositionResponse = { position: PlaybackPosition | null }
/** PUT `/files/{id}/position`. Kept only for media over 10 minutes; near the start or end it clears. */
export type PositionPut = { position: number; duration: number }
export type PositionPutResponse = { stored: boolean }

// ---- Phone backup (Phase 18) ----

export type PhoneBackupType = "contacts" | "calendar"
/** A `contacts-YYYY-MM-DD.vcf` or `calendar-YYYY-MM-DD.ics` in the phone's folder. Download it like any file. */
export type PhoneBackupCopy = { id: string; name: string; size: number; createdAt: string; type: PhoneBackupType }
export type PhoneBackupDevice = {
  id: string
  deviceName: string
  /** My files / Phone backup / <deviceName>. */
  folderId: string | null
  contacts: boolean
  calendar: boolean
  lastContactsAt: string | null
  lastCalendarAt: string | null
  /** Newest first. */
  copies: PhoneBackupCopy[]
}
/** GET `/phone-backup`. */
export type PhoneBackupResponse = { devices: PhoneBackupDevice[] }
/** POST `/phone-backup`: the phone's settings; makes the folders. Call before uploading. */
export type PhoneBackupRegister = { deviceName: string; contacts: boolean; calendar: boolean }
export type PhoneBackupRegisterResponse = { id: string; folderId: string }
/** POST `/phone-backup/{id}/done` after uploading a copy. `keep` null keeps every copy. */
export type PhoneBackupDone = { type: PhoneBackupType; keep: number | null }
export type PhoneBackupDoneResponse = { trashed: number }

// ---- AI features (Phase 20) ----

/** One line of speech; times in milliseconds. */
export type TranscriptLine = { tMs: number; endMs: number | null; text: string }
/** GET `/files/{id}/transcript`. `waiting`: queued; `off`: not on for this file or account; `none`: nothing was said; `failed`: see `failed`. */
export type TranscriptResponse = {
  state: "done" | "waiting" | "off" | "none" | "failed"
  /** Language code Whisper heard, like "hi". */
  lang: string | null
  failed?: string
  lines: TranscriptLine[]
  /** Owner only: POST the same URL to transcribe again. */
  canRedo: boolean
}

/** A person found in my photos. `name` is null until I name them. */
export type PhotoPerson = {
  id: string
  name: string | null
  hidden: boolean
  /** Off: no "With X" memory cards for them. */
  memories: boolean
  /** Photos they're in (not trashed). */
  photos: number
  /** "Is this X?" faces waiting for a yes or no. */
  suggestions: number
  /** The face to show (GET `/people/{id}/cover`, a webp). */
  coverFaceId: string | null
}
/** GET `/people?hidden=1`: named first, then the most photos; hidden ones only with `hidden=1`. */
export type PeopleResponse = { people: PhotoPerson[]; hiddenCount: number }
/** GET `/people/{id}?limit=&cursor=`: their photos, like GET /photos. */
export type PersonResponse = PhotosResponse & { person: PhotoPerson }
/** PATCH `/people/{id}` body. */
/** PATCH `/people/{id}`. `coverFaceId`: one of their faces (GET `/people/{id}/faces`) as their picture. */
export type PersonUpdate = { name?: string | null; hidden?: boolean; memories?: boolean; coverFaceId?: string }
/** One of a person's faces; its picture is GET `/faces/{id}/crop`. */
export type PersonFace = { id: string; nodeId: string }
/** GET `/people/{id}/faces`: their faces, clearest first (up to 200). */
export type PersonFacesResponse = { faces: PersonFace[] }
/** POST `/people/{id}/merge` `{ intoId }`, `/split` `{ faceIds }` (new person), `/move` `{ faceIds, toId }`: the person that results. */
export type PersonResult = { person: PhotoPerson }
/** POST `/people/{id}/not` `{ faceIds }`: "not this person"; the faces never join them again. */
export type PersonNotResult = { removed: number }
/** A face on a photo; `box` is x, y, w, h as 0-1 fractions. Crop: GET `/faces/{id}/crop` (webp). */
export type FileFace = {
  id: string
  /** null: tagged by hand ("Add to person"), no face was found there. */
  box: [number, number, number, number] | null
  personId: string | null
  personName: string | null
  /** "Is this X?" */
  suggestion: { personId: string; name: string | null } | null
}
/** GET `/files/{id}/faces`: only on my own photos; empty on anyone else's.
 *  POST `{ personId }` or `{ name }`: tag the photo with that person (no face picked). PersonResult. */
export type FileFacesResponse = { faces: FileFace[] }
/** GET `/people/{id}/suggestions`: faces that look like them. */
export type PersonSuggestion = { faceId: string; nodeId: string; box: [number, number, number, number] }
export type PersonSuggestionsResponse = { suggestions: PersonSuggestion[] }
/** POST `/faces/{id}/assign`: put a face on an existing person (`personId`) or a new one (`name`, may be empty). */
export type FaceAssign = { personId: string } | { name: string }
/** POST `/faces/{id}/suggestion` `{ accept }`: confirm or reject its "Is this X?". */
export type FaceSuggestionAnswer = { accept: boolean }
/** PUT `/account/faces` `{ on }`. Off deletes my faces and people. */
export type FacesToggle = { on: boolean }
