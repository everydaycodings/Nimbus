// Redis: required. Holds the BullMQ queues (health checks, background jobs) and heartbeats.
// No `@/` imports and no server-only, so scripts/worker.ts and the indexer share it.
import { Queue } from "bullmq"
import { Redis } from "ioredis"

import { toCron, type Kind, type Trigger } from "./backup-rules.ts"

const url = process.env.REDIS_URL
if (!url)
  throw new Error(
    "REDIS_URL is not set. Nimbus needs Redis; local_server/compose.yml runs one on port 6380."
  )

// Fails fast instead of queueing commands while Redis is away, so a page that
// reads a heartbeat doesn't hang (BullMQ recommends this for producers too).
const globalForRedis = globalThis as unknown as {
  redis?: Redis
  healthQueue?: Queue
  jobsQueue?: Queue
  backupsQueue?: Queue
  deriveQueue?: Queue
  transcodeQueue?: Queue
  buildsQueue?: Queue
  gitBackupQueue?: Queue
  registryToolsQueue?: Queue
  convertQueue?: Queue
  archiveQueue?: Queue
  importQueue?: Queue
  serverBackupQueue?: Queue
  scanQueue?: Queue
  libraryQueue?: Queue
}
export const redis =
  globalForRedis.redis ??
  new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1 })
// ioredis logs every failed reconnect as an unhandled error otherwise.
redis.on("error", () => {})

// The worker's connection: BullMQ workers must retry forever.
export const workerConnection = () =>
  new Redis(url, { maxRetriesPerRequest: null })

export const HEALTH_QUEUE = "health"
export const HEARTBEAT_KEY = "health:heartbeat"
export const INDEXER_KEY = "health:indexer"
// The Documents sweep's {at, enabled, backlog, documents, review, lastError} (scripts/documents.ts), for Admin → Health.
export const DOCS_KEY = "health:documents"
// The AI service sweep's per-feature backlog, failures and rate (scripts/ml.ts), for Health and Admin → AI features.
export const ML_KEY = "health:ml"
export const JOBS_QUEUE = "jobs"
export const BACKUPS_QUEUE = "backups"
// The last orphan sweep's {at, count, bytes}, for Admin → Health.
export const ORPHANS_KEY = "jobs:orphans"
export const DERIVE_QUEUE = "derive"
export const TRANSCODE_QUEUE = "transcode"
// Image builds, run by scripts/registry-build.ts (the build-runner service).
export const BUILDS_QUEUE = "registry-builds"
// Git Backup runs (lib/gitbackup/runner.ts), one job per run, started by the worker.
export const GIT_BACKUP_QUEUE = "git-backup"
// Registry Cleanup & Mirror: one job per mirror run (lib/registry/tools.ts), started by the worker.
export const REGISTRY_TOOLS_QUEUE = "registry-tools"
// Media Converter jobs (scripts/convert.ts), one per convert_jobs row.
export const CONVERT_QUEUE = "convert"
// Website Archiver captures (lib/archive/run.ts), one job per capture, started by the worker.
export const ARCHIVE_QUEUE = "archive"
// Cloud Import runs (lib/import/runner.ts), one job per import_runs row, started by the worker.
export const IMPORT_QUEUE = "import"
// Server Backup runs (lib/server-backup/runner.ts), one job per run, started by the worker.
export const SERVER_BACKUP_QUEUE = "server-backup"
// Virus scans (scripts/scan.ts), one file at a time against clamd.
export const SCAN_QUEUE = "scan"
// External library scans (scripts/library.ts): walk, 500-path batches, finish; one at a time.
export const LIBRARY_QUEUE = "library"
// Set by npm run worker:backup while it's up.
export const BACKUP_HEARTBEAT_KEY = "backups:heartbeat"

export const healthQueue =
  globalForRedis.healthQueue ?? new Queue(HEALTH_QUEUE, { connection: redis })
export const jobsQueue =
  globalForRedis.jobsQueue ?? new Queue(JOBS_QUEUE, { connection: redis })
export const backupsQueue =
  globalForRedis.backupsQueue ?? new Queue(BACKUPS_QUEUE, { connection: redis })
export const deriveQueue =
  globalForRedis.deriveQueue ?? new Queue(DERIVE_QUEUE, { connection: redis })
export const transcodeQueue =
  globalForRedis.transcodeQueue ??
  new Queue(TRANSCODE_QUEUE, { connection: redis })
export const buildsQueue =
  globalForRedis.buildsQueue ?? new Queue(BUILDS_QUEUE, { connection: redis })
export const gitBackupQueue =
  globalForRedis.gitBackupQueue ?? new Queue(GIT_BACKUP_QUEUE, { connection: redis })
export const registryToolsQueue =
  globalForRedis.registryToolsQueue ?? new Queue(REGISTRY_TOOLS_QUEUE, { connection: redis })
