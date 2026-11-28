// Virus scans: the worker's `scan` queue streams each new file to clamd (lib/clamd.ts), and the
// minute sweep (scanMisses) queues what is still unchecked: files from before scanning was
// turned on, and clean files a week after their last scan while they're under a month old.
// The notifying happens in the app ("virus-found" job, lib/scan.ts). Vault files are encrypted, so never scanned.
import { scanStream } from "../lib/clamd.ts"
import { enqueue, enqueueScan } from "../lib/redis.ts"
import { getStream } from "../lib/s3.ts"
import { tooBig, type Verdict } from "../lib/scan-rules.ts"
import { sql } from "./indexer.ts"

type Target = { key: string; size: string; state: string | null; skip: boolean }

export async function scan(job: { versionId?: string; transferFile?: string }) {
  const [s] = await sql<{ on: boolean; max: string }[]>`select av_enabled as on, av_max_bytes as max from settings`
  if (!s.on) return
  const id = (job.versionId ?? job.transferFile)!
  const [f] = job.transferFile
    ? await sql<Target[]>`select s3_key as key, size, scan_state as state, false as skip from transfer_files where id = ${id}`
    : await sql<Target[]>`select v.s3_key as key, v.size, v.scan_state as state,
        (v.enc_key is not null or n.vault_id is not null) as skip
        from file_versions v join nodes n on n.id = v.node_id where v.id = ${id}`
  if (!f) return
  let verdict: Verdict | { state: "skipped"; virus?: undefined }
  if (f.skip) verdict = { state: "skipped" }
  else if (tooBig(Number(f.size), Number(s.max))) verdict = { state: "too_big" }
  else {
    try {
      verdict = await scanStream(async () => (await getStream(f.key)) as unknown as AsyncIterable<Uint8Array>)
    } catch (e) {
      // Gone from the bucket: nothing to scan, and the sweep must not retry it forever.
      if ((e as Error).name !== "NoSuchKey") throw e
      verdict = { state: "skipped" }
    }
  }
  const table = sql(job.transferFile ? "transfer_files" : "file_versions")
  // An admin's "Not a virus" (clean with a virus name) wins over a rescan that was already running.
  const done = await sql`update ${table} set scan_state = ${verdict.state}, scan_virus = ${verdict.virus ?? null}, scanned_at = now()
    where id = ${id} and not (scan_state is not distinct from 'clean' and scan_virus is not null) returning id`
  if (done.length && verdict.state === "infected" && f.state !== "infected") await enqueue("virus-found", job)
}

// Up to 50 versions and 50 transfer files a minute, newest first, unchecked ones before rescans.
// ponytail: the rescan condition scans file_versions each minute while scanning is on; index it if that gets slow.
export async function scanMisses() {
  const [s] = await sql<{ on: boolean }[]>`select av_enabled as on from settings`
  if (!s.on) return 0
  const versions = await sql<{ id: string }[]>`
    select v.id from file_versions v join nodes n on n.current_version_id = v.id
    where n.kind = 'file' and n.vault_id is null and v.enc_key is null and v.created_at < now() - interval '10 seconds'
      and (v.scan_state is null
        or (v.scan_state = 'clean' and v.scan_virus is null and v.scanned_at < now() - interval '7 days'
          and v.created_at > now() - interval '30 days'))
    order by (v.scan_state is null) desc, v.created_at desc limit 50`
  const transfers = await sql<{ id: string }[]>`
    select id from transfer_files where scan_state is null and created_at < now() - interval '10 seconds'
    order by created_at desc limit 50`
  for (const v of versions) await enqueueScan(v.id).catch(() => {})
  for (const t of transfers) await enqueueScan(t.id, true).catch(() => {})
  return versions.length + transfers.length
}
