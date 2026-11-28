// Runs Admin → Health's checks on the interval the admin picked, and the
// background jobs the app queues (lib/redis.ts enqueue). For the health checks
// and most jobs it only keeps time and retries: the app does the work
// (POST /api/health/run, /api/jobs). The search indexer and server-made
// thumbnails (scripts/derive.ts) and video copies (scripts/transcode.ts) run here, since they're heavy and native.
// Run: npm run worker
import { Worker as BullWorker, type Processor, type WorkerOptions } from "bullmq"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import postgres from "postgres"

import {
  ARCHIVE_QUEUE,
  CONVERT_QUEUE,
  DERIVE_QUEUE,
  HEALTH_QUEUE,
  HEARTBEAT_KEY,
  INDEXER_KEY,
  DOCS_KEY,
  GIT_BACKUP_QUEUE,
  IMPORT_QUEUE,
  SERVER_BACKUP_QUEUE,
  REGISTRY_TOOLS_QUEUE,
  SCAN_QUEUE,
  ML_KEY,
  JOBS_QUEUE,
  LIBRARY_QUEUE,
  enqueue,
  redis,
  scheduleHealth,
  scheduleJobs,
  TRANSCODE_QUEUE,
  workerConnection,
} from "../lib/redis.ts"
import { signToken } from "../lib/upload-rules.ts"
import { parseQueues, takes } from "../lib/worker-queues.ts"
import { convert, convertBoot } from "./convert.ts"
import { hwTest } from "./hwaccel.ts"
import { derive, deriveMisses, exifMisses, geocodeMisses, hashMisses, xmpMisses } from "./derive.ts"
import { liveMisses, pairMisses, stackMisses } from "./live.ts"
import { geonamesRefresh } from "./geonames.ts"
import { fetchLang } from "../lib/extract.ts"
import { docsStatus, docsSweep } from "./documents.ts"
import { sql as indexSql, status, sweep } from "./indexer.ts"
import { faceCluster, mlSweep, mlStatus } from "./ml.ts"
import { library, watchLibraries } from "./library.ts"
import { scan, scanMisses } from "./scan.ts"
import { transcode, transcodeMisses } from "./transcode.ts"

const app = process.env.BETTER_AUTH_URL ?? "http://localhost:3000"

// WORKER_QUEUES=library,scan,transcode,convert makes this process take only those queues (default: all), so a second
// worker can carry the heavy ones. A queue left out is built but never started. The schedule (repeatable jobs, the
// search indexer) belongs to whichever worker takes `jobs`; run that on exactly one worker.
const queues = parseQueues(process.env.WORKER_QUEUES)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const Worker = class extends BullWorker<any> {
  constructor(name: string, processor: Processor<any>, opts: WorkerOptions) {
    super(name, processor, { ...opts, autorun: takes(queues, name) })
  }
}

// Saving a new interval in the admin panel reschedules too, so this only
// matters for the first start.
const sql = postgres(process.env.DATABASE_URL!)
const [{ minutes, gitConcurrency }] =
  await sql`select health_interval_min as minutes, git_backup_concurrency as "gitConcurrency" from settings`
await scheduleHealth(minutes)
await scheduleJobs()
console.log(
  minutes
    ? `Checking every ${minutes} min.`
    : "Scheduled checks are off. Waiting for an admin to turn them on."
)

