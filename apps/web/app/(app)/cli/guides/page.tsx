import { GuidePage } from "@/components/guide-page"

export const metadata = { title: "Guides · Command line · Nimbus" }

// Guides (docs/cli/guides.md): whole tasks, start to finish.
export default function Page() {
  return <GuidePage file="cli/guides.md" slots={{}} index="Guides" />
}
