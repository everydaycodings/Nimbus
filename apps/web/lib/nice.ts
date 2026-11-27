// Worker child processes (ffmpeg, exiftool, dcraw_emu) run at the lowest CPU and disk priority, so the app stays quick.
// Spread into execFile/spawn: execFile(...nice("ffmpeg", args), opts).
export const nice = (cmd: string, args: string[]) => ["nice", ["-n", "19", "ionice", "-c3", cmd, ...args]] as [string, string[]]
