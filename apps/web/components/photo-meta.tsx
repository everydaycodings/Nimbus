"use client"

import { Dialog } from "@base-ui/react/dialog"
import { StarIcon } from "@phosphor-icons/react"
import "maplibre-gl/dist/maplibre-gl.css"
import type { Map as MapLibre, Marker } from "maplibre-gl"
import { useEffect, useRef, useState } from "react"

import { getMapStyle } from "@/app/(app)/photo-actions"
import { DIALOG_BACKDROP, DIALOG_POPUP } from "@/components/overlay-styles"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { TZ_OFFSETS, fromLocalInput, offsetLabel, toLocalInput } from "@nimbus/shared/photo-meta"
import { cn } from "@/lib/utils"

const FIELD = "h-9 w-full rounded-md border bg-background px-2 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"

// Five stars you can click or arrow through. Pressing the current rating clears it.
export function Stars({ value, onChange, disabled }: { value: number | null; onChange: (n: number) => void; disabled?: boolean }) {
  return (
    <div role="radiogroup" aria-label="Rating" className="flex items-center gap-0.5">
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          role="radio"
          aria-checked={value === n}
          aria-label={`${n} ${n === 1 ? "star" : "stars"}`}
          disabled={disabled}
          // Only one star is a tab stop; the arrow keys move the rating.
          tabIndex={n === (value || 1) ? 0 : -1}
          onClick={() => onChange(value === n ? 0 : n)}
          onKeyDown={(e) => {
            const d = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0
            if (!d) return
            e.preventDefault()
            const next = Math.min(5, Math.max(1, (value || 0) + d))
            onChange(next)
            ;(e.currentTarget.parentElement?.children[next - 1] as HTMLElement | undefined)?.focus()
          }}
          className="grid size-7 place-items-center rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:opacity-50"
        >
          <StarIcon weight={n <= (value ?? 0) ? "fill" : "regular"} className={cn("size-4", n <= (value ?? 0) ? "text-foreground" : "text-muted-foreground")} />
        </button>
      ))}
    </div>
  )
}

function Shell({ open, title, onClose, children, wide }: { open: boolean; title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className={DIALOG_BACKDROP} />
        <Dialog.Popup className={cn(DIALOG_POPUP, wide && "max-w-xl")}>
          <Dialog.Title className="text-base font-semibold">{title}</Dialog.Title>
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}

const Buttons = ({ onClose, busy, can = true, save = "Save", extra }: { onClose: () => void; busy: boolean; can?: boolean; save?: string; extra?: React.ReactNode }) => (
  <div className="flex items-center justify-end gap-2">
    {extra && <span className="mr-auto">{extra}</span>}
    <Button type="button" variant="ghost" onClick={onClose}>
      Cancel
    </Button>
    <Button type="submit" disabled={busy || !can}>
      {save}
    </Button>
  </div>
)

// Date and time (a native picker) and the time zone the picture was taken in.
export function EditDateDialog({
  open,
  takenAt,
  tzOffset,
  onClose,
  onSave,
}: {
  open: boolean
  takenAt: string | null
  tzOffset: number | null
  onClose: () => void
  onSave: (v: { takenAt: string; tzOffset: number | null }) => Promise<void>
}) {
  const [when, setWhen] = useState("")
  const [tz, setTz] = useState("")
  const [busy, setBusy] = useState(false)
  const [was, setWas] = useState(open)
  if (open !== was) {
    setWas(open)
    if (open) {
      setWhen(takenAt ? toLocalInput(takenAt) : "")
      setTz(tzOffset === null ? "" : String(tzOffset))
    }
  }
  const zones = tzOffset !== null && !TZ_OFFSETS.includes(tzOffset) ? [...TZ_OFFSETS, tzOffset].sort((a, b) => a - b) : TZ_OFFSETS
  return (
    <Shell open={open} title="Edit date and time" onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault()
          setBusy(true)
          await onSave({ takenAt: fromLocalInput(when), tzOffset: tz === "" ? null : Number(tz) })
          setBusy(false)
        }}
      >
        <label className="grid gap-1.5 text-sm">
          Date and time
          <input type="datetime-local" required value={when} onChange={(e) => setWhen(e.target.value)} className={FIELD} />
        </label>
        <label className="grid gap-1.5 text-sm">
          Time zone
          <select value={tz} onChange={(e) => setTz(e.target.value)} className={FIELD}>
            <option value="">Not set</option>
            {zones.map((z) => (
              <option key={z} value={z}>
                UTC{offsetLabel(z)}
              </option>
            ))}
          </select>
        </label>
        <Buttons onClose={onClose} busy={busy} can={Boolean(when)} />
      </form>
    </Shell>
  )
}

// Moves every selected photo's time by some hours or days (a camera clock that was off, a trip in another zone).
export function ShiftDialog({ open, count, onClose, onSave }: { open: boolean; count: number; onClose: () => void; onSave: (minutes: number) => Promise<void> }) {
  const [amount, setAmount] = useState("1")
  const [unit, setUnit] = useState(60)
  const [dir, setDir] = useState(1)
  const [busy, setBusy] = useState(false)
  const n = Math.round(Number(amount))
  return (
    <Shell open={open} title={`Adjust date of ${count} ${count === 1 ? "photo" : "photos"}`} onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault()
          setBusy(true)
          await onSave(dir * n * unit)
          setBusy(false)
        }}
      >
        <div className="grid grid-cols-[1fr_auto_auto] gap-2">
          <Input type="number" min={1} max={9999} aria-label="Amount" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <select aria-label="Unit" value={unit} onChange={(e) => setUnit(Number(e.target.value))} className={FIELD}>
            <option value={60}>hours</option>
            <option value={1440}>days</option>
          </select>
          <select aria-label="Direction" value={dir} onChange={(e) => setDir(Number(e.target.value))} className={FIELD}>
            <option value={1}>later</option>
            <option value={-1}>earlier</option>
          </select>
        </div>
        <p className="text-sm text-muted-foreground">Their time zone is left as it is.</p>
        <Buttons onClose={onClose} busy={busy} can={n >= 1} save="Move" />
      </form>
    </Shell>
  )
}

