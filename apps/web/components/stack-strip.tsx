"use client"

import { Dialog } from "@base-ui/react/dialog"
import { ImageIcon } from "@phosphor-icons/react"

import { DIALOG_BACKDROP, DIALOG_POPUP } from "@/components/overlay-styles"
import { Thumb } from "@/components/thumb"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import type { PhotoItem } from "@nimbus/shared/api"

// The members of the stack being viewed, under the photo: tap one to see it, make it the cover, or take the stack apart
// (only in my own stacks; a partner's is look-only).
export function StackStrip({
  items,
  cover,
  shownId,
  busy,
  mine = true,
  onShow,
  onCover,
  onUnstack,
}: {
  items: PhotoItem[]
  cover: string | null
  shownId: string
  busy: boolean
  mine?: boolean
  onShow: (id: string) => void
  onCover: () => void
  onUnstack: () => void
}) {
  return (
    <div role="group" aria-label="Photos in this stack" className="flex shrink-0 items-center gap-3 border-t border-white/10 px-3 py-2">
      <ul className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {items.map((m, i) => (
          <li key={m.id} className="shrink-0">
            <button
              type="button"
              aria-label={`${m.name}, ${i + 1} of ${items.length}${m.id === cover ? ", cover" : ""}`}
              aria-current={m.id === shownId}
              onClick={() => onShow(m.id)}
              className={cn(
                "relative block size-14 overflow-hidden rounded-md opacity-70 outline-none transition-opacity focus-visible:ring-[3px] focus-visible:ring-ring/50 motion-reduce:transition-none",
                m.id === shownId ? "opacity-100 ring-2 ring-white" : "hover:opacity-100"
              )}
            >
              <Thumb item={m} make={false} className="absolute inset-0">
                <ImageIcon weight="light" className="absolute inset-0 m-auto size-5 text-muted-foreground" />
              </Thumb>
              {m.id === cover && <span className="absolute bottom-0 left-0 rounded-tr bg-black/70 px-1 text-[10px] leading-4 text-white">Cover</span>}
            </button>
          </li>
        ))}
      </ul>
      {mine && (
        <div className="flex shrink-0 gap-1">
          <Button variant="outline" size="sm" disabled={busy || shownId === cover} onClick={onCover}>
            Make cover
          </Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={onUnstack}>
            Unstack
          </Button>
        </div>
      )}
    </div>
  )
}

// Trashing photos that sit in stacks: the whole stack or only the picked photos.
export function TrashStackDialog({
  open,
  all,
  picked,
  onChoose,
  onClose,
}: {
  open: boolean
  // How many photos the stacks hold in all.
  all: number
  picked: number
  onChoose: (all: boolean) => void
  onClose: () => void
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Backdrop className={DIALOG_BACKDROP} />
        <Dialog.Popup className={DIALOG_POPUP}>
          <Dialog.Title className="text-base font-semibold">Move stacked photos to the trash</Dialog.Title>
          <Dialog.Description className="text-sm text-muted-foreground">
            {picked === 1 ? "This photo is in a stack" : "Some of these photos are in stacks"} of {all} photos in all. Take every photo in{" "}
            {picked === 1 ? "the stack" : "the stacks"}, or only {picked === 1 ? "this one" : "the ones you picked"}.
          </Dialog.Description>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="outline" onClick={() => onChoose(false)}>
              {picked === 1 ? "Only this photo" : "Only the picked photos"}
            </Button>
            <Button variant="destructive" onClick={() => onChoose(true)}>
              Move all {all} to trash
            </Button>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