const worker = new Worker(
  HEALTH_QUEUE,
  async () => {
    const res = await fetch(`${app}/api/health/run`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${signToken("health", {}, 60_000)}`,
      },
      signal: AbortSignal.timeout(60_000),
    })
    if (!res.ok) throw new Error(`${app} answered ${res.status}.`)
    const { failed } = (await res.json()) as { failed: string[] }
    // Only after a run that landed, so the page's "stale" banner covers an unreachable app too.
    await redis.set(HEARTBEAT_KEY, Date.now())
    console.log(
      `${new Date().toISOString()} ${failed.length ? `failing: ${failed.join(", ")}` : "all good"}`
    )
  },
  { connection: workerConnection(), concurrency: 1 }
)
worker.on("failed", (_, e) =>
  console.error(`${new Date().toISOString()} run failed: ${e.message}`)
)

const derives = new Worker(DERIVE_QUEUE, (job) => derive(job.data.versionId), {
  connection: workerConnection(),
  concurrency: 1,
})
derives.on("failed", (job, e) =>
  console.error(
    `${new Date().toISOString()} derive ${job?.data.versionId} failed: ${e.message}`
  )
)

// Git Backup: the app does the work (it has the database, S3 and git); a run can take hours, so this
// holds the request open (node:http has no response timeout) and marks the run failed if the app drops it.
const gitRuns = new Worker(
  GIT_BACKUP_QUEUE,
  (job) =>
    new Promise<void>((resolve, reject) => {
      const body = JSON.stringify({ name: "git-backup-run", data: job.data })
      const url = new URL("/api/jobs", app)
      // BETTER_AUTH_URL is https:// in production; node:http alone throws on it before sending anything.
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${signToken("job", {}, 60_000)}`,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
        },
        (res) => {
          let text = ""
          res.on("data", (c) => (text += c))
          res.on("end", () => (res.statusCode! < 300 ? resolve() : reject(new Error(`${app} answered ${res.statusCode}: ${text}`))))
          res.on("error", reject)
        }
      )
      req.on("error", reject)
      req.end(body)
    }).catch(async (e) => {
      // Say why on the run (History shows it), and move its repos on by their interval so a broken
      // setup isn't retried every minute.
      const error = `Couldn't start the backup: ${(e as Error).message}`.slice(0, 300)
      const [run] = await sql`update git_backup_runs set status = 'failed', finished_at = now(),
        results = ${sql.json([{ repoId: "", repo: "", outcome: "failed", error }])}
        where id = ${job.data.runId} and status = 'running' returning job_id`
      if (run && job.data.repoIds?.length)
        await sql`update git_backup_repos r set next_due_at = now() + make_interval(mins => coalesce(r.interval_min, j.interval_min))
          from git_backup_jobs j where j.id = r.job_id and r.id in ${sql(job.data.repoIds)}`
      throw e
    }),
  { connection: workerConnection(), concurrency: Math.max(1, gitConcurrency) }
)
gitRuns.on("failed", (job, e) =>
  console.error(`${new Date().toISOString()} git backup ${job?.data.runId} failed: ${e.message}`)
)

// Media Converter: ffmpeg and sharp are heavy, so the admin's setting (Admin → More tools) says how many run at once.
// Only the worker that runs conversions may fail the ones left "running" by its own restart.
if (takes(queues, CONVERT_QUEUE)) await convertBoot()
const [{ convertN }] = await sql`select convert_concurrency as "convertN" from settings`
const converts = new Worker(CONVERT_QUEUE, (job) => convert(job.data.jobId), {
  connection: workerConnection(),
  concurrency: Math.max(1, convertN),
})
converts.on("failed", (job, e) =>
  console.error(`${new Date().toISOString()} convert ${job?.data.jobId} failed: ${e.message}`)
)

