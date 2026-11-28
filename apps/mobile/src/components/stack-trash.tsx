import type { PhotoItem } from "@nimbus/shared/api"

import { Actions, Frame } from "@/components/dialog"
import { Button, Text } from "@/components/ui"
import { c } from "@/lib/theme"

// How many photos the stacks of these photos hold in all.
export const stackTotal = (items: Partial<PhotoItem>[]) =>
  [...new Map(items.filter((i) => i.stackId).map((i) => [i.stackId, i.stackCount ?? 0])).values()].reduce((a, b) => a + b, 0)

// Moving photos that sit in stacks to the trash: the whole stack, or only the ones picked.
export function StackTrashDialog({ items, onChoose, onClose }: { items: Partial<PhotoItem>[]; onChoose: (all: boolean) => void; onClose: () => void }) {
  const one = items.length === 1
  const total = stackTotal(items)
  const pick = (all: boolean) => () => {
    onClose()
    onChoose(all)
  }
  return (
    <Frame title="Move stacked photos to the trash" onClose={onClose}>
      <Text color={c.mutedForeground}>
        {one ? "This photo is in a stack" : "Some of these photos are in stacks"} of {total} photos in all. Take every photo in {one ? "the stack" : "the stacks"}, or only {one ? "this one" : "the ones you picked"}.
      </Text>
      <Actions>
        <Button variant="text" label="Cancel" onPress={onClose} />
        <Button variant="text" label={one ? "Only this photo" : "Only picked"} onPress={pick(false)} />
        <Button variant="text" danger label={`Move all ${total}`} onPress={pick(true)} />
      </Actions>
    </Frame>
  )
}
