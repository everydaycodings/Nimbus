"use client"

import {
  CheckIcon,
  CheckSquareIcon,
  CircleDashedIcon,
  ImageIcon,
  MagnifyingGlassMinusIcon,
  MagnifyingGlassPlusIcon,
  PlayIcon,
  StackIcon,
  UsersIcon,
} from "@phosphor-icons/react"
import { groupByMonth, type MonthCount, monthLayout, monthTitle } from "@nimbus/shared/photos"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useEffect, useMemo, useRef, useState } from "react"

import { setPhotoMeta, updatePartner } from "@/app/(app)/photo-actions"
import { moveFaces, notPerson, personFaceIds } from "@/app/(app)/people-actions"
import { useAi } from "@/components/ai-context"
import { DetailsSheet } from "@/components/details-sheet"
import { MemoriesStrip } from "@/components/memories"
import { AddToAlbumDialog } from "@/components/album-dialogs"
import {
  AddToPersonDialog,
  PeopleRow,
  PersonHeader,
  PersonPicker,
  SuggestionsStrip,
  personName,
  refreshPeople,
  usePeople,
} from "@/components/people"
import { LivePlayer, isLive, reducedMotion } from "@/components/live-photo"
import { LocationDialog, ShiftDialog } from "@/components/photo-meta"
import { PhotoMenu } from "@/components/photo-menu"
import { PhotosRail } from "@/components/photos-rail"
import { canEditItem, Previewer } from "@/components/previewer"
import { Slideshow } from "@/components/slideshow"
import { StackStrip, TrashStackDialog } from "@/components/stack-strip"
import type { PlaceStart } from "@/components/text-places"
import { Thumb } from "@/components/thumb"
import { useNotice } from "@/components/toaster"
import { Button } from "@/components/ui/button"
import { IMAGE, VIDEO } from "@/lib/file-rules"
import { cn } from "@/lib/utils"
import type { PartnerShare, PhotoItem, PhotoMonthsResponse, PhotoPerson, SmartGroup, StackResponse } from "@nimbus/shared/api"

type Page = { items: PhotoItem[]; total: number; nextCursor: string | null }

const GROUPS: { id: SmartGroup; label: string; empty: string }[] = [
  { id: "screenshots", label: "Screenshots", empty: "Screenshots of your screen show up here." },
  { id: "videos", label: "Videos", empty: "Your videos show up here." },
]

// Photos' own navigation: the timeline, albums, the map and the smart groups.
export function PhotoChips({ active, mapOn }: { active: string; mapOn: boolean }) {
  const faces = useAi().facesOn
  const named = (usePeople() ?? []).filter((p) => p.name).slice(0, 5)
  const chips = [
    { id: "all", label: "All photos", href: "/photos" },
    { id: "albums", label: "Albums", href: "/photos/albums" },
    ...(mapOn ? [{ id: "places", label: "Places", href: "/photos/places" }] : []),
    ...(faces ? [{ id: "people", label: "People", href: "/photos/people" }] : []),
    ...GROUPS.map((g) => ({ id: g.id, label: g.label, href: `/photos/smart/${g.id}` })),
    ...named.map((p) => ({ id: `person:${p.id}`, label: p.name!, href: `/photos/people/${p.id}` })),
  ]
  // With person chips the row can run past the screen: bring the current one into view.
  const nav = useRef<HTMLElement>(null)
  useEffect(() => {
    const cur = nav.current?.querySelector<HTMLElement>("[aria-current=page]")
    if (cur && nav.current) nav.current.scrollLeft = cur.offsetLeft - nav.current.clientWidth / 2 + cur.clientWidth / 2
  }, [active, named.length])
  return (
    <nav
      ref={nav}
      aria-label="Photo groups"
      className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none] md:-mx-6 md:px-6 [&::-webkit-scrollbar]:hidden"
    >
      {chips.map((c) => (
        <Link
          key={c.id}
          href={c.href}
          aria-current={c.id === active ? "page" : undefined}
          className={cn(
            "inline-flex h-8 shrink-0 items-center rounded-full border px-3.5 text-sm outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/50",
            c.id === active
              ? "border-transparent bg-primary text-primary-foreground"
              : "bg-background hover:bg-muted"
          )}
        >
          {c.label}
        </Link>
      ))}
    </nav>
  )
}

