import type { PhotoItem, StackResponse } from "@nimbus/shared/api"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Image } from "expo-image"
import { router } from "expo-router"
import { useState } from "react"
import { FlatList, Pressable, View } from "react-native"

import { useSnack } from "@/components/snackbar"
import { Button, Text } from "@/components/ui"
import { errorText } from "@/lib/api"
import { useApi } from "@/lib/files"
import { thumbSource } from "@/lib/photos"
import { c, radius } from "@/lib/theme"

export const STRIP_H = 88
const THUMB = 56

// The photos of the stack being viewed, along the bottom of the viewer: tap one to see it, make it the cover, or
// take the stack apart (then the viewer closes, as the timeline has changed under it).
export function StackStrip({ stackId, shownId, bottom, onShow }: { stackId: string; shownId: string; bottom: number; onShow: (item: PhotoItem) => void }) {
  const api = useApi()
  const snack = useSnack()
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const stack = useQuery({ queryKey: [api.id, "stack", stackId], queryFn: () => api.get<StackResponse>(`/stacks/${stackId}`) })
  if (!stack.data) return null
  const { items, cover } = stack.data
  const change = async (task: () => Promise<unknown>, done: string) => {
    setBusy(true)
    try {
      await task()
      await client.invalidateQueries({ queryKey: [api.id] })
      snack({ text: done })
      router.back()
    } catch (e) {
      snack({ text: errorText(e), error: true })
      setBusy(false)
    }
  }
  return (
    <View style={{ position: "absolute", left: 0, right: 0, bottom, height: STRIP_H, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 12, paddingRight: 8, backgroundColor: "rgba(0,0,0,0.78)" }} accessibilityLabel="Photos in this stack">
      <FlatList
        horizontal
        data={items}
        keyExtractor={(p) => p.id}
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ gap: 6, alignItems: "center" }}
        style={{ flex: 1 }}
        renderItem={({ item: p, index }) => (
          <Pressable
            onPress={() => onShow(p)}
            accessibilityRole="button"
            accessibilityLabel={`${p.name}, ${index + 1} of ${items.length}${p.id === cover ? ", cover" : ""}`}
            accessibilityState={{ selected: p.id === shownId }}
            style={{ width: THUMB, height: THUMB, borderRadius: radius.control, overflow: "hidden", backgroundColor: c.card, borderWidth: p.id === shownId ? 2 : 0, borderColor: "#fff", opacity: p.id === shownId ? 1 : 0.7 }}
          >
            {p.thumb ? <Image source={thumbSource(api.account, p)} style={{ width: THUMB, height: THUMB }} contentFit="cover" recyclingKey={p.id} accessibilityIgnoresInvertColors /> : null}
            {p.id === cover && (
              <View style={{ position: "absolute", left: 0, bottom: 0, paddingHorizontal: 4, backgroundColor: "rgba(0,0,0,0.7)" }}>
                <Text variant="caption" color="#fff">Cover</Text>
              </View>
            )}
          </Pressable>
        )}
      />
      {stack.data.mine !== false && (
        <View style={{ gap: 2 }}>
          <Button variant="text" label="Make cover" disabled={busy || shownId === cover} onPress={() => change(() => api.patch(`/stacks/${stackId}`, { coverNodeId: shownId }), "Cover changed.")} />
          <Button variant="text" label="Unstack" disabled={busy} onPress={() => change(() => api.del(`/stacks/${stackId}`), "Stack taken apart.")} />
        </View>
      )}
    </View>
  )
}
