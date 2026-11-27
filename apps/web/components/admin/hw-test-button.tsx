"use client"

import { useState, useTransition } from "react"

import { Button } from "@/components/ui/button"

// Tries the encoder picked in the row (saved or not) on the worker and says what came back.
export function HwTestButton({ action }: { action: (hw: string) => Promise<{ ok: boolean; error?: string }> }) {
  const [pending, start] = useTransition()
  const [result, setResult] = useState<{ ok: boolean; error?: string } | null>(null)
  return (
    <div className="flex flex-col gap-2">
      <Button
        type="button"
        variant="outline"
        disabled={pending}
        onClick={(e) => {
          const hw = String(new FormData(e.currentTarget.form!).get("hwaccel"))
          setResult(null)
          start(async () => setResult(await action(hw)))
        }}
      >
        {pending ? "Testing…" : "Test"}
      </Button>
      {result && (
        <p role="status" className={result.ok ? "text-sm text-muted-foreground" : "text-sm text-destructive"}>
          {result.ok ? "Works: the worker encoded a test video on it." : "Didn't work."}
          {!result.ok && result.error && <span className="mt-1 block font-mono text-xs break-words whitespace-pre-wrap">{result.error}</span>}
        </p>
      )}
    </div>
  )
}
