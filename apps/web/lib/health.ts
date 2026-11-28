// Service health: one probe per service, run by the BullMQ worker on the
// admin's interval (through /api/health/run) or by Run now. Results land in
// health_checks; lib/health-rules turns them into statuses and alerts.
import "server-only"

import { and, eq, inArray, sql } from "drizzle-orm"
import nodemailer from "nodemailer"

import { KIND_LABEL } from "@/lib/backup-rules"
import { testDest } from "@/lib/backup/dest"
import { backupStatus } from "@/lib/backup/status"
import { db } from "@/lib/db"
import { geoPlaces, healthChecks, user } from "@/lib/db/schema"
import { appUrl, canSend, getEmailConfig } from "@/lib/email"
import {
  DEFAULT_SLOW_MS,
  SERVICES,
  SERVICE_LABEL,
  ago,
  alertOf,
  buckets,
  incidents,
  outcomeOf,
  statusOf,
  uptime,
  type Outcome,
  type QueueBacklog,
  type Service,
  type Status,
} from "@/lib/health-rules"
import { notify } from "@/lib/notify"
import { ping, version as clamdVersion } from "@/lib/clamd"
import { listLibraries } from "@/lib/libraries"
import { buildsHealth } from "@/lib/registry/builds"
import { ml as mlClient, mlBase } from "@/lib/ml"
import {
  DOCS_KEY,
  HEARTBEAT_KEY,
  INDEXER_KEY,
  ML_KEY,
  archiveQueue,
  convertQueue,
  deriveQueue,
  gitBackupQueue,
  healthQueue,
  importQueue,
  jobsQueue,
  libraryQueue,
  redis,
  registryToolsQueue,
  scanQueue,
  serverBackupQueue,
  transcodeQueue,
} from "@/lib/redis"
import { BUCKET, deleteObject, getText, putObject } from "@/lib/s3"
import { getSettings, type Settings } from "@/lib/signup"

const TIMEOUT = 10_000
const MINUTE = 60_000

// What a probe found. `off`: not set up, so there's nothing to check.
// `timed: false`: answered without a round trip, so latency means nothing.
type Found = { detail: string; off?: boolean; timed?: false; slow?: true }

const off = (detail: string): Found => ({ detail, off: true })

async function reach(url: string | URL, init: RequestInit = {}) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) })
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause?.code
    throw new Error(
      (e as Error).name === "TimeoutError"
        ? `No answer from ${new URL(url).host} in ${TIMEOUT / 1000} s.`
        : `Couldn't reach ${new URL(url).host}${cause ? ` (${cause})` : ""}.`
    )
  }
}

