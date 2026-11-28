import { TZ_OFFSETS, offsetLabel } from "@nimbus/shared/photo-meta"
import { DateTimePickerAndroid } from "@react-native-community/datetimepicker"
import { Star } from "phosphor-react-native"
import { useState } from "react"
import { Pressable, View } from "react-native"

import { Sheet, SheetRow } from "@/components/sheet"
import { Button, Field, Text } from "@/components/ui"
import { c } from "@/lib/theme"

const pad = (n: number) => String(n).padStart(2, "0")

// Five stars, each a 48 dp target. Tapping the current rating clears it.
export function Stars({ value, onChange }: { value: number | null; onChange: (n: number) => void }) {
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Rating" style={{ flexDirection: "row", marginLeft: -8 }}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Pressable
          key={n}
          accessibilityRole="radio"
          accessibilityState={{ checked: value === n }}
          accessibilityLabel={`${n} ${n === 1 ? "star" : "stars"}`}
          android_ripple={{ color: c.ripple, borderless: true, radius: 24 }}
          onPress={() => onChange(value === n ? 0 : n)}
          style={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
        >
          <Star size={26} weight={n <= (value ?? 0) ? "fill" : "regular"} color={n <= (value ?? 0) ? c.foreground : c.mutedForeground} />
        </Pressable>
      ))}
    </View>
  )
}

// Rating filter and sort for the Photos tab.
export function RatingFilterSheet({ min, byRating, onChange, onClose }: { min: number; byRating: boolean; onChange: (f: { min: number; byRating: boolean }) => void; onClose: () => void }) {
  return (
    <Sheet onClose={onClose} header={<Text variant="titleSmall" accessibilityRole="header" style={{ paddingHorizontal: 20, paddingBottom: 8 }}>Rating</Text>}>
      {[0, 1, 2, 3, 4, 5].map((n) => (
        <SheetRow key={n} label={n ? `${n}+ ${n === 1 ? "star" : "stars"}` : "Any rating"} selected={n === min} trailing={n === min ? <Text color={c.brand}>Selected</Text> : undefined} onPress={() => onChange({ min: n, byRating })} />
      ))}
      <SheetRow label={byRating ? "Sorted: best rated first" : "Sorted: newest first"} detail="Tap to change the order" onPress={() => onChange({ min, byRating: !byRating })} />
    </Sheet>
  )
}

// A stored taken time is a wall-clock time written as UTC: the picker's local fields are those digits.
const toLocal = (iso: string) => new Date(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10), +iso.slice(11, 13), +iso.slice(14, 16))
const toIso = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00.000Z`

// Date and time (the system pickers) and the zone the picture was taken in.
export function EditDateSheet({
  takenAt,
  tzOffset,
  onClose,
  onSave,
}: {
  takenAt: string | null
  tzOffset: number | null
  onClose: () => void
  onSave: (v: { takenAt: string; tzOffset?: number }) => Promise<boolean>
}) {
  const [when, setWhen] = useState(() => (takenAt ? toLocal(takenAt) : new Date()))
  const [tz, setTz] = useState<number | null>(tzOffset)
  const [zones, setZones] = useState(false)
  const [busy, setBusy] = useState(false)
  const pick = (mode: "date" | "time") =>
    DateTimePickerAndroid.open({ mode, is24Hour: true, value: when, onValueChange: (_, d) => d && setWhen(d) })
  const list = tz !== null && !TZ_OFFSETS.includes(tz) ? [...TZ_OFFSETS, tz].sort((a, b) => a - b) : TZ_OFFSETS
  return (
    <Sheet
      onClose={onClose}
      header={<Text variant="titleSmall" accessibilityRole="header" style={{ paddingHorizontal: 20, paddingBottom: 8 }}>Edit date and time</Text>}
      footer={
        <View style={{ paddingHorizontal: 20, paddingTop: 8 }}>
          <Button
            label="Save"
            busy={busy}
            onPress={async () => {
              setBusy(true)
              const ok = await onSave({ takenAt: toIso(when), ...(tz !== null && { tzOffset: tz }) })
              setBusy(false)
              if (ok) onClose()
            }}
          />
        </View>
      }
    >
      <SheetRow stay label="Date" detail={when.toLocaleDateString(undefined, { dateStyle: "long" })} onPress={() => pick("date")} />
      <SheetRow stay label="Time" detail={`${pad(when.getHours())}:${pad(when.getMinutes())}`} onPress={() => pick("time")} />
      <SheetRow stay label="Time zone" detail={tz === null ? "Not set" : `UTC${offsetLabel(tz)}`} onPress={() => setZones((z) => !z)} />
      {zones &&
        list.map((z) => (
          <SheetRow
            key={z}
            stay
            selected={z === tz}
            label={`UTC${offsetLabel(z)}`}
            trailing={z === tz ? <Text color={c.brand}>Selected</Text> : undefined}
            onPress={() => (setTz(z), setZones(false))}
          />
        ))}
    </Sheet>
  )
}

// Moves the time of the chosen photos by hours or days (a camera clock that was off).
export function ShiftSheet({ count, onClose, onSave }: { count: number; onClose: () => void; onSave: (minutes: number) => Promise<boolean> }) {
  const [amount, setAmount] = useState("1")
  const [days, setDays] = useState(false)
  const [earlier, setEarlier] = useState(false)
  const [busy, setBusy] = useState(false)
  const n = Math.round(Number(amount))
  const ok = Number.isFinite(n) && n >= 1
  return (
    <Sheet
      onClose={onClose}
      header={<Text variant="titleSmall" accessibilityRole="header" style={{ paddingHorizontal: 20, paddingBottom: 8 }}>Adjust date of {count} {count === 1 ? "photo" : "photos"}</Text>}
    >
      <View style={{ paddingHorizontal: 20, paddingBottom: 16, gap: 12 }}>
        <Field label="Amount" keyboardType="number-pad" value={amount} onChangeText={setAmount} />
        <View style={{ flexDirection: "row", gap: 8 }}>
          <View style={{ flex: 1 }}><Button variant={days ? "outlined" : "filled"} label="Hours" onPress={() => setDays(false)} /></View>
          <View style={{ flex: 1 }}><Button variant={days ? "filled" : "outlined"} label="Days" onPress={() => setDays(true)} /></View>
        </View>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <View style={{ flex: 1 }}><Button variant={earlier ? "filled" : "outlined"} label="Earlier" onPress={() => setEarlier(true)} /></View>
          <View style={{ flex: 1 }}><Button variant={earlier ? "outlined" : "filled"} label="Later" onPress={() => setEarlier(false)} /></View>
        </View>
        <Text variant="caption" color={c.mutedForeground}>Their time zone is left as it is.</Text>
        <Button
          label="Move"
          busy={busy}
          disabled={!ok}
          onPress={async () => {
            setBusy(true)
            const done = await onSave((earlier ? -1 : 1) * n * (days ? 1440 : 60))
            setBusy(false)
            if (done) onClose()
          }}
        />
      </View>
    </Sheet>
  )
}
