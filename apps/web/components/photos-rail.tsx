"use client"

import { type MonthCount, monthAt, monthLayout, monthTitle, railMarks } from "@nimbus/shared/photos"
import { useEffect, useMemo, useRef, useState } from "react"

import { cn } from "@/lib/utils"

const LONG = new Date(0)
const title = (m: string) => monthTitle(m, LONG)

// A thin year rail on the right edge of the timeline, spaced by how many photos each year has.
// Hover shows the month under the pointer; drag (or the arrow keys) scrubs, and the grid follows.
export function PhotosRail({
  months,
  current,
  scrolling,
  onJump,
}: {
  months: MonthCount[]
  // The month at the top of the screen.
  current: string | null
  // The page is being scrolled: the rail fades in for a moment.
  scrolling: boolean
  onJump: (m: string) => void
}) {
  const el = useRef<HTMLDivElement>(null)
  const [h, setH] = useState(0)
  const [focus, setFocus] = useState(false)
  const [drag, setDrag] = useState(false)
  const [hover, setHover] = useState<{ m: string; y: number } | null>(null)
  const last = useRef<string | null>(null)
  useEffect(() => {
    const node = el.current
    if (!node) return
    const ro = new ResizeObserver(() => setH(node.clientHeight))
    ro.observe(node)
    return () => ro.disconnect()
  }, [])
  // One unit per photo: a pixel on the rail is a share of the library, not of the page.
  const boxes = useMemo(() => monthLayout(months, 1, 1, 0), [months])
  const total = boxes.length ? boxes[boxes.length - 1].top + boxes[boxes.length - 1].height : 1
  const marks = useMemo(() => railMarks(months, h), [months, h])
  const at = (clientY: number) => {
    const r = el.current!.getBoundingClientRect()
    const y = Math.max(0, Math.min(r.height, clientY - r.top))
    return { y, m: monthAt((y / (r.height || 1)) * total, boxes)! }
  }
  const go = (m: string) => {
    if (last.current === m) return
    last.current = m
    onJump(m)
  }
  const index = Math.max(0, months.findIndex((x) => x.m === current))
  const thumb = boxes[index] ? (boxes[index].top / total) * h : 0
  const key = (e: React.KeyboardEvent) => {
    const by = { ArrowUp: -1, ArrowDown: 1, PageUp: -12, PageDown: 12 }[e.key]
    const to = e.key === "Home" ? 0 : e.key === "End" ? months.length - 1 : by === undefined ? null : index + by
    if (to === null) return
    e.preventDefault()
    // A key always jumps, even to the month a drag last went to (the page may have scrolled since).
    last.current = null
    go(months[Math.max(0, Math.min(months.length - 1, to))].m)
  }
  const shown = hover ?? (drag && current ? { m: current, y: thumb } : null)
  return (
    <div
      ref={el}
      role="slider"
      tabIndex={0}
      aria-label="Scrub through your photos by date"
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={months.length - 1}
      aria-valuenow={index}
      aria-valuetext={title(months[index].m)}
      onKeyDown={key}
      onFocus={() => setFocus(true)}
      onBlur={() => setFocus(false)}
      onPointerDown={(e) => {
        e.currentTarget.setPointerCapture(e.pointerId)
        setDrag(true)
        last.current = null
        go(at(e.clientY).m)
      }}
      onPointerMove={(e) => {
        const p = at(e.clientY)
        setHover(p)
        if (drag) go(p.m)
      }}
      onPointerUp={() => setDrag(false)}
      onPointerCancel={() => setDrag(false)}
      onPointerLeave={() => setHover(null)}
      className={cn(
        "fixed top-20 right-0 bottom-8 z-20 w-8 touch-none cursor-pointer select-none rounded-l-lg outline-none transition-opacity duration-300 focus-visible:ring-[3px] focus-visible:ring-ring/50 max-md:w-9",
        scrolling || focus || drag || hover ? "opacity-100" : "opacity-0 hover:opacity-100"
      )}
    >
      {marks.map((k) => (
        <span
          key={k.year}
          aria-hidden
          className="absolute right-3 text-[10px] leading-none text-muted-foreground tabular-nums"
          style={{ top: k.y }}
        >
          {k.year}
        </span>
      ))}
      <span
        aria-hidden
        className={cn(
          "absolute right-0.5 h-5 rounded-full bg-brand/70 transition-[width,background-color] duration-150",
          drag ? "w-1.5 bg-brand" : "w-1"
        )}
        style={{ top: Math.min(thumb, Math.max(0, h - 20)) }}
      />
      {shown && (
        <span
          aria-hidden
          className="pointer-events-none absolute right-9 -translate-y-1/2 rounded-full border bg-popover px-3 py-1 text-xs font-medium whitespace-nowrap text-popover-foreground shadow-md"
          style={{ top: shown.y }}
        >
          {title(shown.m)}
        </span>
      )}
    </div>
  )
}
