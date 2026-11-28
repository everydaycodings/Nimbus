#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, cpSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, watch, writeFileSync } from "node:fs"
import { createInterface } from "node:readline/promises"
import { open } from "node:fs/promises"
import { createHash, randomBytes } from "node:crypto"
import { homedir, hostname, platform, tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { createGzip } from "node:zlib"

type Secret = { key: string; value: string; type: string; comment: string }
type Config = { server?: string; token?: string }
type Project = { project?: string; env?: string; path?: string; server?: string }

class Fail extends Error {
  code: number
  constructor(msg: string, code = 1) {
    super(msg)
    this.code = code
  }
}

const HELP = `nimbus <command>
  login [--server URL]   logout   whoami
  update                 get the latest nimbus from your server
  uninstall [--yes]      sign out and remove nimbus from this computer
  init [--project P --env E --path /]
  secrets [--plain]      list secrets (masked unless --plain)
  run [--env E] [--path /] -- <cmd...>
  export [--format dotenv|json|yaml]
  agent --out FILE [--on-change CMD] [--interval SECONDS] [--format F] [--once]
  ssh cert --project P --principal deploy[,root] [--ttl HOURS] [--key PUBKEY_FILE] [--out FILE]
                         ask the project's SSH CA for a 1-8 hour certificate (no --key: new key pair)
  dynamic get NAME [--project P] [--ttl 1h] [--format env|json|url] [--prefix DB_]
                         issue a short-lived database user on connection NAME (env lines by default)
  dynamic list | dynamic revoke LEASE_ID [--project P]
  kms encrypt|decrypt|sign|verify --key K [--project P] [--in FILE | --text S | stdin] [--context S]
                         [--signature SIG (verify)] [--out FILE]; kms keys lists the project's keys
  share ["TEXT" | stdin] [--expires 1d] [--views 1] [--password[=PW]] [--label L]
                         one-time link (1h-30d, 1-100 views); bare --password makes one up
  share list | share revoke ID
  webhooks [list] | webhooks add URL | webhooks remove ID | webhooks test ID   (--env E)
  push list | push run --env E | push remove --env E
  push set --env E --host H --user U --path FILE [--port 22] [--key FILE | --key-id ID]
                         [--command CMD] [--auto]   write the env's .env to a server over SSH
  registry build DIR -t NAMESPACE/REPO[:TAG] [-t ...] [-f Dockerfile] [--platform linux/arm64]
                         [--build-arg K=V] [--token NMCR...]   build an image on the server and follow the log
                         (token: a registry push token, or NIMBUS_REGISTRY_TOKEN; .dockerignore is honoured)
Files (sign in with nimbus login; every command works in the Node, Go and bash clients):
  upload <paths...> [--to DIR] [--photos] [--album-per-folder] [--takeout] [-j N]
                         resumable, parallel (default 4), skips files the server already has (SHA-256), keeps folders;
                         --photos puts them in Camera/YYYY/MM, --takeout reads Google Takeout .json sidecars
  download <remote> [local]    resumable; a folder comes down whole
  ls [remote]   mkdir <remote>   rm <remote> (to the trash)   mv <src> <dst>
  sync <local dir> <remote dir> [--dry-run] [--exclude P]   one-way mirror; remote extras go to the trash, never deleted for good
                         (the whole of My files, "/", only with --force); ignores: built-ins, .nimbusignore, --exclude
  sync <local dir> <remote dir> --two-way [--device NAME] [--force]   both ways: changes copy across, a file changed on both
                         sides keeps both (name (conflict, DEVICE).ext), deletes follow, a big delete stops unless --force
  sync add <local dir> <remote dir> [--two-way] [--name N] [--exclude P] [--device D]   save a pair
  sync list | status | remove NAME | [NAME]   saved pairs: list, list + service, forget, run one (no NAME: all)
  sync [NAME | <local dir> <remote dir> [--two-way]] --watch   keep syncing (local changes, server changes, every 10 min)
  sync service install|uninstall|status   run "sync --watch" for all saved pairs at login
  link <remote> [--name L] [--password[=PW]] [--expires 7d] [--no-download] [--request]   public link (a file request on a folder)
  link list <remote> | link revoke ID|URL | link log ID [--limit N]
  find [text] [--type T] [--modified today|week|month|year] [--in name,text,...] [--tag NAME] [--snippet] [--json]
  trash [list] [-b] | trash restore TARGET... | --all | --since 2d | trash rm TARGET... [--yes] | trash empty [--yes]
  versions <remote> | versions restore|keep [--off]|note|rm [--yes] <remote> <vN> ["text"] | versions prune <remote> [--yes]
  download <remote> [local] --version vN   cat <remote> [--version vN]   upload - --name NAME [--to DIR]   (stdin)
  du [remote] [-b] [--json]   quota [-b] [--json]
  transfer <paths...> [--remote] [--to a@b,c@d] [--link] [--days N] [--password[=PW]] [--downloads N] [--title T] [--message M]
  transfer list | transfer revoke ID | transfer log ID
Common: --project P --env E --path /   Env: NIMBUS_TOKEN NIMBUS_SERVER`

// ---- config -----------------------------------------------------------------
const configDir = () =>
  process.env.NIMBUS_CONFIG_DIR ||
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "nimbus")
const configFile = () => join(configDir(), "config.json")

function readJson<T>(file: string): T {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T
  } catch {
    return {} as T
  }
}
function saveConfig(c: Config) {
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  writeAtomic(configFile(), JSON.stringify(c, null, 2))
}
const projectFile = ".nimbus.json"

// ---- args -------------------------------------------------------------------
const BOOL = new Set(["plain", "once", "help", "yes", "password", "auto", "photos", "album-per-folder", "takeout", "dry-run", "force", "bytes", "json", "all", "snippet", "no-download", "request", "remote", "link", "two-way", "watch", "off"])
function parse(argv: string[]) {
  const flags: Record<string, string> = {}
  const pos: string[] = []
  let rest: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--") {
      rest = argv.slice(i + 1)
      break
    }
    if (!a.startsWith("--")) {
      pos.push(a)
      continue
    }
    const eq = a.indexOf("=")
    const name = a.slice(2, eq < 0 ? undefined : eq)
    const v = eq >= 0 ? a.slice(eq + 1) : BOOL.has(name) ? "true" : (argv[++i] ?? "")
    // --exclude may repeat: the patterns add up.
    flags[name] = name === "exclude" && name in flags ? `${flags[name]},${v}` : v
  }
  return { flags, pos, rest }
}

// ---- http -------------------------------------------------------------------
type Ctx = { server: string; token?: string }
function ctx(flags: Record<string, string>): Ctx {
  const cfg = readJson<Config>(configFile())
  const proj = readJson<Project>(projectFile)
  const server = (flags.server || process.env.NIMBUS_SERVER || proj.server || cfg.server || "").replace(/\/+$/, "")
  if (!server) throw new Fail("No server. Run `nimbus login --server URL` or set NIMBUS_SERVER.", 2)
  // The saved sign-in only goes to the server it came from, never to one a cloned
  // repo's .nimbus.json (or a stray --server) points at.
  const saved = cfg.server?.replace(/\/+$/, "") === server ? cfg.token : undefined
  return { server, token: process.env.NIMBUS_TOKEN || saved }
}

async function call(c: Ctx, method: string, path: string, opts: { body?: unknown; headers?: Record<string, string>; auth?: boolean } = {}) {
  const headers: Record<string, string> = { accept: "application/json", ...opts.headers }
  if (opts.body !== undefined) headers["content-type"] = "application/json"
  if (opts.auth !== false) {
    if (!c.token) throw new Fail("Not signed in. Run `nimbus login` or set NIMBUS_TOKEN.", 4)
    headers.authorization = `Bearer ${c.token}`
  }
  let res: Response
  try {
    res = await fetch(`${c.server}/api/v1/secrets${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    })
  } catch (e) {
    throw new Fail(`Cannot reach ${c.server}: ${(e as Error).message}`)
  }
  if (res.ok || res.status === 304) return res
  const j = (await res.json().catch(() => ({}))) as { error?: { message?: string }; unlockUrl?: string }
  const msg = j.error?.message || res.statusText
  if (res.status === 423)
    throw new Fail(`Secrets are locked. Unlock them in the web app${j.unlockUrl ? `: ${j.unlockUrl}` : ""}`, 3)
  if (res.status === 401) throw new Fail(`Unauthorized: ${msg.replace(/\.$/, "")}. Run \`nimbus login\`.`, 4)
  if (res.status === 403 && /didn't grant Secrets/.test(msg)) throw new Fail(msg, 4)
  throw new Fail(`${res.status}: ${msg}`)
}

// ---- secrets ----------------------------------------------------------------
function target(flags: Record<string, string>) {
  const p = readJson<Project>(projectFile)
  const project = flags.project || process.env.NIMBUS_PROJECT || p.project || ""
  const env = flags.env || process.env.NIMBUS_ENV || p.env || ""
  const path = flags.path || p.path || "/"
  return { project, env, path }
}
function query(t: { project: string; env: string; path: string }) {
  const q = new URLSearchParams({ path: t.path, expand: "true" })
  if (t.project) q.set("project", t.project)
  if (t.env) q.set("env", t.env)
  return `/secrets?${q}`
}
async function fetchSecrets(c: Ctx, flags: Record<string, string>, etag?: string) {
  const res = await call(c, "GET", query(target(flags)), { headers: etag ? { "if-none-match": etag } : {} })
  if (res.status === 304) return null
  return { secrets: (await res.json()) as Secret[], etag: res.headers.get("etag") ?? "" }
}

// Always quoted so values with spaces, #, quotes or newlines survive any dotenv parser;
// $ and ` are escaped too, so sourcing the file (or eval) never runs a value.
const q = (v: string) => `"${v.replace(/[\\"$`]/g, "\\$&").replace(/\n/g, "\\n")}"`
function format(secrets: Secret[], fmt: string): string {
  // Code-point order, the same as the Go binary and the bash script.
  const sorted = [...secrets].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  if (fmt === "json") return JSON.stringify(Object.fromEntries(sorted.map((s) => [s.key, s.value])), null, 2) + "\n"
  if (fmt === "yaml") return sorted.map((s) => `${s.key}: ${JSON.stringify(s.value)}\n`).join("")
  if (fmt === "dotenv") return sorted.map((s) => `${s.key}=${q(s.value)}\n`).join("")
  throw new Fail(`Unknown format "${fmt}" (dotenv, json, yaml)`, 2)
}