const PROBES: Record<Service, (s: Settings) => Promise<Found>> = {
  async postgres() {
    const [row] = await db.execute<{ v: string }>(
      sql`select current_setting('server_version') as v`
    )
    return { detail: `PostgreSQL ${row.v.split(" ")[0]} answered a query.` }
  },

  // A real write, read and delete: catches read-only keys and a full disk.
  async storage() {
    const key = "health/probe"
    await putObject(key, new TextEncoder().encode("ok"), "text/plain")
    if ((await getText(key)) !== "ok")
      throw new Error("The test file came back different.")
    await deleteObject(key)
    return { detail: `Wrote, read and deleted a test file in “${BUCKET}”.` }
  },

  async redis() {
    await redis.ping()
    const v = /redis_version:(\S+)/.exec(await redis.info("server"))?.[1]
    return {
      detail: v ? `Redis ${v} answered a ping.` : "Redis answered a ping.",
    }
  },

  async uploads() {
    if (!process.env.TUS_URL) throw new Error("TUS_URL is not set.")
    const url = new URL(process.env.TUS_URL, appUrl())
    const res = await reach(url, { method: "OPTIONS" })
    const v = res.headers.get("tus-version")
    if (!v)
      throw new Error(
        `${url.host} answered ${res.status}, but not as a tus server.`
      )
    return { detail: `tusd answered at ${url.host}.` }
  },

  async email() {
    const c = await getEmailConfig()
    if (c.transport === "none") return off("Email is off.")
    if (!canSend(c))
      throw new Error("Email is on but not finished: add a From address.")
    if (c.transport === "resend") {
      const res = await reach("https://api.resend.com/domains", {
        headers: { Authorization: `Bearer ${c.resendApiKey}` },
      })
      const body = (await res.json().catch(() => null)) as {
        name?: string
        message?: string
      } | null
      // A send-only key can't list domains, which still proves it's valid.
      if (!res.ok && body?.name !== "restricted_api_key")
        throw new Error(body?.message ?? `Resend answered ${res.status}.`)
      return { detail: "Resend accepted the API key." }
    }
    const { host, port, secure, user: login, password } = c.smtp
    await nodemailer
      .createTransport({
        host,
        port,
        secure,
        auth: login ? { user: login, pass: password } : undefined,
        connectionTimeout: TIMEOUT,
      })
      .verify()
    return { detail: `Signed in to ${host}:${port}.` }
  },

  async office(s) {
    const url = s.officeUrl
    if (!url) return off("Not set up.")
    const res = await reach(`${url}/hosting/discovery`)
    if (!res.ok) throw new Error(`Collabora answered ${res.status}.`)
    if (!(await res.text()).includes("wopi-discovery"))
      throw new Error(`${new URL(url).host} answered, but not as Collabora.`)
    return { detail: `Collabora answered at ${new URL(url).host}.` }
  },

  // `npm run worker` leaves a key that expires a few minutes after its last sweep.
  async indexer() {
    const raw = await redis.get(INDEXER_KEY)
    const k = raw
      ? (JSON.parse(raw) as {
          at: number
          ocrBacklog?: number
          ocrFailed?: number
          lastError?: string | null
        })
      : null
    if (!k?.at)
      return off("Not running. Start `npm run worker`; until then new files aren't searchable by their text.")
    const extra = [
      `${k.ocrBacklog ?? 0} waiting to be read`,
      k.ocrFailed ? `${k.ocrFailed} couldn't be read` : null,
      k.lastError ? `last error: ${k.lastError}` : null,
      // Photos can't be named by place until the worker has downloaded the list once.
      (await db.$count(geoPlaces)) ? null : "place names not loaded (the worker needs internet once; see Admin, Photos)",
    ].filter(Boolean)
    return {
      detail: `Last sweep ${ago(new Date(k.at).toISOString(), Date.now())}. ${extra.join(", ")}.`,
      timed: false,
    }
  },

  // Asks the service itself, then adds each feature's backlog from the worker's last sweep.
  async ml(s) {
    if (!s.mlSpeech && !s.mlClip && !s.mlFaces) return off("No AI feature is on.")
    const h = await mlClient(mlBase(s.mlUrl)).health()
    const raw = await redis.get(ML_KEY)
    const k = raw ? (JSON.parse(raw) as { features?: Record<string, { backlog: number; failed: number }> }) : null
    const rows = Object.entries({ speech: s.mlSpeech, clip: s.mlClip, faces: s.mlFaces })
      .filter(([, on]) => on)
      .map(([f]) => {
        const r = k?.features?.[f]
        return `${f}: ${r ? `${r.backlog} waiting${r.failed ? `, ${r.failed} failed` : ""}` : "no sweep yet"}`
      })
    return { detail: `nimbus-ml ${h.version} answered, using ${Math.round(h.rssMb)} MB. ${rows.join("; ")}.` }
  },

  async backups(s) {
    const b = await backupStatus(s)
    const on = b.kinds.filter((k) => k.schedule.enabled)
    if (b.error) throw new Error(b.error)
    if (!b.dest) {
      if (on.length) throw new Error("Backups are on, but no storage is set up.")
      return off("Not set up.")
    }
    await testDest(b.dest)
    if (on.length && !b.worker)
      throw new Error("The backup worker isn't running. Start `npm run worker:backup`.")
    for (const k of on) {
      if (k.last?.status === "failed")
        throw new Error(`The last ${KIND_LABEL[k.kind].toLowerCase()} backup failed: ${k.last.error}`)
      if (k.stale)
        throw new Error(`No good ${KIND_LABEL[k.kind].toLowerCase()} backup in over ${2 * k.schedule.intervalHours} h.`)
    }
    const last = on
      .flatMap((k) => (k.lastGood ? [`${KIND_LABEL[k.kind]} ${ago(k.lastGood.startedAt.toISOString(), Date.now())}`] : []))
      .join(", ")
    return { detail: `Wrote a test file to ${b.dest.bucket}.${last ? ` Last good: ${last}.` : ""}` }
  },

  // The worker's documents sweep leaves a key like the indexer's, with how many files still wait to be read.
  async documents(s) {
    if (!s.documentsEnabled) return off("Documents is turned off.")
    const raw = await redis.get(DOCS_KEY)
    const k = raw
      ? (JSON.parse(raw) as { at: number; backlog: number; documents: number; review: number; lastError?: string | null })
      : null
    if (!k?.at) throw new Error("No recent sweep. Start `npm run worker`; until then new documents aren't filed.")
    const extra = [
      `${k.documents} documents, ${k.review} to review`,
      `${k.backlog} waiting to be read`,
      k.lastError ? `last error: ${k.lastError}` : null,
    ].filter(Boolean)
    return { detail: `Last sweep ${ago(new Date(k.at).toISOString(), Date.now())}. ${extra.join(", ")}.`, timed: false }
  },

  async builds(s) {
    const b = await buildsHealth(s)
    // One bell a day for cache size or repeated guard stops.
    if (b.warn && (await redis.set("registry:build:warned", "1", "EX", 86_400, "NX")))
      for (const { id } of await admins())
        await notify(id, "service_health", { data: { service: "builds", state: "warn", detail: b.warn } })
    return b
  },

  // Pings clamd (the clamav compose service). Off with scanning; failing when it's on but unreachable.
  async clamav(s) {
    if (!s.avEnabled) return off("Virus scanning is turned off.")
    await ping()
    return { detail: `${await clamdVersion()} answered.` }
  },

  // Every library's folder is there and holds something; a missing or empty one is a disk that didn't mount.
  async libraries() {
    const libs = await listLibraries()
    if (!libs.length) return off("No libraries.")
    const bad = libs.filter((l) => l.problem)
    if (bad.length) throw new Error(bad.map((l) => `${l.name}: ${l.problem}`).join(" "))
    return { detail: `${libs.length} ${libs.length === 1 ? "library is" : "libraries are"} readable.` }
  },

  async oauth() {
    const env = process.env
    const set = (["GOOGLE", "GITHUB"] as const).flatMap((p) => {
      const id = env[`${p}_CLIENT_ID`]
      const secret = env[`${p}_CLIENT_SECRET`]
      if (id && !secret) throw new Error(`${p}_CLIENT_SECRET is missing.`)
      if (!id && secret) throw new Error(`${p}_CLIENT_ID is missing.`)
      return id ? [p === "GOOGLE" ? "Google" : "GitHub"] : []
    })
    if (!set.length) return off("Only email and password.")
    return { detail: `${set.join(" and ")} set up.`, timed: false }
  },
}

