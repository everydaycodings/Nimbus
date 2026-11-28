"use server"

import { randomBytes } from "node:crypto"
import { and, count, eq, ilike, isNotNull, isNull, or, sql } from "drizzle-orm"
import { revalidatePath } from "next/cache"

import { MAX_SESSIONS } from "@/lib/accounts"
import { ACTIVITY_RETENTION } from "@/lib/activity-rules"
import { mlApi } from "@/lib/ai"
import { audit, saveSettings } from "@/lib/audit"
import { reloadAuth } from "@/lib/auth"
import { db } from "@/lib/db"
import {
  SIGNUP_MODES,
  TOAST_POSITIONS,
  invites,
  nodeContent,
  nodeTextParts,
  passkey,
  registryRepos,
  settings,
  shares,
  transfers,
  user,
  type SignupMode,
  type ToastPosition,
} from "@/lib/db/schema"
import { addLibrary, deleteLibrary, libraryProgress, listLibraries, removeOffline, scanNow, type LibraryRow } from "@/lib/libraries"
import { passkeyHost } from "@/lib/passkey-rules"
import { POLICY_MAX, POLICY_MIN } from "@/lib/password-policy"
import { runGc } from "@/lib/registry/gc"
import { BUILD_DEFAULTS, pruneCache } from "@/lib/registry/builds"
import { adminCancelBuild as cancelAnyBuild, adminDeleteRepo, deleteUpstream, revokeToken, saveUpstream, setNamespaceQuota, type UpstreamInput } from "@/lib/registry/manage"
import { revokeKey } from "@/lib/s3api/manage"
import { turnCopiesOffAndDelete } from "@/lib/video-copies"
import { destroy as destroyScanned, release as releaseScan, scanAllNow } from "@/lib/scan"
import { enqueue, scheduleBackups, scheduleHealth, testHardware } from "@/lib/redis"
import { requireAdmin } from "@/lib/session"
import { getSettings, settingDefault, type SettingKey } from "@/lib/signup"

const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/
const DAY = 24 * 60 * 60 * 1000

export async function setSignupMode(form: FormData) {
  await requireAdmin()
  const mode = form.get("mode") as SignupMode
  if (!SIGNUP_MODES.includes(mode)) return
  await saveSettings({ signupMode: mode, updatedAt: new Date() })
  revalidatePath("/admin", "layout")
}

// The admin turning it on must already use two-factor, so they don't lock themselves behind the setup screen.
export async function setRequire2fa(form: FormData) {
  const actor = await requireAdmin()
  const on = form.get("require2fa") === "on"
  if (on && !actor.twoFactorEnabled) return
  await saveSettings({ require2fa: on, updatedAt: new Date() })
  revalidatePath("/", "layout")
}

// Passkeys on or off, and whether everyone must have one. Auth is rebuilt, since
// the passkey plugin is only added while they're on. The admin turning the rule
// on must already have a passkey, so they don't lock themselves behind the setup screen.
export async function setPasskeys(form: FormData) {
  const actor = await requireAdmin()
  const enabled = form.get("passkeysEnabled") === "on"
  const required = enabled && form.get("requirePasskey") === "on"
  if (required) {
    const [{ n }] = await db
      .select({ n: count() })
      .from(passkey)
      .where(eq(passkey.userId, actor.id))
    if (!n || !passkeyHost(process.env.BETTER_AUTH_URL)) return
  }
  await saveSettings({
    passkeysEnabled: enabled,
    requirePasskey: required,
    updatedAt: new Date(),
  })
  reloadAuth()
  revalidatePath("/", "layout")
}