export const convertQueue =
  globalForRedis.convertQueue ?? new Queue(CONVERT_QUEUE, { connection: redis })
export const archiveQueue =
  globalForRedis.archiveQueue ?? new Queue(ARCHIVE_QUEUE, { connection: redis })
export const importQueue =
  globalForRedis.importQueue ?? new Queue(IMPORT_QUEUE, { connection: redis })
export const serverBackupQueue =
  globalForRedis.serverBackupQueue ?? new Queue(SERVER_BACKUP_QUEUE, { connection: redis })
export const scanQueue =
  globalForRedis.scanQueue ?? new Queue(SCAN_QUEUE, { connection: redis })
export const libraryQueue =
  globalForRedis.libraryQueue ?? new Queue(LIBRARY_QUEUE, { connection: redis })
if (process.env.NODE_ENV !== "production")
  Object.assign(globalForRedis, {
    redis,
    healthQueue,
    jobsQueue,
    backupsQueue,
    deriveQueue,
    transcodeQueue,
    buildsQueue,
    gitBackupQueue,
    registryToolsQueue,
    convertQueue,
    archiveQueue,
    importQueue,
    serverBackupQueue,
    scanQueue,
    libraryQueue,
  })

// Runs the checks every `minutes`, or stops the schedule when null.
export async function scheduleHealth(minutes: number | null) {
  if (minutes === null) await healthQueue.removeJobScheduler(HEALTH_QUEUE)
  else
    await healthQueue.upsertJobScheduler(
      HEALTH_QUEUE,
      { every: minutes * 60_000 },
      { opts: { removeOnComplete: true, removeOnFail: 50 } }
    )
}

export type JobName =
  "email" | "leak-scan" | "leak-scan-user" | "secrets-rotate-root" | "secrets-sweep" | "secrets-push" | "secrets-webhook" | "secrets-lease-expire" | "delete-keys" | "tus-finish" | "backup-alert" | "orphan-sweep" | "push" | "ocr-langs" | "s3-etags" | "s3-multipart-stale" | "s3-key-reminders" | "s3-lifecycle" | "s3-usage-flush" | "s3-usage-rollup" | "registry-uploads-stale" | "registry-gc" | "registry-trash-purge" | "registry-policy" | "registry-aliases-purge" | "registry-events-purge" | "registry-mirror-expire" | "registry-webhook" | "registry-scan" | "registry-rescan" | "registry-advice" | "git-backup-tick" | "git-backup-expiry" | "registry-tools-tick" | "registry-mirror-run" | "archive-tick" | "archive-run" | "sha256-backfill" | "import-tick" | "import-run" | "server-backup-tick" | "server-backup-run" | "virus-found" | "av-purge" | "geonames-refresh" | "library-nightly" | "library-purge"

// Work the request shouldn't wait for, retried by `npm run worker` until it lands.
// Failed jobs stay a week for a look; done ones go, since emails carry file names.
// `delay` (ms) holds the job back, `jobId` makes a repeat a no-op.
export async function enqueue(name: JobName, data: object, o: { delay?: number; jobId?: string } = {}) {
  await jobsQueue.add(name, data, {
    ...o,
    attempts: 8,
    backoff: { type: "exponential", delay: 30_000 },
    removeOnComplete: true,
    removeOnFail: { age: 7 * 24 * 3600 },
  })
}

// Admin → Hardware acceleration → Test. The worker that makes video copies (the transcode queue, so the one with the
// graphics device when the queues are split) encodes one second of video with `hw` and returns {ok, error}; this waits
// up to 40 s for it, ahead of queued copies. Not retried: a failed test is the answer.
export async function testHardware(hw: string): Promise<{ ok: boolean; error?: string }> {
  const job = await transcodeQueue.add("hw-test", { hw }, { attempts: 1, priority: 1, removeOnComplete: { age: 60 }, removeOnFail: { age: 60 } })
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 1000))
    const j = await transcodeQueue.getJob(job.id!)
    const state = await j?.getState()
    if (state === "completed") return j!.returnvalue
    if (state === "failed") return { ok: false, error: j!.failedReason }
  }
  await job.remove().catch(() => {})
  return { ok: false, error: "The worker didn't answer. Is it running, or busy making a video copy?" }
}

// A thumbnail and search text for a version no browser uploaded (WebDAV, the
// API), made by the worker (scripts/derive.ts). The version id as job id: a
// double finish queues it once. The delay lets a browser that's looking get there first.
// `camera`: a phone's camera backup goes ahead of the rest (BullMQ: lower number first).
export async function enqueueDerive(versionId: string, camera = false) {
  await deriveQueue.add(
    "derive",
    { versionId },
    {
      jobId: versionId,
      ...(camera && { priority: 1 }),
      delay: 2 * 60_000,
      attempts: 3,
      backoff: { type: "exponential", delay: 60_000 },
      removeOnComplete: true,
      removeOnFail: { age: 7 * 24 * 3600 },
    }
  )
}