// Where a photo was taken: click the map or drag the pin. The number fields do the same for the keyboard.
export function LocationDialog({
  open,
  start,
  count = 1,
  onClose,
  onSave,
}: {
  open: boolean
  start: { lat: number; lng: number } | null
  count?: number
  onClose: () => void
  // null: clear the location.
  onSave: (at: { lat: number; lng: number } | null) => Promise<void>
}) {
  const box = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState(start)
  // What the number fields show: the point, or what's typed until both parts make one.
  const [text, setText] = useState({ lat: "", lng: "" })
  const [state, setState] = useState<"loading" | "ready" | "off">("loading")
  const [busy, setBusy] = useState(false)
  const move = useRef<(p: { lat: number; lng: number }) => void>(() => {})
  // A point picked on the map.
  const point = (p: { lat: number; lng: number }) => {
    setAt(p)
    setText({ lat: p.lat.toFixed(5), lng: p.lng.toFixed(5) })
  }
  const [was, setWas] = useState(open)
  if (open !== was) {
    setWas(open)
    if (open) {
      setAt(start)
      setText({ lat: start ? start.lat.toFixed(5) : "", lng: start ? start.lng.toFixed(5) : "" })
      setState("loading")
    }
  }

  useEffect(() => {
    if (!open) return
    let map: MapLibre | undefined
    let marker: Marker | undefined
    let gone = false
    // The dialog's content mounts a moment after `open`; wait for the box.
    const t = setTimeout(async () => {
      const styleUrl = await getMapStyle().catch(() => null)
      if (gone || !box.current) return
      if (!styleUrl) return setState("off")
      try {
        const ml = await import("maplibre-gl")
        if (gone || !box.current) return
        ml.setWorkerUrl(new URL("maplibre-gl/dist/maplibre-gl-worker.mjs", import.meta.url).href)
        map = new ml.Map({
          container: box.current,
          style: styleUrl,
          center: start ? [start.lng, start.lat] : [0, 20],
          zoom: start ? 10 : 1.5,
          attributionControl: { compact: true },
        })
        map.addControl(new ml.NavigationControl({ showCompass: false }), "top-right")
        const m = map
        const put = (p: { lat: number; lng: number }) => {
          if (marker) marker.setLngLat([p.lng, p.lat])
          else {
            marker = new ml.Marker({ draggable: true }).setLngLat([p.lng, p.lat]).addTo(m)
            marker.on("dragend", () => {
              const l = marker!.getLngLat().wrap()
              point({ lat: l.lat, lng: l.lng })
            })
          }
        }
        if (start) put(start)
        move.current = (p) => {
          put(p)
          m.easeTo({ center: [p.lng, p.lat], duration: 300 })
        }
        m.on("click", (e) => {
          const l = e.lngLat.wrap()
          const p = { lat: l.lat, lng: l.lng }
          put(p)
          point(p)
        })
        setState("ready")
      } catch {
        setState("off")
      }
    }, 50)
    return () => {
      gone = true
      clearTimeout(t)
      marker?.remove()
      map?.remove()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const num = (v: string, max: number) => {
    const n = Number(v)
    return v.trim() !== "" && Number.isFinite(n) && Math.abs(n) <= max ? n : null
  }
  const typed = (t: { lat: string; lng: string }) => {
    setText(t)
    const a = num(t.lat, 90)
    const b = num(t.lng, 180)
    if (a !== null && b !== null) {
      setAt({ lat: a, lng: b })
      move.current({ lat: a, lng: b })
    } else setAt(null)
  }
  const save = async (p: { lat: number; lng: number } | null) => {
    setBusy(true)
    await onSave(p)
    setBusy(false)
  }
  return (
    <Shell open={open} title={count > 1 ? `Set location of ${count} photos` : "Edit location"} onClose={onClose} wide>
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          if (at) void save(at)
        }}
      >
        <div className="relative isolate h-72 overflow-hidden rounded-lg border bg-muted/30">
          <div className="absolute inset-0">
            <div ref={box} className="size-full" role="application" aria-label="Map: click to place the pin" />
          </div>
          {state !== "ready" && (
            <p className="absolute inset-0 z-10 grid place-items-center px-6 text-center text-sm text-muted-foreground">
              {state === "loading" ? "Loading the map…" : "The map isn't available. Type the coordinates instead."}
            </p>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <label className="grid gap-1 text-sm">
            Latitude
            <Input
              inputMode="decimal"
              value={text.lat}
              onChange={(e) => typed({ ...text, lat: e.target.value })}
              placeholder="11.41"
            />
          </label>
          <label className="grid gap-1 text-sm">
            Longitude
            <Input
              inputMode="decimal"
              value={text.lng}
              onChange={(e) => typed({ ...text, lng: e.target.value })}
              placeholder="76.69"
            />
          </label>
        </div>
        <Buttons
          onClose={onClose}
          busy={busy}
          can={Boolean(at)}
          extra={
            <Button type="button" variant="outline" disabled={busy} onClick={() => void save(null)}>
              Clear location
            </Button>
          }
        />
      </form>
    </Shell>
  )
}
