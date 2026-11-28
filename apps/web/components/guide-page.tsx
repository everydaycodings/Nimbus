import { readFile } from "node:fs/promises"
import path from "node:path"
import { headers } from "next/headers"

import { marked, type Tokens } from "marked"
import { ArrowRightIcon } from "@phosphor-icons/react/ssr"

import { GuideDoc, headings } from "@/components/secrets/guide-doc"

// The docs/*.md examples use this address; the page swaps in the server's own.
const SAMPLE = "https://nimbus.example.com"
// Links between guides are written for GitHub (cli.md, cli/guides.md, ../secrets.md); in the app they point at the guide's page.
const PAGES: Record<string, string> = {
  cli: "/cli",
  "get-started": "/cli",
  guides: "/cli/guides",
  reference: "/cli/reference",
  secrets: "/secrets/connect",
}

export async function serverAddress() {
  const h = await headers()
  return (process.env.BETTER_AUTH_URL ?? `${h.get("x-forwarded-proto") ?? "http"}://${h.get("host")}`).replace(/\/+$/, "")
}

// A guide from content/ with an "On this page" list beside it (above it on small screens).
// `index`: the page opens with a list of its sections and the line under each (Guides' recipes).
export async function GuidePage({ file, slots, index }: { file: string; slots: Record<string, React.ReactNode>; index?: string }) {
  const raw = await readFile(path.join(process.cwd(), "content", file), "utf8")
  const md = raw
    .replaceAll(SAMPLE, await serverAddress())
    .replace(/\]\((?:\.\.\/)?(?:cli\/)?([\w-]+)\.md(#[^)]*)?\)/g, (m, name: string, hash = "") => (PAGES[name] ? `](${PAGES[name]}${hash})` : m))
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
        {index && <Index md={md} label={index} toc={toc} />}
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

// Each H2 with its first paragraph, as a list of links: what's on a long page, at a glance.
function Index({ md, label, toc }: { md: string; label: string; toc: ReturnType<typeof headings> }) {
  const tokens = marked.lexer(md)
  const ids = toc.filter((t) => t.depth === 2)
  const rows: { id: string; title: string; line: string }[] = []
  tokens.forEach((t, i) => {
    if (t.type !== "heading" || (t as Tokens.Heading).depth !== 2) return
    // Only a paragraph right under the heading is its summary.
    const p = tokens.slice(i + 1).find((x) => x.type !== "space")
    const id = ids[rows.length]
    if (id) rows.push({ id: id.id, title: id.text, line: p?.type === "paragraph" ? (p as Tokens.Paragraph).text.replace(/[`*_]|\[([^\]]*)\]\([^)]*\)/g, "$1") : "" })
  })
  return (
    <nav aria-label={label} className="mb-10">
      <ul className="flex flex-col divide-y overflow-hidden rounded-xl border bg-card">
        {rows.map((r) => (
          <li key={r.id}>
            <a href={`#${r.id}`} className="group flex items-center gap-4 px-4 py-3 outline-none hover:bg-muted/50 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:ring-inset">
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{r.title}</span>
                {r.line && <span className="mt-0.5 block text-sm text-pretty text-muted-foreground">{r.line}</span>}
              </span>
              <ArrowRightIcon aria-hidden className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" />
            </a>
          </li>
        ))}
      </ul>
    </nav>
  )
}
