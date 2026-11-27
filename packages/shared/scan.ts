// Virus-scan states (ClamAV) and the words for them, shared by the web app and the phone app.
// null = not checked yet.
export type ScanState = "clean" | "infected" | "unscannable" | "too_big" | "skipped"

// The Details line for a file's scan state, or null when there is nothing to say.
export function scanLine(state: ScanState | null | undefined, virus?: string | null): string | null {
  if (state === "infected") return `Virus found: ${virus || "unknown"}`
  if (state === "clean") return "Checked for viruses"
  if (state === "too_big") return "Too big to scan"
  if (state === "unscannable") return "Couldn't scan (encrypted)"
  return null
}
