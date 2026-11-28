import type { PhotoItem } from "@nimbus/shared/api"
import { type MonthCount, monthAt, monthLayout, monthTitle } from "@nimbus/shared/photos"
import { router } from "expo-router"
import { CheckSquare, GridFour, MapPin, Slideshow, SlidersHorizontal, SquaresFour, Star } from "phosphor-react-native"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { FlatList, RefreshControl, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native"
import { Gesture, GestureDetector } from "react-native-gesture-handler"
import Animated, { runOnJS, useAnimatedStyle, useSharedValue } from "react-native-reanimated"

import { MemoriesStrip, STRIP_H } from "@/components/memories-strip"
import { PEOPLE_H, PeopleRow } from "@/components/people-ui"
import { PhotoChips } from "@/components/photo-chips"
import { RatingFilterSheet, ShiftSheet } from "@/components/photo-meta-ui"
import { PhotoSettings } from "@/components/photo-settings"
import { usePhotoSheet } from "@/components/photo-sheets"
import { GAP, PhotoTile } from "@/components/photo-grid"
import { StackTrashDialog } from "@/components/stack-trash"
import { useSnack } from "@/components/snackbar"
import { Bar, Button, IconButton, Spinner, Text } from "@/components/ui"
import { errorText } from "@/lib/api"
import { useApi, useFileActions } from "@/lib/files"
import { pickLocation, usePhotoMeta } from "@/lib/photo-meta"
import { photoRows, type PhotoRow } from "@/lib/photo-rows"
import { localDate, useMemories, usePhotoMonths, usePhotos } from "@/lib/photos"
import { useAi, usePeople } from "@/lib/people"
import { openPreview } from "@/lib/preview-session"
import { usePrefs } from "@/lib/prefs"
import { c, radius } from "@/lib/theme"

// Tiles per row on a phone; a tablet's wide list gets twice as many.
const LEVELS = [3, 5, 7]
const MONTH_H = 48
const HANDLE_H = 44
const LONG = new Date(0)

type ListRow = PhotoRow | { type: "lead"; key: string; month: string }

// The row at a scroll offset, by bisecting the running offsets.
function rowAt(layout: { offset: number }[], y: number) {
  let lo = 0
  let hi = layout.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (layout[mid].offset <= y) lo = mid
    else hi = mid - 1
  }
  return lo
}

// A strip along the right edge: drag it to jump through the library, with the month you are at. With the
// server's month counts the handle is spread by photos per month, so it works before every page has loaded:
// a month not loaded yet scrolls to the end of what is, and lands on the month once its page arrives.
// The wait for a month gives up when the user drags the list (`cancel` changes), a page fails, or after 30 pages.
function FastScroller({ height, total, scrollY, rows, layout, months, cancel, failed, onJump }: { height: number; total: number; scrollY: { value: number }; rows: ListRow[]; layout: { offset: number }[]; months: MonthCount[]; cancel: number; failed: boolean; onJump: (y: number) => void }) {
  const [drag, setDrag] = useState<string | null>(null)
  const dragging = useSharedValue(0)
  const dragAt = useSharedValue(0)
  const pending = useRef<string | null>(null)
  const tries = useRef(0)
  useEffect(() => {
    pending.current = null
  }, [cancel])
  useEffect(() => {
    if (failed) pending.current = null
  }, [failed])
  const span = Math.max(1, total - height)
  const room = Math.max(1, height - HANDLE_H)
  const boxes = useMemo(() => monthLayout(months, 1, 1, 0), [months])
  const all = boxes.length ? boxes[boxes.length - 1].top + boxes[boxes.length - 1].height : 1
  const handle = useAnimatedStyle(() => ({ transform: [{ translateY: (dragging.value ? dragAt.value : Math.max(0, Math.min(1, scrollY.value / span))) * room }] }))
  const jumpTo = (m: string) => {
    const i = rows.findIndex((r) => r.type === "month" && r.month === m)
    pending.current = i < 0 ? m : null
    onJump(i < 0 ? span : layout[i].offset)
  }
  // Pages arriving: keep following until the month's header is there.
  useEffect(() => {
    if (pending.current && ++tries.current <= 30) jumpTo(pending.current)
    else pending.current = null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows])
  const at = (y: number) => {
    const f = Math.max(0, Math.min(1, (y - HANDLE_H / 2) / room))
    dragging.value = 1
    dragAt.value = f
    if (boxes.length >= 2) {
      const m = monthAt(f * all, boxes)!
      setDrag(m)
      jumpTo(m)
    } else {
      onJump(f * span)
      setDrag(rows[rowAt(layout, f * span)]?.month || null)
    }
  }
  return (
    <View
      onStartShouldSetResponder={() => true}
      onMoveShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(e) => {
        pending.current = null
        tries.current = 0
        at(e.nativeEvent.locationY)
      }}
      onResponderMove={(e) => at(e.nativeEvent.locationY)}
      onResponderRelease={() => {
        dragging.value = 0
        setDrag(null)
      }}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel="Scroll through your photos by date"
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(e) => onJump(Math.max(0, Math.min(span, scrollY.value + (e.nativeEvent.actionName === "increment" ? 1 : -1) * height)))}
      style={{ position: "absolute", right: 0, top: 0, bottom: 0, width: 32 }}
    >
      <Animated.View pointerEvents="none" style={[{ position: "absolute", right: 4, top: 0, width: drag === null ? 4 : 6, height: HANDLE_H, borderRadius: 3, backgroundColor: drag === null ? "rgba(255,255,255,0.35)" : c.brand }, handle]}>
        {drag && (
          // A wide box of its own: inside the 6px handle the pill would get no room for its text.
          <View style={{ position: "absolute", right: 16, top: 6, width: 240, alignItems: "flex-end" }}>
            <View style={{ paddingHorizontal: 12, paddingVertical: 6, borderRadius: radius.pill, backgroundColor: c.muted, borderWidth: 1, borderColor: c.border }}>
              <Text variant="label" numberOfLines={1}>{monthTitle(drag, LONG)}</Text>
            </View>
          </View>
        )}
      </Animated.View>
    </View>
  )
}

