"use client"

import { useEffect, useRef, useState } from "react"

import { linkLive } from "@/app/s/actions"
import { cn } from "@/lib/utils"
import type { PhotoItem } from "@nimbus/shared/api"

// A Live Photo (its paired video) or a Motion Photo (the clip the worker took out).
export const isLive = (p: Partial<PhotoItem>) => Boolean(p.liveVideoId || p.motion)

export const reducedMotion = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches

// The clip's short-lived URL, kept 20 minutes (they last an hour); no clip or an error isn't kept, so the next look asks
// again. `link`: a public page's token, "a:<token>" for albums.
const cache = new Map<string, { at: number; url: Promise<string | null> }>()
export function liveSrc(id: string, link?: string) {
  const k = `${link ?? ""}:${id}`
  const hit = cache.get(k)
  if (hit && Date.now() - hit.at < 20 * 60_000) return hit.url
  const url = (
    link
      ? linkLive(link, id)
      : fetch(`/api/v1/items/${id}/live`).then((r) => (r.ok ? r.json().then((j: { url: string }) => j.url) : null))
  ).catch(() => null)
  cache.set(k, { at: Date.now(), url })
  void url.then((u) => {
    if (!u && cache.get(k)?.url === url) cache.delete(k)
  })
  return url
}

// Plays the clip muted once, over the photo, whenever `run` goes up (and on mount when it is 1 or more); it
// fades out when it ends, back to the still. `onState` tells the parent whether it is playing.
export function LivePlayer({
  id,
  link,
  run,
  className,
  style,
  onState,
}: {
  id: string
  link?: string
  run: number
  className?: string
  style?: React.CSSProperties
  onState?: (playing: boolean) => void
}) {
  const video = useRef<HTMLVideoElement>(null)
  const [src, setSrc] = useState<string | null>(null)
  const [on, setOn] = useState(false)
  const set = (v: boolean) => (setOn(v), onState?.(v))
  useEffect(() => {
    let live = true
    void liveSrc(id, link).then((u) => live && setSrc(u))
    return () => {
      live = false
    }
  }, [id, link])
  useEffect(() => {
    const v = video.current
    if (!v || !src || run < 1) return
    v.currentTime = 0
    v.play().catch(() => set(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per run
  }, [src, run])
  if (!src) return null
  return (
    <video
      ref={video}
      src={src}
      muted
      playsInline
      preload="auto"
      aria-hidden
      onPlaying={() => set(true)}
      onEnded={() => set(false)}
      onError={() => set(false)}
      style={style}
      className={cn("pointer-events-none transition-opacity duration-200 motion-reduce:transition-none", !on && "opacity-0", className)}
    />
  )
}
