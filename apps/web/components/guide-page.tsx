import { readFile } from "node:fs/promises"
import path from "node:path"
import { headers } from "next/headers"

import { GuideDoc, headings } from "@/components/secrets/guide-doc"

// The docs/*.md examples use this address; the page swaps in the server's own.
const SAMPLE = "https://nimbus.example.com"
// Links between guides are written for GitHub (cli.md); in the app they point at the guide's page.
const PAGES: Record<string, string> = { "cli.md": "/cli", "secrets.md": "/secrets/connect" }

export async function serverAddress() {
  const h = await headers()
  return (process.env.BETTER_AUTH_URL ?? `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`).replace(/\/+$/, "")
}

// A guide from content/ with an "On this page" list beside it (above it on small screens).
export async function GuidePage({ file, slots }: { file: string; slots: Record<string, React.ReactNode> }) {
  const raw = await readFile(path.join(process.cwd(), "content", file), "utf8")
  const md = raw
    .replaceAll(SAMPLE, await serverAddress())
    .replace(/\]\((cli|secrets)\.md(#[^)]*)?\)/g, (_, name: string, hash = "") => `](${PAGES[`${name}.md`]}${hash})`)
  const toc = headings(md)
  return (
    <div className="grid min-w-0 gap-8 lg:grid-cols-[13rem_minmax(0,1fr)]">
      <nav aria-label="On this page" className="lg:sticky lg:top-6 lg:max-h-[calc(100dvh-4rem)] lg:self-start lg:overflow-y-auto">
        <details className="group rounded-lg border lg:hidden">
          <summary className="cursor-pointer px-3 py-2 text-sm font-medium">On this page</summary>
          <Toc toc={toc} className="border-t p-2" />
        </details>
        <Toc toc={toc} className="hidden lg:flex" />
      </nav>
      <article className="min-w-0 max-w-3xl">
        <GuideDoc md={md} slots={slots} />
      </article>
    </div>
  )
}

function Toc({ toc, className }: { toc: ReturnType<typeof headings>; className: string }) {
  return (
    <ul className={`flex flex-col gap-0.5 text-sm ${className}`}>
      {toc.map((t) => (
        <li key={t.id}>
          <a
            href={`#${t.id}`}
            className={
              t.depth === 2
                ? "block rounded px-2 py-1 font-medium outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring/50"
                : "block rounded py-0.5 pr-2 pl-5 text-xs text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
            }
          >
            {t.text}
          </a>
        </li>
      ))}
    </ul>
  )
}