// Square tiles per row, from big to small.
const ZOOMS = [3, 5, 7, 9]
// A month header's height and the gap between tiles (gap-1), for the placeholders of months not loaded yet.
const HEAD_H = 36
const TILE_GAP = 4

// Newest first, like the server's order.
const newest = (a: PhotoItem, b: PhotoItem) => (a.takenAt === b.takenAt ? (a.id < b.id ? 1 : -1) : a.takenAt < b.takenAt ? 1 : -1)
const utcMonth = (p: PhotoItem) => p.takenAt.slice(0, 7)
const send = (url: string, method: string, body?: unknown) =>
  fetch(url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined })

// Every photo and video of mine by date taken, month by month. The same
// endpoint as the app's Photos tab.
export function PhotosTimeline({
  first,
  group,
  mapOn,
  partners = [],
  person,
  place,
}: {
  first: Page
  // A smart group's page: the same grid over `/photos/smart/<group>`.
  group?: SmartGroup
  mapOn: boolean
  // Active partners who share with me (to offer the show/hide switch).
  partners?: PartnerShare[]
  // A person's page: the same grid over `/people/<id>`, with their name, review and select tools.
  person?: PhotoPerson
  // One place's page (from Places): the same grid over `/photos?place=<id>`, my own photos only.
  place?: { id: number; label: string }
}) {
  const router = useRouter()
  const notice = useNotice()
  const base = person ? `/api/v1/people/${person.id}` : group ? `/api/v1/photos/smart/${group}` : "/api/v1/photos"
  // Rating filter and sort (mine only): the list is then plain, without the month scrubber.
  const [minRating, setMinRating] = useState(0)
  const [byRating, setByRating] = useState(false)
  const filtered = minRating > 0 || byRating || Boolean(place)
  const [shifting, setShifting] = useState(false)
  const [locating, setLocating] = useState(false)
  const [partnersHidden, setPartnersHidden] = useState(partners.every((p) => p.hidden))
  const [total, setTotal] = useState(first.total)
  const [slides, setSlides] = useState(false)
  const [all, setItems] = useState(first.items)
  const [cursor, setCursor] = useState(first.nextCursor)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [zoom, setZoom] = useState(1)
  // The photo open in the viewer, by id: `items` shifts as months load around it.
  const [openId, setOpenId] = useState<string | null>(null)
  const [start, setStart] = useState<PlaceStart | undefined>()
  const [details, setDetails] = useState<PhotoItem | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  // From a photo's ⋯: open it straight in the editor, add it to an album or a person.
  const [editing, setEditing] = useState(false)
  const [albumIds, setAlbumIds] = useState<string[] | null>(null)
  const [personFor, setPersonFor] = useState<PhotoItem | null>(null)
  // A person's page: pick photos to take them off this person, or move them to another.
  const [picked, setPicked] = useState<Set<string> | null>(null)
  const [moving, setMoving] = useState(false)
  const [busy, setBusy] = useState(false)
  // A Live tile under the mouse plays its clip; a stack being viewed: its photos, the cover and the one shown.
  const [hover, setHover] = useState<string | null>(null)
  const [stack, setStack] = useState<{ id: string; items: PhotoItem[]; cover: string | null; mine?: boolean } | null>(null)
  const [member, setMember] = useState<{ cell: string; id: string } | null>(null)
  const [trashing, setTrashing] = useState(false)
  // The scrubber (all photos only): every month's count up front, and a month's photos are fetched when it
  // scrolls into view or the rail jumps to it. `done` are the months whose photos are all in `all`.
  // Months are UTC, like the server's counts, so a header's count always matches its photos.
  const [months, setMonths] = useState<MonthCount[]>([])
  const [done, setDone] = useState<Set<string>>(new Set())
  const [width, setWidth] = useState(0)
  const [current, setCurrent] = useState<string | null>(null)
  const [scrolling, setScrolling] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const fetching = useRef(new Set<string>())
  const scrub = !group && !person && !filtered && months.length >= 2
  const items = useMemo(() => (scrub ? all.filter((p) => done.has(utcMonth(p))) : all), [scrub, all, done])
  const found = openId === null ? -1 : items.findIndex((p) => p.id === openId)
  const open = found < 0 ? null : found
  const counts = useMemo(() => new Map(months.map((x) => [x.m, x.n])), [months])
  const sections = useMemo(() => {
    if (byRating) return [{ key: "rating", items: items as PhotoItem[] | null, n: undefined as number | undefined }]
    if (!scrub) return groupByMonth(items).map((g) => ({ key: g.key, items: g.items as PhotoItem[] | null, n: undefined as number | undefined }))
    const by = new Map<string, PhotoItem[]>()
    for (const p of items) (by.get(utcMonth(p)) ?? by.set(utcMonth(p), []).get(utcMonth(p))!).push(p)
    return months.map((x) => ({ key: x.m, items: done.has(x.m) ? (by.get(x.m) ?? []) : null, n: x.n as number | undefined }))
  }, [scrub, byRating, items, months, done])
  const rowH = (width - TILE_GAP * (ZOOMS[zoom] - 1)) / ZOOMS[zoom] + TILE_GAP
  const boxes = useMemo(() => monthLayout(months, ZOOMS[zoom], rowH, HEAD_H), [months, zoom, rowH])

  // Months of a fetched run of the newest-first list are done, except the one the page cut off (and, loading month
  // `upTo`, any newer one: the run started there, so it holds only part of those).
  function finished(run: PhotoItem[], exhausted: boolean, n: Map<string, number>, upTo?: string) {
    const per = new Map<string, number>()
    for (const p of run) per.set(utcMonth(p), (per.get(utcMonth(p)) ?? 0) + 1)
    const cut = run.length ? utcMonth(run[run.length - 1]) : null
    return [...per].filter(([m, k]) => (!upTo || m <= upTo) && (exhausted || m !== cut || k >= (n.get(m) ?? 0))).map(([m]) => m)
  }

  async function loadMonth(m: string) {
    if (fetching.current.has(m)) return
    fetching.current.add(m)
    try {
      const got: PhotoItem[] = []
      let next: string | null = null
      for (let q = `before=${m}`; ; q = `cursor=${encodeURIComponent(next!)}`) {
        const res = await fetch(`${base}?limit=1000&${q}`)
        if (!res.ok) throw new Error()
        const page: Page = await res.json()
        got.push(...page.items)
        next = page.nextCursor
        if (!next || got.filter((p) => utcMonth(p) === m).length >= (counts.get(m) ?? 0)) break
      }
      setItems((have) => [...have, ...got.filter((p) => !have.some((h) => h.id === p.id))].sort(newest))
      setDone((d) => new Set([...d, m, ...finished(got, next === null, counts, m)]))
    } catch {
      // The next scroll or jump tries again.
    } finally {
      fetching.current.delete(m)
    }
  }

  useEffect(() => {
    if (group || person || place) return
    void fetch("/api/v1/photos/months")
      .then((r) => (r.ok ? (r.json() as Promise<PhotoMonthsResponse>) : null))
      .then((r) => {
        if (!r) return
        setMonths(r.months)
        setDone(new Set(finished(first.items, !first.nextCursor, new Map(r.months.map((x) => [x.m, x.n])))))
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [group, person, place, first])

  // Months load once scrolling (or a drag along the rail) pauses for 150 ms, and only those still near the screen:
  // a fast drag crosses dozens of months and shouldn't fetch each one.
  const queued = useRef(new Set<string>())
  const loadTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  function loadSoon(m: string) {
    queued.current.add(m)
    clearTimeout(loadTimer.current)
    loadTimer.current = setTimeout(() => {
      const ms = [...queued.current]
      queued.current.clear()
      for (const x of ms) {
        const r = root.current?.querySelector(`[data-m="${x}"]`)?.getBoundingClientRect()
        if (r && r.bottom > -600 && r.top < innerHeight + 600) void loadMonth(x)
      }
    }, 150)
  }
  useEffect(() => () => clearTimeout(loadTimer.current), [])

  // Months not loaded yet load as they near the screen.
  useEffect(() => {
    if (!scrub) return
    const io = new IntersectionObserver(
      (es) => es.forEach((e) => e.isIntersecting && loadSoon((e.target as HTMLElement).dataset.m!)),
      { rootMargin: "600px 0px" }
    )
    root.current?.querySelectorAll("[data-pending]").forEach((n) => io.observe(n))
    return () => io.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrub, done, months, zoom])

  // The width for the placeholders' estimate; which month is at the top, and the rail showing while scrolling.
  useEffect(() => {
    const node = root.current
    if (!node) return
    const ro = new ResizeObserver(() => setWidth(node.clientWidth))
    ro.observe(node)
    let raf = 0
    let timer: ReturnType<typeof setTimeout>
    const onScroll = () => {
      setScrolling(true)
      clearTimeout(timer)
      timer = setTimeout(() => setScrolling(false), 1200)
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        const top = [...node.querySelectorAll<HTMLElement>("[data-m]")].find((n) => n.getBoundingClientRect().bottom > 120)
        setCurrent(top?.dataset.m ?? null)
      })
    }
    document.addEventListener("scroll", onScroll, true)
    return () => {
      ro.disconnect()
      document.removeEventListener("scroll", onScroll, true)
      clearTimeout(timer)
      cancelAnimationFrame(raf)
    }
  }, [])

  const jump = (m: string) => {
    loadSoon(m)
    root.current?.querySelector(`[data-m="${m}"]`)?.scrollIntoView({ block: "start" })
  }

  const filterQs = (min: number, rating: boolean) =>
    `${min ? `&minRating=${min}` : ""}${rating ? "&sort=rating" : ""}${place ? `&place=${place.id}` : ""}`

  // The list starts over with a filter or sort (or after dates and places changed).
  async function reload(min = minRating, rating = byRating) {
    const res = await fetch(`${base}?limit=500${filterQs(min, rating)}`)
    if (!res.ok) return notice({ text: "Couldn't load photos.", error: true })
    const page: Page = await res.json()
    setItems(page.items)
    setCursor(page.nextCursor)
    setTotal(page.total)
    if (group || person || place) return
    const m = !min && !rating ? await fetch("/api/v1/photos/months") : null
    if (m?.ok) {
      const { months } = (await m.json()) as PhotoMonthsResponse
      setMonths(months)
      setDone(new Set(finished(page.items, !page.nextCursor, new Map(months.map((x) => [x.m, x.n])))))
    }
  }

  async function more() {
    if (!cursor || loading) return
    setLoading(true)
    setFailed(false)
    try {
      const res = await fetch(`${base}?limit=500&cursor=${encodeURIComponent(cursor)}${filterQs(minRating, byRating)}`)
      if (!res.ok) throw new Error()
      const page: Page = await res.json()
      setItems((have) => [...have, ...page.items.filter((p) => !have.some((h) => h.id === p.id))])
      setCursor(page.nextCursor)
    } catch {
      setFailed(true)
    }
    setLoading(false)
  }

  // The switch hides or shows partners' photos, then the list starts over.
  async function togglePartners() {
    const hidden = !partnersHidden
    setPartnersHidden(hidden)
    await Promise.all(partners.map((p) => updatePartner({ userId: p.person.id, hidden })))
    const res = await fetch(`${base}?limit=500`)
    if (!res.ok) return
    const page: Page = await res.json()
    setItems(page.items)
    setCursor(page.nextCursor)
    setTotal(page.total)
    const m = await fetch("/api/v1/photos/months")
    if (!group && !person && m.ok) {
      const { months } = (await m.json()) as PhotoMonthsResponse
      setMonths(months)
      setDone(new Set(finished(page.items, !page.nextCursor, new Map(months.map((x) => [x.m, x.n])))))
    }
  }

  // Faces belong to photos, not the other way round: look up this person's face in each picked photo.
  async function fix(task: (faceIds: string[]) => Promise<unknown>, done: string) {
    if (!person || !picked?.size) return
    setBusy(true)
    const faceIds = await personFaceIds(person.id, [...picked])
    const r = faceIds.length ? await task(faceIds) : { error: "Those photos aren't available anymore." }
    setBusy(false)
    setMoving(false)
    const error = (r as { error?: string }).error
    if (error) return notice({ text: error, error: true })
    setPicked(null)
    refreshPeople()
    notice({ text: done })
    router.refresh()
  }

  // Dates and places are mine to change: not a partner's photos.
  const mineOnly = Boolean(picked?.size) && items.every((p) => !picked!.has(p.id) || !p.fromPartner)
  async function changeMeta(req: Parameters<typeof setPhotoMeta>[0], done: string) {
    const r = await setPhotoMeta(req).catch(() => null)
    if (!r?.updated) return notice({ text: "Couldn't save that.", error: true })
    setShifting(false)
    setLocating(false)
    setPicked(null)
    notice({ text: done })
    await reload()
  }

  const stills = items.filter((p) => IMAGE.test(p.name))
  const cell = open === null ? null : items[open]
  const shown = (stack && cell?.stackId === stack.id && stack.items.find((m) => m.id === (member?.cell === cell?.id ? member.id : null))) || cell
  // Opening a stack's cover loads its photos for the strip under the viewer.
  const stackId = cell?.stackId ?? null
  useEffect(() => {
    if (!stackId) return
    let live = true
    void fetch(`/api/v1/stacks/${stackId}`)
      .then((r) => (r.ok ? (r.json() as Promise<StackResponse>) : null))
      .then((r) => live && setStack(r && { id: stackId, ...r }))
    return () => {
      live = false
    }
  }, [stackId])
  const fail = async (res: Response, text: string) =>
    notice({ text: ((await res.json().catch(() => null)) as { message?: string } | null)?.message ?? text, error: true })
  async function stackAction(run: () => Promise<Response>, ok: string) {
    setBusy(true)
    const res = await run().catch(() => null)
    setBusy(false)
    if (!res?.ok) return res ? void fail(res, "Couldn't change the stack.") : notice({ text: "Couldn't change the stack.", error: true })
    setOpenId(null)
    setPicked(null)
    notice({ text: ok })
    await reload()
  }
  // Photos picked in Photos; stacks hold the picked cover's other photos too.
  const inStacks = picked ? items.filter((p) => picked.has(p.id) && p.stackId) : []
  const stackTotal = [...new Map(inStacks.map((p) => [p.stackId, p.stackCount ?? 0])).values()].reduce((a, b) => a + b, 0)
  const trashPicked = (all: boolean) => {
    setTrashing(false)
    return stackAction(() => send("/api/v1/items/trash", "POST", { ids: [...picked!], photos: true, all }), all ? "Moved the stacks to the trash." : "Moved to the trash.")
  }
  // Stepping to the end of what's loaded asks for the next page. Scrubbing, only loaded months are in `items`, so a
  // step out of the open photo's month into one not loaded yet loads that month first (step again once it's in).
  const step = (by: number) => () => {
    if (open === null) return
    const next = open + by
    if (scrub) {
      const m = utcMonth(items[open])
      const side = months[months.findIndex((x) => x.m === m) + by]?.m
      if (side && !done.has(side) && (!items[next] || utcMonth(items[next]) !== m)) return void loadMonth(side)
    }
    if (next < 0 || next >= items.length) return
    setOpenId(items[next].id)
    if (next >= items.length - 3) void more()
  }

  return (
    <div ref={root} className="flex min-h-[calc(100svh-10rem)] flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {person ? (
          <PersonHeader person={person} shown={total} />
        ) : (
          <div className="min-w-0 flex-auto">
            <h1 className="text-2xl font-semibold tracking-tight">
              {GROUPS.find((g) => g.id === group)?.label ?? place?.label ?? "Photos"}
            </h1>
            <p className="text-sm text-muted-foreground tabular-nums">
              {total.toLocaleString()} photos and videos
            </p>
          </div>
        )}
        <div className="flex items-center gap-1">
          {partners.length > 0 && !group && (
            <label className="mr-1 flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                role="switch"
                checked={!partnersHidden}
                onChange={togglePartners}
                className="size-4 accent-primary"
              />
              Show partner photos
            </label>
          )}
          {!group && (
            <Button
              variant={picked ? "secondary" : "ghost"}
              size="sm"
              disabled={!items.length}
              aria-pressed={Boolean(picked)}
              onClick={() => setPicked(picked ? null : new Set())}
            >
              <CheckSquareIcon />
              {picked ? "Cancel" : "Select"}
            </Button>
          )}
          {!group && !person && (
            <>
              <select
                aria-label="Minimum rating"
                value={minRating}
                onChange={(e) => {
                  setMinRating(Number(e.target.value))
                  void reload(Number(e.target.value), byRating)
                }}
                className="h-8 rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                <option value={0}>Any rating</option>
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    {n}+ {n === 1 ? "star" : "stars"}
                  </option>
                ))}
              </select>
              <select
                aria-label="Sort by"
                value={byRating ? "rating" : "date"}
                onChange={(e) => {
                  setByRating(e.target.value === "rating")
                  void reload(minRating, e.target.value === "rating")
                }}
                className="h-8 rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
              >
                <option value="date">Newest first</option>
                <option value="rating">Best rated</option>
              </select>
            </>
          )}
          <Button variant="ghost" size="sm" disabled={!stills.length} onClick={() => setSlides(true)}>
            <PlayIcon weight="fill" />
            Slideshow
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Larger photos"
            disabled={zoom === 0}
            onClick={() => setZoom(zoom - 1)}
          >
            <MagnifyingGlassPlusIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Smaller photos"
            disabled={zoom === ZOOMS.length - 1}
            onClick={() => setZoom(zoom + 1)}
          >
            <MagnifyingGlassMinusIcon />
          </Button>
        </div>
      </div>

      <PhotoChips active={person ? `person:${person.id}` : (group ?? "all")} mapOn={mapOn} />
      {!group && !person && <MemoriesStrip />}
      {!group && !person && <PeopleRow />}
      {person?.hidden && (
        <p className="rounded-xl border bg-muted/30 px-3 py-2 text-sm text-muted-foreground">
          {personName(person)} is hidden, so they are left out of People and the chips. Use the menu to show them again.
        </p>
      )}
      {person && <SuggestionsStrip person={person} onAnswered={() => router.refresh()} />}

      {items.length === 0 ? (
        <div className="grid flex-1 place-items-center text-center">
          <div className="max-w-sm space-y-1">
            <ImageIcon weight="light" className="mx-auto size-10 text-muted-foreground" />
            <p className="font-medium">{filtered ? "No photos match" : person ? "No photos left" : group ? `No ${GROUPS.find((g) => g.id === group)!.label.toLowerCase()} yet` : "No photos yet"}</p>
            <p className="text-sm text-muted-foreground">
              {filtered
                ? "Only your own photos can be rated or placed. Try a lower rating."
                : person
                ? "Every photo of this person was moved or removed. Review suggestions above may bring some back."
                : group
                ? `${GROUPS.find((g) => g.id === group)!.empty} Sorting runs in the background, so new uploads can take a few minutes.`
                : "Photos and videos you upload show up here, newest first. Your Vaults and Trash are left out."}
            </p>
          </div>
        </div>
      ) : (
        sections.map((g, gi) => {
          if (!g.items)
            return (
              <div
                key={g.key}
                data-m={g.key}
                data-pending
                aria-busy
                style={{ height: boxes[gi]?.height }}
              >
                <h2 className="py-2 text-sm font-medium text-muted-foreground">{monthTitle(g.key, new Date(0), g.n)}</h2>
              </div>
            )
          return (
            <section key={`${g.key}-${gi}`} data-m={scrub ? g.key : undefined} aria-label={byRating ? "Photos" : monthTitle(g.key)}>
              {!byRating && (
                <h2 className="sticky top-0 z-10 bg-background/90 py-2 text-sm font-medium backdrop-blur">
                  {scrub ? monthTitle(g.key, new Date(0), g.n) : monthTitle(g.key)}
                </h2>
              )}
              <ul
                className="grid gap-1"
                style={{ gridTemplateColumns: `repeat(${ZOOMS[zoom]}, minmax(0, 1fr))` }}
              >
                {g.items.map((p) => (
                  <li key={p.id} className="group relative">
                    <button
                      type="button"
                      onClick={() =>
                        picked
                          ? setPicked((have) => {
                              const next = new Set(have)
                              if (!next.delete(p.id)) next.add(p.id)
                              return next
                            })
                          : p.scan === "infected"
                            ? (setDetails(p), setDetailsOpen(true))
                            : (setStart(undefined), setOpenId(p.id))
                      }
                      aria-label={p.name}
                      aria-pressed={picked ? picked.has(p.id) : undefined}
                      onPointerEnter={(e) => e.pointerType === "mouse" && isLive(p) && !picked && !reducedMotion() && setHover(p.id)}
                      onPointerLeave={() => setHover(null)}
                      className="relative block aspect-square w-full overflow-hidden rounded-md bg-muted/40 outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
                    >
                      <Thumb item={p} make={false} className="absolute inset-0">
                        <ImageIcon weight="light" className="absolute inset-0 m-auto size-8 text-muted-foreground" />
                      </Thumb>
                      {hover === p.id && (
                        <LivePlayer id={p.id} run={1} onState={(on) => on || setHover(null)} className="absolute inset-0 size-full object-cover" />
                      )}
                      {isLive(p) && !picked && p.scan !== "infected" && (
                        <span className="absolute top-1 left-1 flex items-center gap-1 rounded-full bg-black/60 py-0.5 pr-2 pl-1 text-[11px] font-medium text-white">
                          <CircleDashedIcon weight="bold" className="size-3.5" />
                          Live
                        </span>
                      )}
                      {p.fromPartner && (
                        <span
                          title={`From ${p.owner}`}
                          className="absolute bottom-1 left-1 flex max-w-[calc(100%-2.5rem)] items-center gap-1 rounded-full bg-black/60 py-0.5 pr-2 pl-1.5 text-[11px] text-white"
                        >
                          <UsersIcon weight="fill" className="size-3 shrink-0" />
                          <span className="truncate">{p.owner}</span>
                        </span>
                      )}
                      {p.scan === "infected" && !picked && (
                        <span
                          title={`Virus found: ${p.virus ?? "unknown"}`}
                          className="absolute top-1 left-1 rounded-full bg-destructive px-1.5 py-0.5 text-[11px] font-medium text-white"
                        >
                          Quarantined
                        </span>
                      )}
                      {picked && (
                        <span
                          aria-hidden
                          className={cn(
                            "absolute top-1.5 left-1.5 grid size-6 place-items-center rounded-full border-2 border-white shadow transition-colors",
                            picked.has(p.id) ? "bg-brand text-white" : "bg-black/30"
                          )}
                        >
                          {picked.has(p.id) && <CheckIcon weight="bold" className="size-3.5" />}
                        </span>
                      )}
                      {picked?.has(p.id) && <span aria-hidden className="absolute inset-0 ring-4 ring-inset ring-brand/70" />}
                      {(VIDEO.test(p.name) || (p.stackCount ?? 0) > 1) && (
                        <span className="absolute right-1 bottom-1 flex items-center gap-1">
                          {(p.stackCount ?? 0) > 1 && (
                            <span title={`Stack of ${p.stackCount}`} className="flex h-6 items-center gap-1 rounded-full bg-black/60 px-2 text-[11px] font-medium text-white tabular-nums">
                              <StackIcon weight="fill" className="size-3" />
                              {p.stackCount}
                            </span>
                          )}
                          {VIDEO.test(p.name) && (
                            <span className="grid size-6 place-items-center rounded-full bg-black/60 text-white">
                              <PlayIcon weight="fill" className="size-3" />
                            </span>
                          )}
                        </span>
                      )}
                    </button>
                    {!picked && (
                      <PhotoMenu
                        item={p}
                        onEdit={() => (setStart(undefined), setEditing(true), setOpenId(p.id))}
                        onAlbum={() => setAlbumIds([p.id])}
                        onPerson={() => setPersonFor(p)}
                        onDetails={() => (setDetails(p), setDetailsOpen(true))}
                        className="absolute top-1 right-1 bg-black/45 text-white opacity-0 hover:bg-black/60 hover:text-white focus-visible:opacity-100 group-hover:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100"
                      />
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )
        })
      )}

      {scrub && <PhotosRail months={months} current={current ?? months[0].m} scrolling={scrolling} onJump={jump} />}
      {cursor && !scrub && (
        <div className="flex justify-center py-4">
          <Button variant="outline" onClick={more} disabled={loading}>
            {loading ? "Loading…" : failed ? "Couldn't load. Try again" : "Load more"}
          </Button>
        </div>
      )}

      <Previewer
        shown={shown ? { item: shown } : null}
        open={shown != null}
        onClose={() => (setOpenId(null), setEditing(false))}
        onPrev={open !== null && (open > 0 || scrub) ? step(-1) : undefined}
        onNext={open !== null && (open < items.length - 1 || scrub) ? step(1) : undefined}
        position={shown ? `${open! + 1} of ${total}` : undefined}
        strip={
          stack &&
          cell?.stackId === stack.id &&
          shown && (
            <StackStrip
              items={stack.items}
              cover={stack.cover}
              shownId={shown.id}
              busy={busy}
              mine={stack.mine !== false}
              onShow={(id) => setMember({ cell: cell!.id, id })}
              onCover={() => void stackAction(() => send(`/api/v1/stacks/${stack.id}`, "PATCH", { coverNodeId: shown.id }), "Cover changed.")}
              onUnstack={() => void stackAction(() => send(`/api/v1/stacks/${stack.id}`, "DELETE"), "Stack taken apart.")}
            />
          )
        }
        start={start}
        onDetails={shown ? () => (setDetails(shown), setDetailsOpen(true)) : undefined}
        editable={canEditItem(shown)}
        editOnOpen={editing}
        menu={
          shown && (
            <PhotoMenu
              item={shown}
              onEdit={() => setEditing(true)}
              onAlbum={() => setAlbumIds([shown.id])}
              onPerson={() => setPersonFor(shown)}
            />
          )
        }
      />
      <AddToAlbumDialog ids={albumIds} onClose={() => setAlbumIds(null)} />
      <AddToPersonDialog item={personFor} onClose={() => setPersonFor(null)} />
      <DetailsSheet
        item={details}
        open={detailsOpen}
        onClose={() => setDetailsOpen(false)}
        tags={null}
        editable={Boolean(details && !details.fromPartner)}
        onTag={() => {}}
        onNewTag={() => {}}
        onSeek={(s) => {
          setStart(s)
          setDetailsOpen(false)
        }}
      />
      {picked && (
        <div
          role="toolbar"
          aria-label="Selected photos"
          className="sticky bottom-4 z-20 mx-auto flex max-w-full flex-wrap items-center justify-center gap-2 rounded-2xl border bg-popover p-2 pl-4 text-popover-foreground shadow-lg"
        >
          <span className="text-sm tabular-nums" aria-live="polite">
            {picked.size ? `${picked.size} selected` : "Pick photos"}
          </span>
          {person && (
            <>
              <Button
                variant="outline"
                size="sm"
                disabled={!picked.size || busy}
                onClick={() => void fix((ids) => notPerson(person.id, ids), `Taken off ${person.name ?? "this person"}.`)}
              >
                Not {person.name ?? "this person"}
              </Button>
              <Button variant="outline" size="sm" disabled={!picked.size || busy} onClick={() => setMoving(true)}>
                Move to…
              </Button>
            </>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={!mineOnly || picked.size < 2 || busy}
            onClick={() => void stackAction(() => send("/api/v1/stacks", "POST", { nodeIds: [...picked] }), "Stacked.")}
          >
            Stack
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!mineOnly || !picked.size || busy}
            onClick={() => (inStacks.length ? setTrashing(true) : void trashPicked(false))}
          >
            Move to trash
          </Button>
          <Button variant="outline" size="sm" disabled={!mineOnly} onClick={() => setShifting(true)}>
            Adjust date
          </Button>
          <Button variant="outline" size="sm" disabled={!mineOnly} onClick={() => setLocating(true)}>
            Set location
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setPicked(null)}>
            Cancel
          </Button>
        </div>
      )}
      <TrashStackDialog
        open={trashing}
        all={stackTotal}
        picked={picked?.size ?? 0}
        onChoose={(all) => void trashPicked(all)}
        onClose={() => setTrashing(false)}
      />
      <ShiftDialog
        open={shifting}
        count={picked?.size ?? 0}
        onClose={() => setShifting(false)}
        onSave={(m) => changeMeta({ ids: [...picked!], shiftMinutes: m }, "Dates changed.")}
      />
      <LocationDialog
        open={locating}
        start={null}
        count={picked?.size ?? 0}
        onClose={() => setLocating(false)}
        onSave={(at) => changeMeta({ ids: [...picked!], ...(at ?? { clearLocation: true }) }, at ? "Location set." : "Location cleared.")}
      />
      {person && (
        <PersonPicker
          open={moving}
          onClose={() => setMoving(false)}
          title={`Move ${picked?.size ?? 0} ${picked?.size === 1 ? "photo" : "photos"} to…`}
          description={`These photos' faces leave ${person.name ?? "this person"} and join the person you pick.`}
          exclude={person.id}
          newLabel="A new person"
          onPick={(to) => void fix((ids) => moveFaces(person.id, ids, to), "Moved.")}
        />
      )}
      {slides && (
        <Slideshow
          slides={stills.map((p) => ({ id: p.id, item: p }))}
          onClose={() => setSlides(false)}
        />
      )}
    </div>
  )
}
