#!/usr/bin/env node
import { spawn } from "node:child_process"
import { chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline/promises"
import { open } from "node:fs/promises"
import { createHash, randomBytes } from "node:crypto"
import { homedir, hostname, platform } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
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
  sync <local dir> <remote dir> [--dry-run]   one-way mirror; remote extras go to the trash, never deleted for good
                                              (the whole of My files, "/", only with --force)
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
const BOOL = new Set(["plain", "once", "help", "yes", "password", "auto", "photos", "album-per-folder", "takeout", "dry-run", "force"])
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
    if (eq >= 0) flags[name] = a.slice(eq + 1)
    else if (BOOL.has(name)) flags[name] = "true"
    else flags[name] = argv[++i] ?? ""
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
  const m = (flags.expires || "1d").match(/^(\d+)([mhd]?)$/)
  if (!m) throw new Fail("--expires is like 90m, 12h or 7d.", 2)
  const minutes = Number(m[1]) * ({ m: 1, h: 60, d: 1440 } as Record<string, number>)[m[2] || "h"]
  const password = flags.password === "true" ? randomBytes(12).toString("base64url") : flags.password
  const body = { text, minutes, maxViews: Number(flags.views || 1), password, label: flags.label }
  const r = (await (await call(c, "POST", "/shares", { body })).json()) as { url: string }
  console.log(r.url)
  if (flags.password === "true") console.error(`Password: ${password}  (send it another way)`)
}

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
      const re = p
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*\//g, "\u0000")
        .replace(/\*\*/g, "\u0001")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]")
        .replace(/\u0000/g, "(?:.*/)?")
        .replace(/\u0001/g, ".*")
      return { neg, re: new RegExp(`^${re}$`) }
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
type Job = { local: string; remote: string; size: number; sha?: string; meta?: Meta; album?: string; token?: string }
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
export function collect(args: string[], to: string, o: { photos: boolean; takeout: boolean; albums: boolean; strict?: boolean }): Job[] {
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
  const tus = ((await (await fetch(`${c.server}/api/v1/instance`)).json()) as { tusUrl: string }).tusUrl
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
  let url = existsSync(state) ? readFileSync(state, "utf8").trim() : ""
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
  if (!paths.length) throw new Fail("Usage: nimbus upload <paths...> [--to DIR] [--photos] [--album-per-folder] [--takeout] [-j N]", 2)
  if (flags.photos && flags.to) throw new Fail("Use --photos or --to, not both.", 2)
  const jobs = collect(paths, cleanRemote(flags.to ?? ""), { photos: !!flags.photos, takeout: !!flags.takeout, albums: !!flags["album-per-folder"] })
  summary(jobs.length ? await uploadAll(ctx(flags), jobs, { n: jobsOf(flags), skip: true, photos: !!flags.photos, conflict: "rename" }) : { uploaded: 0, skipped: 0, failed: 0 })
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
  if (node.kind === "file") {
    const dest = pos[2] ? (existsSync(pos[2]) && statSync(pos[2]).isDirectory() ? join(pos[2], node.name) : pos[2]) : node.name
    await fetchTo(c, node.id!, dest, node.size)
    return console.log(`downloaded ${dest} (${node.size})`)
  }
  const base = pos[2] ?? (node.name || "files")
  const tree = (await fapi(c, "GET", `/tree${node.id ? `?folder=${node.id}` : ""}`)) as { entries: TreeEntry[]; truncated: boolean }
  if (tree.truncated) throw new Fail("That folder is too big to download in one go. Download parts of it.")
  mkdirSync(base, { recursive: true })
  let failed = 0
  for (const e of tree.entries) {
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

async function syncCmd(flags: Record<string, string>, pos: string[]) {
  if (!pos[1] || !pos[2]) throw new Fail("Usage: nimbus sync <local dir> <remote dir> [--dry-run]", 2)
  const c = ctx(flags)
  const remote = cleanRemote(pos[2])
  if (!remote && !flags.force) throw new Fail("That would mirror into the whole of My files and trash everything else there. Name a folder, or add --force.", 2)
  if (!existsSync(pos[1]) || !statSync(pos[1]).isDirectory()) throw new Fail(`Not a folder: ${pos[1]}`, 2)
  const jobs = collect([pos[1]], "", { photos: false, takeout: false, albums: false, strict: true })
  const root = basename(resolve(pos[1])) + "/"
  jobs.forEach((j) => { j.remote = j.remote.slice(root.length) })
  await pool(jobs, jobsOf(flags), async (j) => { j.sha = await sha256File(j.local) })
  const node = await resolveRemote(c, remote)
  if (node?.kind === "file") throw new Fail(`/${remote} is a file.`)
  const tree = node ? ((await fapi(c, "GET", `/tree${node.id ? `?folder=${node.id}` : ""}`)) as { entries: TreeEntry[]; truncated: boolean }) : { entries: [], truncated: false }
  if (tree.truncated) throw new Fail("That remote folder is too big to compare in one go.")
  const d = syncDiff(jobs.map((j) => ({ rel: j.remote, sha: j.sha!, size: j.size })), tree.entries)
  const up = new Set(d.upload)
  const full = (p: string) => rjoin(remote, p)
  if (flags["dry-run"]) {
    d.trash.forEach((t) => console.log(`would trash /${full(t.path)}`))
    d.upload.forEach((p) => console.log(`would upload /${full(p)}`))
    return console.log(`dry run: ${d.upload.length} to upload, ${d.trash.length} to trash`)
  }
  for (let i = 0; i < d.trash.length; i += 1000) {
    await fapi(c, "POST", "/items/trash", { ids: d.trash.slice(i, i + 1000).map((t) => t.id) })
    d.trash.slice(i, i + 1000).forEach((t) => console.log(`trashed /${full(t.path)}`))
  }
  const todo = jobs.filter((j) => up.has(j.remote)).map((j) => ({ ...j, remote: full(j.remote) }))
  const n = todo.length ? await uploadAll(c, todo, { n: jobsOf(flags), skip: false, photos: false, conflict: "version" }) : { uploaded: 0, skipped: 0, failed: 0 }
  console.log(`${n.uploaded} uploaded, ${d.trash.length} trashed, ${n.failed} failed`)
  if (n.failed) process.exitCode = 1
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
  const argv = process.argv.slice(2).flatMap((a) => (a === "-j" ? ["--jobs"] : /^-j\d+$/.test(a) ? ["--jobs", a.slice(2)] : [a]))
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
    case "run": process.exitCode = await run(flags, rest); return
    default: throw new Fail(`Unknown command "${cmd}"\n${HELP}`, 2)
  }
}

// NIMBUS_CLI_TEST: the tests import the pure helpers without running the CLI.
if (!process.env.NIMBUS_CLI_TEST)
  main().catch((e) => {
    if (e instanceof Fail) {
      console.error(`nimbus: ${e.message}`)
      process.exit(e.code)
    }
    throw e
  })
