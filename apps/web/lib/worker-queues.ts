// WORKER_QUEUES: which queues this worker process takes, as a comma list ("library,scan,transcode,convert").
// Unset or blank: all of them. Run a second worker with the heavy queues only, and leave `jobs` (it holds the schedule
// ticks and the search indexer) on the first. Used by scripts/worker.ts.
export function parseQueues(raw: string | undefined): Set<string> | null {
  const names = (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean)
  return names.length ? new Set(names) : null
}

export const takes = (queues: Set<string> | null, name: string) => queues === null || queues.has(name)
