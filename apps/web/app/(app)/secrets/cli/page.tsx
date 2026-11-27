import { redirect } from "next/navigation"

// Older `nimbus login` builds send people to /secrets/cli?code=…; approval now lives at /cli (no Secrets needed).
export default async function Page({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  const { code } = await searchParams
  redirect(code ? `/cli?code=${encodeURIComponent(code)}` : "/cli")
}
