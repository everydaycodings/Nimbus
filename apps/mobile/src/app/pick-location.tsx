import { router } from "expo-router"
import { ArrowLeft } from "phosphor-react-native"
import { useMemo, useState } from "react"
import { View } from "react-native"

import { useSnack } from "@/components/snackbar"
import { Bar, Button, Field, IconButton, Spinner, Text } from "@/components/ui"
import { useInstance } from "@/lib/files"
import { loadMaps, mapsAvailable } from "@/lib/maps"
import { pickSession, usePhotoMeta } from "@/lib/photo-meta"
import { c } from "@/lib/theme"

type At = { lat: number; lng: number }

const num = (v: string, max: number) => {
  const n = Number(v)
  return v.trim() !== "" && Number.isFinite(n) && Math.abs(n) <= max ? n : null
}

// Tap the map to place the pin (or type the numbers), then Save; Clear removes the location.
function PinMap({ at, style, onPick }: { at: At | null; style: string; onPick: (p: At) => void }) {
  // Only reached when the native module is there, so the library is safe to load.
  const { Map: MapView, Camera, GeoJSONSource, Layer } = loadMaps()
  const data = useMemo(
    () => ({
      type: "FeatureCollection" as const,
      features: at ? [{ type: "Feature" as const, properties: {}, geometry: { type: "Point" as const, coordinates: [at.lng, at.lat] } }] : [],
    }),
    [at]
  )
  const start = useMemo(() => (at ? { center: [at.lng, at.lat] as [number, number], zoom: 10 } : { center: [0, 20] as [number, number], zoom: 1 }), []) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <View style={{ flex: 1 }} accessibilityLabel="Map: tap to place the pin">
      <MapView mapStyle={style} style={{ flex: 1 }} compass={false} onPress={(e) => onPick({ lat: e.nativeEvent.lngLat[1], lng: e.nativeEvent.lngLat[0] })}>
        <Camera initialViewState={start} />
        <GeoJSONSource id="pin" data={data}>
          <Layer id="pin-dot" type="circle" paint={{ "circle-color": c.brand, "circle-radius": 9, "circle-stroke-width": 3, "circle-stroke-color": "#ffffff" }} />
        </GeoJSONSource>
      </MapView>
    </View>
  )
}

export default function PickLocation() {
  const session = pickSession()
  const apply = usePhotoMeta()
  const snack = useSnack()
  const instance = useInstance()
  const [at, setAt] = useState<At | null>(session?.start ?? null)
  const [text, setText] = useState({ lat: session?.start?.lat.toFixed(5) ?? "", lng: session?.start?.lng.toFixed(5) ?? "" })
  const [busy, setBusy] = useState(false)
  const style = instance.data?.map?.styleUrl
  const count = session?.ids.length ?? 0

  if (!session) return <Spinner />
  const typed = (t: typeof text) => {
    setText(t)
    const lat = num(t.lat, 90)
    const lng = num(t.lng, 180)
    setAt(lat !== null && lng !== null ? { lat, lng } : null)
  }
  const save = async (to: At | null) => {
    setBusy(true)
    const ok = await apply(session.ids, to ?? { clearLocation: true })
    setBusy(false)
    if (!ok) return
    snack({ text: to ? "Location set." : "Location cleared." })
    router.back()
  }

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      <Bar>
        <IconButton icon={ArrowLeft} label="Back" onPress={() => router.back()} />
        <Text variant="title" numberOfLines={1} accessibilityRole="header" style={{ flex: 1 }}>{count > 1 ? `Set location of ${count} photos` : "Edit location"}</Text>
      </Bar>
      {mapsAvailable && style ? <PinMap at={at} style={style} onPick={(p) => (setAt(p), setText({ lat: p.lat.toFixed(5), lng: p.lng.toFixed(5) }))} /> : (
        <Text variant="bodySmall" color={c.mutedForeground} style={{ padding: 16 }}>
          {mapsAvailable ? "The map is turned off on this server." : "The map needs the full Nimbus app, not Expo Go."} Type the coordinates instead.
        </Text>
      )}
      <View style={{ padding: 16, gap: 12 }}>
        <View style={{ flexDirection: "row", gap: 12 }}>
          <View style={{ flex: 1 }}><Field label="Latitude" keyboardType="numbers-and-punctuation" value={text.lat} onChangeText={(v) => typed({ ...text, lat: v })} /></View>
          <View style={{ flex: 1 }}><Field label="Longitude" keyboardType="numbers-and-punctuation" value={text.lng} onChangeText={(v) => typed({ ...text, lng: v })} /></View>
        </View>
        <View style={{ flexDirection: "row", gap: 12 }}>
          <View style={{ flex: 1 }}><Button variant="outlined" label="Clear location" disabled={busy} onPress={() => save(null)} /></View>
          <View style={{ flex: 1 }}><Button label="Save" busy={busy} disabled={!at} onPress={() => at && save(at)} /></View>
        </View>
      </View>
    </View>
  )
}