// A fresh 0600 file (wx: never through a planted symlink or someone else's file), then renamed over.
function writeAtomic(file: string, data: string) {
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`
  writeFileSync(tmp, data, { mode: 0o600, flag: "wx" })
  try {
    renameSync(tmp, file)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}

// ---- commands ---------------------------------------------------------------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function login(flags: Record<string, string>) {
  const c = ctx(flags)
  const dev = `${hostname()} (${platform()})`
  const s = (await (await call(c, "POST", "/auth/device/start", { auth: false, body: { deviceName: dev, scope: ["files", "secrets"] } })).json()) as {
    userCode: string; verifyUrl: string; pollToken: string; expiresIn: number; interval?: number
  }
  console.log(`Open ${s.verifyUrl}\nand confirm the code ${s.userCode}`)
  const deadline = Date.now() + s.expiresIn * 1000
  while (Date.now() < deadline) {
    await sleep((s.interval ?? 2) * 1000)
    const res = await fetch(`${c.server}/api/v1/secrets/auth/device/poll`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pollToken: s.pollToken }),
    })
    if (res.status === 202) continue
    if (res.status === 403) throw new Fail("Sign-in was denied.")
    if (res.status !== 200) throw new Fail("Sign-in code expired. Try again.")
    const j = (await res.json()) as { token: string; user?: { email?: string }; scopes?: string[] }
    saveConfig({ server: c.server, token: j.token })
    console.log(`Signed in${j.user?.email ? ` as ${j.user.email}` : ""}.`)
    if (j.scopes?.length) console.log(`Access: ${j.scopes.join(", ")}.`)
    return
  }
  throw new Fail("Sign-in code expired. Try again.")
}

async function logout() {
  const cfg = readJson<Config>(configFile())
  if (cfg.token && cfg.server) {
    // Best effort: still forget the token locally if the server is down.
    await call({ server: cfg.server, token: cfg.token }, "POST", "/auth/logout").catch(() => {})
  }
  saveConfig({ server: cfg.server })
  console.log("Signed out.")
}

async function whoami(flags: Record<string, string>) {
  const w = (await (await call(ctx(flags), "GET", "/whoami")).json()) as { type: string; name: string; email?: string }
  console.log(`${w.type === "machine" ? "token" : w.email || w.name} (${w.type}) on ${ctx(flags).server}`)
}

async function init(flags: Record<string, string>) {
  const t = target(flags)
  if (!t.project) throw new Fail("Pass --project (and --env).", 2)
  const out: Project = { project: t.project, env: t.env, path: t.path }
  writeFileSync(projectFile, JSON.stringify(out, null, 2) + "\n")
  console.log(`Wrote ${projectFile}`)
}

async function secrets(flags: Record<string, string>) {
  const r = await fetchSecrets(ctx(flags), flags)
  for (const s of r!.secrets) console.log(`${s.key}\t${flags.plain ? s.value.replace(/\n/g, "\\n") : "********"}`)
}

async function exportCmd(flags: Record<string, string>) {
  const r = await fetchSecrets(ctx(flags), flags)
  process.stdout.write(format(r!.secrets, flags.format || "dotenv"))
}

function run(flags: Record<string, string>, cmd: string[]) {
  if (!cmd.length) throw new Fail("Usage: nimbus run [--env E] -- <command>", 2)
  return fetchSecrets(ctx(flags), flags).then(
    (r) =>
      new Promise<number>((resolve) => {
        const env = { ...process.env }
        for (const s of r!.secrets) env[s.key] = s.value
        const child = spawn(cmd[0], cmd.slice(1), { env, stdio: "inherit" })
        const fwd = (sig: NodeJS.Signals) => child.kill(sig)
        const sigs: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"]
        sigs.forEach((s) => process.on(s, fwd))
        child.on("error", (e) => {
          console.error(`nimbus: ${e.message}`)
          resolve(127)
        })
        child.on("exit", (code, sig) => resolve(sig ? 128 + (({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15, SIGKILL: 9 } as Record<string, number>)[sig] ?? 1) : (code ?? 1)))
      })
  )
}

async function agent(flags: Record<string, string>) {
  const out = flags.out
  if (!out) throw new Fail("--out FILE is required.", 2)
  const fmt = flags.format || "dotenv"
  const interval = Math.max(1, Number(flags.interval || 30))
  const c = ctx(flags)
  let etag: string | undefined
  for (;;) {
    try {
      const r = await fetchSecrets(c, flags, etag)
      if (r) {
        etag = r.etag || undefined
        const data = format(r.secrets, fmt)
        const same = existsSync(out) && readFileSync(out, "utf8") === data
        if (!same) {
          mkdirSync(dirname(out), { recursive: true })
          writeAtomic(out, data)
          console.error(`nimbus: wrote ${out}`)
          if (flags["on-change"]) await new Promise<void>((res) => spawn("sh", ["-c", flags["on-change"]], { stdio: "inherit", env: { ...process.env, NIMBUS_OUT: out } }).on("exit", () => res()))
        }
      }
    } catch (e) {
      // Locked/network errors are retried; a bad token or usage error is fatal (and fatal on the first run).
      if (!(e instanceof Fail) || e.code === 4 || e.code === 2 || !etag && flags.once) throw e
      console.error(`nimbus: ${e.message}`)
    }
    if (flags.once) return
    await sleep(interval * 1000)
  }
}

// Prints the ssh command to use. With --key the certificate is written next to that key
// (KEY-cert.pub); otherwise Nimbus makes a key pair and both land under --out
// (default ~/.ssh/nimbus_cert, the certificate as nimbus_cert-cert.pub).
async function sshCert(flags: Record<string, string>) {
  const principals = (flags.principal || "").split(",").map((p) => p.trim()).filter(Boolean)
  if (!principals.length) throw new Fail("Pass --principal user[,user] (the accounts it may log in as).", 2)
  const ttl = Number(flags.ttl || 1)
  const body: Record<string, unknown> = { project: target(flags).project, principals, ttl }
  if (!body.project) throw new Fail("Pass --project.", 2)
  if (flags.key) body.publicKey = readFileSync(flags.key, "utf8").trim()
  const r = (await (await call(ctx(flags), "POST", "/ssh/cert", { body })).json()) as { certificate: string; privateKey: string | null; expiresAt: string }
  const keyFile = flags.key ? flags.key.replace(/\.pub$/, "") : flags.out || join(homedir(), ".ssh", "nimbus_cert")
  const certFile = `${keyFile}-cert.pub`
  mkdirSync(dirname(keyFile), { recursive: true })
  if (r.privateKey) writeAtomic(keyFile, r.privateKey)
  writeFileSync(certFile, r.certificate + "\n", { mode: 0o644 })
  console.log(`Certificate valid until ${r.expiresAt}: ${certFile}`)
  console.log(`ssh -i ${keyFile} -o CertificateFile=${certFile} ${principals[0]}@HOST`)
}

// KMS (CONTRACT.md "KMS"). Data goes in as base64; encrypt and sign print the ciphertext or
// signature, decrypt writes the bytes (stdout or --out), verify exits 1 when it doesn't match.
async function kms(flags: Record<string, string>, pos: string[]) {
  const c = ctx(flags)
  const project = target(flags).project
  const op = pos[1]
  if (op === "keys") {
    const r = (await (await call(c, "GET", `/kms/keys${project ? `?project=${encodeURIComponent(project)}` : ""}`)).json()) as { keys: { name: string; kind: string; state: string; latest: number }[] }
    for (const k of r.keys) console.log(`${k.name}\t${k.kind}\tv${k.latest}\t${k.state}`)
    return
  }
  if (!["encrypt", "decrypt", "sign", "verify"].includes(op) || !flags.key) throw new Fail(`Usage: nimbus kms encrypt|decrypt|sign|verify --key K\n${HELP}`, 2)
  const input = flags.text !== undefined ? Buffer.from(flags.text) : flags.in ? readFileSync(flags.in) : readFileSync(0)
  const body: Record<string, unknown> = { key: flags.key }
  if (project) body.project = project
  if (flags.context) body.context = flags.context
  if (op === "decrypt") body.ciphertext = input.toString("utf8").trim()
  else body.data = input.toString("base64")
  if (op === "verify") body.signature = (flags.signature || "").trim()
  const r = (await (await call(c, "POST", `/kms/${op}`, { body })).json()) as { ciphertext?: string; signature?: string; data?: string; valid?: boolean }
  if (op === "encrypt") console.log(r.ciphertext)
  else if (op === "sign") console.log(r.signature)
  else if (op === "decrypt") {
    const out = Buffer.from(r.data ?? "", "base64")
    if (flags.out) writeFileSync(flags.out, out, { mode: 0o600 })
    else process.stdout.write(out)
  } else {
    console.log(r.valid ? "valid" : "invalid")
    if (!r.valid) process.exitCode = 1
  }
}

// Short-lived database users (CONTRACT.md "Dynamic database credentials"). `get` prints
// shell-safe env lines (NAME=value, quoted) so `eval "$(nimbus dynamic get db)"` works.
async function dynamic(flags: Record<string, string>, pos: string[]) {
  const c = ctx(flags)
  const project = target(flags).project
  const sub = pos[1]
  if (sub === "list") {
    const r = (await (await call(c, "GET", `/dynamic${project ? `?project=${encodeURIComponent(project)}` : ""}`)).json()) as { connections: { name: string; engine: string; defaultTtl: number; maxTtl: number }[] }
    for (const x of r.connections) console.log(`${x.name}\t${x.engine}\tdefault ${x.defaultTtl}s\tmax ${x.maxTtl}s`)
    return
  }
  if (sub === "revoke") {
    if (!pos[2]) throw new Fail("Usage: nimbus dynamic revoke LEASE_ID", 2)
    await call(c, "DELETE", `/dynamic?lease=${encodeURIComponent(pos[2])}${project ? `&project=${encodeURIComponent(project)}` : ""}`)
    console.error("Revoked.")
    return
  }
  if (sub !== "get" || !pos[2]) throw new Fail(`Usage: nimbus dynamic get NAME [--ttl 1h] [--format env|json|url]\n${HELP}`, 2)
  const body: Record<string, unknown> = { connection: pos[2] }
  if (project) body.project = project
  if (flags.ttl) body.ttl = flags.ttl
  const r = (await (await call(c, "POST", "/dynamic", { body })).json()) as { leaseId: string; username: string; password: string; host: string; port: number; database: string; url: string; expiresAt: string; engine: string }
  const fmt = flags.format || "env"
  if (fmt === "json") return void process.stdout.write(JSON.stringify({ leaseId: r.leaseId, engine: r.engine, host: r.host, port: r.port, database: r.database, username: r.username, password: r.password, url: r.url, expiresAt: r.expiresAt }, null, 2) + "\n")
  if (fmt === "url") return void console.log(r.url)
  if (fmt !== "env") throw new Fail(`Unknown format "${fmt}" (env, json, url)`, 2)
  const p = flags.prefix ?? "DB_"
  const vars: [string, string][] = [["HOST", r.host], ["PORT", String(r.port)], ["NAME", r.database], ["USER", r.username], ["PASSWORD", r.password], ["URL", r.url], ["LEASE_ID", r.leaseId], ["EXPIRES_AT", r.expiresAt]]
  process.stdout.write(vars.filter(([, v]) => v !== "").map(([k, v]) => `${p}${k}=${q(v)}\n`).join(""))
  console.error(`nimbus: lease ${r.leaseId} ends ${r.expiresAt}`)
}

const enc = encodeURIComponent

// One-time share links (CONTRACT.md "Share links"). A member's sign-in only: links belong to a person.
async function share(flags: Record<string, string>, pos: string[]) {
  const c = ctx(flags)
  if (pos[1] === "list") {
    const r = (await (await call(c, "GET", "/shares")).json()) as { shares: { id: string; state: string; views: number; maxViews: number; expiresAt: string; label: string | null }[] }
    for (const s of r.shares) console.log(`${s.id}\t${s.state}\t${s.views}/${s.maxViews}\t${s.expiresAt}\t${s.label ?? ""}`)
    return
  }
  if (pos[1] === "revoke") {
    if (!pos[2]) throw new Fail("Usage: nimbus share revoke ID", 2)
    await call(c, "DELETE", `/shares?id=${enc(pos[2])}`)
    return void console.error("Revoked.")
  }
  // A stray word means `--password secret "text"`: refuse rather than share the password.
  if (pos.length > 2) throw new Fail("Quote the text (or pipe it in), and use --password=VALUE for your own password.", 2)
  const text = pos[1] ?? readFileSync(0, "utf8")
  const minutes = durationMinutes(flags.expires || "1d", "--expires")
  const password = pwFlag(flags)
  const body = { text, minutes, maxViews: Number(flags.views || 1), password, label: flags.label }
  const r = (await (await call(c, "POST", "/shares", { body })).json()) as { url: string }
  console.log(r.url)
  pwNote(flags, password)
}

// --expires / --since: 90m, 12h, 7d; a bare number is hours.
export function durationMinutes(v: string, flag: string) {
  const m = /^(\d+)([mhd]?)$/.exec(v)
  if (!m) throw new Fail(`${flag} is like 90m, 12h or 7d.`, 2)
  return Number(m[1]) * ({ m: 1, h: 60, d: 1440 } as Record<string, number>)[m[2] || "h"]
}
// Bare --password makes one up (12 random bytes), --password=PW uses PW.
const pwFlag = (flags: Record<string, string>) => (flags.password === "true" ? randomBytes(12).toString("base64url") : flags.password)
const pwNote = (flags: Record<string, string>, pw?: string) => flags.password === "true" && console.error(`Password: ${pw}  (send it another way)`)

function envTarget(flags: Record<string, string>, needEnv = true) {
  const t = target(flags)
  if (!t.project || (needEnv && !t.env)) throw new Fail(`Pass --project${needEnv ? " and --env" : ""} (or run nimbus init).`, 2)
  return { ...t, base: `/projects/${enc(t.project)}/envs/${enc(t.env)}` }
}

// Per-environment webhooks (CONTRACT.md "Webhooks and server push"). Project admins only.
async function webhooks(flags: Record<string, string>, pos: string[]) {
  const c = ctx(flags)
  const base = `${envTarget(flags).base}/webhooks`
  const [, sub = "list", arg] = pos
  if (sub === "list") {
    const r = (await (await call(c, "GET", base)).json()) as { hooks: { id: string; url: string; enabled: boolean }[] }
    for (const h of r.hooks) console.log(`${h.id}\t${h.enabled ? "on" : "off"}\t${h.url}`)
    return
  }
  if (!arg || !["add", "remove", "test"].includes(sub)) throw new Fail(`Usage: nimbus webhooks list|add URL|remove ID|test ID --env E\n${HELP}`, 2)
  if (sub === "add") {
    const r = (await (await call(c, "POST", base, { body: { url: arg } })).json()) as { id: string; secret: string }
    return void console.log(`${r.id}\nSigning secret (shown once): ${r.secret}`)
  }
  if (sub === "remove") {
    await call(c, "DELETE", `${base}/${enc(arg)}`)
    return void console.error("Removed.")
  }
  const r = (await (await call(c, "POST", `${base}/${enc(arg)}/test`)).json()) as { status: string; httpStatus: number | null; message: string | null }
  console.log(r.status === "delivered" ? `delivered (${r.httpStatus})` : `failed: ${r.message ?? r.httpStatus}`)
  if (r.status !== "delivered") process.exitCode = 1
}

// Server push over SSH. Admins set it up; `run` also takes a read-write machine token (a deploy step).
async function push(flags: Record<string, string>, pos: string[]) {
  const c = ctx(flags)
  const sub = pos[1] ?? "list"
  if (sub === "list") {
    const t = envTarget(flags, false)
    const r = (await (await call(c, "GET", `/projects/${enc(t.project)}/push`)).json()) as { targets: { env: string; host: string; port: number; username: string; path: string; auto: boolean; lastOk: boolean | null; lastMessage: string | null }[] }
    for (const x of r.targets)
      console.log(`${x.env}\t${x.username}@${x.host}:${x.port}\t${x.path}\t${x.auto ? "auto" : "manual"}\t${x.lastOk === null ? "never" : x.lastOk ? "ok" : "failed"}\t${x.lastMessage ?? ""}`)
    return
  }
  const base = `${envTarget(flags).base}/push`
  if (sub === "run") return void console.log(((await (await call(c, "POST", base)).json()) as { message: string }).message)
  if (sub === "remove") return void (await call(c, "DELETE", base), console.error("Removed."))
  if (sub !== "set") throw new Fail(`Usage: nimbus push list|set|run|remove --env E\n${HELP}`, 2)
  if (!flags.host || !flags.user || !flags.path) throw new Fail("push set needs --host, --user and --path.", 2)
  const body = {
    host: flags.host,
    port: Number(flags.port || 22),
    username: flags.user,
    path: flags.path,
    ...(flags.key && { privateKey: readFileSync(flags.key, "utf8") }),
    ...(flags["key-id"] && { keyId: flags["key-id"] }),
    postCommand: flags.command || "",
    auto: flags.auto === "true",
  }
  await call(c, "PUT", base, { body })
  console.error("Saved. Run `nimbus push run` to push now.")
}

// ---- registry build ---------------------------------------------------------

// * any run but /, ? one character but /, ** any number of folders.
const globRe = (p: string) =>
  p
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\u0000/g, "(?:.*/)?")
    .replace(/\u0001/g, ".*")

// .dockerignore: one pattern per line, relative to the folder; * ? ** work, ! brings a path back, the last match wins.
function ignoreMatcher(dir: string) {
  let lines: string[] = []
  try {
    lines = readFileSync(join(dir, ".dockerignore"), "utf8").split(/\r?\n/)
  } catch {}
  const rules = lines
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const neg = l.startsWith("!")
      const p = (neg ? l.slice(1) : l).replace(/^\/+|\/+$/g, "")
      return { neg, re: new RegExp(`^${globRe(p)}$`) }
    })
  const hasNeg = rules.some((r) => r.neg)
  // A path is out when its own name or any parent folder's matches (and no later ! rule says otherwise).
  const ignored = (rel: string) => {
    let out = false
    const parts = rel.split("/")
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i).join("/")
      for (const r of rules) if (r.re.test(sub)) out = !r.neg
    }
    return out && rel !== "Dockerfile" && rel !== ".dockerignore"
  }
  return { ignored, hasNeg }
}

function listFiles(dir: string): { rel: string; abs: string; mode: number; size: number; mtime: number; link?: string }[] {
  const { ignored, hasNeg } = ignoreMatcher(dir)
  const out: ReturnType<typeof listFiles> = []
  const walk = (rel: string) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name
      const abs = join(dir, ...r.split("/"))
      if (e.isDirectory()) {
        if (!hasNeg && ignored(r)) continue
        walk(r)
      } else if (!ignored(r)) {
        const st = e.isFile() ? statSync(abs, { throwIfNoEntry: false }) : null
        if (st) out.push({ rel: r, abs, mode: st.mode & 0o777, size: st.size, mtime: Math.floor(st.mtimeMs / 1000) })
      }
    }
  }
  walk("")
  return out
}

const pad = (n: number) => (512 - (n % 512)) % 512
function tarHeader(name: string, size: number, mode: number, mtime: number, type = "0") {
  const h = Buffer.alloc(512)
  const put = (s: string, at: number, len: number) => h.write(s.slice(0, len), at, "utf8")
  const oct = (n: number, len: number) => `${n.toString(8).padStart(len - 1, "0")}\0`
  put(name, 0, 100)
  put(oct(mode, 8), 100, 8)
  put(oct(0, 8), 108, 8)
  put(oct(0, 8), 116, 8)
  put(oct(size, 12), 124, 12)
  put(oct(mtime, 12), 136, 12)
  h.fill(0x20, 148, 156)
  put(type, 156, 1)
  put("ustar\0" + "00", 257, 8)
  let sum = 0
  for (const b of h) sum += b
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8)
  return h
}

// A gzip'd tar of the folder, streamed (names over 100 characters use a PAX header).
function packTar(dir: string) {
  async function* entries() {
    for (const f of listFiles(dir)) {
      if (Buffer.byteLength(f.rel) > 100) {
        // "<length> path=<name>\n", where the length counts its own digits.
        const rest = Buffer.byteLength(` path=${f.rel}\n`)
        let len = rest + 1
        while (String(len).length + rest !== len) len = String(len).length + rest
        const body = Buffer.from(`${len} path=${f.rel}\n`)
        yield tarHeader("PaxHeader", body.length, 0o644, f.mtime, "x")
        yield body
        yield Buffer.alloc(pad(body.length))
      }
      yield tarHeader(f.rel, f.size, f.mode, f.mtime)
      let sent = 0
      for await (const c of createReadStream(f.abs)) {
        sent += (c as Buffer).length
        yield c as Buffer
      }
      // A file that changed while reading would corrupt the archive; pad to the size promised.
      if (sent < f.size) yield Buffer.alloc(f.size - sent)
      yield Buffer.alloc(pad(f.size))
    }
    yield Buffer.alloc(1024)
  }
  return Readable.from(entries()).pipe(createGzip())
}

// Several -t, --platform and --build-arg are allowed, so this reads the arguments itself.
function buildArgs(argv: string[]) {
  const o = { dir: "", tags: [] as string[], platforms: [] as string[], args: [] as string[], file: "", token: "", server: "" }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const val = () => {
      const eq = a.indexOf("=")
      return eq > 0 && a.startsWith("--") ? a.slice(eq + 1) : (argv[++i] ?? "")
    }
    const flag = a.startsWith("--") ? a.slice(2).split("=")[0] : a
    if (flag === "-t" || flag === "tag") o.tags.push(val())
    else if (flag === "-f" || flag === "file") o.file = val()
    else if (flag === "platform") o.platforms.push(...val().split(","))
    else if (flag === "build-arg") o.args.push(val())
    else if (flag === "token") o.token = val()
    else if (flag === "server") o.server = val()
    else if (!a.startsWith("-") && !o.dir) o.dir = a
    else throw new Fail(`Unknown option ${a}\n${HELP}`, 2)
  }
  return o
}

async function registryBuild(argv: string[]) {
  const o = buildArgs(argv)
  if (!o.dir || !o.tags.length) throw new Fail("Usage: nimbus registry build DIR -t NAMESPACE/REPO[:TAG] [-t ...]", 2)
  if (!existsSync(join(o.dir, o.file || "Dockerfile"))) throw new Fail(`No ${o.file || "Dockerfile"} in ${o.dir}.`, 2)
  const names = o.tags.map((t) => {
    const m = /^([^:]+\/[^:]+?)(?::([^:/]+))?$/.exec(t)
    if (!m) throw new Fail(`"${t}" isn't NAMESPACE/REPO[:TAG].`, 2)
    return { repo: m[1], tag: m[2] ?? "latest" }
  })
  const repo = names[0].repo
  if (names.some((n) => n.repo !== repo)) throw new Fail("All -t options must name the same repository.", 2)
  const token = o.token || process.env.NIMBUS_REGISTRY_TOKEN
  if (!token) throw new Fail("A registry push token is needed: --token NMCR... or NIMBUS_REGISTRY_TOKEN.", 4)
  const server = (o.server || process.env.NIMBUS_SERVER || readJson<Config>(configFile()).server || "").replace(/\/+$/, "")
  if (!server) throw new Fail("No server. Set NIMBUS_SERVER or --server URL.", 2)
  const q = new URLSearchParams({ repo })
  names.forEach((n) => q.append("tag", n.tag))
  o.platforms.filter(Boolean).forEach((p) => q.append("platform", p))
  o.args.forEach((a) => q.append("arg", a))
  if (o.file) q.set("file", o.file)
  const auth = { authorization: `Bearer ${token}` }
  console.error(`Uploading ${o.dir} to ${server}…`)
  let res: Response
  try {
    res = await fetch(`${server}/api/v1/registry/builds?${q}`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/gzip" },
      body: Readable.toWeb(packTar(o.dir)) as ReadableStream,
      // @ts-expect-error Node needs this to send a stream
      duplex: "half",
    })
  } catch (e) {
    throw new Fail(`Cannot reach ${server}: ${(e as Error).message}`)
  }
  const made = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } }
  if (!res.ok || !made.id) throw new Fail(`${res.status}: ${made.error?.message ?? res.statusText}`, res.status === 401 ? 4 : 1)
  console.error(`Build ${made.id} started.`)

  // Follow the log; if the connection drops, pick up after the last line.
  let seq = -1
  let status = ""
  let reason: string | null = null
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const ev = await fetch(`${server}/api/v1/registry/builds/${made.id}/events?from=${seq}`, { headers: auth })
      if (!ev.ok || !ev.body) throw new Fail(`${ev.status}: could not follow the build.`)
      let buf = ""
      for await (const chunk of ev.body as unknown as AsyncIterable<Uint8Array>) {
        buf += Buffer.from(chunk).toString("utf8")
        let at
        while ((at = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, at)
          buf = buf.slice(at + 2)
          const type = /^event: (.+)$/m.exec(frame)?.[1]
          const data = /^data: (.+)$/m.exec(frame)?.[1]
          if (!type || !data) continue
          const d = JSON.parse(data)
          if (type === "line") {
            seq = d.seq
            console.log(d.text)
          } else if (type === "status") {
            status = d.status
            reason = d.reason
          } else if (type === "end") {
            if (status === "success") {
              console.error(`Built ${names.map((n) => `${repo}:${n.tag}`).join(", ")}.`)
              return
            }
            console.error(`Build ${status}${reason ? `: ${reason}` : ""}`)
            process.exitCode = 1
            return
          }
        }
      }
    } catch (e) {
      if (e instanceof Fail) throw e
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
  throw new Fail("Lost the connection to the server. Check the build in the web app.")
}