const slowMs = (s: Settings, service: Service) =>
  s.healthSlowMs[service] ?? DEFAULT_SLOW_MS[service]

async function check(s: Settings, service: Service) {
  if (s.healthDisabled.includes(service))
    return {
      service,
      outcome: "off" as Outcome,
      latencyMs: null,
      detail: "Turned off in Health settings.",
    }
  const start = performance.now()
  const ms = () => Math.round(performance.now() - start)
  try {
    const found = await Promise.race([
      PROBES[service](s),
      new Promise<never>((_, no) =>
        setTimeout(
          () => no(new Error(`No answer in ${TIMEOUT / 1000} s.`)),
          TIMEOUT + 1000
        )
      ),
    ])
    const timed = found.timed !== false && !found.off
    return {
      service,
      outcome: (found.off
        ? "off"
        : found.slow
          ? "slow"
          : outcomeOf(
            false,
            ms(),
            timed ? slowMs(s, service) : undefined
          )) as Outcome,
      latencyMs: timed ? ms() : null,
      detail: found.detail,
    }
  } catch (e) {
    return {
      service,
      outcome: "fail" as Outcome,
      latencyMs: ms(),
      detail: (e as Error).message || "Failed without saying why.",
    }
  }
}

// The newest `n` outcomes per service, newest first.
async function recentOutcomes(services: readonly Service[], n: number) {
  const rows = await db.execute<{ service: Service; outcome: Outcome }>(sql`
    select s.service, h.outcome
    from unnest(array[${sql.join(
      services.map((x) => sql`${x}`),
      sql`, `
    )}]::text[]) as s(service)
    cross join lateral (
      select outcome, checked_at from health_checks
      where service = s.service
      order by checked_at desc limit ${n}
    ) h
    order by s.service, h.checked_at desc`)
  const by = new Map<Service, Outcome[]>(services.map((x) => [x, []]))
  for (const r of rows) by.get(r.service)!.push(r.outcome)
  return by
}

