import type { PhotoItem } from "@nimbus/shared/api"

import type { useApi } from "./files"

// A Live Photo (its paired video) or a Motion Photo (the clip the server took out of it).
export const isLive = (p: Partial<PhotoItem>) => Boolean(p.liveVideoId || p.motion)
export const isStacked = (p: Partial<PhotoItem>) => (p.stackCount ?? 0) > 1

// The clip's short-lived URL, kept 20 minutes (the server's last an hour); no clip or an error isn't kept.
const cache = new Map<string, { at: number; url: Promise<string | null> }>()
export function liveUrl(api: ReturnType<typeof useApi>, id: string) {
  const k = `${api.id}:${id}`
  const hit = cache.get(k)
  if (hit && Date.now() - hit.at < 20 * 60_000) return hit.url
  const url = api.get<{ url: string }>(`/items/${id}/live`).then((r) => r.url, () => null)
  cache.set(k, { at: Date.now(), url })
  void url.then((u) => {
    if (!u && cache.get(k)?.url === url) cache.delete(k)
  })
  return url
}
