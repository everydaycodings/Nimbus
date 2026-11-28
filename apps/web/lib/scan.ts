// Virus scanning, the app's side (the worker's side is scripts/scan.ts): what happens when a file is
// found infected, the Admin → Quarantine actions, and the status the settings page and Health show.
import "server-only"

import { and, eq, sql } from "drizzle-orm"

import { auditAs } from "@/lib/audit"
import { version } from "@/lib/clamd"
import { db } from "@/lib/db"
import { fileVersions, nodes, transferFiles, transfers, user } from "@/lib/db/schema"
import { getPath } from "@/lib/files"
import { admins } from "@/lib/health"
import { notify } from "@/lib/notify"
import { scanQueue } from "@/lib/redis"
import { deleteKeys } from "@/lib/s3"
import { getSettings } from "@/lib/signup"
import { deleteNodes, deleteUnreferenced } from "@/lib/uploads"

const SCANNER = { id: null, name: "Virus scanner" }

type Job = { versionId?: string; transferFile?: string }

// The worker found a virus: tell the owner (or the sender of a transfer) and every admin, and log it.
export async function onVirusFound(job: Job) {
  const [f] = job.transferFile
    ? await db
        .select({ virus: transferFiles.scanVirus, name: transferFiles.name, ownerId: transfers.senderId, nodeId: sql<string | null>`null`, parentId: sql<string | null>`null` })
        .from(transferFiles)
        .innerJoin(transfers, eq(transfers.id, transferFiles.transferId))
        .where(eq(transferFiles.id, job.transferFile))
    : await db
        .select({ virus: fileVersions.scanVirus, name: nodes.name, ownerId: nodes.ownerId, nodeId: sql<string | null>`${nodes.id}`, parentId: nodes.parentId })
        .from(fileVersions)
        .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
        .where(eq(fileVersions.id, job.versionId!))
  if (!f) return
  const data = { virus: f.virus ?? "unknown", name: f.name }
  await notify(f.ownerId, "virus_found", {
    nodeId: f.nodeId,
    data: { ...data, href: job.transferFile ? "/transfers" : f.parentId ? `/folders/${f.parentId}` : "/" },
  })
  for (const { id } of await admins())
    if (id !== f.ownerId)
      await notify(id, "virus_found", { nodeId: f.nodeId, data: { ...data, href: "/admin/storage/quarantine" } })
  await auditAs(SCANNER, "virus_found", `${f.name}: ${data.virus}`)
}

export type Quarantined = {
  id: string
  kind: "file" | "transfer"
  name: string
  owner: string
  virus: string
  at: Date | null
  path: string
  // In an external library: the bytes are the server's disk file, which Nimbus never deletes.
  library?: boolean
}