export async function admins() {
  return db
    .select({ id: user.id })
    .from(user)
    .where(
      and(inArray(user.role, ["owner", "admin"]), eq(user.status, "active"))
    )
}

// Runs the probes (all, or the ones named), records them and alerts admins
// when a service goes down or comes back.
// ponytail: two overlapping runs can alert twice; lock in Redis if that shows up.
export async function runChecks(only: readonly Service[] = SERVICES) {
  const s = await getSettings()
  const results = await Promise.all(only.map((x) => check(s, x)))
  await db.insert(healthChecks).values(results)
  if (only.length === SERVICES.length)
    await db.execute(
      sql`delete from health_checks where checked_at < now() - make_interval(days => ${s.healthRetentionDays})`
    )

  const recent = await recentOutcomes(only, s.healthFailures + 1)
  const changed = results.flatMap((r) => {
    const state = alertOf(recent.get(r.service)!, s.healthFailures)
    return state ? [{ ...r, state }] : []
  })
  if (changed.length)
    for (const { id } of await admins())
      for (const c of changed)
        await notify(id, "service_health", {
          data: { service: c.service, state: c.state, detail: c.detail },
        })
  return results
}

// Last time the worker picked up a job, or null if it never has.
async function heartbeat() {
  try {
    return Number(await redis.get(HEARTBEAT_KEY)) || null
  } catch {
    return null
  }
}

// Scheduled checks are on, but the worker hasn't run for two intervals.
const isStale = (s: Settings, beat: number | null) =>
  s.healthIntervalMin !== null &&
  (beat === null || Date.now() - beat > 2 * s.healthIntervalMin * MINUTE)

// For the admin sidebar: something needs looking at.
export async function healthAlarm() {
  const s = await getSettings()
  const recent = await recentOutcomes(SERVICES, s.healthFailures)
  return (
    isStale(s, await heartbeat()) ||
    SERVICES.some((x) => statusOf(recent.get(x)!, s.healthFailures) === "down")
  )
}

export const RANGES = {
  "24h": { ms: 24 * 60 * MINUTE, bars: 48 },
  "7d": { ms: 7 * 24 * 60 * MINUTE, bars: 56 },
} as const
export type Range = keyof typeof RANGES