export default function Photos() {
  const { account, id } = useApi()
  const [prefs, setPrefs] = usePrefs(id)
  // Rating filter / best-rated sort (mine only) and picking photos to change their date or place.
  const [filter, setFilter] = useState({ min: 0, byRating: false })
  const filtered = filter.min > 0 || filter.byRating
  const [rating, setRating] = useState(false)
  const [picked, setPicked] = useState<Set<string> | null>(null)
  const [shifting, setShifting] = useState(false)
  const applyMeta = usePhotoMeta()
  // Stack the picked photos, or move them to the trash (a Live Photo's video goes too; stacks ask first).
  const api = useApi()
  const actions = useFileActions()
  const snack = useSnack()
  const [trashAsk, setTrashAsk] = useState<PhotoItem[] | null>(null)
  const photos = usePhotos(filter)
  const months = usePhotoMonths().data
  const counts = useMemo(() => (!filtered && months && months.length >= 2 ? new Map(months.map((x) => [x.m, x.n])) : undefined), [months, filtered])
  const sheets = usePhotoSheet()
  const [box, setBox] = useState({ w: 0, h: 0 })
  // Bumped when the user drags the list, so a scroller jump still waiting for its month gives up.
  const [userDrags, setUserDrags] = useState(0)
  const [refreshing, setRefreshing] = useState(false)
  const list = useRef<FlatList<ListRow>>(null)
  const [settings, setSettings] = useState(false)
  const scrollY = useSharedValue(0)

  const level = Math.max(0, LEVELS.indexOf(prefs.photoColumns ?? LEVELS[0]))
  const perRow = LEVELS[level] * (box.w >= 560 ? 2 : 1)
  const size = Math.floor((box.w - GAP * (perRow - 1)) / perRow)
  const date = useMemo(() => localDate(), [])
  const memories = useMemories(date)
  const years = memories.data?.years.filter((y) => y.items.length) ?? []
  const withPeople = memories.data?.people?.filter((m) => m.items.length) ?? []
  const ai = useAi()
  const people = usePeople(false, ai.faces && ai.facesOn)
  const named = people.data?.people.filter((p) => p.name) ?? []
  const cards = years.length > 0 || withPeople.length > 0
  const leadH = filtered ? 0 : (cards ? STRIP_H : 0) + (named.length ? PEOPLE_H : 0)
  // The On this day strip and the People row are the list's first row, so the fast scroller's offsets still add up.
  const rows = useMemo<ListRow[]>(() => {
    const body = photoRows(photos.items, perRow, new Date(), counts, filter.byRating)
    return leadH && !filtered ? [{ type: "lead", key: "lead", month: "" }, ...body] : body
  }, [photos.items, perRow, leadH, counts, filter.byRating, filtered])
  const layout = useMemo(
    () =>
      rows.reduce<{ length: number; offset: number }[]>((all, r) => {
        const last = all[all.length - 1]
        all.push({ length: r.type === "lead" ? leadH : r.type === "month" ? MONTH_H : size + GAP, offset: last ? last.offset + last.length : 0 })
        return all
      }, []),
    [rows, size, leadH]
  )
  const total = layout.length ? layout[layout.length - 1].offset + layout[layout.length - 1].length : 0

  // Pinch in for bigger photos, out for more of them; the button does the same one step at a time.
  const step = useCallback(
    (by: number) => setPrefs({ photoColumns: LEVELS[Math.max(0, Math.min(LEVELS.length - 1, level + by))] }),
    [level, setPrefs]
  )
  const pinch = Gesture.Pinch().onEnd((e) => {
    if (e.scale > 1.2) runOnJS(step)(-1)
    else if (e.scale < 0.83) runOnJS(step)(1)
  })

  const { items, hasNextPage, fetchNextPage } = photos
  const open = useCallback(
    (index: number) =>
      openPreview({
        items,
        index,
        role: "owner",
        more: async () => {
          if (!hasNextPage) return null
          const next = await fetchNextPage()
          return next.data?.pages.flatMap((p) => p.items) ?? null
        },
      }),
    [items, hasNextPage, fetchNextPage]
  )

  const pickedItems = picked ? photos.items.filter((p) => picked.has(p.id)) : []
  const stackPicked = async () => {
    try {
      await api.post("/stacks", { nodeIds: [...picked!] })
      setPicked(null)
      actions.refresh()
      snack({ text: "Stacked." })
    } catch (e) {
      snack({ text: errorText(e), error: true })
    }
  }
  const trashPicked = (all?: boolean) => {
    void actions.trash(pickedItems, { photos: true, all })
    setPicked(null)
  }

  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollY.value = e.nativeEvent.contentOffset.y
  }
  const onLayout = (e: LayoutChangeEvent) => setBox({ w: e.nativeEvent.layout.width, h: e.nativeEvent.layout.height })
  const refresh = async () => {
    setRefreshing(true)
    await photos.refetch().catch(() => {})
    setRefreshing(false)
  }

  const header = (
    <>
      <Bar>
        <View style={{ flex: 1, paddingLeft: 12 }}>
          <Text variant="title" numberOfLines={1} accessibilityRole="header">Photos</Text>
          {photos.total > 0 && (
            <Text variant="caption" color={c.mutedForeground} style={{ fontVariant: ["tabular-nums"] }}>
              {photos.total.toLocaleString()} photos and videos
            </Text>
          )}
        </View>
        <IconButton icon={Star} label={filtered ? "Rating filter, on" : "Rating filter"} color={filtered ? c.brand : c.foreground} onPress={() => setRating(true)} />
        <IconButton icon={SlidersHorizontal} label="Photo settings" onPress={() => setSettings(true)} />
        {photos.items.length > 0 && (
          <>
            <IconButton icon={CheckSquare} label={picked ? "Cancel selecting" : "Select photos"} color={picked ? c.brand : c.foreground} onPress={() => setPicked(picked ? null : new Set())} />
            <IconButton icon={level === 0 ? SquaresFour : GridFour} label={`Grid size, ${perRow} per row. Change`} onPress={() => setPrefs({ photoColumns: LEVELS[(level + 1) % LEVELS.length] })} />
            <IconButton icon={Slideshow} label="Slideshow" onPress={() => router.push({ pathname: "/slideshow", params: { source: "photos" } })} />
          </>
        )}
      </Bar>
      <PhotoChips />
      {settings && <PhotoSettings onClose={() => setSettings(false)} />}
      {rating && <RatingFilterSheet min={filter.min} byRating={filter.byRating} onChange={setFilter} onClose={() => setRating(false)} />}
      {shifting && picked && <ShiftSheet count={picked.size} onClose={() => setShifting(false)} onSave={async (m) => {
        const ok = await applyMeta([...picked], { shiftMinutes: m })
        if (ok) setPicked(null)
        return ok
      }} />}
      {sheets.element}
    </>
  )

  if (photos.isPending)
    return (
      <View style={{ flex: 1 }}>
        {header}
        <Spinner />
      </View>
    )
  if (photos.isError && !photos.items.length)
    return (
      <View style={{ flex: 1 }}>
        {header}
        <View style={{ alignItems: "center", padding: 24, gap: 12 }}>
          <Text variant="bodySmall" color={c.mutedForeground} style={{ textAlign: "center" }}>{(photos.error as Error).message}</Text>
          <Button variant="outlined" label="Try again" busy={photos.isFetching} onPress={() => photos.refetch()} />
        </View>
      </View>
    )
  if (!photos.items.length)
    return (
      <View style={{ flex: 1 }}>
        {header}
        <View style={{ alignItems: "center", paddingVertical: 64, paddingHorizontal: 24, gap: 8 }}>
          <Text variant="titleSmall" style={{ textAlign: "center" }}>No photos yet</Text>
          <Text variant="bodySmall" color={c.mutedForeground} style={{ textAlign: "center" }}>
            Photos and videos you upload or back up show up here, newest first. Vaults and Trash are left out.
          </Text>
        </View>
      </View>
    )

  return (
    <View style={{ flex: 1, backgroundColor: c.background }}>
      {header}
      <GestureDetector gesture={pinch}>
        <View style={{ flex: 1 }} onLayout={onLayout}>
          {box.w > 0 && (
            <FlatList
              ref={list}
              data={rows}
              keyExtractor={(r) => r.key}
              getItemLayout={(_, i) => ({ ...layout[i], index: i })}
              onScroll={onScroll}
              onScrollBeginDrag={() => setUserDrags((n) => n + 1)}
              scrollEventThrottle={16}
              initialNumToRender={12}
              windowSize={7}
              removeClippedSubviews
              contentContainerStyle={{ paddingBottom: 16 }}
              refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} colors={[c.foreground]} progressBackgroundColor={c.muted} />}
              renderItem={({ item: r }) =>
                r.type === "lead" ? (
                  <View>
                    {cards && <MemoriesStrip date={date} years={years} people={withPeople} />}
                    {named.length > 0 && <PeopleRow people={named} />}
                  </View>
                ) : r.type === "month" ? (
                  <View style={{ height: MONTH_H, justifyContent: "flex-end", paddingHorizontal: 16, paddingBottom: 8 }}>
                    <Text variant="titleSmall" accessibilityRole="header">{r.title}</Text>
                  </View>
                ) : (
                  <View style={{ flexDirection: "row", gap: GAP, marginBottom: GAP, height: size }}>
                    {r.items.map((p, i) => (
                      <PhotoTile
                        key={p.id}
                        photo={p}
                        size={size}
                        account={account}
                        selected={picked ? picked.has(p.id) : undefined}
                        onPress={() =>
                          picked
                            ? setPicked((have) => {
                                const next = new Set(have)
                                if (!next.delete(p.id)) next.add(p.id)
                                return next
                              })
                            : open(r.start + i)
                        }
                        onLongPress={() => (picked ? undefined : sheets.show(p))}
                      />
                    ))}
                  </View>
                )
              }
            />
          )}
          {picked && (
            <View style={{ position: "absolute", left: 12, right: 12, bottom: 12, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, padding: 8, borderRadius: radius.sheet, backgroundColor: c.muted, borderWidth: 1, borderColor: c.border }}>
              <Text variant="label" style={{ flex: 1, paddingLeft: 8, fontVariant: ["tabular-nums"] }}>{picked.size ? `${picked.size} selected` : "Pick photos"}</Text>
              <Button variant="outlined" label="Stack" disabled={picked.size < 2 || pickedItems.some((p) => p.fromPartner)} onPress={stackPicked} />
              <Button variant="outlined" label="Trash" disabled={!picked.size || pickedItems.some((p) => p.fromPartner)} onPress={() => (pickedItems.some((p) => p.stackId) ? setTrashAsk(pickedItems) : trashPicked())} />
              <Button variant="outlined" label="Adjust date" disabled={!picked.size || [...picked].some((id) => photos.items.find((p) => p.id === id)?.fromPartner)} onPress={() => setShifting(true)} />
              <Button variant="outlined" label="Set location" icon={<MapPin size={18} color={c.foreground} />} disabled={!picked.size || [...picked].some((id) => photos.items.find((p) => p.id === id)?.fromPartner)} onPress={() => pickLocation([...picked])} />
            </View>
          )}
          {trashAsk && <StackTrashDialog items={trashAsk} onChoose={trashPicked} onClose={() => setTrashAsk(null)} />}
          {total > box.h * 2 && <FastScroller height={box.h} total={total} scrollY={scrollY} rows={rows} layout={layout} months={counts ? months! : []} cancel={userDrags} failed={photos.isError} onJump={(y) => list.current?.scrollToOffset({ offset: y, animated: false })} />}
        </View>
      </GestureDetector>
    </View>
  )
}