// Registry Cleanup & Mirror: a mirror run can take long (big layers), so, like Git Backup, this holds the
// request to the app open and marks the run failed if the app drops it. One at a time: a mirror is bandwidth-heavy.
const registryTools = new Worker(
  REGISTRY_TOOLS_QUEUE,
  (job) =>
    new Promise<void>((resolve, reject) => {
      const body = JSON.stringify({ name: "registry-mirror-run", data: job.data })
      const url = new URL("/api/jobs", app)
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${signToken("job", {}, 60_000)}`,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
        },
        (res) => {
          let text = ""
          res.on("data", (c) => (text += c))
          res.on("end", () => (res.statusCode! < 300 ? resolve() : reject(new Error(`${app} answered ${res.statusCode}: ${text}`))))
          res.on("error", reject)
        }
      )
      req.on("error", reject)
      req.end(body)
    }).catch(async (e) => {
      await sql`update registry_tool_runs set status = 'failed', finished_at = now(), error = ${`Couldn't start the mirror: ${(e as Error).message}`.slice(0, 300)}
        where id = ${job.data.runId} and status = 'running'`
      throw e
    }),
  { connection: workerConnection(), concurrency: 1 }
)
registryTools.on("failed", (job, e) =>
  console.error(`${new Date().toISOString()} registry mirror ${job?.data.runId} failed: ${e.message}`)
)

// Cloud Import: the app runs rclone (it has the database and storage), so, like Git Backup, this holds the request open for hours
// and marks the run failed if the app drops it. Two at a time: each one is a long download.
const importRuns = new Worker(
  IMPORT_QUEUE,
  (job) =>
    new Promise<void>((resolve, reject) => {
      const body = JSON.stringify({ name: "import-run", data: job.data })
      const url = new URL("/api/jobs", app)
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${signToken("job", {}, 60_000)}`,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
        },
        (res) => {
          let text = ""
          res.on("data", (c) => (text += c))
          res.on("end", () => (res.statusCode! < 300 ? resolve() : reject(new Error(`${app} answered ${res.statusCode}: ${text}`))))
          res.on("error", reject)
        }
      )
      req.on("error", reject)
      req.end(body)
    }).catch(async (e) => {
      await sql`update import_runs set status = 'failed', finished_at = now(), errors = ${[`Couldn't run the import: ${(e as Error).message}`.slice(0, 300)]}
        where id = ${job.data.runId} and status = 'running'`
      throw e
    }),
  { connection: workerConnection(), concurrency: 2 }
)
importRuns.on("failed", (job, e) =>
  console.error(`${new Date().toISOString()} import ${job?.data.runId} failed: ${e.message}`)
)

// Server Backup: the app runs restic and ssh (the image has both), and a run can take hours, so like Git Backup this
// holds the request open and marks the run failed if the app drops it. Two at a time: each streams a whole server.
const serverBackups = new Worker(
  SERVER_BACKUP_QUEUE,
  (job) =>
    new Promise<void>((resolve, reject) => {
      const body = JSON.stringify({ name: "server-backup-run", data: job.data })
      const url = new URL("/api/jobs", app)
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${signToken("job", {}, 60_000)}`,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
        },
        (res) => {
          let text = ""
          res.on("data", (c) => (text += c))
          res.on("end", () => (res.statusCode! < 300 ? resolve() : reject(new Error(`${app} answered ${res.statusCode}: ${text}`))))
          res.on("error", reject)
        }
      )
      req.on("error", reject)
      req.end(body)
    }).catch(async (e) => {
      await sql`update server_backup_runs set status = 'failed', finished_at = now(), error = ${`Couldn't start the backup: ${(e as Error).message}`.slice(0, 300)}
        where id = ${job.data.runId} and status = 'running'`
      throw e
    }),
  { connection: workerConnection(), concurrency: 2 }
)
serverBackups.on("failed", (job, e) =>
  console.error(`${new Date().toISOString()} server backup ${job?.data.runId} failed: ${e.message}`)
)

// Website Archiver: the app does the work (it has the database, S3 and storeFile; the browser is a separate
// service it reaches over CDP). Like Git Backup, this holds the request to the app open, and clears the page's
// "running" mark if the app drops it. Two at a time: Chromium pages are heavy.
const archives = new Worker(
  ARCHIVE_QUEUE,
  (job) =>
    new Promise<void>((resolve, reject) => {
      const body = JSON.stringify({ name: "archive-run", data: job.data })
      const url = new URL("/api/jobs", app)
      const req = (url.protocol === "https:" ? httpsRequest : httpRequest)(
        url,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${signToken("job", {}, 60_000)}`,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(body),
          },
        },
        (res) => {
          let text = ""
          res.on("data", (c) => (text += c))
          res.on("end", () => (res.statusCode! < 300 ? resolve() : reject(new Error(`${app} answered ${res.statusCode}: ${text}`))))
          res.on("error", reject)
        }
      )
      req.on("error", reject)
      req.end(body)
    }).catch(async (e) => {
      await sql`update archive_pages set running_at = null, last_status = 'failed', last_run_at = now(),
        last_error = ${`Couldn't start the capture: ${(e as Error).message}`.slice(0, 300)}
        where id = ${job.data.pageId} and last_status = 'running'`
      throw e
    }),
  { connection: workerConnection(), concurrency: 2 }
)
archives.on("failed", (job, e) =>
  console.error(`${new Date().toISOString()} archive ${job?.data.pageId} failed: ${e.message}`)
)

// Data-saver video copies, one at a time: ffmpeg is heavy.
const transcodes = new Worker(
  TRANSCODE_QUEUE,
  // hw-test runs here, not in the app or the jobs worker: this is the process that encodes video, so it has the graphics device.
  (job) => (job.name === "hw-test" ? hwTest(job.data.hw) : transcode(job.data.nodeId)),
  { connection: workerConnection(), concurrency: 1 }
)
transcodes.on("failed", (job, e) =>
  console.error(
    `${new Date().toISOString()} transcode ${job?.data.nodeId} failed: ${e.message}`
  )
)

// Virus scans (ClamAV), one at a time: a big file streams for a while, so the lock is long.
const scans = new Worker(SCAN_QUEUE, (job) => scan(job.data), {
  connection: workerConnection(),
  concurrency: 1,
  lockDuration: 10 * 60_000,
})
scans.on("failed", (job, e) =>
  console.error(`${new Date().toISOString()} scan ${job?.id} failed: ${e.message}`)
)

// External libraries: scans walk a folder in 500-path batches, one job at a time (a big library is slow disk work).
// The live watcher runs only here, in the worker that takes this queue.
const libraries = new Worker(LIBRARY_QUEUE, (job) => library(job.name, job.data), {
  connection: workerConnection(),
  concurrency: 1,
  lockDuration: 10 * 60_000,
})
libraries.on("failed", (job, e) =>
  console.error(`${new Date().toISOString()} library ${job?.name} failed: ${e.message}`)
)
if (takes(queues, LIBRARY_QUEUE)) {
  const watch = () => watchLibraries().catch((e: Error) => console.error(`library watch: ${e.message}`))
  await watch()
  setInterval(watch, 60_000).unref()
}

// A sweep longer than a minute (a long video read for text) meets the next one, which
// returns at once: waiting would fill the job slots and stall the AI lane and other jobs.
let sweeping: Promise<unknown> | undefined
// The first run of a fresh install downloads the place names, once per worker start.
let paired = false
let geoChecked = false
// The AI sweep has its own lane, so a long video being read for text doesn't hold it up.
let mlSweeping: Promise<unknown> | undefined
async function index() {
  mlSweeping ??= mlSweep()
    .catch((e: Error) => console.error(`ml sweep: ${e.message}`))
    .then(() =>
      redis.set(
        ML_KEY,
        JSON.stringify({ at: Date.now(), ...mlStatus }),
        "PX",
        3 * 60_000
      )
    )
    .catch(() => {})
    .finally(() => (mlSweeping = undefined))
  if (!sweeping)
    await (sweeping = (async () => {
      if (!geoChecked) {
        geoChecked = true
        const [{ n }] = await indexSql<{ n: number }[]>`select count(*)::int as n from (select 1 from geo_places limit 1) t`
        if (!n) await enqueue("geonames-refresh", {}, { jobId: "geonames-boot" }).catch(() => {})
      }
      await sweep()
      await deriveMisses()
      await exifMisses()
      await xmpMisses().catch((e: Error) => console.error(`xmp sweep: ${e.message}`))
      await geocodeMisses().catch((e: Error) => console.error(`geocode sweep: ${e.message}`))
      await hashMisses()
      // Pairing runs when something new was read, and once at start.
      if ((await liveMisses().catch((e: Error) => (console.error(`live sweep: ${e.message}`), 0))) || !paired)
        await pairMisses().catch((e: Error) => console.error(`pair sweep: ${e.message}`))
      paired = true
      await stackMisses().catch((e: Error) => console.error(`stack sweep: ${e.message}`))
      await docsSweep().catch((e: Error) => console.error(`documents sweep: ${e.message}`))
      await transcodeMisses()
      // Only queues work, so it runs here even when another worker takes the scan queue.
      await scanMisses().catch((e: Error) => console.error(`scan sweep: ${e.message}`))
      // Admin → System: how many derive jobs run at once.
      const [{ n }] =
        await indexSql`select derive_concurrency as n from settings`
      derives.concurrency = Math.max(1, n)
      const [{ g }] = await indexSql`select git_backup_concurrency as g from settings`
      gitRuns.concurrency = Math.max(1, g)
      const [{ c }] = await indexSql`select convert_concurrency as c from settings`
      converts.concurrency = Math.max(1, c)
    })().finally(() => (sweeping = undefined)))
  await redis.set(DOCS_KEY, JSON.stringify({ at: Date.now(), ...docsStatus }), "PX", 3 * 60_000)
  // Admin → Health shows the indexer as running while this key lives.
  await redis.set(
    INDEXER_KEY,
    JSON.stringify({ at: Date.now(), ...status }),
    "PX",
    3 * 60_000
  )
}

// Admin → Text in images: fetch each saved language and record ready or why not.
async function ocrLangs(langs: string[]) {
  for (const lang of langs) {
    const result = await fetchLang(lang).then(
      () => "ready",
      (e: Error) => `failed: ${e.message}`.slice(0, 200)
    )
    await indexSql`update settings set ocr_lang_status = ocr_lang_status || ${indexSql.json({ [lang]: result })}`
  }
}

const jobs = new Worker(
  JOBS_QUEUE,
  async (job) => {
    if (job.name === "index") return index()
    if (job.name === "face-cluster") return faceCluster()
    if (job.name === "ocr-langs") return ocrLangs(job.data.langs)
    // Downloads the place names (Admin → System → Photos); also queued once when the worker starts with none.
    if (job.name === "geonames-refresh") return geonamesRefresh()
    const res = await fetch(`${app}/api/jobs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${signToken("job", {}, 60_000)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: job.name, data: job.data }),
      // Purging a big trash deletes a lot.
      signal: AbortSignal.timeout(5 * 60_000),
    })
    if (!res.ok)
      throw new Error(`${app} answered ${res.status}: ${await res.text()}`)
  },
  { connection: workerConnection(), concurrency: 4 }
)
jobs.on("failed", (job, e) =>
  console.error(
    `${new Date().toISOString()} ${job?.name} failed (try ${job?.attemptsMade}): ${e.message}`
  )
)
