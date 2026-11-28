"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { useSyncExternalStore } from "react"

import { CodeBlock } from "@/components/secrets/code-block"

// The /cli tabs: one URL each, same segmented look as the registry's and S3's tabs.
export function CliTabs({ devices }: { devices: number }) {
  const path = usePathname()
  const items: [string, string][] = [
    ["/cli", "Get started"],
    ["/cli/guides", "Guides"],
    ["/cli/reference", "Reference"],
    ["/cli/devices", devices ? `Devices (${devices})` : "Devices"],
  ]
  return (
    <nav aria-label="Command line sections" className="flex w-fit max-w-full overflow-x-auto rounded-lg bg-muted p-[3px]">
      {items.map(([href, label]) => (
        <Link
          key={href}
          href={href}
          aria-current={path === href ? "page" : undefined}
          className="flex h-7 items-center rounded-md border border-transparent px-3 text-sm whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 pointer-coarse:h-11 aria-[current=page]:border-input aria-[current=page]:bg-input/30 aria-[current=page]:text-foreground"
        >
          {label}
        </Link>
      ))}
    </nav>
  )
}

// What a command prints. No copy button: it's there to read, not to run.
export function OutputBlock({ text }: { text: string }) {
  return (
    <figure className="min-w-0 overflow-hidden rounded-lg border border-dashed">
      <figcaption className="border-b border-dashed px-3 py-1.5 text-xs text-muted-foreground">Output</figcaption>
      <pre tabIndex={0} className="overflow-x-auto px-3 py-3 font-mono text-xs leading-relaxed text-muted-foreground">
        <code>{text}</code>
      </pre>
    </figure>
  )
}

export type Os = "linux" | "macos" | "windows"
const OS_LABEL: Record<Os, string> = { linux: "Linux", macos: "macOS", windows: "Windows" }
const KEY = "cli-docs-os"

// Every OS switch on the page follows one choice, remembered in this browser and first guessed from it.
const listeners = new Set<() => void>()
const guess = (): Os => {
  const p = `${navigator.platform} ${navigator.userAgent}`.toLowerCase()
  return p.includes("win") ? "windows" : p.includes("mac") ? "macos" : "linux"
}
const read = () => (localStorage.getItem(KEY) as Os | null) ?? guess()
function useOs(): [Os | null, (o: Os) => void] {
  const os = useSyncExternalStore(
    (cb) => (listeners.add(cb), () => listeners.delete(cb)),
    read,
    () => null
  )
  return [os, (o) => (localStorage.setItem(KEY, o), listeners.forEach((l) => l()))]
}

// Consecutive ```bash os=linux / os=macos / os=windows fences in the markdown, shown one at a time.
export function OsTabs({ blocks }: { blocks: { os: Os; text: string }[] }) {
  const [chosen, choose] = useOs()
  const current = blocks.find((b) => b.os === chosen) ?? blocks[0]
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div role="tablist" aria-label="Operating system" className="flex w-fit rounded-lg bg-muted p-[3px]">
        {blocks.map((b) => (
          <button
            key={b.os}
            type="button"
            role="tab"
            aria-selected={b.os === current.os}
            onClick={() => choose(b.os)}
            className="flex h-7 items-center rounded-md border border-transparent px-3 text-xs whitespace-nowrap text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 pointer-coarse:h-11 aria-selected:border-input aria-selected:bg-input/30 aria-selected:text-foreground"
          >
            {OS_LABEL[b.os]}
          </button>
        ))}
      </div>
      <div role="tabpanel" aria-label={OS_LABEL[current.os]}>
        <CodeBlock text={current.text} />
      </div>
    </div>
  )
}
