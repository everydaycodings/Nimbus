// The one-line installers this server hands out (`curl -fsSL <server>/cli/install.sh | sh`,
// `irm <server>/cli/install.ps1 | iex`). Each downloads the Go binary for the machine it runs on
// from this same server, so nothing comes from the internet at large.

// Only characters a URL needs, so the address can't break out of the quoted string in either script.
const safe = (server: string) => {
  if (!/^https?:\/\/[A-Za-z0-9.:\-\[\]]+(\/[A-Za-z0-9._~\-\/]*)?$/.test(server)) throw new Error("Unexpected server address")
  return server.replace(/\/+$/, "")
}

export function installSh(server: string) {
  const s = safe(server)
  return `#!/bin/sh
# Installs (or updates) the Nimbus command line from ${s}.
# Set NIMBUS_INSTALL_DIR to choose the folder; otherwise /usr/local/bin when writable, else ~/.local/bin.
set -eu
SERVER='${s}'

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *) echo "nimbus: this installer is for Linux and macOS. On Windows run: irm $SERVER/cli/install.ps1 | iex" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "nimbus: no build for $(uname -m). Use the Node version instead: $SERVER/cli" >&2; exit 1 ;;
esac

dir="\${NIMBUS_INSTALL_DIR:-}"
if [ -z "$dir" ]; then
  if [ -w /usr/local/bin ]; then dir=/usr/local/bin; else dir="$HOME/.local/bin"; fi
fi
mkdir -p "$dir"

url="$SERVER/api/v1/secrets/cli/download/nimbus-$os-$arch"
tmp="$(mktemp)"
trap 'rm -f "$tmp"' EXIT
echo "Downloading nimbus for $os-$arch from $SERVER"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL -o "$tmp" "$url" || { echo "nimbus: download failed. Is the command line turned on for this server?" >&2; exit 1; }
elif command -v wget >/dev/null 2>&1; then
  wget -qO "$tmp" "$url" || { echo "nimbus: download failed. Is the command line turned on for this server?" >&2; exit 1; }
else
  echo "nimbus: needs curl or wget." >&2; exit 1
fi
chmod 0755 "$tmp"
mv "$tmp" "$dir/nimbus"
trap - EXIT

echo "Installed $dir/nimbus"
case ":$PATH:" in
  *":$dir:"*) ;;
  *) echo "Add it to your PATH:  export PATH=\\"$dir:\\$PATH\\"  (put that line in ~/.bashrc or ~/.zshrc)" ;;
esac
echo
echo "Next, sign in:  nimbus login --server $SERVER"
`
}

export function installPs1(server: string) {
  const s = safe(server)
  return `# Installs (or updates) the Nimbus command line from ${s}.
$ErrorActionPreference = 'Stop'
$server = '${s}'
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'amd64' }
$dir = Join-Path $env:LOCALAPPDATA 'Programs\\nimbus'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$exe = Join-Path $dir 'nimbus.exe'
Write-Host "Downloading nimbus for windows-$arch from $server"
Invoke-WebRequest -UseBasicParsing -Uri "$server/api/v1/secrets/cli/download/nimbus-windows-$arch.exe" -OutFile $exe
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not (($userPath -split ';') -contains $dir)) {
  [Environment]::SetEnvironmentVariable('Path', ($userPath.TrimEnd(';') + ';' + $dir), 'User')
  $env:Path += ";$dir"
  Write-Host "Added $dir to your PATH (new terminals pick it up)."
}
Write-Host "Installed $exe"
Write-Host ""
Write-Host "Next, sign in:  nimbus login --server $server"
`
}