// A virus scan of a file version (or, with `transferFile`, a transfer's file), by the worker (scripts/scan.ts).
// The id as job id: a repeat queues it once. The short delay lets the upload's transaction commit.
export async function enqueueScan(id: string, transferFile = false) {
  await scanQueue.add(
    "scan",
    transferFile ? { transferFile: id } : { versionId: id },
    {
      jobId: id,
      delay: 3000,
      priority: 10,
      attempts: 5,
      backoff: { type: "exponential", delay: 60_000 },
      removeOnComplete: true,
      // Gone when failed, so the minute sweep can queue it again once clamd is back.
      removeOnFail: true,
    }
  )
}

// A step of a library scan (scripts/library.ts). `jobId` makes a repeat of the same walk a no-op while one waits;
// such a job is removed when it fails too, or its id would block every later scan. `delay` holds the job back.
export async function enqueueLibrary(name: "walk" | "batch" | "finish", data: object, jobId?: string, delay?: number) {
  await libraryQueue.add(name, data, {
    ...(jobId && { jobId }),
    ...(delay && { delay }),
    attempts: 3,
    backoff: { type: "exponential", delay: 30_000 },
    removeOnComplete: true,
    removeOnFail: jobId ? true : 50,
  })
}

// Data-saver copies of a video's current version, made by the worker
// (scripts/transcode.ts), one at a time. Retried once.
export async function enqueueTranscode(nodeId: string) {
  await transcodeQueue.add(
    "transcode",
    { nodeId },
    {
      attempts: 2,
      backoff: { type: "exponential", delay: 5 * 60_000 },
      removeOnComplete: true,
      removeOnFail: 50,
    }
  )
}

