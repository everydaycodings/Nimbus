import { GuidePage } from "@/components/guide-page"

export const metadata = { title: "Reference · Command line · Nimbus" }

// Reference (docs/cli/reference.md): every command, its flags and what it prints.
export default function Page() {
  return <GuidePage file="cli/reference.md" slots={{}} />
}
