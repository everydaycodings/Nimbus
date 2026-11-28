export const TABS = [
  ["duplicates", "Duplicates"],
  ["similar", "Similar photos"],
  ["largest", "Largest"],
  ["unopened", "Not opened"],
  ["library", "Also in a library"],
] as const
export type Tab = (typeof TABS)[number][0]