// Every infected file, newest first: versions of files, and files in transfers.
export async function quarantined(): Promise<Quarantined[]> {
  const files = await db
    .select({ id: fileVersions.id, name: nodes.name, owner: user.name, virus: fileVersions.scanVirus, at: fileVersions.scannedAt, parentId: nodes.parentId, library: sql<boolean>`${nodes.libraryId} is not null` })
    .from(fileVersions)
    .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
    .innerJoin(user, eq(user.id, nodes.ownerId))
    .where(eq(fileVersions.scanState, "infected"))
  const sent = await db
    .select({ id: transferFiles.id, name: transferFiles.name, owner: user.name, virus: transferFiles.scanVirus, at: transferFiles.scannedAt })
    .from(transferFiles)
    .innerJoin(transfers, eq(transfers.id, transferFiles.transferId))
    .innerJoin(user, eq(user.id, transfers.senderId))
    .where(eq(transferFiles.scanState, "infected"))
  const rows: Quarantined[] = [
    ...(await Promise.all(
      files.map(async (f) => ({
        id: f.id,
        kind: "file" as const,
        name: f.name,
        owner: f.owner,
        virus: f.virus ?? "unknown",
        at: f.at,
        path: ["My files", ...(f.parentId ? (await getPath(f.parentId)).map((p) => p.name) : [])].join(" / "),
        library: f.library,
      }))
    )),
    ...sent.map((f) => ({ id: f.id, kind: "transfer" as const, name: f.name, owner: f.owner, virus: f.virus ?? "unknown", at: f.at, path: "Transfer" })),
  ]
  return rows.sort((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
}

// "Not a virus": clean again. The virus name stays on the row, which is what stops the weekly re-check
// from quarantining it a second time.
export async function release(kind: "file" | "transfer", id: string) {
  if (kind === "transfer") {
    const [row] = await db.update(transferFiles).set({ scanState: "clean", scannedAt: new Date() }).where(and(eq(transferFiles.id, id), eq(transferFiles.scanState, "infected"))).returning({ name: transferFiles.name })
    return row?.name
  }
  const [row] = await db
    .select({ name: nodes.name, key: fileVersions.s3Key })
    .from(fileVersions)
    .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
    .where(and(eq(fileVersions.id, id), eq(fileVersions.scanState, "infected")))
  // Copies share the bytes (and the verdict), so every version on the same object is released.
  if (row)
    await db
      .update(fileVersions)
      .set({ scanState: "clean", scannedAt: new Date() })
      .where(and(eq(fileVersions.s3Key, row.key), eq(fileVersions.scanState, "infected")))
  return row?.name
}

// Real deletion: a current version takes its whole file (and the object) with it; an older one only itself.
export async function destroy(kind: "file" | "transfer", id: string) {
  if (kind === "transfer") {
    const [row] = await db.delete(transferFiles).where(and(eq(transferFiles.id, id), eq(transferFiles.scanState, "infected"))).returning({ name: transferFiles.name, key: transferFiles.s3Key })
    if (row) await deleteKeys([row.key])
    return row?.name
  }
  const [v] = await db
    .select({ id: fileVersions.id, nodeId: fileVersions.nodeId, key: fileVersions.s3Key, name: nodes.name, current: sql<boolean>`${fileVersions.id} = ${nodes.currentVersionId}`, library: nodes.libraryId })
    .from(fileVersions)
    .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
    .where(and(eq(fileVersions.id, id), eq(fileVersions.scanState, "infected")))
  // A library file can only be removed on the server's disk; it stays locked here until then.
  if (!v || v.library) return undefined
  if (v.current) await deleteNodes(eq(nodes.id, v.nodeId))
  else {
    await db.delete(fileVersions).where(eq(fileVersions.id, v.id))
    await deleteUnreferenced([v.key])
  }
  return v.name
}

// Daily: infected files nobody has dealt with in 30 days are deleted for good.
export async function purgeQuarantine() {
  const old = await db.execute<{ id: string; kind: "file" | "transfer" }>(sql`
    select v.id, 'file' as kind from file_versions v join nodes n on n.id = v.node_id
    where v.scan_state = 'infected' and v.scanned_at < now() - interval '30 days' and n.library_id is null
    union all
    select id, 'transfer' from transfer_files where scan_state = 'infected' and scanned_at < now() - interval '30 days'`)
  // One that won't go (a row that changed under it, say) mustn't keep the rest from being purged.
  for (const o of old) {
    try {
      const name = await destroy(o.kind, o.id)
      if (name) await auditAs(SCANNER, "quarantine_purge", `${name}: deleted after 30 days`)
    } catch (e) {
      console.error(`quarantine purge ${o.kind} ${o.id}: ${(e as Error).message}`)
    }
  }
}

// "Scan all files now": queues every current version (and transfer file) that is unchecked or clean,
// instead of waiting for the minute sweep's 50 at a time. Released files keep their word.
export async function scanAllNow() {
  const rows = await db.execute<{ id: string; transfer: boolean }>(sql`
    select v.id, false as transfer from file_versions v join nodes n on n.current_version_id = v.id
    where n.kind = 'file' and n.vault_id is null and v.enc_key is null
      and (v.scan_state is null or (v.scan_state = 'clean' and v.scan_virus is null))
    union all
    select id, true from transfer_files where scan_state is null or (scan_state = 'clean' and scan_virus is null)`)
  for (let i = 0; i < rows.length; i += 1000)
    await scanQueue.addBulk(
      rows.slice(i, i + 1000).map((r) => ({
        name: "scan",
        data: r.transfer ? { transferFile: r.id } : { versionId: r.id },
        opts: { jobId: r.id, priority: 10, attempts: 5, backoff: { type: "exponential", delay: 60_000 }, removeOnComplete: true, removeOnFail: true },
      }))
    )
  return rows.length
}

// For the settings page: is clamd answering, and how much is still waiting.
export async function avStatus() {
  const s = await getSettings()
  const [c] = await db.execute<{ pending: number; infected: number }>(sql`
    select (select count(*)::int from file_versions v join nodes n on n.current_version_id = v.id
        where v.scan_state is null and n.kind = 'file' and n.vault_id is null and v.enc_key is null) as pending,
      (select count(*)::int from file_versions where scan_state = 'infected')
        + (select count(*)::int from transfer_files where scan_state = 'infected') as infected`)
  let clamd: { version: string } | { error: string } | null = null
  if (s.avEnabled)
    clamd = await version().then(
      (v) => ({ version: v }),
      (e: Error) => ({ error: e.message })
    )
  return { clamd, ...c }
}