export type ServiceHealth = {
  service: Service
  label: string
  status: Status
  // The newest result, which tells slow from failing within "degraded".
  outcome: Outcome | null
  disabled: boolean
  latencyMs: number | null
  slowMs: number | null
  detail: string | null
  checkedAt: string | null
  uptime: number | null
  bars: (Outcome | null)[]
  incidents: { start: string; end: string | null; detail: string }[]
}

// Everything the Health page shows, for the last 24 hours or 7 days.
// ponytail: reads every row in the range (~16k for 7 days at 5 min); bucket in SQL if retention grows.
export async function healthOverview(range: Range) {
  const s = await getSettings()
  const now = Date.now()
  const from = now - RANGES[range].ms
  const [recent, rows, beat] = await Promise.all([
    recentOutcomes(SERVICES, s.healthFailures),
    db.execute<{
      service: Service
      outcome: Outcome
      latency_ms: number | null
      detail: string
      at: number
    }>(sql`
      select service, outcome, latency_ms, detail,
        (extract(epoch from checked_at) * 1000)::float8 as at
      from health_checks
      where checked_at >= to_timestamp(${from / 1000})
      order by checked_at`),
    heartbeat(),
  ])

  const services = SERVICES.map((service): ServiceHealth => {
    const mine = rows.filter((r) => r.service === service)
    const last = mine.at(-1)
    return {
      service,
      label: SERVICE_LABEL[service],
      status: statusOf(recent.get(service)!, s.healthFailures),
      outcome: recent.get(service)![0] ?? null,
      disabled: s.healthDisabled.includes(service),
      latencyMs: last?.latency_ms ?? null,
      slowMs: slowMs(s, service) ?? null,
      detail: last?.detail ?? null,
      checkedAt: last ? new Date(last.at).toISOString() : null,
      uptime: uptime(mine.map((r) => r.outcome)),
      bars: buckets(mine, from, now, RANGES[range].bars),
      incidents: incidents(mine)
        .slice(0, 5)
        .map((i) => ({
          start: new Date(i.first.at).toISOString(),
          end: i.end === null ? null : new Date(i.end).toISOString(),
          detail: i.first.detail,
        })),
    }
  })
  return {
    services,
    from,
    to: now,
    lastRun: rows.length ? new Date(rows.at(-1)!.at).toISOString() : null,
    heartbeat: beat && new Date(beat).toISOString(),
    stale: isStale(s, beat),
  }
}

const QUEUES = [
  { q: jobsQueue, label: "Background jobs" },
  { q: deriveQueue, label: "Thumbnails and text" },
  { q: transcodeQueue, label: "Video copies" },
  { q: convertQueue, label: "Media converter" },
  { q: gitBackupQueue, label: "Git Backup" },
  { q: registryToolsQueue, label: "Registry tools" },
  { q: archiveQueue, label: "Website archive" },
  { q: importQueue, label: "Cloud import" },
  { q: serverBackupQueue, label: "Server Backup" },
  { q: libraryQueue, label: "Library scans" },
  { q: scanQueue, label: "Virus scans" },
  { q: healthQueue, label: "Health checks" },
]

// Per queue: jobs waiting, running and failed, and how long the longest-waiting one has waited.
// ponytail: delayed jobs aren't counted as waiting; prioritized ones are, aged by their own first entry.
export async function queueBacklog(now = Date.now()): Promise<QueueBacklog[]> {
  return Promise.all(
    QUEUES.map(async ({ q, label }): Promise<QueueBacklog> => {
      const c = await q.getJobCounts("waiting", "prioritized", "active", "failed")
      const oldest = (await q.getJobs(["waiting", "prioritized"], 0, 0, true)).map((j) => j.timestamp)
      return {
        name: q.name,
        label,
        waiting: (c.waiting ?? 0) + (c.prioritized ?? 0),
        active: c.active ?? 0,
        failed: c.failed ?? 0,
        oldestMs: oldest.length ? now - Math.min(...oldest) : null,
      }
    })
  )
}
