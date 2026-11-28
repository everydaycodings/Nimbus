import { VideoView, useVideoPlayer } from "expo-video"
import { useEffect, useState, type ComponentProps } from "react"

import { useApi } from "@/lib/files"
import { liveUrl } from "@/lib/live"

// A Live Photo's clip, muted, over the photo it belongs to (the same box as the picture). It plays from the start
// whenever `run` goes up, and fades out when it ends, back to the still. `onEnd` tells the parent it is over.
export function LiveClip({
  id,
  run,
  contentFit,
  style,
  onEnd,
}: {
  id: string
  run: number
  contentFit: "cover" | "contain"
  style: ComponentProps<typeof VideoView>["style"]
  onEnd?: () => void
}) {
  const api = useApi()
  const [url, setUrl] = useState<string | null>(null)
  const [on, setOn] = useState(false)
  const player = useVideoPlayer(null, (p) => {
    p.muted = true
    p.loop = false
  })
  useEffect(() => {
    let live = true
    void liveUrl(api, id).then((u) => live && setUrl(u))
    return () => {
      live = false
    }
  }, [api, id])
  useEffect(() => {
    const a = player.addListener("playingChange", ({ isPlaying }) => isPlaying && setOn(true))
    const b = player.addListener("playToEnd", () => {
      setOn(false)
      onEnd?.()
    })
    return () => {
      a.remove()
      b.remove()
    }
  }, [player, onEnd])
  useEffect(() => {
    if (url) player.replace({ uri: url })
  }, [url, player])
  useEffect(() => {
    if (!url || run < 1) return
    player.currentTime = 0
    player.play()
  }, [url, run, player])
  if (!url) return null
  return (
    <VideoView
      player={player}
      nativeControls={false}
      allowsPictureInPicture={false}
      surfaceType="textureView"
      contentFit={contentFit}
      pointerEvents="none"
      importantForAccessibility="no-hide-descendants"
      style={[style, { opacity: on ? 1 : 0 }]}
    />
  )
}