// Whether OIDC sign-in skips Nimbus two-factor, because the provider asks for its own.
export async function setOidcTrustMfa(form: FormData) {
  await requireAdmin()
  await saveSettings({
    oidcTrustMfa: form.get("oidcTrustMfa") === "on",
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

// Several accounts on one browser (the account menu's switcher).
export async function setMultiAccount(form: FormData) {
  await requireAdmin()
  const max = Math.round(Number(form.get("maxAccounts")))
  await saveSettings({
    multiAccount: form.get("multiAccount") === "on",
    maxAccounts: max >= 2 && max <= MAX_SESSIONS ? max : 5,
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

// One-tap saved logins. Turning either switch off makes existing ones stop working.
export async function setSavedLogins(form: FormData) {
  await requireAdmin()
  await saveSettings({
    savedLogins: form.get("savedLogins") === "on",
    savedLoginsAdmins: form.get("savedLoginsAdmins") === "on",
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

// QR and short-code sign-in for phones, from Account.
export async function setDeviceLinks(form: FormData) {
  await requireAdmin()
  await saveSettings({
    deviceLinks: form.get("deviceLinks") === "on",
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

// Off makes every app password stop working; they come back when it's on.
export async function setWebdav(form: FormData) {
  await requireAdmin()
  await saveSettings({
    webdav: form.get("webdav") === "on",
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

// Off makes every S3 request fail; buckets and keys are kept.
export async function setS3(form: FormData) {
  await requireAdmin()
  const rps = Math.floor(Number(String(form.get("s3RpsLimit") ?? "").trim()))
  await saveSettings({
    s3Api: form.get("s3Api") === "on",
    s3RpsLimit: Number.isFinite(rps) && rps > 0 ? Math.min(rps, 100_000) : null,
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

// Off makes every registry request fail; names, repos and tokens are kept.
export async function setRegistry(form: FormData) {
  await requireAdmin()
  const rps = limit(form, "registryRpsLimit")
  const bps = limit(form, "registryBps")
  const quota = limit(form, "quota")
  const bpsUnit = String(form.get("bpsUnit")) === "KB" ? 2 ** 10 : 2 ** 20
  const quotaUnit = UNITS[String(form.get("quotaUnit"))] ?? UNITS.GB
  await saveSettings({
    registry: form.get("registry") === "on",
    registryPublic: form.get("registryPublic") === "on",
    registryRedirect: form.get("registryRedirect") === "on",
    // The checkbox is disabled (so never submitted) until scanning is set up; keep the stored value then.
    ...(process.env.REGISTRY_SCAN_URL ? { registryScan: form.get("registryScan") === "on" } : {}),
    registryRpsLimit: rps === null ? null : Math.min(Math.floor(rps), 100_000),
    registryBpsLimit: bps === null ? null : Math.max(1024, Math.round(bps * bpsUnit)),
    registryOrgCreate: form.get("registryOrgCreate") === "admins" ? "admins" : "anyone",
    registryDefaultQuotaBytes: quota === null ? null : Math.round(quota * quotaUnit),
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

// Image builds: the switch, the limits and the safety lines. The runner reads the concurrency when it starts.
const whole = (form: FormData, field: string, min: number, max: number, fallback: number) => {
  const n = Math.round(Number(form.get(field)))
  return Number.isFinite(n) && String(form.get(field) ?? "").trim() ? Math.min(max, Math.max(min, n)) : fallback
}

export async function setRegistryBuilds(form: FormData) {
  await requireAdmin()
  await saveSettings({
    registryBuilds: form.get("registryBuilds") === "on",
    registryBuildConcurrency: whole(form, "registryBuildConcurrency", 1, 4, BUILD_DEFAULTS.concurrency),
    registryBuildTimeoutMin: whole(form, "registryBuildTimeoutMin", 1, 720, BUILD_DEFAULTS.timeoutMin),
    registryBuildPreflightRamPct: whole(form, "registryBuildPreflightRamPct", 10, 99, BUILD_DEFAULTS.preflightRamPct),
    registryBuildGuardRamPct: whole(form, "registryBuildGuardRamPct", 10, 99, BUILD_DEFAULTS.guardRamPct),
    registryBuildMinDiskGb: whole(form, "registryBuildMinDiskGb", 0, 10_000, BUILD_DEFAULTS.minDiskGb),
    registryBuildGuardDiskGb: whole(form, "registryBuildGuardDiskGb", 0, 10_000, BUILD_DEFAULTS.guardDiskGb),
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

export async function cleanBuildCache(): Promise<{ error?: string; freed?: number }> {
  await requireAdmin()
  try {
    const r = await pruneCache()
    await audit("registry_build_cache", { detail: `freed ${r.freed} bytes` })
    revalidatePath("/admin", "layout")
    return r
  } catch (e) {
    return { error: e instanceof Error ? e.message : "The cache wasn't cleaned." }
  }
}

export async function adminCancelBuild(id: string): Promise<{ error?: string }> {
  const me = await requireAdmin()
  const r = await cancelAnyBuild(me.name, String(id))
  if (!r.error) revalidatePath("/admin", "layout")
  return r
}

export async function revokeRegistryToken(id: string) {
  await requireAdmin()
  await revokeToken(null, String(id), true)
  revalidatePath("/admin", "layout")
}

export async function deleteRegistryRepo(id: string) {
  await requireAdmin()
  await adminDeleteRepo(String(id))
  revalidatePath("/", "layout")
}

export async function restoreRegistryRepo(id: string) {
  await requireAdmin()
  await db.update(registryRepos).set({ deletedAt: null }).where(eq(registryRepos.id, String(id)))
  revalidatePath("/", "layout")
}

export async function setRegistryQuota(form: FormData) {
  await requireAdmin()
  const n = limit(form, "quota")
  const unit = UNITS[String(form.get("unit"))] ?? UNITS.GB
  await setNamespaceQuota(String(form.get("id")), n === null ? null : Math.round(n * unit))
  revalidatePath("/admin", "layout")
}

export async function saveRegistryMirror(o: UpstreamInput) {
  await requireAdmin()
  const r = await saveUpstream(o)
  if (!r.error) revalidatePath("/", "layout")
  return r
}

export async function deleteRegistryMirror(id: string) {
  await requireAdmin()
  const r = await deleteUpstream(String(id))
  revalidatePath("/", "layout")
  return r
}

// Garbage collection from the admin page: a dry run counts, a real run removes.
export async function runRegistryGc(dryRun: boolean): Promise<{ error?: string; blobs?: number; bytes?: number; manifests?: number }> {
  await requireAdmin()
  try {
    const r = await runGc({ dryRun })
    if (!dryRun) await audit("registry_gc", { detail: `${r.blobs} blobs, ${r.manifests} manifests, ${r.bytes} bytes` })
    return r
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Garbage collection failed." }
  }
}

export async function revokeS3Key(id: string) {
  await requireAdmin()
  await revokeKey(null, String(id), true)
  revalidatePath("/", "layout")
}

export async function setToastPosition(form: FormData) {
  await requireAdmin()
  const position = form.get("position") as ToastPosition
  if (!TOAST_POSITIONS.includes(position)) return
  await saveSettings({ toastPosition: position, updatedAt: new Date() })
  revalidatePath("/", "layout")
}

const RETENTION = [7, 30, 90]

export async function setTrashRetention(form: FormData) {
  await requireAdmin()
  const days = Number(form.get("retention"))
  await saveSettings({
    trashRetentionDays: RETENTION.includes(days) ? days : null,
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

export async function setActivityRetention(form: FormData) {
  await requireAdmin()
  const days = Number(form.get("retention"))
  await saveSettings({
    activityRetentionDays: ACTIVITY_RETENTION.some((d) => d === days) ? days : null,
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

export async function addTrustedDomain(form: FormData) {
  await requireAdmin()
  const domain = String(form.get("domain") ?? "")
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
  if (!DOMAIN.test(domain)) return
  await saveSettings({
    // Removed first, so adding one that's there already changes nothing.
    trustedDomains: sql`array_append(array_remove(${settings.trustedDomains}, ${domain}), ${domain})`,
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

export async function removeTrustedDomain(domain: string) {
  await requireAdmin()
  await saveSettings({
    trustedDomains: sql`array_remove(${settings.trustedDomains}, ${domain})`,
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

export async function createInvite(form: FormData) {
  const actor = await requireAdmin()
  const days = Number(form.get("expires"))
  const maxUses = Number(form.get("maxUses"))
  await db.insert(invites).values({
    token: randomBytes(18).toString("base64url"),
    createdBy: actor.id,
    expiresAt: days > 0 ? new Date(Date.now() + days * DAY) : null,
    maxUses: Number.isInteger(maxUses) && maxUses > 0 ? maxUses : null,
  })
  await audit("invite_create")
  revalidatePath("/admin", "layout")
}

export async function revokeInvite(id: string) {
  await requireAdmin()
  const gone = await db
    .delete(invites)
    .where(eq(invites.id, id))
    .returning({ id: invites.id })
  if (gone.length) await audit("invite_revoke")
  revalidatePath("/admin", "layout")
}

// Blank means unlimited; anything else must be a positive whole number.
function limit(form: FormData, field: string) {
  const raw = String(form.get(field) ?? "").trim()
  const n = Number(raw)
  return raw && Number.isFinite(n) && n > 0 ? n : null
}

const UNITS: Record<string, number> = { MB: 2 ** 20, GB: 2 ** 30, TB: 2 ** 40 }

export async function setUploadLimit(form: FormData) {
  await requireAdmin()
  const n = limit(form, "maxSize")
  const unit = UNITS[String(form.get("unit"))] ?? UNITS.GB
  await saveSettings({
    maxUploadBytes: n === null ? null : Math.round(n * unit),
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

// Required: the PDF editor always has a cap (100 MB until changed). Needs settings.maxPdfEditBytes, a bigint with that default.
export async function setPdfEditLimit(form: FormData) {
  await requireAdmin()
  const n = limit(form, "pdfMax")
  if (n === null) return
  const unit = UNITS[String(form.get("unit"))] ?? UNITS.MB
  await saveSettings({
    maxPdfEditBytes: Math.round(n * unit),
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

export async function setUploadSpeed(form: FormData) {
  await requireAdmin()
  const n = limit(form, "speed")
  const unit = String(form.get("unit")) === "KB" ? 2 ** 10 : 2 ** 20
  await saveSettings({
    uploadSpeedBytes: n === null ? null : Math.max(1024, Math.round(n * unit)),
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

export async function setDefaultQuota(form: FormData) {
  await requireAdmin()
  const n = limit(form, "quota")
  const unit = UNITS[String(form.get("unit"))] ?? UNITS.GB
  await saveSettings({
    defaultQuotaBytes: n === null ? null : Math.round(n * unit),
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

export async function addBlockedExtension(form: FormData) {
  await requireAdmin()
  const ext = String(form.get("ext") ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\*?\./, "")
  if (!/^[a-z0-9_-]{1,20}$/.test(ext)) return
  await saveSettings({
    // Removed first, so adding one that's there already changes nothing.
    blockedExtensions: sql`array_append(array_remove(${settings.blockedExtensions}, ${ext}), ${ext})`,
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

export async function removeBlockedExtension(ext: string) {
  await requireAdmin()
  await saveSettings({
    blockedExtensions: sql`array_remove(${settings.blockedExtensions}, ${ext})`,
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

export async function setVersionRetention(form: FormData) {
  await requireAdmin()
  const keep = limit(form, "keepLast")
  const days = limit(form, "maxAgeDays")
  await saveSettings({
    versionKeepLast: keep && Math.floor(keep),
    versionMaxAgeDays: days && Math.floor(days),
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

// Blank turns Collabora off. Only http(s), without a trailing slash.
export async function setOfficeUrl(form: FormData) {
  await requireAdmin()
  const raw = String(form.get("officeUrl") ?? "")
    .trim()
    .replace(/\/+$/, "")
  let url: string | null = null
  if (raw) {
    try {
      const u = new URL(raw)
      if (u.protocol !== "http:" && u.protocol !== "https:") return
      url = u.origin + u.pathname.replace(/\/+$/, "")
    } catch {
      return
    }
  }
  await saveSettings({ officeUrl: url, updatedAt: new Date() })
  revalidatePath("/admin", "layout")
}

// Tesseract language codes, e.g. "eng" or "eng+deu+chi_sim".
export async function setOcrLangs(form: FormData) {
  await requireAdmin()
  const langs = String(form.get("ocrLangs") ?? "")
    .toLowerCase()
    .split(/[\s,+]+/)
    .filter((l) => /^[a-z]{3}(_[a-z]+)?$/.test(l))
    .slice(0, 5)
  const chosen = langs.length ? langs : ["eng"]
  // Statuses start over; the worker downloads each language and writes them back.
  await saveSettings({
    ocrLangs: chosen.join("+"),
    ocrLangStatus: {},
    updatedAt: new Date(),
  })
  await enqueue("ocr-langs", { langs: chosen })
  revalidatePath("/admin", "layout")
}

const OCR_MODES = ["off", "images", "images_pdfs", "all"] as const

// What the worker reads text from: nothing, images, images and PDFs, or those and videos.
export async function setOcrMode(form: FormData) {
  await requireAdmin()
  const mode = OCR_MODES.find((m) => m === form.get("ocrMode"))
  if (!mode) return
  await saveSettings({ ocrMode: mode, updatedAt: new Date() })
  revalidatePath("/admin", "layout")
}

// How many minutes from the start of a video are read.
export async function setOcrVideoMax(form: FormData) {
  await requireAdmin()
  const n = limit(form, "videoMax")
  if (n === null) return
  await saveSettings({
    ocrVideoMaxMin: Math.min(Math.ceil(n), 1440),
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

// Forgets every file's text; the worker reads them all again, a few a minute.
export async function rereadAll() {
  await requireAdmin()
  await db.delete(nodeTextParts)
  await db.delete(nodeContent)
  await audit("settings", { detail: "ocr: read all files' text again" })
  revalidatePath("/admin", "layout")
}

// ---- AI features (Phase 20): the nimbus-ml service ----

const WHISPER_MODELS = ["tiny", "base", "small", "medium"]
const CLIP_MODELS = ["vitb32", "multilingual"]

// Tells the service to download the model; it reports progress on /health.
async function pullModel(feature: "speech" | "clip" | "faces", model: string) {
  await mlApi(await getSettings())
    .pull(feature, model)
    .catch(() => {})
}

// Blank uses the ML_URL the server was started with (http://ml:8000 in the compose file).
export async function setMlConnection(form: FormData) {
  await requireAdmin()
  const raw = String(form.get("mlUrl") ?? "").trim().replace(/\/+$/, "")
  let url = ""
  if (raw) {
    try {
      const u = new URL(raw)
      if (u.protocol !== "http:" && u.protocol !== "https:") return
      url = u.origin + u.pathname.replace(/\/+$/, "")
    } catch {
      return
    }
  }
  await saveSettings({ mlUrl: url, updatedAt: new Date() })
  revalidatePath("/admin", "layout")
}

export async function setAiAccess(form: FormData) {
  await requireAdmin()
  const access = form.get("aiAccess") === "chosen" ? "chosen" : "everyone"
  await saveSettings({ aiAccess: access, updatedAt: new Date() })
  revalidatePath("/", "layout")
}

export async function setMlSpeech(form: FormData) {
  await requireAdmin()
  const model = WHISPER_MODELS.find((m) => m === form.get("whisperModel"))
  if (!model) return
  const enabled = form.get("enabled") === "on"
  await saveSettings({ mlSpeech: enabled, whisperModel: model, updatedAt: new Date() })
  if (enabled) await pullModel("speech", model)
  revalidatePath("/", "layout")
}

export async function setMlClip(form: FormData) {
  await requireAdmin()
  const model = CLIP_MODELS.find((m) => m === form.get("clipModel"))
  if (!model) return
  const enabled = form.get("enabled") === "on"
  await saveSettings({ mlClip: enabled, clipModel: model, updatedAt: new Date() })
  if (enabled) await pullModel("clip", model)
  revalidatePath("/", "layout")
}

// `facesDefault` "on": members get face grouping until they turn it off; "off": they opt in.
export async function setMlFaces(form: FormData) {
  await requireAdmin()
  const enabled = form.get("enabled") === "on"
  await saveSettings({ mlFaces: enabled, facesDefault: form.get("facesDefault") === "on", updatedAt: new Date() })
  if (enabled) await pullModel("faces", "default")
  revalidatePath("/", "layout")
}

// Forgets what a feature found; the worker does it all again, a few files a minute.
export async function reindexSpeech() {
  await requireAdmin()
  await db.execute(sql`delete from node_text_parts where source = 'speech'`)
  await db.execute(sql`delete from node_speech`)
  await audit("settings", { detail: "ai: transcribe all files again" })
  revalidatePath("/admin", "layout")
}

export async function reindexClip() {
  await requireAdmin()
  await db.execute(sql`delete from node_embeddings`)
  await db.execute(sql`update file_versions set ml_done = array(select x from unnest(ml_done) x where x not like 'clip:%')`)
  await audit("settings", { detail: "ai: look at all pictures again" })
  revalidatePath("/admin", "layout")
}

// Names people gave are lost too: everyone's faces and groups start over.
export async function reindexFaces() {
  await requireAdmin()
  await db.execute(sql`delete from faces`)
  await db.execute(sql`delete from people`)
  await db.execute(sql`update file_versions set ml_done = array_remove(ml_done, 'faces')`)
  await audit("settings", { detail: "ai: find faces again" })
  revalidatePath("/admin", "layout")
}

// Off hides Documents (nav, page and API) and stops the worker filing and reminding; nothing is deleted.
// `docsMl`: nimbus-ml may hint the type of scanned pictures.
export async function setDocuments(form: FormData) {
  await requireAdmin()
  await saveSettings({
    documentsEnabled: form.get("documentsEnabled") === "on",
    docsMl: form.get("docsMl") === "on",
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

// Files still in review are read again by the worker, a batch a minute. Confirmed and hidden ones stay.
export async function rerunDocsBackfill() {
  await requireAdmin()
  await db.execute(sql`update documents set version_id = null where status = 'review'`)
  await audit("settings", { detail: "documents: read the documents in review again" })
  revalidatePath("/admin", "layout")
}

// Off hides the Places map on the web and in the app. The style URL is a MapLibre style JSON.
export async function setMap(form: FormData) {
  await requireAdmin()
  const raw = String(form.get("mapStyleUrl") ?? "").trim()
  let url: URL | null = null
  try {
    url = new URL(raw)
  } catch {}
  await saveSettings({
    mapEnabled: form.get("mapEnabled") === "on",
    ...(url && /^https?:$/.test(url.protocol) && { mapStyleUrl: url.href }),
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

// Downloads the GeoNames place list again (the worker does it; a few seconds to a minute).
export async function refreshPlaceNames() {
  await requireAdmin()
  await enqueue("geonames-refresh", {})
  revalidatePath("/admin/system/photos")
}

// The worker picks these up within a minute. Blank size: the 200 MB default.
export async function setDerive(form: FormData) {
  await requireAdmin()
  const jobs = limit(form, "deriveJobs")
  const n = limit(form, "deriveMax")
  const unit = UNITS[String(form.get("unit"))] ?? UNITS.MB
  await saveSettings({
    deriveConcurrency: Math.min(Math.round(jobs ?? 1), 8) || 1,
    deriveMaxBytes:
      n === null ? 200 * 2 ** 20 : Math.max(2 ** 20, Math.round(n * unit)),
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

// Virus scanning (ClamAV, the clamav compose profile). Blank size: the 1 GB default. Files over the limit show "Too big to scan".
export async function setVirusScanning(form: FormData) {
  await requireAdmin()
  const n = limit(form, "max")
  const unit = UNITS[String(form.get("unit"))] ?? UNITS.GB
  await saveSettings({
    avEnabled: form.get("enabled") === "on",
    avMaxBytes: n === null ? 2 ** 30 : Math.max(2 ** 20, Math.round(n * unit)),
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

// Queues every unchecked file now, instead of the worker's 50 a minute.
export async function scanEverythingNow() {
  await requireAdmin()
  const n = await scanAllNow()
  await audit("settings", { detail: `virus scanning: queued ${n} files` })
  revalidatePath("/admin", "layout")
}

// Admin → Storage → Quarantine.
export async function releaseQuarantined(kind: "file" | "transfer", id: string) {
  await requireAdmin()
  const name = await releaseScan(kind === "transfer" ? "transfer" : "file", String(id))
  if (name) await audit("quarantine_release", { detail: name })
  revalidatePath("/admin", "layout")
}

export async function deleteQuarantined(kind: "file" | "transfer", id: string) {
  await requireAdmin()
  const name = await destroyScanned(kind === "transfer" ? "transfer" : "file", String(id))
  if (name) await audit("quarantine_delete", { detail: name })
  revalidatePath("/admin", "layout")
}

// Data-saver video copies: the worker makes 720p and 480p copies of videos. Blank cap: no limit
// on their total size. Off stops new copies; existing ones keep playing.
export async function setVideoCopies(form: FormData) {
  await requireAdmin()
  const n = limit(form, "cap")
  const unit = UNITS[String(form.get("unit"))] ?? UNITS.GB
  await saveSettings({
    videoCopies: form.get("enabled") === "on",
    videoCopyCapBytes: n === null ? null : Math.round(n * unit),
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

// Hardware video encoding for copies, the converter and thumbnails. Saving also forgets the last failure, so the page
// shows only what the new choice does.
const HW = ["off", "vaapi", "nvenc", "qsv"] as const
export async function setHwaccel(form: FormData) {
  await requireAdmin()
  const hw = HW.find((h) => h === form.get("hwaccel")) ?? "off"
  await saveSettings({ hwaccel: hw, hwaccelError: null, updatedAt: new Date() })
  revalidatePath("/", "layout")
}

// The Test button: the worker tries the encoder (picked, not necessarily saved) for one second.
export async function testHwaccel(hw: string) {
  await requireAdmin()
  const pick = HW.find((h) => h === hw) ?? "off"
  return testHardware(pick)
}

// Removes every copy and switches copies off, or the sweep would start making them again.
export async function deleteVideoCopies() {
  await requireAdmin()
  const n = await turnCopiesOffAndDelete()
  await audit("settings", { detail: `videoCopies: deleted ${n} copies` })
  revalidatePath("/", "layout")
}

// Off stops new vaults; existing ones keep working for their owners.
export async function setVaultPolicy(form: FormData) {
  await requireAdmin()
  const cap = limit(form, "maxVaults")
  await saveSettings({
    vaultsEnabled: form.get("enabled") === "on",
    vaultLinksEnabled: form.get("links") === "on",
    maxVaultsPerMember: cap && Math.min(Math.ceil(cap), 1000),
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

// Off hides Secrets from everyone and refuses its API; nothing is deleted.
export async function setSecretsPolicy(form: FormData) {
  await requireAdmin()
  const projects = limit(form, "maxProjects")
  const perProject = limit(form, "maxSecrets")
  const idle = limit(form, "maxIdle")
  const hours = limit(form, "unlockHours")
  const trash = limit(form, "trashDays")
  await saveSettings({
    secretSharesEnabled: form.get("shares") === "on",
    secretLeakScan: form.get("leakScan") === "on",
    secretHibp: form.get("hibp") === "on",
    secretAllowPrivate: form.get("allowPrivate") === "on",
    secretRequire2fa: form.get("require2fa") === "on",
    secretMaxIdleMinutes: idle && Math.min(Math.ceil(idle), 1440),
    secretUnlockMaxHours: hours && Math.min(Math.ceil(hours), 720),
    secretTrashDays: trash && Math.min(Math.ceil(trash), 3650),
    secretsEnabled: form.get("enabled") === "on",
    secretTokensEnabled: form.get("tokens") === "on",
    secretCliEnabled: form.get("cli") === "on",
    maxSecretProjectsPerMember: projects && Math.min(Math.ceil(projects), 1000),
    maxSecretsPerProject: perProject && Math.min(Math.ceil(perProject), 100000),
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

// Off: null, the industry-standard defaults. Applies to passwords chosen from now on.
export async function setPasswordPolicy(form: FormData) {
  await requireAdmin()
  const min = Math.floor(Number(form.get("min")))
  const passwordPolicy =
    form.get("custom") === "on"
      ? {
          min: Math.min(
            Math.max(Number.isFinite(min) ? min : POLICY_MIN, POLICY_MIN),
            POLICY_MAX
          ),
          lower: form.get("lower") === "on",
          upper: form.get("upper") === "on",
          digit: form.get("digit") === "on",
          symbol: form.get("symbol") === "on",
          exclude: [...new Set(String(form.get("exclude") ?? ""))]
            .join("")
            .slice(0, 64),
        }
      : null
  await saveSettings({ passwordPolicy, updatedAt: new Date() })
  revalidatePath("/", "layout")
}

export async function setLinkPolicy(form: FormData) {
  await requireAdmin()
  const days = limit(form, "maxLinkDays")
  await saveSettings({
    publicLinksEnabled: form.get("enabled") === "on",
    maxLinkDays: days && Math.min(Math.floor(days), 3650),
    requireLinkPassword: form.get("requirePassword") === "on",
    updatedAt: new Date(),
  })
  revalidatePath("/admin", "layout")
}

export async function setTransferPolicy(form: FormData) {
  await requireAdmin()
  const days = limit(form, "maxDays")
  const size = limit(form, "maxSize")
  const unit = UNITS[String(form.get("unit"))] ?? UNITS.GB
  await saveSettings({
    transfersEnabled: form.get("enabled") === "on",
    transferMaxDays: days && Math.min(Math.floor(days), 30),
    transferMaxBytes: size === null ? null : Math.round(size * unit),
    updatedAt: new Date(),
  })
  revalidatePath("/", "layout")
}

export async function revokeTransfer(id: string) {
  await requireAdmin()
  const gone = await db
    .update(transfers)
    .set({ revokedAt: new Date() })
    .where(and(eq(transfers.id, String(id)), isNull(transfers.revokedAt)))
    .returning({ by: transfers.senderId })
  if (gone[0]) await audit("transfer_revoke", { targetId: gone[0].by })
  revalidatePath("/admin", "layout")
}

// Settings a "Reset to default" button may touch. Email has its own form.
const RESETTABLE: SettingKey[] = [
  "gitBackupEnabled",
  "gitBackupMinInterval",
  "gitBackupConcurrency",
  "cleanupToolEnabled",
  "registryToolsEnabled",
  "archiverToolEnabled",
  "archiverBrowserUrl",
  "convertToolEnabled",
  "convertConcurrency",
  "convertMaxBytes",
  "convertMaxSeconds",
  "convertDailyMinutes",
  "hwaccel",
  "githubOauthClientId",
  "githubOauthClientSecret",
  "importToolEnabled",
  "importGoogleClientId",
  "importGoogleClientSecret",
  "importDropboxClientId",
  "importDropboxClientSecret",
  "importOnedriveClientId",
  "importOnedriveClientSecret",
  "serverBackupEnabled",
  "serverBackupMembers",
  "serverBackupMinInterval",
  "signupMode",
  "require2fa",
  "passwordPolicy",
  "multiAccount",
  "maxAccounts",
  "savedLogins",
  "savedLoginsAdmins",
  "deviceLinks",
  "defaultQuotaBytes",
  "maxUploadBytes",
  "maxPdfEditBytes",
  "uploadSpeedBytes",
  "blockedExtensions",
  "versionKeepLast",
  "versionMaxAgeDays",
  "trashRetentionDays",
  "activityRetentionDays",
  "publicLinksEnabled",
  "requireLinkPassword",
  "maxLinkDays",
  "transfersEnabled",
  "transferMaxDays",
  "transferMaxBytes",
  "vaultsEnabled",
  "vaultLinksEnabled",
  "maxVaultsPerMember",
  "secretsEnabled",
  "secretTokensEnabled",
  "secretCliEnabled",
  "maxSecretProjectsPerMember",
  "maxSecretsPerProject",
  "secretLeakScan",
  "secretHibp",
  "secretAllowPrivate",
  "officeUrl",
  "webdav",
  "s3Api",
  "s3RpsLimit",
  "registry",
  "registryPublic",
  "registryRedirect",
  "registryScan",
  "registryRpsLimit",
  "registryBpsLimit",
  "registryOrgCreate",
  "registryDefaultQuotaBytes",
  "ocrLangs",
  "ocrMode",
  "ocrVideoMaxMin",
  "mlUrl",
  "mlSpeech",
  "mlClip",
  "mlFaces",
  "whisperModel",
  "clipModel",
  "facesDefault",
  "aiAccess",
  "mapEnabled",
  "mapStyleUrl",
  "deriveConcurrency",
  "deriveMaxBytes",
  "avEnabled",
  "avMaxBytes",
  "videoCopies",
  "videoCopyCapBytes",
  "toastPosition",
  "healthIntervalMin",
  "healthFailures",
  "healthRetentionDays",
  "healthDisabled",
  "healthSlowMs",
  "backupDbIntervalH",
  "backupDbStart",
  "backupFilesIntervalH",
  "backupFilesStart",
  "backupTz",
  "backupRetention",
  "backupFilesGraceDays",
  "backupFilesEncrypt",
  "backupFilesConcurrency",
  "backupFilesSamplePct",
  "backupRetryAttempts",
  "backupRetryDelayMin",
  "backupShrinkWarnPct",
  "backupAlerts",
]

export async function resetSetting(keys: SettingKey[]) {
  await requireAdmin()
  const set = Object.fromEntries(
    keys
      .filter((k) => RESETTABLE.includes(k))
      .map((k) => [k, settingDefault(k)])
  )
  if (!Object.keys(set).length) return
  await saveSettings({ ...set, updatedAt: new Date() })
  if ("healthIntervalMin" in set)
    await scheduleHealth(set.healthIntervalMin as number | null)
  if (
    keys.some((k) => /^backup(Db|Files)(IntervalH|Start)$|^backupTz$/.test(k))
  )
    await scheduleBackups(await getSettings()).catch(() => {})
  revalidatePath("/", "layout")
}

export async function revokeLink(id: string) {
  await requireAdmin()
  const gone = await db
    .delete(shares)
    .where(and(eq(shares.id, String(id)), isNotNull(shares.token)))
    .returning({ by: shares.createdBy })
  if (gone[0]) await audit("link_revoke", { targetId: gone[0].by ?? undefined })
  revalidatePath("/admin", "layout")
}

// Admin search: people by name or email. The owner is listed but never acted on here.
export async function findMembers(q: string) {
  await requireAdmin()
  const like = `%${String(q)
    .trim()
    .replace(/[\\%_]/g, "\\$&")}%`
  return db
    .select({
      id: user.id,
      name: user.name,
      email: user.email,
      status: user.status,
    })
    .from(user)
    .where(or(ilike(user.name, like), ilike(user.email, like)))
    .orderBy(user.name)
    .limit(5)
}

// Admin → Storage → Libraries. The page polls libraryStatus while a scan runs.
export async function libraryStatus(): Promise<LibraryRow[]> {
  await requireAdmin()
  return listLibraries()
}

// The light poll: progress only. The page fetches libraryStatus when a scan ends.
export async function libraryProgressStatus() {
  await requireAdmin()
  return libraryProgress()
}

export async function createLibrary(form: FormData): Promise<{ error?: string }> {
  await requireAdmin()
  const r = await addLibrary({
    name: String(form.get("name") ?? ""),
    dir: String(form.get("dir") ?? ""),
    ownerId: String(form.get("owner") ?? ""),
    albumPerFolder: form.get("albums") === "on",
  })
  if ("error" in r) return { error: r.error }
  await audit("library_add", { detail: `${String(form.get("name")).trim()} (${String(form.get("dir"))})` })
  revalidatePath("/admin/storage/libraries")
  return {}
}

export async function scanLibrary(id: string) {
  await requireAdmin()
  await scanNow(String(id))
  revalidatePath("/admin/storage/libraries")
}

export async function removeOfflineFiles(id: string) {
  await requireAdmin()
  const n = await removeOffline(String(id))
  await audit("library_offline_remove", { detail: `${n} files` })
  revalidatePath("/admin/storage/libraries")
}

export async function removeLibrary(id: string) {
  await requireAdmin()
  const name = await deleteLibrary(String(id))
  if (name) await audit("library_delete", { detail: name })
  revalidatePath("/admin", "layout")
}