// Trash and old link events hourly, orphaned objects weekly, stale phone backups, expiring documents, S3 key reminders, S3 usage rollup and stale S3 multipart uploads daily; S3 usage flushes every minute; the indexer sweeps every minute.
export async function scheduleJobs() {
  const opts = { removeOnComplete: true, removeOnFail: 50 }
  await jobsQueue.upsertJobScheduler(
    "purge",
    { every: 3600_000 },
    { name: "purge", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "orphan-sweep",
    { every: 7 * 24 * 3600_000 },
    { name: "orphan-sweep", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "phone-backup-stale",
    { every: 24 * 3600_000 },
    { name: "phone-backup-stale", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "documents-remind",
    { every: 24 * 3600_000 },
    { name: "documents-remind", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "library-nightly",
    { pattern: "30 2 * * *" },
    { name: "library-nightly", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "library-purge",
    { every: 24 * 3600_000 },
    { name: "library-purge", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "av-purge",
    { every: 24 * 3600_000 },
    { name: "av-purge", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "secrets-sweep",
    { every: 3600_000 },
    { name: "secrets-sweep", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "s3-multipart-stale",
    { every: 24 * 3600_000 },
    { name: "s3-multipart-stale", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "s3-key-reminders",
    { every: 24 * 3600_000 },
    { name: "s3-key-reminders", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "s3-lifecycle",
    { every: 24 * 3600_000 },
    { name: "s3-lifecycle", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "s3-usage-flush",
    { every: 60_000 },
    { name: "s3-usage-flush", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "s3-usage-rollup",
    { every: 24 * 3600_000 },
    { name: "s3-usage-rollup", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "registry-uploads-stale",
    { every: 24 * 3600_000 },
    { name: "registry-uploads-stale", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "registry-connections-expiry",
    { every: 24 * 3600_000 },
    { name: "registry-connections-expiry", opts }
  )
  // Per-repo git credentials become saved connections, once: the worker's start queues it, a Redis flag stops repeats.
  await jobsQueue.add("registry-connections-backfill", {}, { jobId: "registry-connections-backfill", attempts: 3, backoff: { type: "exponential", delay: 60_000 }, removeOnComplete: true, removeOnFail: 50 })
  await jobsQueue.upsertJobScheduler(
    "registry-gc",
    { every: 24 * 3600_000 },
    { name: "registry-gc", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "registry-trash-purge",
    { every: 3600_000 },
    { name: "registry-trash-purge", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "registry-policy",
    { every: 24 * 3600_000 },
    { name: "registry-policy", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "registry-aliases-purge",
    { every: 24 * 3600_000 },
    { name: "registry-aliases-purge", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "registry-events-purge",
    { every: 24 * 3600_000 },
    { name: "registry-events-purge", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "registry-mirror-expire",
    { every: 24 * 3600_000 },
    { name: "registry-mirror-expire", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "registry-rescan",
    { every: 24 * 3600_000 },
    { name: "registry-rescan", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "sha256-backfill",
    { every: 5 * 60_000 },
    { name: "sha256-backfill", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "git-backup-tick",
    { every: 60_000 },
    { name: "git-backup-tick", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "registry-tools-tick",
    { every: 60_000 },
    { name: "registry-tools-tick", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "import-tick",
    { every: 60_000 },
    { name: "import-tick", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "server-backup-tick",
    { every: 60_000 },
    { name: "server-backup-tick", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "archive-tick",
    { every: 60_000 },
    { name: "archive-tick", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "git-backup-expiry",
    { every: 24 * 3600_000 },
    { name: "git-backup-expiry", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "face-cluster",
    { every: 24 * 3600_000 },
    { name: "face-cluster", opts }
  )
  await jobsQueue.upsertJobScheduler(
    "index",
    { every: 60_000 },
    { name: "index", opts }
  )
}

// A backup for npm run worker:backup. `runId`: a row the app already opened
// (Back up now); otherwise the worker opens one.
export type BackupJob = {
  kind: Kind
  trigger: Trigger
  runId?: string
  sourceRunId?: string
  attempt?: number
}

// Never retried by BullMQ: a failed run schedules its own retry, as a new run.
export async function enqueueBackup(job: BackupJob, delayMs = 0) {
  await backupsQueue.add(job.kind, job, {
    delay: delayMs,
    attempts: 1,
    removeOnComplete: true,
    removeOnFail: 50,
  })
}

// Each kind on its own schedule in the admin's zone, or none when off/paused.
export async function scheduleBackups(s: {
  backupPaused: boolean
  backupTz: string
  backupDbEnabled: boolean
  backupDbIntervalH: number
  backupDbStart: string
  backupFilesEnabled: boolean
  backupFilesIntervalH: number
  backupFilesStart: string
}) {
  const plan = {
    db: [s.backupDbEnabled, s.backupDbIntervalH, s.backupDbStart],
    files: [s.backupFilesEnabled, s.backupFilesIntervalH, s.backupFilesStart],
  } as const
  for (const kind of ["db", "files"] as const) {
    const [on, hours, start] = plan[kind]
    const id = `backup-${kind}`
    if (!on || s.backupPaused) await backupsQueue.removeJobScheduler(id)
    else
      await backupsQueue.upsertJobScheduler(
        id,
        { pattern: toCron(hours, start), tz: s.backupTz },
        {
          name: kind,
          data: { kind, trigger: "schedule" } satisfies BackupJob,
          opts: { attempts: 1, removeOnComplete: true, removeOnFail: 50 },
        }
      )
  }
}

// A build for the runner. The build id as job id: queued once. Never retried by BullMQ (a failed build
// is Retry in the UI, a new build); a runner that dies leaves the build to be marked failed on restart.
export async function enqueueBuild(buildId: string) {
  await buildsQueue.add("build", { buildId }, { jobId: buildId, attempts: 1, removeOnComplete: true, removeOnFail: 50 })
}

// A Git Backup run the app opened. The run id as job id: queued once. Never retried by BullMQ: the next tick starts a new run.
export async function enqueueGitBackup(data: { runId: string; repoIds: string[] }) {
  await gitBackupQueue.add("run", data, { jobId: data.runId, attempts: 1, removeOnComplete: true, removeOnFail: 50 })
}

// A Website Archiver capture the app opened. Random job id (a failed job would otherwise block the same id); the page row says it is running, so a page is never captured twice at once.
export async function enqueueArchive(pageId: string) {
  await archiveQueue.add("capture", { pageId }, { attempts: 1, removeOnComplete: true, removeOnFail: 50 })
}

// A conversion the app opened. The row id as job id: queued once. Never retried by BullMQ: a failed one says why and is converted again by hand.
export async function enqueueConvert(jobId: string) {
  await convertQueue.add("convert", { jobId }, { jobId, attempts: 1, removeOnComplete: true, removeOnFail: 50 })
}

// A Cloud Import run the app opened. The run id as job id: queued once. Never retried by BullMQ: the next tick starts a new run.
export async function enqueueServerBackup(data: { runId: string }) {
  await serverBackupQueue.add("run", data, { jobId: data.runId, attempts: 1, removeOnComplete: true, removeOnFail: 50 })
}

export async function enqueueImport(data: { runId: string }) {
  await importQueue.add("run", data, { jobId: data.runId, attempts: 1, removeOnComplete: true, removeOnFail: 50 })
}

// A Registry Cleanup & Mirror run the app opened. The run id as job id: queued once. Never retried by BullMQ: the next tick starts a new run.
export async function enqueueRegistryMirror(data: { runId: string; mirrorId: string }) {
  await registryToolsQueue.add("run", data, { jobId: data.runId, attempts: 1, removeOnComplete: true, removeOnFail: 50 })
}