// ---- files: upload, download, ls, mkdir, rm, mv, sync (CONTRACT.md "File commands") -----------
type Meta = { takenAt?: string; lat?: number; lng?: number; description?: string }
type Job = { local: string; remote: string; size: number; sha?: string; meta?: Meta; album?: string; token?: string; fresh?: boolean }
type RNode = { id: string | null; kind: "file" | "folder"; name: string; size: number }
type TreeEntry = { id: string; path: string; kind: "file" | "folder"; size: number; sha256: string | null; versionId?: string | null }

class HttpFail extends Fail {
  status: number
  constructor(msg: string, code: number, status: number) {
    super(msg, code)
    this.status = status
  }
}

export function cleanRemote(p: string) {
  const parts = p.split("/").filter((s) => s && s !== ".")
  if (parts.includes("..")) throw new Fail(`Remote paths can't contain "..": ${p}`, 2)
  return parts.join("/")
}
const rjoin = (...p: string[]) => p.filter(Boolean).join("/")

async function fapi(c: Ctx, method: string, path: string, body?: unknown): Promise<any> {
  if (!c.token) throw new Fail("Not signed in. Run `nimbus login` or set NIMBUS_TOKEN.", 4)
  for (let i = 1; ; i++) {
    let res: Response
    try {
      res = await fetch(`${c.server}/api/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${c.token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (e) {
      if (i < 4) { await sleep(1000 * i); continue }
      throw new Fail(`Cannot reach ${c.server}: ${(e as Error).message}`)
    }
    if (res.ok) return res.json().catch(() => ({}))
    if ((res.status === 429 || res.status >= 500) && i < 4) { await sleep(res.status === 429 ? 15000 * i : 1000 * i); continue }
    const j = (await res.json().catch(() => ({}))) as { error?: string | { message?: string }; message?: string }
    const msg = j.message || (typeof j.error === "object" ? j.error?.message : "") || res.statusText
    if (res.status === 401) throw new HttpFail(`Unauthorized: ${msg.replace(/\.$/, "")}. Run \`nimbus login\`.`, 4, 401)
    throw new HttpFail(`${res.status}: ${msg}`, 1, res.status)
  }
}

async function resolveRemote(c: Ctx, p: string): Promise<RNode | null> {
  try {
    return (await fapi(c, "GET", `/path?p=${encodeURIComponent(p)}`)) as RNode
  } catch (e) {
    if (e instanceof HttpFail && e.status === 404) return null
    throw e
  }
}
async function mustResolve(c: Ctx, p: string) {
  const n = await resolveRemote(c, p)
  if (!n) throw new Fail(`Not found: /${p}`)
  return n
}
async function listFolder(c: Ctx, id: string | null) {
  const out: { name: string; kind: string; size: number; shortcut?: boolean }[] = []
  let cursor = ""
  do {
    const r = await fapi(c, "GET", `${id ? `/folders/${id}` : "/files"}?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`)
    out.push(...r.items)
    cursor = r.nextCursor ?? ""
  } while (cursor)
  return out.filter((i) => !i.shortcut)
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]) }))
}
const sha256File = (file: string) =>
  new Promise<string>((ok, no) => {
    const h = createHash("sha256")
    createReadStream(file).on("data", (d) => h.update(d)).on("error", no).on("end", () => ok(h.digest("hex")))
  })

// ---- pure rules (tested in test/files.test.ts) ----
const SUPP = "supplemental-metadata"
// The Takeout sidecar for a media file: `a.jpg.json`, `a.jpg.supplemental-metadata.json` (Takeout cuts
// that name short on long files), `a-edited.jpg` -> `a.jpg.json`, `a(1).jpg` -> `a.jpg(1).json`.
export function findSidecar(name: string, has: (n: string) => boolean): string | null {
  const dot = name.lastIndexOf(".")
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ""
  const bases = [name]
  if (stem.endsWith("-edited")) bases.push(stem.slice(0, -7) + ext)
  const dup = /^(.*)\((\d+)\)$/.exec(stem)
  if (dup) bases.push(`${dup[1]}${ext}(${dup[2]})`)
  for (const b of bases) {
    if (has(`${b}.json`)) return `${b}.json`
    for (let k = SUPP.length; k > 0; k--) if (has(`${b}.${SUPP.slice(0, k)}.json`)) return `${b}.${SUPP.slice(0, k)}.json`
  }
  return null
}
export function parseTakeout(text: string): Meta | null {
  let j: any
  try { j = JSON.parse(text) } catch { return null }
  const m: Meta = {}
  const ts = Number(j?.photoTakenTime?.timestamp)
  if (ts > 0) m.takenAt = new Date(ts * 1000).toISOString()
  for (const g of [j?.geoData, j?.geoDataExif]) {
    const lat = Number(g?.latitude), lng = Number(g?.longitude)
    if ((lat || lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) { m.lat = lat; m.lng = lng; break }
  }
  const d = typeof j?.description === "string" ? j.description.trim() : ""
  if (d) m.description = d
  return Object.keys(m).length ? m : null
}
const IMG = /\.(jpe?g|heic|heif|png|dng|cr2|cr3|nef|arw|webp|avif|gif|tiff?)$/i
const stemOf = (n: string) => n.toLowerCase().replace(/\.[^.]*$/, "")
// A live photo's .MOV/.MP4 or an .xmp sidecar belongs to the photo it names; this returns that photo.
export function companionOf(name: string, names: string[]): string | null {
  const lower = name.toLowerCase()
  if (/\.(mov|mp4)$/.test(lower)) return names.find((n) => IMG.test(n) && stemOf(n) === stemOf(name)) ?? null
  if (lower.endsWith(".xmp")) {
    const base = name.slice(0, -4)
    return names.find((n) => n === base) ?? names.find((n) => IMG.test(n) && stemOf(n) === base.toLowerCase()) ?? null
  }
  return null
}
export const monthDir = (d: Date) => `Camera/${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}`

// What `sync` does: upload what is new or changed (by SHA-256; by size when the server has no hash),
// trash remote files and folders that aren't local any more (only the top one of a removed tree).
export function syncDiff(local: { rel: string; sha: string; size: number }[], remote: TreeEntry[]) {
  const files = new Set(local.map((l) => l.rel))
  const dirs = new Set(local.flatMap((l) => l.rel.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"))))
  const byPath = new Map(remote.map((r) => [r.path, r]))
  const upload = local
    .filter((l) => { const r = byPath.get(l.rel); return !(r && r.kind === "file" && (r.sha256 ? r.sha256 === l.sha : r.size === l.size)) })
    .map((l) => l.rel)
  const gone = remote.filter((r) => !(r.kind === "file" ? files : dirs).has(r.path)).map((r) => r.path).sort()
  const trash = gone.filter((p) => !gone.some((q) => p.startsWith(q + "/")))
  return { upload, trash: trash.map((p) => byPath.get(p)!) }
}

// The files to send for `upload`: each argument is a file (kept by name) or a folder (kept with its tree).
// Symlinks inside a folder are skipped (a "skipped symlink" line), never followed, so a link loop can't recurse.
// `strict` (sync): anything that can't be read stops it, so a file it couldn't see isn't trashed on the server.
export function collect(args: string[], to: string, o: { photos: boolean; takeout: boolean; albums: boolean; strict?: boolean; skip?: (abs: string, isDir: boolean) => boolean }): Job[] {
  const jobs: Job[] = []
  const lists = new Map<string, { sorted: string[]; set: Set<string> }>()
  const names = (d: string) => {
    if (!lists.has(d)) { const sorted = readdirSync(d).sort(); lists.set(d, { sorted, set: new Set(sorted) }) }
    return lists.get(d)!
  }
  const one = (abs: string, rel: string) => {
    const name = basename(abs), dir = dirname(abs)
    if (o.takeout && name.toLowerCase().endsWith(".json")) return
    const meta = (f: string) => {
      if (!o.takeout) return undefined
      const sc = findSidecar(f, (n) => names(dir).set.has(n))
      return (sc && parseTakeout(readFileSync(join(dir, sc), "utf8"))) || undefined
    }
    const own = meta(name)
    let remote = rjoin(to, rel)
    if (o.photos) {
      const master = companionOf(name, names(dir).sorted) ?? name
      const m = master === name ? own : meta(master)
      remote = `${monthDir(m?.takenAt ? new Date(m.takenAt) : statSync(join(dir, master)).mtime)}/${name}`
    }
    jobs.push({ local: abs, remote, size: statSync(abs).size, meta: own, album: o.albums ? basename(dir) : undefined })
  }
  const links: string[] = []
  const unreadable = (p: string) => new Fail(`Can't read ${p}. Nothing was changed.`)
  const walk = (abs: string, rel: string) => {
    let list: string[]
    try { list = readdirSync(abs).sort() } catch (e) { throw o.strict ? unreadable(abs) : e }
    for (const n of list) {
      const p = join(abs, n)
      let st
      try { st = lstatSync(p) } catch {
        if (o.strict) throw unreadable(p)
        continue
      }
      if (o.skip?.(p, st.isDirectory())) continue
      if (st.isSymbolicLink()) links.push(p)
      else if (st.isDirectory()) walk(p, `${rel}/${n}`)
      else if (st.isFile()) one(p, `${rel}/${n}`)
    }
  }
  for (const a of args) {
    let st
    try { st = statSync(a) } catch { throw new Fail(`No such file or folder: ${a}`, 2) }
    if (st.isDirectory()) walk(resolve(a), basename(resolve(a)))
    else if (st.isFile()) one(resolve(a), basename(a))
  }
  // Printed once everything was read, so a stopped sync prints none.
  for (const p of links) console.log(`skipped symlink ${p}`)
  return jobs
}

// ---- upload engine ----
const progress = (done: number, total: number, bytes: number) => {
  if (process.stderr.isTTY) process.stderr.write(`\r${done}/${total} files, ${(bytes / 1048576).toFixed(1)} MB sent   `)
}
const PART = 8 * 1024 * 1024

// Hash, skip what the server has (unless `skip` is off), plan once, then send `n` at a time with tus.
// Prints one line per file; returns the counts.
async function uploadAll(c: Ctx, all: Job[], o: { n: number; skip: boolean; photos: boolean; conflict: "rename" | "version" }) {
  const count = { uploaded: 0, skipped: 0, failed: 0 }
  const fail = (j: Job, msg: string) => { count.failed++; console.log(`failed ${j.remote}: ${msg}`) }
  await pool(all.filter((j) => !j.sha), o.n, async (j) => { j.sha = await sha256File(j.local) })
  let jobs = all
  if (o.skip) {
    jobs = []
    for (let i = 0; i < all.length; i += 200) {
      const chunk = all.slice(i, i + 200)
      const r = await fapi(c, "POST", "/uploads/exists", { items: chunk.map((j) => ({ sha256: j.sha })) })
      chunk.forEach((j, k) => {
        if (r.matches[k]) { count.skipped++; console.log(`skipped ${j.remote} (already uploaded)`) } else jobs.push(j)
      })
    }
  }
  const todo: Job[] = []
  for (let i = 0; i < jobs.length; i += 5000) {
    const chunk = jobs.slice(i, i + 5000)
    const plan = await fapi(c, "POST", "/uploads/plan", { parentId: null, ...(o.photos ? { purpose: "camera" } : {}), entries: chunk.map((j) => ({ path: j.remote, size: j.size })) })
    if (plan.error) throw new Fail(plan.error)
    const bad = new Map<string, string>(plan.rejected.map((r: { path: string; reason: string }) => [r.path, r.reason]))
    for (const j of chunk) bad.has(j.remote) ? fail(j, bad.get(j.remote)!) : todo.push(Object.assign(j, { token: plan.token }))
  }
  if (!todo.length) return count
  const tus = ((await fapi(c, "GET", "/instance")) as { tusUrl: string }).tusUrl
  let sent = 0, done = 0
  await pool(todo, o.n, async (j) => {
    try {
      await sendOne(c, tus, j, o.conflict, (b) => { sent += b; progress(done, todo.length, sent) })
      count.uploaded++
      console.log(`uploaded ${j.remote} (${j.size})`)
    } catch (e) {
      fail(j, (e as Error).message)
    }
    progress(++done, todo.length, sent)
  })
  if (process.stderr.isTTY) process.stderr.write("\n")
  return count
}

async function sendOne(c: Ctx, tus: string, j: Job, conflict: string, onBytes: (n: number) => void) {
  const state = join(configDir(), "uploads", createHash("sha256").update(`${c.server}\n${j.remote}\n${j.sha}`).digest("hex"))
  const tusH = { "tus-resumable": "1.0.0" }
  // `fresh`: never continue an upload URL left by an earlier run (a transfer's token is its own).
  let url = !j.fresh && existsSync(state) ? readFileSync(state, "utf8").trim() : ""
  let offset = 0
  const fh = await open(j.local, "r")
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        if (url) {
          const h = await fetch(url, { method: "HEAD", headers: tusH })
          if (h.ok) offset = Number(h.headers.get("upload-offset") ?? 0)
          else if (h.status === 404 || h.status === 410) { url = ""; rmSync(state, { force: true }) }
          else throw new Error(`${h.status}`)
        }
        if (!url) {
          const meta = { filename: basename(j.remote), token: j.token!, path: j.remote, onConflict: conflict }
          const r = await fetch(tus, {
            method: "POST",
            headers: { ...tusH, "upload-length": String(j.size), "upload-metadata": Object.entries(meta).map(([k, v]) => `${k} ${Buffer.from(v).toString("base64")}`).join(",") },
          })
          if (r.status !== 201) throw new Error(`The server refused the upload (${r.status}).`)
          url = new URL(r.headers.get("location")!, tus).href
          offset = 0
          mkdirSync(dirname(state), { recursive: true, mode: 0o700 })
          writeFileSync(state, url + "\n", { mode: 0o600 })
        }
        while (offset < j.size) {
          const buf = Buffer.alloc(Math.min(PART, j.size - offset))
          const { bytesRead } = await fh.read(buf, 0, buf.length, offset)
          if (bytesRead !== buf.length) throw new Fail(`${j.local} changed while it was being sent.`)
          const r = await fetch(url, { method: "PATCH", headers: { ...tusH, "content-type": "application/offset+octet-stream", "upload-offset": String(offset) }, body: buf })
          if (r.status !== 204) throw new Error(`${r.status}`)
          offset += buf.length
          onBytes(buf.length)
        }
        break
      } catch (e) {
        if (e instanceof Fail || attempt >= 4) throw e
        await sleep(1000 * (attempt + 1))
      }
    }
  } finally {
    await fh.close()
  }
  await fapi(c, "POST", "/uploads/finish", { uploadUrl: url, sha256: j.sha, ...(j.meta ? { meta: j.meta } : {}), ...(j.album ? { album: j.album } : {}) })
  rmSync(state, { force: true })
}

const summary = (n: { uploaded: number; skipped: number; failed: number }) => {
  console.log(`${n.uploaded} uploaded, ${n.skipped} skipped, ${n.failed} failed`)
  if (n.failed) process.exitCode = 1
}
const jobsOf = (flags: Record<string, string>) => Math.max(1, Number(flags.jobs) || 4)

async function uploadCmd(flags: Record<string, string>, pos: string[]) {
  const paths = pos.slice(1)
  if (!paths.length) throw new Fail("Usage: nimbus upload <paths...> [--to DIR] [--photos] [--album-per-folder] [--takeout] [-j N]   |   upload - --name NAME [--to DIR]", 2)
  if (paths.includes("-")) return uploadStdin(flags, paths)
  if (flags.photos && flags.to) throw new Fail("Use --photos or --to, not both.", 2)
  const jobs = collect(paths, cleanRemote(flags.to ?? ""), { photos: !!flags.photos, takeout: !!flags.takeout, albums: !!flags["album-per-folder"] })
  summary(jobs.length ? await uploadAll(ctx(flags), jobs, { n: jobsOf(flags), skip: true, photos: !!flags.photos, conflict: "rename" }) : { uploaded: 0, skipped: 0, failed: 0 })
}

// `upload - --name NAME`: stdin goes to a temporary file first (hashed, resumable), then up like any file.
async function uploadStdin(flags: Record<string, string>, paths: string[]) {
  if (paths.length > 1) throw new Fail("- (stdin) must be the only path.", 2)
  const name = flags.name
  if (!name) throw new Fail("upload - needs --name NAME.", 2)
  const rname = cleanRemote(name)
  if (!rname) throw new Fail("--name is empty.", 2)
  if (flags.photos || flags.takeout || flags["album-per-folder"]) throw new Fail("--photos, --takeout and --album-per-folder don't work with stdin.", 2)
  const conflict = flags["on-conflict"] ?? "rename"
  if (conflict !== "rename" && conflict !== "version") throw new Fail("--on-conflict is rename or version.", 2)
  const c = ctx(flags)
  const dir = mkdtempSync(join(tmpdir(), "nimbus-stdin-"))
  try {
    const file = join(dir, "stdin")
    await pipeline(process.stdin, createWriteStream(file, { mode: 0o600 }))
    const job: Job = { local: file, remote: rjoin(cleanRemote(flags.to ?? ""), rname), size: statSync(file).size }
    summary(await uploadAll(c, [job], { n: 1, skip: true, photos: false, conflict }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// The original bytes (?download=1: a RAW's own file, not its preview), of `version` when given (a folder's tree).
// A part file left from another version would splice two versions, so the result is checked against the
// served version's SHA-256 and started over on a mismatch.
async function fetchTo(c: Ctx, id: string, dest: string, size: number, version?: string | null) {
  mkdirSync(dirname(resolve(dest)), { recursive: true })
  if (size === 0) return void writeFileSync(dest, "")
  const part = `${dest}.nimbus-part`
  for (let attempt = 0; ; attempt++) {
    let have = existsSync(part) ? statSync(part).size : 0
    if (have > size) { rmSync(part); have = 0 }
    try {
      const d = (await fapi(c, "GET", `/items/${id}/preview?download=1${version ? `&v=${version}` : ""}`)) as { url: string; sha256?: string | null }
      if (have < size) {
        const res = await fetch(d.url, { headers: have ? { range: `bytes=${have}-` } : {} })
        if (res.status !== 200 && res.status !== 206) throw new Fail(`${res.status}: couldn't download ${dest}`)
        const append = have > 0 && res.status === 206
        await pipeline(Readable.fromWeb(res.body as never), createWriteStream(part, { flags: append ? "a" : "w" }))
      }
      if (statSync(part).size !== size) throw new Error("short download")
      if (d.sha256 && (await sha256File(part)) !== d.sha256) {
        rmSync(part)
        throw new Error("the downloaded file doesn't match the server's (it changed meanwhile)")
      }
      return renameSync(part, dest)
    } catch (e) {
      if (e instanceof Fail || attempt >= 3) throw e
      await sleep(1000 * (attempt + 1))
    }
  }
}

async function downloadCmd(flags: Record<string, string>, pos: string[]) {
  if (!pos[1]) throw new Fail("Usage: nimbus download <remote> [local]", 2)
  const c = ctx(flags)
  const remote = cleanRemote(pos[1])
  const node = await mustResolve(c, remote)
  if (flags.version && node.kind === "folder") throw new Fail("Versions are for files.", 2)
  if (node.kind === "file") {
    const dest = pos[2] ? (existsSync(pos[2]) && statSync(pos[2]).isDirectory() ? join(pos[2], node.name) : pos[2]) : node.name
    const v = flags.version ? pickVersion((await fileVersions(c, remote)).vs, remote, flags.version) : undefined
    const size = v ? v.size : node.size
    await fetchTo(c, node.id!, dest, size, v?.id)
    return console.log(`downloaded ${dest} (${size})`)
  }
  const base = pos[2] ?? (node.name || "files")
  const tree = (await fapi(c, "GET", `/tree${node.id ? `?folder=${node.id}` : ""}`)) as { entries: TreeEntry[]; truncated: boolean }
  if (tree.truncated) throw new Fail("That folder is too big to download in one go. Download parts of it.")
  mkdirSync(base, { recursive: true })
  let failed = 0
  for (const e of tree.entries) {
    if (!safeRel(e.path)) { failed++; console.log(`failed ${e.path}: unsafe path from the server`); continue }
    const dest = join(base, ...e.path.split("/"))
    if (e.kind === "folder") { mkdirSync(dest, { recursive: true }); continue }
    if (existsSync(dest) && statSync(dest).size === e.size) { console.log(`skipped ${dest}`); continue }
    try {
      await fetchTo(c, e.id, dest, e.size, e.versionId)
      console.log(`downloaded ${dest} (${e.size})`)
    } catch (err) {
      failed++
      console.log(`failed ${dest}: ${(err as Error).message}`)
    }
  }
  if (failed) process.exitCode = 1
}

async function lsCmd(flags: Record<string, string>, pos: string[]) {
  const c = ctx(flags)
  const remote = cleanRemote(pos[1] ?? "")
  const node = await mustResolve(c, remote)
  if (node.kind === "file") return console.log(`f\t${node.size}\t${node.name}`)
  const items = await listFolder(c, node.id)
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  items.sort((a, b) => (a.kind === b.kind ? cmp(a.name, b.name) : a.kind === "folder" ? -1 : 1))
  for (const i of items) console.log(i.kind === "folder" ? `d\t-\t${i.name}/` : `f\t${i.size}\t${i.name}`)
}

async function mkdirCmd(flags: Record<string, string>, pos: string[]) {
  const p = cleanRemote(pos[1] ?? "")
  if (!p) throw new Fail("Usage: nimbus mkdir <remote>", 2)
  const r = await fapi(ctx(flags), "POST", "/uploads/folders", { parentId: null, paths: [p] })
  if (r.error) throw new Fail(r.error)
  console.log(`created /${p}`)
}

async function rmCmd(flags: Record<string, string>, pos: string[]) {
  const p = cleanRemote(pos[1] ?? "")
  if (!p) throw new Fail("Usage: nimbus rm <remote>   (moves it to the trash)", 2)
  const c = ctx(flags)
  await fapi(c, "POST", "/items/trash", { ids: [(await mustResolve(c, p)).id] })
  console.log(`trashed /${p}`)
}

async function mvCmd(flags: Record<string, string>, pos: string[]) {
  const src = cleanRemote(pos[1] ?? ""), dst = cleanRemote(pos[2] ?? "")
  if (!src || !pos[2]) throw new Fail("Usage: nimbus mv <src> <dst>", 2)
  const c = ctx(flags)
  const node = await mustResolve(c, src)
  const up = (p: string) => p.split("/").slice(0, -1).join("/")
  const into = await resolveRemote(c, dst)
  // An existing folder takes the item in; otherwise dst names the new parent folder and name.
  const target = into?.kind === "folder" ? rjoin(dst, node.name) : dst
  const parent = into?.kind === "folder" ? into : await mustResolve(c, up(dst))
  if (parent.kind !== "folder") throw new Fail(`/${up(dst)} is a file.`)
  const name = target.split("/").at(-1)!
  if (name !== node.name) await fapi(c, "PATCH", `/items/${node.id}`, { name })
  if ((await mustResolve(c, up(src))).id !== parent.id) await fapi(c, "POST", "/items/move", { ids: [node.id], parentId: parent.id })
  console.log(`moved /${src} -> /${target}`)
}

// One-way mirror. Returns how many failed; the caller sets the exit code.
async function oneWay(c: Ctx, local: string, remote: string, o: { dry: boolean; force: boolean; jobs: number; exclude: string[] }) {
  if (!remote && !o.force) throw new Fail("That would mirror into the whole of My files and trash everything else there. Name a folder, or add --force.", 2)
  if (!existsSync(local) || !statSync(local).isDirectory()) throw new Fail(`Not a folder: ${local}`, 2)
  const ign = makeIgnore(local, o.exclude)
  const top = resolve(local)
  const jobs = collect([local], "", { photos: false, takeout: false, albums: false, strict: true, skip: (abs, isDir) => ign(relative(top, abs).split(sep).join("/"), isDir) })
  const root = basename(top) + "/"
  jobs.forEach((j) => { j.remote = j.remote.slice(root.length) })
  await pool(jobs, o.jobs, async (j) => { j.sha = await sha256File(j.local) })
  const node = await resolveRemote(c, remote)
  if (node?.kind === "file") throw new Fail(`/${remote} is a file.`)
  const tree = node ? ((await fapi(c, "GET", `/tree${node.id ? `?folder=${node.id}` : ""}`)) as { entries: TreeEntry[]; truncated: boolean }) : { entries: [], truncated: false }
  if (tree.truncated) throw new Fail("That remote folder is too big to compare in one go.")
  // ponytail: a remote folder holding only ignored files is still trashed whole when nothing local is left under it.
  const d = syncDiff(jobs.map((j) => ({ rel: j.remote, sha: j.sha!, size: j.size })), tree.entries.filter((e) => !ign(e.path, e.kind === "folder")))
  const up = new Set(d.upload)
  const full = (p: string) => rjoin(remote, p)
  if (o.dry) {
    d.trash.forEach((t) => console.log(`would trash /${full(t.path)}`))
    d.upload.forEach((p) => console.log(`would upload /${full(p)}`))
    console.log(`dry run: ${d.upload.length} to upload, ${d.trash.length} to trash`)
    return 0
  }
  for (let i = 0; i < d.trash.length; i += 1000) {
    await fapi(c, "POST", "/items/trash", { ids: d.trash.slice(i, i + 1000).map((t) => t.id) })
    d.trash.slice(i, i + 1000).forEach((t) => console.log(`trashed /${full(t.path)}`))
  }
  const todo = jobs.filter((j) => up.has(j.remote)).map((j) => ({ ...j, remote: full(j.remote) }))
  const n = todo.length ? await uploadAll(c, todo, { n: o.jobs, skip: false, photos: false, conflict: "version" }) : { uploaded: 0, skipped: 0, failed: 0 }
  console.log(`${n.uploaded} uploaded, ${d.trash.length} trashed, ${n.failed} failed`)
  return n.failed
}

// ---- more file commands (CONTRACT.md "More file commands") --------------------------------------
export function formatBytes(n: number) {
  const U = ["B", "KB", "MB", "GB", "TB"]
  let i = 0
  while (n >= 1024 && i < U.length - 1) { n /= 1024; i++ }
  return `${i ? n.toFixed(n < 10 ? 1 : 0) : n} ${U[i]}`
}
const sizeOf = (flags: Record<string, string>) => (n: number) => (flags.bytes ? String(n) : formatBytes(n))
const bcmp = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))
const pjson = (x: unknown) => console.log(JSON.stringify(x, null, 2))
const stray = (pos: string[], n: number, usage: string) => { if (pos.length > n) throw new Fail(`${usage}\nA stray extra word: quote it, or use --flag=VALUE.`, 2) }

// Asks on stderr when stdin is a terminal; `y`/`yes` goes ahead.
async function confirm(flags: Record<string, string>, question: string) {
  if (flags.yes) return
  if (!process.stdin.isTTY) throw new Fail("Add --yes to do this without a prompt.", 2)
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  const a = (await rl.question(question)).trim().toLowerCase()
  rl.close()
  if (a === "y" || a === "yes") return
  console.error("Nothing was changed.")
  throw new Fail("", 1)
}

// Every page of a list route.
async function pages(c: Ctx, path: string) {
  const out: any[] = []
  let cursor = ""
  do {
    const r = await fapi(c, "GET", `${path}${path.includes("?") ? "&" : "?"}limit=1000${cursor ? `&cursor=${enc(cursor)}` : ""}`)
    out.push(...r.items)
    cursor = r.nextCursor == null ? "" : String(r.nextCursor)
  } while (cursor)
  return out
}
// A message from a 4xx the server explained (fapi prefixes the status).
const plainMsg = (e: unknown) => (e as Error).message.replace(/^\d+: /, "")

const nodeOf = async (c: Ctx, remote: string, usage: string) => {
  const n = await mustResolve(c, remote)
  if (!n.id) throw new Fail(usage, 2)
  return n
}

// ---- link ----
async function linkCmd(flags: Record<string, string>, pos: string[]) {
  const c = ctx(flags)
  const sub = pos[1]
  if (sub === "list") {
    if (!pos[2]) throw new Fail("Usage: nimbus link list REMOTE", 2)
    stray(pos, 3, "Usage: nimbus link list REMOTE")
    const n = await nodeOf(c, cleanRemote(pos[2]), "Name a file or folder.")
    const links = ((await fapi(c, "GET", `/items/${n.id}/shares`)) as { links: any[] }).links
    if (flags.json) return pjson(links)
    for (const l of links) {
      const fl = [l.allowView && "view", l.allowDownload && "download", l.allowUpload && "upload", l.hasPassword && "password"].filter(Boolean).join(",") || "-"
      console.log(`${l.id}\t${c.server}/s/${l.token}\t${l.viewCount}\t${l.downloadCount}\t${l.expiresAt ?? "never"}\t${fl}\t${l.name ?? ""}`)
    }
    return
  }
  if (sub === "revoke") {
    if (!pos[2]) throw new Fail("Usage: nimbus link revoke ID|URL", 2)
    stray(pos, 3, "Usage: nimbus link revoke ID|URL")
    let id = pos[2]
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      const at = id.indexOf("/s/")
      const token = (at >= 0 ? id.slice(at + 3) : id).split(/[?#]/)[0].replace(/\/+$/, "")
      let found = ""
      for (const it of (await pages(c, "/shared?by=me")).filter((i) => i.hasLink)) {
        const l = ((await fapi(c, "GET", `/items/${it.id}/shares`)) as { links: any[] }).links.find((x) => x.token === token)
        if (l) { found = l.id; break }
      }
      if (!found) throw new Fail("No link of yours has that address.")
      id = found
    }
    await fapi(c, "DELETE", `/links/${enc(id)}`)
    return console.log(`revoked ${id}`)
  }
  if (sub === "log") {
    if (!pos[2]) throw new Fail("Usage: nimbus link log ID [--limit N]", 2)
    stray(pos, 3, "Usage: nimbus link log ID [--limit N]")
    const limit = Math.min(500, Math.max(1, Math.floor(Number(flags.limit ?? 20)) || 20))
    const r = (await fapi(c, "GET", `/links/${enc(pos[2])}/events?limit=${limit}`)) as { events: { at: string; kind: string; ip: string | null; detail: string | null }[] }
    for (const e of r.events) console.log(`${e.at}\t${e.kind}\t${e.ip ?? "-"}\t${e.detail ?? ""}`)
    return
  }
  const usage = "Usage: nimbus link REMOTE [--name L] [--password[=PW]] [--expires D] [--no-download] [--request]   |   link list REMOTE   |   link revoke ID|URL   |   link log ID"
  if (!sub) throw new Fail(usage, 2)
  stray(pos, 2, usage)
  const minutes = flags.expires ? durationMinutes(flags.expires, "--expires") : 0
  const n = await nodeOf(c, cleanRemote(sub), "Name a file or folder.")
  const password = pwFlag(flags)
  const made = (await fapi(c, "POST", `/items/${n.id}/links`, { name: flags.name, password, request: flags.request ? true : undefined })) as { id: string }
  const patch: Record<string, unknown> = {}
  if (flags.expires) patch.expiresAt = new Date(Date.now() + minutes * 60000).toISOString()
  if (flags["no-download"]) patch.allowDownload = false
  if (Object.keys(patch).length) {
    try { await fapi(c, "PATCH", `/links/${made.id}`, patch) } catch (e) {
      await fapi(c, "DELETE", `/links/${made.id}`).catch(() => {})
      throw e
    }
  }
  const link = ((await fapi(c, "GET", `/items/${n.id}/shares`)) as { links: any[] }).links.find((l) => l.id === made.id)
  if (!link) throw new Fail("The link was made but the server didn't list it.")
  console.log(`${c.server}/s/${link.token}`)
  pwNote(flags, password)
}

// ---- find ----
const FIND_TYPES = ["folder", "image", "video", "doc", "pdf", "audio", "code", "archive", "other"]
const FIND_WHEN = ["today", "week", "month", "year"]
const FIND_IN = ["name", "text", "speech", "picture", "comments"]
async function findCmd(flags: Record<string, string>, pos: string[]) {
  const text = pos.slice(1).join(" ")
  const oneOf = (flag: string, v: string | undefined, list: string[]) => {
    if (v !== undefined && !list.includes(v)) throw new Fail(`--${flag} is one of: ${list.join(", ")}.`, 2)
  }
  oneOf("type", flags.type, FIND_TYPES)
  oneOf("modified", flags.modified, FIND_WHEN)
  for (const w of (flags.in ?? "").split(",").filter(Boolean)) oneOf("in", w, FIND_IN)
  if (!text && !flags.type && !flags.modified && !flags.tag) throw new Fail("Give a search word or a filter (--type, --modified, --tag).", 2)
  const c = ctx(flags)
  const q = new URLSearchParams({ q: text })
  if (flags.type) q.set("type", flags.type)
  if (flags.modified) q.set("modified", flags.modified)
  if (flags.in) q.set("found", flags.in)
  if (flags.tag) {
    const tag = ((await fapi(c, "GET", "/tags")) as { tags: { id: string; name: string }[] }).tags.find((t) => t.name.toLowerCase() === flags.tag.toLowerCase())
    if (!tag) throw new Fail(`No tag named ${flags.tag}.`)
    q.set("tag", tag.id)
  }
  const hits = await pages(c, `/search?${q}`)
  if (flags.json) return pjson(hits)
  for (const h of hits) {
    const path = h.path ?? `shared:${h.owner}/${h.name}`
    console.log(h.kind === "folder" ? `d\t-\t${path}/` : `f\t${h.size}\t${path}`)
    if (flags.snippet && h.snippet) console.log(`\t${h.snippet.replace(/[\u0001\u0002]/g, "").replace(/\r?\n|\r/g, " ")}`)
  }
}

// ---- trash ----
const trashPath = (i: any) => i.trashedFrom ?? i.name
// Ids or paths (compared to where they were trashed from); all resolved before anything changes.
function trashTargets(items: any[], targets: string[]) {
  const hit = new Set<string>()
  for (const t of targets) {
    const byId = items.find((i) => i.id === t)
    if (byId) { hit.add(byId.id); continue }
    const p = cleanRemote(t)
    const m = items.filter((i) => cleanRemote(trashPath(i)).toLowerCase() === p.toLowerCase())
    if (m.length > 1) {
      console.error(`${p} is in the trash ${m.length} times:`)
      m.forEach((i) => console.error(`${i.id}\t${i.trashedAt}`))
      throw new Fail("", 2)
    }
    if (!m.length) throw new Fail(`Not in the trash: ${t}`)
    hit.add(m[0].id)
  }
  return items.filter((i) => hit.has(i.id))
}
async function trashCmd(flags: Record<string, string>, pos: string[]) {
  const c = ctx(flags)
  const sub = pos[1] ?? "list"
  const items = await pages(c, "/trash")
  const chosen = () => {
    const targets = pos.slice(2)
    if (flags.all) { if (targets.length || flags.since) throw new Fail("--all stands alone.", 2); return items }
    if (flags.since) {
      if (targets.length) throw new Fail("Name items or use --since, not both.", 2)
      const from = Date.now() - durationMinutes(flags.since, "--since") * 60000
      return items.filter((i) => i.trashedAt && Date.parse(i.trashedAt) >= from)
    }
    if (!targets.length) throw new Fail(`Usage: nimbus trash ${sub} TARGET... ${sub === "restore" ? "| --all | --since D" : "[--yes]"}`, 2)
    return trashTargets(items, targets)
  }
  if (sub === "list") {
    stray(pos, 2, "Usage: nimbus trash [list] [-b] [--json]")
    if (flags.json) return pjson(items)
    const sz = sizeOf(flags)
    for (const i of items) console.log(`${i.id}\t${i.kind === "folder" ? "d" : "f"}\t${i.kind === "folder" ? "-" : sz(i.size)}\t${i.trashedAt}\t${trashPath(i)}${i.kind === "folder" ? "/" : ""}`)
    return
  }
  if (sub === "restore") {
    const sel = chosen()
    for (let i = 0; i < sel.length; i += 1000) {
      const chunk = sel.slice(i, i + 1000)
      try { await fapi(c, "POST", "/items/restore", { ids: chunk.map((x) => x.id) }) } catch (e) {
        if (e instanceof HttpFail && e.status === 400) throw new Fail(plainMsg(e))
        throw e
      }
      chunk.forEach((x) => console.log(`restored /${cleanRemote(trashPath(x))}`))
    }
    return
  }
  if (sub === "rm") {
    const sel = chosen()
    if (!sel.length) return
    await confirm(flags, `Delete ${sel.length} item(s) for good? [y/N] `)
    for (let i = 0; i < sel.length; i += 1000) {
      const chunk = sel.slice(i, i + 1000)
      await fapi(c, "POST", "/items/delete", { ids: chunk.map((x) => x.id) })
      chunk.forEach((x) => console.log(`deleted /${cleanRemote(trashPath(x))}`))
    }
    return
  }
  if (sub === "empty") {
    if (!items.length) return console.log("The trash is empty.")
    await confirm(flags, `Delete everything in the trash (${items.length} items) for good? [y/N] `)
    await fapi(c, "POST", "/trash/empty")
    return console.log(`emptied the trash (${items.length} items)`)
  }
  throw new Fail("Usage: nimbus trash [list] | restore TARGET... | rm TARGET... | empty", 2)
}

// ---- versions ----
type Ver = { id: string; number: number; size: number; createdAt: string; uploadedBy: string | null; note: string | null; keep: boolean; current: boolean }
async function fileVersions(c: Ctx, remote: string) {
  const n = await mustResolve(c, remote)
  if (n.kind === "folder") throw new Fail("Versions are for files.", 2)
  const vs = ((await fapi(c, "GET", `/items/${n.id}/versions`)) as { versions: Ver[] }).versions.slice().sort((a, b) => b.number - a.number)
  return { node: n, vs }
}
const pickVersion = (vs: Ver[], remote: string, ref: string) => {
  const m = /^v?(\d+)$/.exec(ref)
  const v = (m && vs.find((x) => x.number === Number(m[1]))) || vs.find((x) => x.id === ref)
  if (!v) throw new Fail(`/${remote} has no version ${ref}.`)
  return v
}
async function versionsCmd(flags: Record<string, string>, pos: string[]) {
  const c = ctx(flags)
  const sub = ["restore", "keep", "note", "rm", "prune"].includes(pos[1]) ? pos[1] : ""
  const usage = "Usage: nimbus versions REMOTE | restore REMOTE REF | keep REMOTE REF [--off] | note REMOTE REF \"TEXT\" | rm REMOTE REF | prune REMOTE"
  if (!pos[1]) throw new Fail(usage, 2)
  if (!sub) {
    stray(pos, 2, usage)
    const remote = cleanRemote(pos[1])
    const { vs } = await fileVersions(c, remote)
    if (flags.json) return pjson(vs)
    for (const v of vs) console.log(`v${v.number}\t${v.id}\t${v.size}\t${v.createdAt}\t${v.uploadedBy ?? "-"}\t${[v.current && "current", v.keep && "keep"].filter(Boolean).join(",") || "-"}\t${v.note ?? ""}`)
    return
  }
  if (!pos[2]) throw new Fail(usage, 2)
  const remote = cleanRemote(pos[2])
  const { node, vs } = await fileVersions(c, remote)
  if (sub === "prune") {
    stray(pos, 3, usage)
    await confirm(flags, `Delete every older version of /${remote} except kept ones? [y/N] `)
    const r = (await fapi(c, "DELETE", `/items/${node.id}/versions`)) as { count: number }
    return console.log(`deleted ${r.count} older versions`)
  }
  if (!pos[3]) throw new Fail(usage, 2)
  const v = pickVersion(vs, remote, pos[3])
  if (sub === "restore") { stray(pos, 4, usage); await fapi(c, "POST", `/versions/${v.id}/current`); return console.log(`restored /${remote} to v${v.number}`) }
  if (sub === "keep") { stray(pos, 4, usage); await fapi(c, "PATCH", `/versions/${v.id}`, { keep: !flags.off }); return console.log(`${flags.off ? "unkept" : "kept"} v${v.number}`) }
  if (sub === "note") {
    if (pos[4] === undefined) throw new Fail(usage, 2)
    stray(pos, 5, usage)
    await fapi(c, "PATCH", `/versions/${v.id}`, { note: pos[4] })
    return console.log(`noted v${v.number}`)
  }
  stray(pos, 4, usage)
  await confirm(flags, `Delete v${v.number} of /${remote} for good? [y/N] `)
  await fapi(c, "DELETE", `/versions/${v.id}`)
  console.log(`deleted v${v.number}`)
}

// ---- du, quota ----
async function duCmd(flags: Record<string, string>, pos: string[]) {
  stray(pos, 2, "Usage: nimbus du [REMOTE] [-b] [--json]")
  const c = ctx(flags)
  const n = await mustResolve(c, cleanRemote(pos[1] ?? ""))
  if (n.kind === "file") throw new Fail("du works on folders.", 2)
  const f = ((await fapi(c, "GET", `/storage${n.id ? `?folder=${n.id}` : ""}`)) as { folder: { bytes: number; items: { name: string; kind: string; size: number }[] } }).folder
  if (flags.json) return pjson(f)
  const sz = sizeOf(flags)
  for (const i of f.items.slice().sort((a, b) => b.size - a.size || bcmp(a.name, b.name))) console.log(`${sz(i.size)}\t${i.name}${i.kind === "folder" ? "/" : ""}`)
  console.log(`${sz(f.bytes)}\ttotal`)
}
async function quotaCmd(flags: Record<string, string>) {
  const u = ((await fapi(ctx(flags), "GET", "/storage")) as { usage: Record<string, number | null> & { used: number; quota: number | null; registry: number; registryQuota: number | null } }).usage
  if (flags.json) return pjson(u)
  const sz = sizeOf(flags)
  console.log(u.quota == null ? `used ${sz(u.used)} (no limit)` : `used ${sz(u.used)} of ${sz(u.quota)} (${u.quota > 0 ? Math.floor((u.used * 100) / u.quota) : 0}%)`)
  for (const [label, k] of [["images", "images"], ["videos", "videos"], ["docs", "docs"], ["other", "other"], ["vault", "vault"], ["versions and trash", "extra"], ["transfers", "transfers"]] as const)
    console.log(`${label}\t${sz(u[k] as number)}`)
  if (u.registryQuota != null || u.registry > 0) console.log(`registry\t${sz(u.registry)}${u.registryQuota != null ? ` of ${sz(u.registryQuota)}` : ""}`)
}

// ---- cat ----
async function catCmd(flags: Record<string, string>, pos: string[]) {
  if (!pos[1]) throw new Fail("Usage: nimbus cat REMOTE [--version REF]", 2)
  stray(pos, 2, "Usage: nimbus cat REMOTE [--version REF]")
  const c = ctx(flags)
  const remote = cleanRemote(pos[1])
  const n = await mustResolve(c, remote)
  if (n.kind === "folder") throw new Fail("cat works on files.", 2)
  let v: Ver | undefined, size = n.size
  if (flags.version) { v = pickVersion((await fileVersions(c, remote)).vs, remote, flags.version); size = v.size }
  if (size === 0) return
  const d = (await fapi(c, "GET", `/items/${n.id}/preview?download=1${v ? `&v=${enc(v.id)}` : ""}`)) as { url: string }
  const res = await fetch(d.url)
  if (res.status !== 200 || !res.body) throw new Fail(`${res.status}: couldn't read /${remote}`)
  await pipeline(Readable.fromWeb(res.body as never), process.stdout, { end: false })
}

// ---- transfer ----
async function transferCmd(flags: Record<string, string>, pos: string[]) {
  const c = ctx(flags)
  const sub = pos[1]
  if (sub === "list") {
    stray(pos, 2, "Usage: nimbus transfer list [--json]")
    const ts = ((await fapi(c, "GET", "/transfers")) as { transfers: any[] }).transfers
    if (flags.json) return pjson(ts)
    for (const t of ts) console.log(`${t.id}\t${t.status}\t${t.fileCount}\t${t.bytes}\t${t.downloads}\t${t.expiresAt}\t${t.title ?? ""}`)
    return
  }
  if (sub === "revoke") {
    if (pos.length !== 3) throw new Fail("Usage: nimbus transfer revoke ID", 2)
    await fapi(c, "POST", `/transfers/${enc(pos[2])}/revoke`)
    return console.log(`revoked ${pos[2]}`)
  }
  if (sub === "log") {
    if (pos.length !== 3) throw new Fail("Usage: nimbus transfer log ID", 2)
    const r = (await fapi(c, "GET", `/transfers/${enc(pos[2])}`)) as { events: { at: string; who: string; kind: string; ip: string | null; detail: string | null }[] }
    for (const e of r.events) console.log(`${e.at}\t${e.who}\t${e.kind}\t${e.ip ?? "-"}\t${e.detail ?? ""}`)
    return
  }
  const paths = pos.slice(1)
  const emails = (flags.to ?? "").split(",").map((s) => s.trim()).filter(Boolean)
  if (!paths.length) throw new Fail("Usage: nimbus transfer PATH... [--remote] [--to EMAIL[,EMAIL]] [--link] [--days N] [--password[=PW]] [--downloads N] [--title T] [--message M]", 2)
  if (!emails.length && !flags.link) throw new Fail("Give --to EMAIL and/or --link.", 2)
  const whole = (flag: string, v: string) => {
    if (!/^[1-9]\d*$/.test(v)) throw new Fail(`${flag} is a whole number.`, 2)
    return Number(v)
  }
  const downloads = flags.downloads ? whole("--downloads", flags.downloads) : undefined
  const o = ((await fapi(c, "GET", "/transfers")) as { options: { enabled: boolean; maxDays: number; email: boolean } }).options
  if (!o.enabled) throw new Fail("Transfers are off on this server.")
  if (emails.length && !o.email) throw new Fail("This server can't send email; use --link.")
  const days = flags.days ? whole("--days", flags.days) : Math.min(7, o.maxDays)
  if (days > o.maxDays) throw new Fail(`This server keeps transfers up to ${o.maxDays} days.`, 2)
  const nodeIds: string[] = []
  let jobs: Job[] = []
  if (flags.remote) for (const p of paths) nodeIds.push((await nodeOf(c, cleanRemote(p), "Name a file or folder.")).id!)
  else {
    jobs = collect(paths, "", { photos: false, takeout: false, albums: false })
    if (!jobs.length) throw new Fail("There are no files to send.", 2)
  }
  const password = pwFlag(flags)
  const made = (await fapi(c, "POST", "/transfers", { nodeIds, title: flags.title, message: flags.message, days, password, downloadLimit: downloads, emails, link: !!flags.link })) as { id: string }
  if (jobs.length) {
    const tus = ((await fapi(c, "GET", "/instance")) as { tusUrl: string }).tusUrl
    for (const j of jobs) {
      try {
        j.sha = await sha256File(j.local)
        j.fresh = true
        j.token = ((await fapi(c, "POST", `/transfers/${made.id}/files`, { name: basename(j.remote), size: j.size })) as { token: string }).token
        await sendOne(c, tus, j, "rename", () => {})
        console.log(`added ${j.remote} (${j.size})`)
      } catch (e) {
        console.log(`failed ${j.remote}: ${(e as Error).message}`)
        await fapi(c, "POST", `/transfers/${made.id}/revoke`).catch(() => {})
        process.exitCode = 1
        return
      }
    }
  }
  const t = ((await fapi(c, "POST", `/transfers/${made.id}/finalise`)) as { transfer: { linkToken: string | null } }).transfer
  if (t.linkToken) console.log(`${c.server}/t/${t.linkToken}`)
  if (emails.length) console.error(`Emailed ${emails.join(", ")}.`)
  pwNote(flags, password)
}

// ---- sync: ignores, rules, two-way, pairs, watch, service (CONTRACT.md "Sync, both ways") ----
const BUILTIN_IGNORE = [".DS_Store", "Thumbs.db", "desktop.ini", "*.nimbus-part", "~$*", ".~lock.*#", "*.swp", ".nimbus-sync-trash/"]
type IgnoreRule = { neg: boolean; dirOnly: boolean; anchored: boolean; re: RegExp }
function parseIgnore(lines: string[]): IgnoreRule[] {
  const rules: IgnoreRule[] = []
  for (const raw of lines) {
    let l = raw.trim()
    if (!l || l.startsWith("#")) continue
    const neg = l.startsWith("!")
    if (neg) l = l.slice(1)
    const dirOnly = l.endsWith("/")
    l = l.replace(/\/+$/, "")
    if (!l) continue
    const anchored = l.includes("/")
    rules.push({ neg, dirOnly, anchored, re: new RegExp(`^${globRe(l.replace(/^\/+/, ""))}$`) })
  }
  return rules
}
// gitignore-style (see the contract): built-ins first, then the file, then --exclude; the last match wins;
// an ignored folder hides everything under it. `rel` is relative to the synced folder, "/" separated.
export function ignoreRules(lines: string[]) {
  const user = parseIgnore([...BUILTIN_IGNORE, ...lines])
  const one = (rel: string, isDir: boolean) => {
    const name = rel.slice(rel.lastIndexOf("/") + 1)
    const hit = (r: IgnoreRule) => (!r.dirOnly || isDir) && r.re.test(r.anchored ? rel : name)
    let out = false
    for (const r of user) if (hit(r)) out = !r.neg
    return out
  }
  return (rel: string, isDir: boolean) => {
    const parts = rel.split("/")
    for (let i = 1; i < parts.length; i++) if (one(parts.slice(0, i).join("/"), true)) return true
    return one(rel, isDir)
  }
}
function makeIgnore(dir: string, exclude: string[]) {
  let lines: string[] = []
  try { lines = readFileSync(join(dir, ".nimbusignore"), "utf8").split(/\r?\n/) } catch {}
  return ignoreRules([...lines, ...exclude])
}
const splitExclude = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean)

// A path from the server (or the state file) is only used under the synced folder when it can't leave it.
export const safeRel = (p: string) =>
  !!p && !p.startsWith("/") && !/^[A-Za-z]:/.test(p) && !p.includes("\0") && !p.includes("\\") && !p.split("/").some((s) => s === ".." || s === "." || s === "")

// Port of SyncRules.kt (apps/mobile/modules/nimbus-android). A side is a stamp (a file's SHA-256, "/" for a folder) or null.
export type Kind = "NOOP" | "UPLOAD" | "DOWNLOAD" | "CONFLICT" | "DELETE_REMOTE" | "DELETE_LOCAL" | "ADOPT" | "FORGET"
export type Action = { path: string; kind: Kind; conflictPath?: string }
export function decide(local: string | null, remote: string | null, base: string | null, twoWay = true): Kind {
  if (!twoWay) return local == null || local === base ? "NOOP" : "UPLOAD"
  if (local == null && remote == null) return base != null ? "FORGET" : "NOOP"
  if (remote == null) return base === local ? "DELETE_LOCAL" : "UPLOAD"
  if (local == null) return base === remote ? "DELETE_REMOTE" : "DOWNLOAD"
  if (local === remote) return base === local ? "NOOP" : "ADOPT"
  if (base == null) return "CONFLICT"
  if (local === base) return "DOWNLOAD"
  if (remote === base) return "UPLOAD"
  return "CONFLICT"
}
export function plan(local: Map<string, string>, remote: Map<string, string>, base: Map<string, string>, twoWay: boolean, device: string, broken: Set<string> = new Set()): Action[] {
  const taken = new Set([...local.keys(), ...remote.keys()].map((p) => p.toLowerCase()))
  const out: Action[] = []
  for (const path of [...new Set([...local.keys(), ...remote.keys(), ...base.keys()])].sort(bcmp)) {
    const r = remote.get(path) ?? null
    const kind = twoWay && broken.has(path) && r != null ? "DOWNLOAD" : decide(local.get(path) ?? null, r, base.get(path) ?? null, twoWay)
    if (kind === "NOOP") continue
    if (kind === "CONFLICT") {
      const beside = conflictPath(path, device, taken)
      taken.add(beside.toLowerCase())
      out.push({ path, kind, conflictPath: beside })
    } else out.push({ path, kind })
  }
  return out
}
// "docs/report.docx" -> "docs/report (conflict, HOST).docx"; a second one for the same path adds a number.
export function conflictPath(path: string, device: string, taken: Set<string>) {
  const slash = path.lastIndexOf("/")
  const dir = slash < 0 ? "" : path.slice(0, slash)
  const name = path.slice(slash + 1)
  const dot = name.lastIndexOf(".")
  const stem = dot <= 0 ? name : name.slice(0, dot)
  const ext = dot <= 0 ? "" : name.slice(dot)
  const who = Array.from(device.replace(/[/\\\u0000-\u001f]/g, "_").trim() || "computer").slice(0, 40).join("")
  for (let n = 1; ; n++) {
    const candidate = `${dir ? `${dir}/` : ""}${stem} (${n === 1 ? `conflict, ${who}` : `conflict, ${who}, ${n}`})${ext}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
}
// Many deletions at once usually mean a folder that wasn't read properly: stop and ask.
export function massDelete(actions: Action[], tracked: number) {
  const limit = Math.max(10, Math.floor(tracked / 2))
  return actions.filter((a) => a.kind === "DELETE_LOCAL").length > limit || actions.filter((a) => a.kind === "DELETE_REMOTE").length > limit
}
// A folder delete goes ahead only when everything under it is a delete of the same kind (or gone from both
// sides): then the paths below are just forgotten. Otherwise the folder stays and comes back from the other side.
export function collapseDeletes(actions: Action[], isFolder: (p: string) => boolean): Action[] {
  const all = actions.map((a) => ({ ...a }))
  const dirs = all.filter((a) => (a.kind === "DELETE_REMOTE" || a.kind === "DELETE_LOCAL") && isFolder(a.path)).sort((a, b) => a.path.split("/").length - b.path.split("/").length || bcmp(a.path, b.path))
  const below = new Map<string, Action[]>(dirs.map((d) => [d.path, []]))
  for (const a of all) for (let i = a.path.lastIndexOf("/"); i > 0; i = a.path.lastIndexOf("/", i - 1)) below.get(a.path.slice(0, i))?.push(a)
  for (const d of dirs) {
    if (d.kind !== "DELETE_REMOTE" && d.kind !== "DELETE_LOCAL") continue // already swallowed by a folder above
    const sub = below.get(d.path)!
    if (sub.every((a) => a.kind === d.kind || a.kind === "FORGET")) sub.forEach((a) => { if (a.kind === d.kind) a.kind = "FORGET" })
    else d.kind = d.kind === "DELETE_REMOTE" ? "DOWNLOAD" : "UPLOAD"
  }
  return all
}
export const stateId = (server: string, email: string, absLocal: string, remote: string) => createHash("sha256").update(`${server}\n${email}\n${absLocal}\n${remote}`).digest("hex")

// ---- state, lock, sync trash ----
type Ent = { kind: "file" | "folder"; sha?: string; size: number; mtime: number; rv?: string }
type St = { paths: Map<string, Ent>; last?: { at: string; failed: number } }
const syncDir = () => join(configDir(), "sync")
type StateFile = { version?: number; server?: string; email?: string; local?: string; remote?: string; base?: Record<string, Ent>; last?: St["last"] }
function loadState(id: string): St {
  const j = readJson<StateFile>(join(syncDir(), `${id}.json`))
  return { paths: new Map(Object.entries(j.base ?? {})), last: j.last }
}
function saveState(id: string, st: St, who: { server: string; email: string; local: string; remote: string }) {
  mkdirSync(syncDir(), { recursive: true, mode: 0o700 })
  writeAtomic(join(syncDir(), `${id}.json`), JSON.stringify({ version: 1, ...who, base: Object.fromEntries(st.paths), last: st.last }))
}
// A pair's state files, found by its folders (no sign-in needed).
function statesOf(p: Pair) {
  let names: string[] = []
  try { names = readdirSync(syncDir()) } catch {}
  return names.filter((f) => f.endsWith(".json") && f !== "pairs.json").map((f) => f.slice(0, -5)).filter((id) => {
    const j = readJson<StateFile>(join(syncDir(), `${id}.json`))
    return j.local === p.local && j.remote === p.remote
  })
}
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM" }
}
// A pid file; a live pid refuses, a dead one is taken over (tmp file renamed over it only while it still names that pid).
function lockFor(id: string) {
  mkdirSync(syncDir(), { recursive: true, mode: 0o700 })
  const f = join(syncDir(), `${id}.lock`)
  const me = String(process.pid)
  const release = () => { try { if (readFileSync(f, "utf8").trim() === me) rmSync(f, { force: true }) } catch {} }
  for (let i = 0; i < 25; i++) {
    try {
      writeFileSync(f, me, { flag: "wx", mode: 0o600 })
      return release
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
    }
    let raw: string
    try { raw = readFileSync(f, "utf8").trim() } catch { continue }
    const pid = Number(raw) || 0
    if (pid > 0 && alive(pid)) throw new Fail(`This folder is already syncing (pid ${pid}).`)
    let young = false
    try { young = pid <= 0 && Date.now() - statSync(f).mtimeMs < 5000 } catch { continue }
    if (young) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); continue }
    const tmp = `${f}.${process.pid}.tmp`
    writeFileSync(tmp, me, { mode: 0o600 })
    try {
      // ponytail: a rename can't be conditional, so two takers in the same instant can still both pass; the re-read below makes the loser back off.
      if (readFileSync(f, "utf8").trim() === raw) renameSync(tmp, f)
    } catch {} finally { rmSync(tmp, { force: true }) }
    try { if (readFileSync(f, "utf8").trim() === me) return release } catch {}
  }
  throw new Fail("Couldn't lock this folder for syncing.")
}
const syncTrashRoot = () =>
  platform() === "win32" ? join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "nimbus", "sync-trash")
  : platform() === "darwin" ? join(homedir(), "Library", "Application Support", "nimbus", "sync-trash")
  : join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "nimbus", "sync-trash")
const stamp = (d = new Date()) => {
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}
const lstatOrNull = (p: string) => { try { return lstatSync(p) } catch { return null } }
function toSyncTrash(abs: string, rel: string, pair: string, when: string) {
  const name = pair.replace(/[/\\\u0000-\u001f]/g, "_")
  const dest = join(syncTrashRoot(), name === "." || name === ".." || !name ? "_" : name, when, ...rel.split("/"))
  mkdirSync(dirname(dest), { recursive: true })
  try { renameSync(abs, dest) } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e
    cpSync(abs, dest, { recursive: true })
    rmSync(abs, { recursive: true, force: true })
  }
}

// ---- two-way run ----
type Pair = { name: string; local: string; remote: string; twoWay: boolean; exclude: string[]; device?: string; saved?: boolean; root?: boolean }
type LEnt = { kind: "file" | "folder"; size: number; mtime: number; abs: string; sha?: string }
function scanLocal(root: string, ign: (rel: string, isDir: boolean) => boolean) {
  const files = new Map<string, LEnt>()
  const broken = new Set<string>()
  const unreadable = (p: string) => new Fail(`Can't read ${p}. Nothing was changed.`)
  const walk = (abs: string, rel: string) => {
    let names: string[]
    try { names = readdirSync(abs) } catch { throw unreadable(abs) }
    for (const n of names) {
      const p = join(abs, n), r = rel ? `${rel}/${n}` : n
      let st
      try { st = lstatSync(p) } catch { throw unreadable(p) }
      if (st.isFile() && n.endsWith(".nimbus-part")) broken.add(r.slice(0, -".nimbus-part".length))
      if (ign(r, st.isDirectory()) || st.isSymbolicLink()) continue
      if (st.isDirectory()) { files.set(r, { kind: "folder", size: 0, mtime: 0, abs: p }); walk(p, r) }
      else if (st.isFile()) files.set(r, { kind: "file", size: st.size, mtime: Math.floor(st.mtimeMs), abs: p })
    }
  }
  walk(root, "")
  return { files, broken }
}

type TwoOpts = { dry: boolean; force: boolean; jobs: number; id: string; email: string; stop: () => boolean }
async function twoWay(c: Ctx, p: Pair, o: TwoOpts) {
  const { local: root, remote } = p
  if (!remote && !o.force && !p.root) throw new Fail("That would sync the whole of My files. Name a folder, or add --force.", 2)
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Fail(`Not a folder: ${root}`, 2)
  const device = p.device || hostname()
  const ign = makeIgnore(root, p.exclude)
  const release = o.dry ? () => {} : lockFor(o.id)
  try {
    const st = loadState(o.id)
    const { files: L, broken } = scanLocal(root, ign)
    await pool([...L.entries()].filter(([path, e]) => {
      const b = st.paths.get(path)
      if (e.kind !== "file") return false
      if (b?.kind === "file" && b.sha && b.size === e.size && b.mtime === e.mtime) { e.sha = b.sha; return false }
      return true
    }), o.jobs, async ([, e]) => { try { e.sha = await sha256File(e.abs) } catch { throw new Fail(`Can't read ${e.abs}. Nothing was changed.`) } })

    const node = await resolveRemote(c, remote)
    if (node?.kind === "file") throw new Fail(`/${remote} is a file.`)
    const tree = node ? ((await fapi(c, "GET", `/tree${node.id ? `?folder=${node.id}` : ""}`)) as { entries: TreeEntry[]; truncated: boolean }) : { entries: [] as TreeEntry[], truncated: false }
    if (tree.truncated) throw new Fail("That remote folder is too big to compare in one go.")
    let failed = 0
    const R = new Map<string, TreeEntry>()
    for (const e of tree.entries) {
      if (!safeRel(e.path)) { failed++; console.log(`failed ${e.path}: unsafe path from the server`); continue }
      if (!ign(e.path, e.kind === "folder")) R.set(e.path, e)
    }
    // A file on one side and a folder on the other: reported, and everything under it left alone.
    const bad = [...L.keys()].filter((k) => R.has(k) && R.get(k)!.kind !== L.get(k)!.kind).sort(bcmp)
    const dead = (path: string) => bad.some((b) => path === b || path.startsWith(`${b}/`))
    for (const b of bad) { failed++; console.log(`failed ${b}: a file on one side and a folder on the other`) }
    const lst = new Map<string, string>(), rst = new Map<string, string>(), bst = new Map<string, string>()
    for (const [k, e] of L) if (!dead(k)) lst.set(k, e.kind === "folder" ? "/" : e.sha!)
    for (const [k, e] of R) {
      if (dead(k)) continue
      const b = st.paths.get(k)
      // No hash on the server yet: the version id stands in, and a version we wrote ourselves counts as the base.
      rst.set(k, e.kind === "folder" ? "/" : e.sha256 ?? (b?.rv && b.rv === e.versionId && b.sha ? b.sha : `v:${e.versionId}`))
    }
    for (const [k, b] of st.paths) if (!dead(k) && safeRel(k)) bst.set(k, b.kind === "folder" ? "/" : b.sha!)
    const isFolder = (k: string) => (L.get(k) ?? R.get(k) ?? st.paths.get(k))?.kind === "folder"
    const first = plan(lst, rst, bst, true, device, broken)
    const actions = collapseDeletes(first, isFolder)
    const depth = (a: Action) => a.path.split("/").length
    const creates = actions.filter((a) => (a.kind === "UPLOAD" || a.kind === "DOWNLOAD") && isFolder(a.path)).sort((a, b) => depth(a) - depth(b) || bcmp(a.path, b.path))
    const fileActs = actions.filter((a) => (a.kind === "UPLOAD" || a.kind === "DOWNLOAD" || a.kind === "CONFLICT") && !isFolder(a.path))
    const dels = actions.filter((a) => a.kind === "DELETE_REMOTE" || a.kind === "DELETE_LOCAL").sort((a, b) => depth(b) - depth(a) || bcmp(a.path, b.path))
    const lab = (path: string) => (isFolder(path) ? `${path}/` : path)

    if (o.dry || !o.force) {
      const wouldLines = () => {
        creates.forEach((a) => console.log(`would create ${a.path}/ (${a.kind === "UPLOAD" ? "server" : "here"})`))
        fileActs.forEach((a) => console.log(a.kind === "CONFLICT" ? `would conflict ${a.path} -> ${a.conflictPath}` : `would ${a.kind === "UPLOAD" ? "upload" : "download"} ${a.path}`))
        dels.forEach((a) => console.log(`would ${a.kind === "DELETE_REMOTE" ? "trash" : "remove"} ${lab(a.path)}`))
      }
      const n = (k: Kind) => fileActs.filter((a) => a.kind === k).length
      if (o.dry) {
        wouldLines()
        console.log(`dry run: ${n("UPLOAD")} to upload, ${n("DOWNLOAD")} to download, ${dels.filter((a) => a.kind === "DELETE_REMOTE").length} to trash, ${dels.filter((a) => a.kind === "DELETE_LOCAL").length} to remove, ${n("CONFLICT")} conflicts`)
        return failed
      }
      if (massDelete(dels, st.paths.size)) {
        wouldLines()
        throw new Fail(`This run would trash ${dels.filter((a) => a.kind === "DELETE_REMOTE").length} on the server and remove ${dels.filter((a) => a.kind === "DELETE_LOCAL").length} here (of ${st.paths.size} tracked). Check both folders, then run again with --force.`)
      }
    }

    // ---- go ----
    let lastSave = 0
    const save = (now = false) => {
      if (!now && Date.now() - lastSave < 1000) return
      lastSave = Date.now()
      saveState(o.id, st, { server: c.server, email: o.email, local: root, remote })
    }
    const full = (path: string) => rjoin(remote, path)
    const localAbs = (path: string) => {
      if (!safeRel(path)) throw new Error("unsafe path from the server")
      const parts = path.split("/")
      let cur = root
      for (const s of parts.slice(0, -1)) {
        cur = join(cur, s)
        if (lstatOrNull(cur)?.isSymbolicLink()) throw new Error(`unsafe path: ${s} is a link`)
      }
      return join(cur, parts[parts.length - 1])
    }
    const count = { up: 0, down: 0, trashed: 0, removed: 0, conflicts: 0 }
    const fail = (path: string, e: unknown) => { failed++; console.log(`failed ${path}: ${(e as Error).message}`) }
    // Both sides already agree, or it's gone from both: nothing to do but remember.
    for (const a of first) {
      if (a.kind === "FORGET") st.paths.delete(a.path)
      else if (a.kind === "ADOPT") {
        const le = L.get(a.path)!, re = R.get(a.path)!
        st.paths.set(a.path, le.kind === "folder" ? { kind: "folder", size: 0, mtime: 0 } : { kind: "file", sha: le.sha, size: le.size, mtime: le.mtime, ...(re.sha256 == null && re.versionId ? { rv: re.versionId } : {}) })
      }
    }
    // The stat of files that haven't changed, so they're not hashed again next time.
    for (const [path, e] of L) {
      const b = st.paths.get(path)
      if (e.kind === "file" && b?.kind === "file" && b.sha === e.sha && (b.size !== e.size || b.mtime !== e.mtime)) st.paths.set(path, { ...b, size: e.size, mtime: e.mtime })
    }
    if (!node && remote) await fapi(c, "POST", "/uploads/folders", { parentId: null, paths: [remote] })

    for (const a of creates) {
      if (o.stop()) break
      try {
        if (a.kind === "UPLOAD") {
          const r = await fapi(c, "POST", "/uploads/folders", { parentId: null, paths: [full(a.path)] })
          if (r.error) throw new Error(r.error)
        } else mkdirSync(localAbs(a.path), { recursive: true })
        st.paths.set(a.path, { kind: "folder", size: 0, mtime: 0 })
        console.log(`created ${a.path}/ (${a.kind === "UPLOAD" ? "server" : "here"})`)
        save()
      } catch (e) { fail(`${a.path}/`, e) }
    }

    // Uploads are planned together (one token per batch), then every file action runs -j at a time.
    type UJ = Job & { conflict: "rename" | "version"; reject?: string }
    const ups = new Map<string, UJ>()
    for (const a of fileActs) {
      const le = L.get(a.path)
      if (a.kind === "UPLOAD") ups.set(a.path, { local: le!.abs, remote: full(a.path), size: le!.size, sha: le!.sha, conflict: R.has(a.path) ? "version" : "rename" })
      else if (a.kind === "CONFLICT") {
        const j: UJ = { local: "", remote: full(a.conflictPath!), size: le!.size, sha: le!.sha, conflict: "rename" }
        try { j.local = localAbs(a.conflictPath!); localAbs(a.path) } catch (e) { j.reject = (e as Error).message }
        ups.set(a.path, j)
      }
    }
    const all = [...ups.values()].filter((j) => !j.reject)
    let tus = ""
    // A plan that can't be had fails every file that needed it, and the run goes on to the summary.
    try {
      for (let i = 0; i < all.length; i += 5000) {
        const chunk = all.slice(i, i + 5000)
        const pl = await fapi(c, "POST", "/uploads/plan", { parentId: null, entries: chunk.map((j) => ({ path: j.remote, size: j.size })) })
        if (pl.error) throw new Error(pl.error)
        const rej = new Map<string, string>(pl.rejected.map((r: { path: string; reason: string }) => [r.path, r.reason]))
        for (const j of chunk) { j.token = pl.token; j.reject = rej.get(j.remote) }
      }
      if (all.length) tus = ((await fapi(c, "GET", "/instance")) as { tusUrl: string }).tusUrl
    } catch (e) {
      if (e instanceof Fail && e.code === 4) throw e
      for (const j of all) j.reject ||= (e as Error).message
    }
    const download = async (path: string) => {
      const re = R.get(path)!, dest = localAbs(path)
      await fetchTo(c, re.id, dest, re.size, re.versionId)
      const s = statSync(dest)
      st.paths.set(path, { kind: "file", sha: re.sha256 ?? (await sha256File(dest)), size: s.size, mtime: Math.floor(s.mtimeMs), ...(re.sha256 == null && re.versionId ? { rv: re.versionId } : {}) })
    }
    await pool(fileActs, o.jobs, async (a) => {
      if (o.stop()) return
      try {
        const le = L.get(a.path)
        const j = ups.get(a.path)
        if (j?.reject) throw new Error(j.reject)
        if (a.kind === "DOWNLOAD") {
          await download(a.path)
          count.down++
          console.log(`downloaded ${a.path} (${R.get(a.path)!.size})`)
        } else if (a.kind === "UPLOAD") {
          await sendOne(c, tus, j!, j!.conflict, () => {})
          // The stat from the scan, not now: a file edited while it went up is seen as changed next time.
          st.paths.set(a.path, { kind: "file", sha: le!.sha, size: le!.size, mtime: le!.mtime })
          count.up++
          console.log(`uploaded ${a.path} (${le!.size})`)
        } else {
          if (lstatOrNull(j!.local)) throw new Error(`${a.conflictPath} already exists`)
          renameSync(localAbs(a.path), j!.local)
          await sendOne(c, tus, j!, "rename", () => {})
          st.paths.set(a.conflictPath!, { kind: "file", sha: le!.sha, size: le!.size, mtime: le!.mtime })
          await download(a.path)
          count.conflicts++
          console.log(`conflict ${a.path} -> ${a.conflictPath}`)
        }
        save()
      } catch (e) { fail(a.path, e) }
    })

    const when = stamp()
    const drop = (path: string) => { for (const k of [...st.paths.keys()]) if (k === path || k.startsWith(`${path}/`)) st.paths.delete(k) }
    const remoteDels = dels.filter((a) => a.kind === "DELETE_REMOTE")
    for (let i = 0; i < remoteDels.length && !o.stop(); i += 1000) {
      const chunk = remoteDels.slice(i, i + 1000)
      try {
        await fapi(c, "POST", "/items/trash", { ids: chunk.map((a) => R.get(a.path)!.id) })
        for (const a of chunk) { count.trashed++; console.log(`trashed ${lab(a.path)}`); drop(a.path) }
        save()
      } catch (e) { chunk.forEach((a) => fail(a.path, e)) }
    }
    for (const a of dels.filter((x) => x.kind === "DELETE_LOCAL")) {
      if (o.stop()) break
      try {
        toSyncTrash(localAbs(a.path), a.path, p.name, when)
        count.removed++
        console.log(`removed ${lab(a.path)} (to sync trash)`)
        drop(a.path)
        save()
      } catch (e) { fail(a.path, e) }
    }
    st.last = { at: new Date().toISOString(), failed }
    save(true)
    console.log(`${count.up} uploaded, ${count.down} downloaded, ${count.trashed} trashed, ${count.removed} removed, ${count.conflicts} conflicts, ${failed} failed`)
    return failed
  } finally {
    release()
  }
}

// ---- saved pairs ----
const pairsFile = () => join(syncDir(), "pairs.json")
const loadPairs = () => readJson<{ pairs?: Pair[] }>(pairsFile()).pairs ?? []
function savePairs(pairs: Pair[]) {
  mkdirSync(syncDir(), { recursive: true, mode: 0o700 })
  writeAtomic(pairsFile(), JSON.stringify({ pairs }, null, 2))
}
const SYNC_USAGE = "Usage: nimbus sync LOCALDIR REMOTEDIR [--two-way] [--dry-run] [--force] [--exclude P] [--watch]\n       nimbus sync [NAME] [--watch]   nimbus sync add|list|remove|status|service"
const lastOf = (p: Pair) => {
  const l = statesOf(p).map((id) => loadState(id).last).filter(Boolean).sort((a, b) => (a!.at < b!.at ? 1 : -1))[0]
  return l ? `${l.at} ${l.failed ? `${l.failed} failed` : "ok"}` : "never"
}

async function runPair(c: Ctx, p: Pair, flags: Record<string, string>, stop: () => boolean = () => false) {
  const dry = !!flags["dry-run"], force = !!flags.force, jobs = jobsOf(flags)
  if (!p.twoWay && !p.saved) return oneWay(c, p.local, p.remote, { dry, force, jobs, exclude: p.exclude })
  const w = (await (await call(c, "GET", "/whoami")).json()) as { email?: string }
  const id = stateId(c.server, w.email ?? "", p.local, p.remote)
  if (p.twoWay) return twoWay(c, p, { dry, force, jobs, id, email: w.email ?? "", stop })
  const failed = await oneWay(c, p.local, p.remote, { dry, force: force || !!p.root, jobs, exclude: p.exclude })
  if (!dry && p.saved) {
    const st = loadState(id)
    st.last = { at: new Date().toISOString(), failed }
    saveState(id, st, { server: c.server, email: w.email ?? "", local: p.local, remote: p.remote })
  }
  return failed
}

// ---- service ----
const SERVICE = "nimbus-sync.service", PLIST = "org.nimbus.sync", TASK = "Nimbus sync"
const unitFile = () => join(homedir(), ".config", "systemd", "user", SERVICE)
const plistFile = () => join(homedir(), "Library", "LaunchAgents", `${PLIST}.plist`)
const sh = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" })
  return { status: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error }
}
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
// systemd: double quotes when needed, with \ " escaped and % $ doubled.
// ExecStart= also expands $, Environment= doesn't.
export const systemdQuote = (s: string, env = false) => (/^[A-Za-z0-9_.\/:@+=,-]+$/.test(s) ? s : `"${s.replace(/[\\"]/g, "\\$&").replace(env ? /%/g : /[%$]/g, "$&$&")}"`)
function program() {
  const file = realpathSync(process.argv[1])
  return /\.(c|m)?js$/.test(file) || file.endsWith(".ts") ? [process.execPath, file] : [file]
}
function serviceState(): "running" | "stopped" | "not installed" {
  const os = platform()
  if (os === "win32") {
    const r = sh("schtasks", ["/Query", "/TN", TASK, "/FO", "LIST"])
    return r.status ? "not installed" : /Running/.test(r.stdout) ? "running" : "stopped"
  }
  if (os === "darwin") {
    if (!existsSync(plistFile())) return "not installed"
    return /"PID"/.test(sh("launchctl", ["list", PLIST]).stdout) ? "running" : "stopped"
  }
  if (!existsSync(unitFile())) return "not installed"
  return sh("systemctl", ["--user", "is-active", SERVICE]).stdout.trim() === "active" ? "running" : "stopped"
}
function needOk(r: ReturnType<typeof sh>, what: string) {
  if (r.status) throw new Fail(`${what} failed: ${(r.stderr || r.stdout || r.error?.message || "").trim()}`)
}
function serviceInstall() {
  if (!loadPairs().length) throw new Fail("Add a pair first: nimbus sync add LOCALDIR REMOTEDIR", 2)
  const prog = program()
  const os = platform()
  const cfg = process.env.NIMBUS_CONFIG_DIR
  if (os !== "win32" && os !== "darwin" && [...prog, cfg ?? ""].some((a) => /[\r\n]/.test(a))) throw new Fail("A path with a line break in it can't go in a service file.", 2)
  if (os === "win32") {
    needOk(sh("schtasks", ["/Create", "/TN", TASK, "/SC", "ONLOGON", "/TR", `${prog.map((a) => `"${a}"`).join(" ")} sync --watch`, "/F"]), "schtasks")
    sh("schtasks", ["/Run", "/TN", TASK])
    return console.log(`installed ${TASK} (running)`)
  }
  if (os === "darwin") {
    const uid = process.getuid!()
    const args = [...prog, "sync", "--watch"].map((a) => `    <string>${xml(a)}</string>`).join("\n")
    const log = xml(join(homedir(), "Library", "Logs", "nimbus-sync.log"))
    mkdirSync(dirname(plistFile()), { recursive: true })
    mkdirSync(join(homedir(), "Library", "Logs"), { recursive: true })
    writeFileSync(plistFile(), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${PLIST}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>${cfg ? `\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>NIMBUS_CONFIG_DIR</key>\n    <string>${xml(cfg)}</string>\n  </dict>` : ""}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${log}</string>
  <key>StandardErrorPath</key>
  <string>${log}</string>
</dict>
</plist>
`, { mode: 0o644 })
    sh("launchctl", ["bootout", `gui/${uid}/${PLIST}`])
    needOk(sh("launchctl", ["bootstrap", `gui/${uid}`, plistFile()]), "launchctl")
    return console.log(`installed ${PLIST} (running)`)
  }
  mkdirSync(dirname(unitFile()), { recursive: true })
  writeFileSync(unitFile(), `[Unit]
Description=Nimbus sync
After=network-online.target

[Service]
ExecStart=${[...prog, "sync", "--watch"].map((a) => systemdQuote(a)).join(" ")}
${cfg ? `Environment=${systemdQuote(`NIMBUS_CONFIG_DIR=${cfg}`, true)}\n` : ""}Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
`, { mode: 0o644 })
  needOk(sh("systemctl", ["--user", "daemon-reload"]), "systemctl daemon-reload")
  needOk(sh("systemctl", ["--user", "enable", "--now", SERVICE]), "systemctl enable")
  console.log(`installed ${SERVICE} (running)`)
  console.error("To keep it running while you're logged out: loginctl enable-linger $USER")
}
// Returns the name it removed, or null when nothing was installed.
function serviceRemove() {
  const os = platform()
  if (serviceState() === "not installed") return null
  if (os === "win32") { sh("schtasks", ["/End", "/TN", TASK]); sh("schtasks", ["/Delete", "/TN", TASK, "/F"]); return TASK }
  if (os === "darwin") { sh("launchctl", ["bootout", `gui/${process.getuid!()}/${PLIST}`]); rmSync(plistFile(), { force: true }); return PLIST }
  sh("systemctl", ["--user", "disable", "--now", SERVICE])
  rmSync(unitFile(), { force: true })
  sh("systemctl", ["--user", "daemon-reload"])
  return SERVICE
}

// ---- watch ----
const hhmmss = () => new Date().toTimeString().slice(0, 8)
function listSig(dir: string, ign: (rel: string, isDir: boolean) => boolean) {
  const out: string[] = []
  const walk = (abs: string, rel: string) => {
    for (const n of readdirSync(abs).sort()) {
      const r = rel ? `${rel}/${n}` : n
      const st = lstatSync(join(abs, n))
      if (ign(r, st.isDirectory())) continue
      out.push(`${r} ${st.size} ${st.mtimeMs}`)
      if (st.isDirectory()) walk(join(abs, n), r)
    }
  }
  walk(dir, "")
  return out.join("\n")
}
async function watchPairs(c: Ctx, pairs: Pair[], flags: Record<string, string>) {
  let stopping = false, running = false
  let fatal: Fail | null = null
  const due = new Map<string, number>()
  const nextFull = new Map<string, number>()
  const ac = new AbortController()
  const touch = (name?: string) => {
    // Changes during a run (ours and anyone's) start one more run after it, so none is missed.
    if (stopping) return
    for (const p of pairs) if (!name || p.name === name) due.set(p.name, Date.now() + 2000)
  }
  for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, () => { stopping = true; ac.abort(); if (!running) process.exit(0) })

  // This computer's changes: recursive fs.watch, or a listing every 5 s where that isn't available.
  for (const p of pairs) {
    if (!existsSync(p.local)) continue
    const ign = makeIgnore(p.local, p.exclude)
    try {
      const w = watch(p.local, { recursive: true }, (_ev, f) => {
        if (f && ign(f.toString().split(sep).join("/"), false)) return
        touch(p.name)
      })
      w.on("error", () => {})
    } catch {
      const sig = () => { try { return listSig(p.local, ign) } catch { return "" } }
      let last = sig()
      setInterval(() => {
        const s = sig()
        if (s !== last) { last = s; touch(p.name) }
      }, 5000).unref()
    }
  }
  // The server's: any `event: files` is a reason to look.
  void (async () => {
    let delay = 1
    while (!stopping) {
      let idle: NodeJS.Timeout | undefined
      let onAbort: (() => void) | undefined
      try {
        const conn = new AbortController()
        onAbort = () => conn.abort()
        ac.signal.addEventListener("abort", onAbort, { once: true })
        const bump = () => { clearTimeout(idle); idle = setTimeout(() => conn.abort(), 90000) }
        bump()
        const res = await fetch(`${c.server}/api/v1/files/events`, { headers: { authorization: `Bearer ${c.token}`, accept: "text/event-stream" }, signal: conn.signal })
        if (res.status === 401) { fatal = new Fail("Unauthorized. Run `nimbus login`.", 4); return }
        if (!res.ok || !res.body) throw new Error(String(res.status))
        delay = 1
        let buf = ""
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          bump()
          buf += Buffer.from(chunk).toString("utf8")
          let at
          while ((at = buf.indexOf("\n")) >= 0) {
            if (/^event: files\s*$/.test(buf.slice(0, at))) touch()
            buf = buf.slice(at + 1)
          }
        }
      } catch {}
      if (onAbort) ac.signal.removeEventListener("abort", onAbort)
      clearTimeout(idle)
      if (stopping) return
      await sleep(delay * 1000)
      delay = Math.min(60, delay * 2)
    }
  })()

  for (const p of pairs) due.set(p.name, 0)
  while (!stopping && !fatal) {
    const now = Date.now()
    const todo = pairs.filter((p) => (due.get(p.name) ?? Infinity) <= now || (nextFull.get(p.name) ?? Infinity) <= now)
    if (todo.length) {
      running = true
      for (const p of todo) {
        due.delete(p.name)
        if (stopping) break
        console.log(`== ${p.name} ${hhmmss()}`)
        try { await runPair(c, p, flags, () => stopping) } catch (e) {
          if (e instanceof Fail && e.code === 4) fatal = e
          else if ((e as Error).message) console.error(`nimbus: ${p.name}: ${(e as Error).message}`)
        }
        nextFull.set(p.name, Date.now() + 600000)
      }
      running = false
    }
    await sleep(500)
  }
  if (fatal) throw fatal
  process.exit(0)
}

// ---- the sync command ----
async function syncCmd(flags: Record<string, string>, pos: string[]) {
  const sub = pos[1]
  if (sub === "service") {
    const act = pos[2]
    if (act === "install") return serviceInstall()
    if (act === "uninstall") {
      const gone = serviceRemove()
      return gone ? console.log(`removed ${gone}`) : console.log("not installed")
    }
    if (act === "status") return console.log(serviceState())
    throw new Fail("Usage: nimbus sync service install|uninstall|status", 2)
  }
  if (sub === "add") {
    if (!pos[2] || !pos[3] || pos.length > 4) throw new Fail("Usage: nimbus sync add LOCALDIR REMOTEDIR [--two-way] [--name N] [--exclude P] [--device D]", 2)
    const local = resolve(pos[2])
    if (!existsSync(local) || !statSync(local).isDirectory()) throw new Fail(`Not a folder: ${pos[2]}`, 2)
    const pairs = loadPairs()
    const name = flags.name || basename(local)
    if (pairs.some((x) => x.name === name)) throw new Fail(`A pair called ${name} exists.`, 2)
    const remote = cleanRemote(pos[3])
    if (!remote && !flags.force) throw new Fail(flags["two-way"] ? "That would sync the whole of My files. Name a folder, or add --force." : "That would mirror into the whole of My files and trash everything else there. Name a folder, or add --force.", 2)
    const pair: Pair = { name, local, remote, twoWay: !!flags["two-way"], exclude: splitExclude(flags.exclude), ...(remote ? {} : { root: true }), ...(flags.device ? { device: flags.device } : {}) }
    savePairs([...pairs, pair])
    return console.log(`added ${name}: ${local} ${pair.twoWay ? "<-> " : "-> "}/${pair.remote} (${pair.twoWay ? "two-way" : "one-way"})`)
  }
  if (sub === "list" || sub === "status") {
    for (const p of loadPairs()) console.log(`${p.name}\t${p.twoWay ? "two-way" : "one-way"}\t${p.local}\t/${p.remote}\t${lastOf(p)}`)
    if (sub === "status") console.log(`service: ${serviceState()}`)
    return
  }
  if (sub === "remove") {
    if (!pos[2]) throw new Fail("Usage: nimbus sync remove NAME", 2)
    const pairs = loadPairs()
    const p = pairs.find((x) => x.name === pos[2])
    if (!p) throw new Fail(`No pair called ${pos[2]}.`, 2)
    savePairs(pairs.filter((x) => x !== p))
    for (const id of statesOf(p)) for (const ext of ["json", "lock"]) rmSync(join(syncDir(), `${id}.${ext}`), { force: true })
    return console.log(`removed ${p.name}`)
  }

  const c = ctx(flags)
  let targets: Pair[]
  let header = false
  if (pos.length >= 3) {
    if (pos.length > 3) throw new Fail(SYNC_USAGE, 2)
    const local = resolve(pos[1])
    targets = [{ name: basename(local) || "sync", local, remote: cleanRemote(pos[2]), twoWay: !!flags["two-way"], exclude: splitExclude(flags.exclude), device: flags.device }]
  } else {
    const saved = loadPairs().map((p) => ({ ...p, saved: true }))
    if (sub) {
      const p = saved.find((x) => x.name === sub)
      if (!p) throw new Fail(`No pair called ${sub}.`, 2)
      targets = [p]
      header = true
    } else {
      if (!saved.length) throw new Fail(SYNC_USAGE, 2)
      targets = saved
      header = true
    }
    targets = targets.map((p) => ({ ...p, exclude: [...p.exclude, ...splitExclude(flags.exclude)], device: flags.device || p.device }))
  }
  if (flags.watch) return watchPairs(c, targets, flags)
  let code = 0
  for (const p of targets) {
    try {
      if (header) console.log(`== ${p.name}`)
      if (await runPair(c, p, flags)) code = 1
    } catch (e) {
      if (!(e instanceof Fail) || targets.length === 1 || e.code === 4) throw e
      if (e.message) console.error(`nimbus: ${p.name}: ${e.message}`)
      code ||= e.code
    }
  }
  if (code) process.exitCode = code
}

// nimbus update / uninstall. This CLI is either an npm global install (…/node_modules/@nimbus/cli/dist/cli.js) or one
// nimbus.mjs file. The server: --server, NIMBUS_SERVER or the signed-in one, never a project's .nimbus.json.
function homeServer(flags: Record<string, string>) {
  const s = (flags.server || process.env.NIMBUS_SERVER || readJson<Config>(configFile()).server || "").replace(/\/+$/, "")
  if (!s) throw new Fail("No server. Run `nimbus login --server URL` or set NIMBUS_SERVER.", 2)
  return s
}

function installed() {
  const file = realpathSync(process.argv[1])
  if (file.endsWith(".ts")) throw new Fail("This is a source checkout: update it with git pull.", 2)
  return { file, npm: /[\\/]node_modules[\\/]@nimbus[\\/]cli[\\/]/.test(file) }
}

const npmRun = (args: string[]) =>
  new Promise<void>((ok, bad) =>
    spawn(platform() === "win32" ? "npm.cmd" : "npm", args, { stdio: "inherit", shell: platform() === "win32" })
      .on("error", bad)
      .on("exit", (code) => (code ? bad(new Fail(`npm ${args[0]} failed. Run it again with sudo, or install again.`, 1)) : ok()))
  )

async function update(flags: Record<string, string>) {
  const server = homeServer(flags)
  const me = installed()
  if (me.npm) {
    await npmRun(["install", "-g", `${server}/cli/download/nimbus-cli.tgz`])
    console.log(`Updated nimbus (${me.file}).`)
    return
  }
  const res = await fetch(`${server}/cli/download/nimbus.mjs`).catch((e) => {
    throw new Fail(`Couldn't reach ${server}: ${(e as Error).message}`, 1)
  })
  if (!res.ok) throw new Fail(`Download failed (HTTP ${res.status}). Is the command line turned on for this server?`, 1)
  const tmp = join(dirname(me.file), `.nimbus-update-${randomBytes(4).toString("hex")}`)
  try {
    writeFileSync(tmp, Buffer.from(await res.arrayBuffer()))
    chmodSync(tmp, 0o755)
    renameSync(tmp, me.file)
  } catch {
    rmSync(tmp, { force: true })
    throw new Fail(`Can't replace ${me.file}. Run it again with sudo, or install again.`, 1)
  }
  console.log(`Updated nimbus (${me.file}).`)
}

async function uninstall(flags: Record<string, string>) {
  const me = installed()
  if (!flags.yes) {
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    const a = (await rl.question(`Sign out and remove nimbus (${me.file}) and its settings (${configDir()})? [y/N] `)).trim().toLowerCase()
    rl.close()
    if (a !== "y" && a !== "yes") return console.log("Nothing was removed.")
  }
  await logout()
  try {
    const gone = serviceRemove()
    if (gone) console.log(`removed ${gone}`)
  } catch {}
  rmSync(configDir(), { recursive: true, force: true })
  if (me.npm) await npmRun(["uninstall", "-g", "@nimbus/cli"])
  else
    try {
      rmSync(me.file)
    } catch (e) {
      throw new Fail(`Can't remove ${me.file}: ${(e as Error).message}. Run it again with sudo.`, 1)
    }
  console.log(`Removed ${me.npm ? "@nimbus/cli" : me.file} and ${configDir()}.`)
}

async function main() {
  // -j N (or -jN) is --jobs N.
  const argv = process.argv.slice(2).flatMap((a) => (a === "-j" ? ["--jobs"] : a === "-b" ? ["--bytes"] : /^-j\d+$/.test(a) ? ["--jobs", a.slice(2)] : [a]))
  const { flags, pos, rest } = parse(argv)
  const cmd = pos[0]
  if (!cmd || flags.help) return console.log(HELP)
  switch (cmd) {
    case "login": return login(flags)
    case "logout": return logout()
    case "update": return update(flags)
    case "uninstall": return uninstall(flags)
    case "whoami": return whoami(flags)
    case "init": return init(flags)
    case "secrets": return secrets(flags)
    case "export": return exportCmd(flags)
    case "agent": return agent(flags)
    case "ssh":
      if (pos[1] !== "cert") throw new Fail(`Usage: nimbus ssh cert --project P --principal user\n${HELP}`, 2)
      return sshCert(flags)
    case "dynamic": return dynamic(flags, pos)
    case "kms": return kms(flags, pos)
    case "share": return share(flags, pos)
    case "webhooks": return webhooks(flags, pos)
    case "push": return push(flags, pos)
    case "registry":
      if (pos[1] !== "build") throw new Fail(`Usage: nimbus registry build DIR -t NAMESPACE/REPO\n${HELP}`, 2)
      return registryBuild(process.argv.slice(2).filter((a, i) => i !== process.argv.slice(2).indexOf("registry") && i !== process.argv.slice(2).indexOf("build")))
    case "upload": return uploadCmd(flags, pos)
    case "download": return downloadCmd(flags, pos)
    case "ls": return lsCmd(flags, pos)
    case "mkdir": return mkdirCmd(flags, pos)
    case "rm": return rmCmd(flags, pos)
    case "mv": return mvCmd(flags, pos)
    case "sync": return syncCmd(flags, pos)
    case "link": return linkCmd(flags, pos)
    case "find": return findCmd(flags, pos)
    case "trash": return trashCmd(flags, pos)
    case "versions": return versionsCmd(flags, pos)
    case "du": return duCmd(flags, pos)
    case "quota": return quotaCmd(flags)
    case "cat": return catCmd(flags, pos)
    case "transfer": return transferCmd(flags, pos)
    case "run": process.exitCode = await run(flags, rest); return
    default: throw new Fail(`Unknown command "${cmd}"\n${HELP}`, 2)
  }
}

// NIMBUS_CLI_TEST: the tests import the pure helpers without running the CLI.
if (!process.env.NIMBUS_CLI_TEST)
  main().catch((e) => {
    if (e instanceof Fail) {
      if (e.message) console.error(`nimbus: ${e.message}`)
      process.exit(e.code)
    }
    throw e
  })
