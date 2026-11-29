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
const BOOL = new Set(["plain", "once", "help", "yes", "password", "auto", "photos", "album-per-folder", "takeout", "dry-run", "force", "bytes", "json", "all", "snippet", "no-download", "request", "remote", "link", "two-way", "watch", "off", "quiet", "recursive", "delete", "errors", "follow", "read-only", "new-url", "clear", "show", "inherit", "preview", "run", "rescan", "no-docker", "public"])
const REPEAT = new Set(["exclude", "bucket", "ip", "repo"])
function parse(argv: string[], bools = BOOL) {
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
    const v = eq >= 0 ? a.slice(eq + 1) : bools.has(name) ? "true" : (argv[++i] ?? "")
    // --exclude, --bucket, --ip and --repo may repeat: the values add up.
    flags[name] = REPEAT.has(name) && name in flags ? `${flags[name]},${v}` : v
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
  const s = (await (await call(c, "POST", "/auth/device/start", { auth: false, body: { deviceName: dev, scope: ["files", "secrets", "buckets", "registry"] } })).json()) as {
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
    // docker keeps its own password, so sign it in too (CONTRACT.md "Sign-in"); this never fails the sign-in.
    if (j.scopes?.includes("registry") && !flags["no-docker"] && have("docker"))
      await registryLogin({ server: c.server, token: j.token }, {}).catch((e) =>
        console.error(`nimbus: docker isn't signed in to the registry: ${(e as Error).message} Run \`nimbus registry login\` to try again.`))
    return
  }
  throw new Fail("Sign-in code expired. Try again.")
}

async function logout() {
  const cfg = readJson<Config>(configFile())
  if (cfg.token && cfg.server) {
    // Best effort: still forget the token locally if the server is down. docker's registry token goes first.
    const c = { server: cfg.server, token: cfg.token }
    const r = await rapi(c, "DELETE", `/login?host=${enc(hostname())}`).catch(() => null)
    if (r?.registry) for (const tool of ["docker", "podman"].filter(have)) spawnSync(tool, ["logout", r.registry], { stdio: "ignore" })
    if (r?.revoked > 0) console.log(`logged out of ${r.registry}`)
    await call(c, "POST", "/auth/logout").catch(() => {})
  }
  saveConfig({ server: cfg.server })
  console.log("Signed out.")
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
  if (!["encrypt", "decrypt", "sign", "verify"].includes(op) || !flags.key) throw new Fail(`Usage: nimbus kms encrypt|decrypt|sign|verify --key K\nRun 'nimbus help' for the list.`, 2)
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
  if (sub !== "get" || !pos[2]) throw new Fail(`Usage: nimbus dynamic get NAME [--ttl 1h] [--format env|json|url]\nRun 'nimbus help' for the list.`, 2)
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
  if (!arg || !["add", "remove", "test"].includes(sub)) throw new Fail(`Usage: nimbus webhooks list|add URL|remove ID|test ID --env E\nRun 'nimbus help' for the list.`, 2)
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
  if (sub !== "set") throw new Fail(`Usage: nimbus push list|set|run|remove --env E\nRun 'nimbus help' for the list.`, 2)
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
    else throw new Fail(`Unknown option ${a}\nRun 'nimbus help' for the list.`, 2)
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
  const cfg = readJson<Config>(configFile())
  const server = (o.server || process.env.NIMBUS_SERVER || cfg.server || "").replace(/\/+$/, "")
  if (!server) throw new Fail("No server. Set NIMBUS_SERVER or --server URL.", 2)
  // An NMCR push token, else the saved login (registry scope).
  const token = o.token || process.env.NIMBUS_REGISTRY_TOKEN || process.env.NIMBUS_TOKEN || (cfg.server?.replace(/\/+$/, "") === server ? cfg.token : undefined)
  if (!token) throw new Fail("A registry push token is needed: --token NMCR... or NIMBUS_REGISTRY_TOKEN (or run `nimbus login`).", 4)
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
  const made = (await res.json().catch(() => ({}))) as { id?: string; message?: string; error?: string | { message?: string } }
  const emsg = (typeof made.error === "object" ? made.error?.message : undefined) ?? made.message ?? res.statusText
  if (!res.ok || !made.id) throw new Fail(`${res.status}: ${emsg}`, res.status === 401 || made.error === "no_scope" ? 4 : 1)
  console.error(`Build ${made.id} started.`)

  const end = await followBuild(server, made.id, auth, (t) => console.log(t))
  if (buildEnd(end)) console.error(`Built ${names.map((n) => `${repo}:${n.tag}`).join(", ")}.`)
}

// ---- files: upload, download, ls, mkdir, rm, mv, sync (CONTRACT.md "File commands") -----------
type Meta = { takenAt?: string; lat?: number; lng?: number; description?: string }
type Job = { scope?: string; local: string; remote: string; size: number; sha?: string; meta?: Meta; album?: string; token?: string; fresh?: boolean }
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
// parent: a folder id instead of My files; show: how a path is printed (buckets print s3://BUCKET/KEY).
async function uploadAll(c: Ctx, all: Job[], o: { n: number; skip: boolean; photos: boolean; conflict: "rename" | "version"; parent?: string; show?: (remote: string) => string }) {
  const show = o.show ?? ((r: string) => r)
  const count = { uploaded: 0, skipped: 0, failed: 0 }
  const fail = (j: Job, msg: string) => { count.failed++; console.log(`failed ${show(j.remote)}: ${msg}`) }
  await pool(all.filter((j) => !j.sha), o.n, async (j) => { j.sha = await sha256File(j.local).catch(() => (fail(j, "couldn't read the file"), undefined)) })
  const hashed = all.filter((j) => j.sha)
  let jobs = hashed
  if (o.skip) {
    jobs = []
    for (let i = 0; i < hashed.length; i += 200) {
      const chunk = hashed.slice(i, i + 200)
      const r = await fapi(c, "POST", "/uploads/exists", { items: chunk.map((j) => ({ sha256: j.sha })) })
      chunk.forEach((j, k) => {
        if (r.matches[k]) { count.skipped++; console.log(`skipped ${show(j.remote)} (already uploaded)`) } else jobs.push(j)
      })
    }
  }
  const todo: Job[] = []
  for (let i = 0; i < jobs.length; i += 5000) {
    const chunk = jobs.slice(i, i + 5000)
    const plan = await fapi(c, "POST", "/uploads/plan", { parentId: o.parent ?? null, ...(o.photos ? { purpose: "camera" } : {}), entries: chunk.map((j) => ({ path: j.remote, size: j.size })) })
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
      console.log(`uploaded ${show(j.remote)} (${j.size})`)
    } catch (e) {
      fail(j, (e as Error).message)
    }
    progress(++done, todo.length, sent)
  })
  if (process.stderr.isTTY) process.stderr.write("\n")
  return count
}

async function sendOne(c: Ctx, tus: string, j: Job, conflict: string, onBytes: (n: number) => void) {
  const state = join(configDir(), "uploads", createHash("sha256").update(`${c.server}\n${j.scope ? j.scope + "\n" : ""}${j.remote}\n${j.sha}`).digest("hex"))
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
  await pool(jobs, o.jobs, async (j) => { j.sha = await sha256File(j.local).catch(() => { throw new Fail(`Can't read ${j.local}. Nothing was changed.`) }) })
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
const stray = (pos: string[], n: number, usage: string, hint = true) => { if (pos.length > n) throw new Fail(hint ? `${usage}\nA stray extra word: quote it, or use --flag=VALUE.` : usage, 2) }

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
// Where a server path lands under root: never outside it, never through a symlinked folder.
function safeLocal(root: string, path: string) {
  if (!safeRel(path)) throw new Error("unsafe path from the server")
  const parts = path.split("/")
  let cur = root
  for (const s of parts.slice(0, -1)) {
    cur = join(cur, s)
    if (lstatOrNull(cur)?.isSymbolicLink()) throw new Error(`unsafe path: ${s} is a link`)
  }
  return join(cur, parts[parts.length - 1])
}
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
    const localAbs = (path: string) => safeLocal(root, path)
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

// BEGIN HELP (generated by scripts/gen-cli-help.mjs from packages/cli/help/; don't edit)
const HELP_PAGES: Record<string, string> = {
  "agent": "usage: nimbus agent --out FILE [--on-change CMD] [--interval SECONDS] [--format F] [--once]\n\nKeep FILE up to date with the environment's secrets; run CMD after each change.\n",
  "buckets-cp": "usage: nimbus buckets cp SRC DST [--recursive]\n\nCopy between this computer and a bucket. One side is local, the other\ns3://BUCKET/KEY. A key that exists gets a new version.\n\nExamples:\n  nimbus s3 cp backup.tar.gz s3://backups/2026/\n  nimbus s3 cp s3://backups/2026/backup.tar.gz .\n  nimbus s3 cp ./site s3://www --recursive\n",
  "buckets-keys": "usage: nimbus buckets keys ls\n       nimbus buckets keys create [--bucket NAME]... [--all] [--read-only | --perms list,read,write,delete]\n                                  [--prefix P] [--ip CIDR]... [--expires 30d|12h|YYYY-MM-DD|never] [--name N]\n                                  [--env | --aws-profile NAME] [--save-to-secret PROJECT/ENV]\n       nimbus buckets keys rotate ID [--grace 0|1h|24h|7d] [--yes] [--env | --aws-profile NAME]\n       nimbus buckets keys disable|enable ID\n       nimbus buckets keys revoke ID [--yes]\n       nimbus buckets keys info ID\n\nS3 access keys for aws cli, rclone, restic, boto3 and friends. The secret is\nshown once. ID is the id (or its first 4+ characters), the NMS3... access key\nid or the key's name.\n\n  --env              print AWS_* lines for a .env file\n  --aws-profile NAME print a ~/.aws/credentials block\n  --save-to-secret   also save it in Secrets (PROJECT/ENV)\n  --grace            how long the old secret keeps working after a rotate\n\nExample:\n  nimbus buckets keys create --bucket backups --perms list,read,write --env >> .env\n",
  "buckets-ls": "usage: nimbus buckets ls [s3://BUCKET[/PREFIX]] [--recursive] [-b] [--json]\n\nWith no argument, list your buckets. With a bucket, list one level of it\n(--recursive: everything below).\n",
  "buckets-rm": "usage: nimbus buckets rm NAME [--yes]\n       nimbus buckets rm s3://BUCKET/KEY [--recursive] [--yes]\n\nWith a bucket name, stop using it as a bucket (its files stay in My files).\nWith an s3:// path, move the object (or with --recursive, the prefix) to the trash.\n",
  "buckets-sync": "usage: nimbus buckets sync SRC DST [--delete] [--dry-run] [--exclude PAT]...\n\nOne-way: copy what is new or changed from SRC to DST, local to bucket or\nbucket to local. For two-way sync use 'nimbus sync'.\n\n  --delete    also remove what is only in DST (bucket side: to the trash)\n  --dry-run   show what would happen\n  --exclude   skip matching paths (repeatable)\n\nExample:\n  nimbus s3 sync ./photos s3://photos --delete --dry-run\n",
  "buckets": "usage: nimbus buckets <subcommand> [<args>] [--json]\n       nimbus s3 <subcommand> ...        (the same command)\n\nBuckets\n  ls                          list your buckets and ones shared with you\n  create NAME [--quiet]       make a new bucket\n  mark PATH --name NAME       use a folder in My files as a bucket\n  rm NAME [--yes]             stop using it as a bucket (files stay)\n  rename OLD NEW              rename a bucket\n  info NAME                   size, objects, settings\n  quiet NAME on|off           turn request logging off or on\n\nSettings\n  quota NAME SIZE|off         e.g. 5GB\n  cors NAME FILE.json|-|--clear|--show\n  lifecycle NAME FILE.json|-|--clear|--show\n  public NAME on|off [--new-url]\n\nMetrics\n  metrics NAME [--range 24h|7d|30d|1y]\n  activity NAME [--limit N] [--errors] [--follow]\n\nAccess keys\n  keys ls | create | rotate | disable | enable | revoke | info\n\nObjects\n  ls s3://BUCKET[/PREFIX] [--recursive]\n  cp SRC DST [--recursive]    one side local, the other s3://\n  sync SRC DST [--delete] [--dry-run] [--exclude PAT]\n  rm s3://BUCKET/KEY [--recursive] [--yes]\n  presign s3://BUCKET/KEY [--expires 1h]\n\nSign in with nimbus login. Deleted objects go to the trash.\nRun 'nimbus help buckets <subcommand>' for details.\n",
  "cat": "usage: nimbus cat <remote> [--version vN]\n\nPrint a file to stdout.\n",
  "download": "usage: nimbus download <remote> [local] [--version vN]\n\nResumable; a folder comes down whole.\n",
  "du": "usage: nimbus du [remote] [-b] [--json]\n\nSize of each folder.\n",
  "dynamic": "usage: nimbus dynamic get NAME [--project P] [--ttl 1h] [--format env|json|url] [--prefix DB_]\n       nimbus dynamic list [--project P]\n       nimbus dynamic revoke LEASE_ID [--project P]\n\nIssue a short-lived database user on connection NAME (env lines by default).\n",
  "export": "usage: nimbus export [--format dotenv|json|yaml] [--project P --env E --path /]\n\nPrint secrets. dotenv lines are sorted and safe to source.\n",
  "find": "usage: nimbus find [text] [--type T] [--modified today|week|month|year] [--in name,text,...]\n                   [--tag NAME] [--snippet] [--json]\n\nSearch names, text and tags.\n",
  "help": "usage: nimbus help [<command> [<subcommand>]]\n\nShow the command list, or help for one command.\n",
  "index": "usage: nimbus <command> [<args>] [--server URL] [--json]\n\nFiles\n  ls         list a folder\n  upload     upload files and folders (resumable, parallel)\n  download   download a file or a whole folder\n  cat        print a file\n  mkdir      make a folder\n  mv         move or rename\n  rm         move to the trash\n  find       search names, text and tags\n  trash      list, restore or empty the trash\n  versions   list, restore, keep or prune file versions\n  link       public links and file requests\n  transfer   send files to people\n  du         folder sizes\n  quota      storage used\n\nSync\n  sync       one-way or two-way sync, saved pairs, watch, service\n\nBuckets (S3)\n  buckets    S3 buckets: create, keys, settings, metrics, copy and sync (alias: s3)\n\nRegistry\n  registry   container images: login, repos, tags, tokens, builds, scans\n\nSecrets\n  init       pick a project and environment for this folder\n  secrets    list secrets\n  run        run a command with secrets in its environment\n  export     print secrets as dotenv, json or yaml\n  agent      keep a secrets file up to date\n  ssh        SSH certificates from the project's CA\n  dynamic    short-lived database users\n  kms        encrypt, decrypt, sign and verify with project keys\n  share      one-time secret links\n  webhooks   secret change webhooks\n  push       write an env's .env to a server over SSH\n\nAccount\n  login      sign in this computer\n  logout     sign out this computer\n  whoami     who you are, what this sign-in can do, your usage\n  update     get the latest nimbus from your server\n  uninstall  sign out and remove nimbus\n  help       show help for a command\n\nRun 'nimbus help <command>' or 'nimbus <command> -h' for details.\nEnv: NIMBUS_TOKEN NIMBUS_SERVER\n",
  "init": "usage: nimbus init --project P [--env E] [--path /]\n\nWrite .nimbus.json so commands in this folder use that project and environment.\n",
  "kms": "usage: nimbus kms encrypt|decrypt|sign|verify --key K [--project P] [--in FILE | --text S | stdin]\n                  [--context S] [--signature SIG (verify)] [--out FILE]\n       nimbus kms keys [--project P]\n\nEncrypt, decrypt, sign and verify with the project's keys.\n",
  "link": "usage: nimbus link <remote> [--name L] [--password[=PW]] [--expires 7d] [--no-download] [--request]\n       nimbus link list <remote>\n       nimbus link revoke ID|URL\n       nimbus link log ID [--limit N]\n\nPublic link to a file or folder (--request: a file request on a folder).\n",
  "login": "usage: nimbus login [--server URL] [--no-docker]\n\nSign in this computer. Opens a code to approve in your browser; the sign-in\nasks for Files, Secrets, Buckets and Registry and keeps what the server grants.\nWith Registry access and docker installed, it also signs docker (and podman)\nin to your Nimbus registry, as 'nimbus registry login' does.\n\n  --server URL   the Nimbus server (saved for later commands)\n  --no-docker    don't sign docker in\n\nExample:\n  nimbus login --server https://nimbus.example.com\n",
  "logout": "usage: nimbus logout\n\nSign out this computer and revoke its sign-in. Also signs docker and podman\nout of your Nimbus registry and revokes this computer's registry token.\n",
  "ls": "usage: nimbus ls [remote] [-b] [--json]\n\nList a folder (default: My files).\n",
  "mkdir": "usage: nimbus mkdir <remote>\n\nMake a folder, and its parents.\n",
  "mv": "usage: nimbus mv <src> <dst>\n\nMove or rename a file or folder.\n",
  "push": "usage: nimbus push list\n       nimbus push set --env E --host H --user U --path FILE [--port 22] [--key FILE | --key-id ID]\n                       [--command CMD] [--auto]\n       nimbus push run --env E\n       nimbus push remove --env E\n\nWrite the environment's .env to a server over SSH.\n",
  "quota": "usage: nimbus quota [-b] [--json]\n\nStorage used, by kind, and registry usage.\n",
  "registry-build": "usage: nimbus registry build DIR -t NAMESPACE/REPO[:TAG] [-t ...] [-f Dockerfile]\n                             [--platform linux/amd64[,linux/arm64]] [--build-arg K=V] [--token NMCR...]\n\nBuild an image on the server from a local folder and follow the log.\n.dockerignore is honoured. Uses your nimbus login, or a registry push token\n(--token or NIMBUS_REGISTRY_TOKEN) for CI.\n",
  "registry-builds": "usage: nimbus registry builds [REPO] [--limit N] [--json]\n       nimbus registry builds info ID\n       nimbus registry builds logs ID [--follow]\n       nimbus registry builds cancel ID\n       nimbus registry builds rerun ID\n",
  "registry-cleanup": "usage: nimbus registry cleanup REPO [--json]\n       nimbus registry cleanup REPO set [--keep-last N] [--untagged-days N] [--not-pulled-days N]\n                                        [--keep-pattern P] [--delete-pattern P]\n       nimbus registry cleanup REPO set --inherit\n       nimbus registry cleanup REPO --preview\n       nimbus registry cleanup REPO --run [--yes]\n",
  "registry-login": "usage: nimbus registry login [--read-only] [--expires 30d|90d|365d|never] [--no-docker]\n       nimbus registry logout\n\nMake a registry token for this computer and sign docker (and podman, when it\nis installed) in to your Nimbus registry. Running it again replaces this\ncomputer's token. The token shows under Registry > Access. 'nimbus login'\nalready does this with the defaults; use this to change them.\n\n  --read-only   pull only (default: push and pull)\n  --expires     default 90d\n  --no-docker   just print the token and registry host\n\nExample:\n  nimbus registry login --read-only --expires 30d\n",
  "registry-scan": "usage: nimbus registry scan REPO:TAG [--json]\n       nimbus registry scan REPO:TAG --rescan\n       nimbus registry scan REPO --all [--json]\n\nVulnerability findings for an image (needs scanning on for this server).\n",
  "registry-tags": "usage: nimbus registry tags REPO [-b] [--json]\n       nimbus registry tags rm REPO:TAG... [--yes]\n\nList tags with size, platforms and scan results, or delete tags (immutable\ntags are skipped).\n",
  "registry-tokens": "usage: nimbus registry tokens [ls] [--json]\n       nimbus registry tokens create NAME [--access pull|push|delete] [--repo REPO]...\n                                          [--expires 30d|90d|365d|never]\n       nimbus registry tokens revoke ID... [--yes]\n\nRegistry tokens for docker login, CI and Kubernetes. Default: pull, all\nrepositories, 90 days. The token is shown once.\n",
  "registry-trash": "usage: nimbus registry trash [ls] [--json]\n       nimbus registry trash restore ID [--as NAME]\n       nimbus registry trash rm ID... [--yes]\n       nimbus registry trash empty [--yes]\n\nDeleted repositories and tags stay here for 7 days.\n",
  "registry-webhooks": "usage: nimbus registry webhooks REPO|NAMESPACE [--json]\n       nimbus registry webhooks SCOPE add URL [--events push,delete,scan,build]\n       nimbus registry webhooks SCOPE rm ID [--yes]\n       nimbus registry webhooks SCOPE enable|disable ID\n       nimbus registry webhooks SCOPE test ID\n       nimbus registry webhooks SCOPE log ID\n\nThe secret of a new webhook is printed once.\n",
  "registry": "usage: nimbus registry <subcommand> [<args>] [--json]\n\nSign in for docker\n  login [--read-only] [--expires 30d|90d|365d|never] [--no-docker]\n  logout\n\nRepositories (REPO is NAMESPACE/NAME)\n  claim NAME                  pick your registry name\n  ls                          yours and your orgs'\n  create REPO [--public] [--description TEXT]\n  info REPO\n  rm REPO [--yes]             to the trash for 7 days\n  rename REPO NEW             the old name works for 30 days\n  archive | unarchive REPO\n  visibility REPO public|private\n  description REPO TEXT\n  readme REPO [FILE|-]        show, or set from a file\n  block-critical REPO on|off\n\nTags\n  tags REPO\n  tags rm REPO:TAG... [--yes]\n  immutable REPO [PATTERN... | --clear]\n\nTokens and access\n  tokens [ls] | create NAME | revoke ID...\n  access REPO [add EMAIL ROLE | rm EMAIL | team TEAM ROLE|none]\n  orgs [ls] | orgs members ORG [add EMAIL ROLE | rm EMAIL]\n\nBuilds\n  build DIR -t REPO[:TAG] [-f Dockerfile] [--platform P] [--build-arg K=V]\n  builds [REPO] [--limit N] | builds info|logs|cancel|rerun ID\n  triggers REPO | triggers run REPO [RULE] [--branch B | --tag T]\n\nScans\n  scan REPO:TAG [--rescan] | scan REPO --all\n  sbom REPO:TAG [--format table|csv|spdx-json]\n\nTrash and cleanup\n  trash [ls] | trash restore ID [--as NAME] | trash rm ID... | trash empty\n  cleanup REPO [set ... | --inherit | --preview | --run]\n\nWebhooks\n  webhooks REPO|NAMESPACE [add URL | rm ID | enable ID | disable ID | test ID | log ID]\n\nRun 'nimbus help registry <subcommand>' for details.\n",
  "rm": "usage: nimbus rm <remote>\n\nMove a file or folder to the trash.\n",
  "run": "usage: nimbus run [--env E] [--path /] -- <cmd...>\n\nRun a command with the environment's secrets as environment variables.\nExits with the command's code.\n\nExample:\n  nimbus run --env prod -- node server.js\n",
  "secrets": "usage: nimbus secrets [--plain] [--project P --env E --path /]\n\nList secrets, masked unless --plain.\n",
  "share": "usage: nimbus share [\"TEXT\" | stdin] [--expires 1d] [--views 1] [--password[=PW]] [--label L]\n       nimbus share list\n       nimbus share revoke ID\n\nOne-time link (1h-30d, 1-100 views); a bare --password makes one up.\n",
  "ssh": "usage: nimbus ssh cert --project P --principal deploy[,root] [--ttl HOURS] [--key PUBKEY_FILE] [--out FILE]\n\nAsk the project's SSH CA for a 1-8 hour certificate (no --key: a new key pair).\n",
  "sync": "usage: nimbus sync <local dir> <remote dir> [--dry-run] [--exclude P] [--force]\n       nimbus sync <local dir> <remote dir> --two-way [--device NAME] [--force]\n       nimbus sync add <local dir> <remote dir> [--two-way] [--name N] [--exclude P] [--device D]\n       nimbus sync list | status | remove NAME | [NAME]\n       nimbus sync [NAME | <local dir> <remote dir> [--two-way]] --watch\n       nimbus sync service install|uninstall|status\n\nOne-way by default: remote extras go to the trash, never deleted for good (the\nwhole of My files, \"/\", only with --force). --two-way copies changes both ways;\na file changed on both sides keeps both (name (conflict, DEVICE).ext); a big\ndelete stops unless --force. Ignores: built-ins, .nimbusignore, --exclude.\n\n  add       save a pair          list     saved pairs\n  status    pairs and service    remove   forget a pair\n  --watch   keep syncing (local changes, server changes, every 10 min)\n  service   run \"sync --watch\" for all saved pairs at login\n",
  "transfer": "usage: nimbus transfer <paths...> [--remote] [--to a@b,c@d] [--link] [--days N] [--password[=PW]]\n                       [--downloads N] [--title T] [--message M]\n       nimbus transfer list\n       nimbus transfer revoke ID\n       nimbus transfer log ID\n\nSend files to people by email or link.\n",
  "trash": "usage: nimbus trash [list] [-b]\n       nimbus trash restore TARGET... | --all | --since 2d\n       nimbus trash rm TARGET... [--yes]\n       nimbus trash empty [--yes]\n\nList, restore or delete for good what is in the trash (never your Vault).\n",
  "uninstall": "usage: nimbus uninstall [--yes]\n\nSign out, remove the config folder and remove nimbus from this computer.\n\n  --yes   don't ask first\n",
  "update": "usage: nimbus update [--server URL]\n\nDownload the latest nimbus from your server and replace this one.\n",
  "upload": "usage: nimbus upload <paths...> [--to DIR] [--photos] [--album-per-folder] [--takeout] [-j N]\n       nimbus upload - --name NAME [--to DIR]\n\nResumable, parallel (default 4); skips files the server already has (SHA-256)\nand keeps folders. \"-\" reads stdin.\n\n  --to DIR            remote folder (default: My files)\n  --photos            put them in Camera/YYYY/MM\n  --album-per-folder  one album per local folder\n  --takeout           read Google Takeout .json sidecars\n  -j N, --jobs N      parallel uploads\n  --on-conflict rename|version\n",
  "versions": "usage: nimbus versions <remote>\n       nimbus versions restore|keep [--off]|note|rm [--yes] <remote> <vN> [\"text\"]\n       nimbus versions prune <remote> [--yes]\n\nList and manage a file's older versions.\n",
  "webhooks": "usage: nimbus webhooks [list] --env E\n       nimbus webhooks add URL --env E\n       nimbus webhooks remove ID --env E\n       nimbus webhooks test ID --env E\n\nWebhooks called when an environment's secrets change.\n",
  "whoami": "usage: nimbus whoami [--json]\n\nShow who you are signed in as, the server and CLI versions, what this sign-in\ncan do (files, secrets, buckets, registry, with the reason when one is\nmissing) and your usage.\n\n  --json   the same as JSON\n"
}
// END HELP

// ---- Batch 3: help, whoami, buckets, registry (CONTRACT.md "Batch 3") ----------------------------------------
const CLI_VERSION = "0.1.0"
const p2 = (n: number) => String(n).padStart(2, "0")
const day = (s?: string | null) => { if (!s) return "-"; const d = new Date(s); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}` }
const when = (s?: string | null) => { if (!s) return "-"; const d = new Date(s); return `${day(s)} ${p2(d.getHours())}:${p2(d.getMinutes())}` }
const id8 = (s: string) => s.slice(0, 8)
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`
const dash = (s: unknown) => (s == null || s === "" ? "-" : String(s))
const csv = (a: string[]) => a.join(",")

// A header row, then rows; columns two spaces apart, padded to the widest cell (not the last).
function table(rows: string[][]) {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)))
  for (const r of rows) console.log(r.map((x, i) => (i === r.length - 1 ? x : x.padEnd(w[i]))).join("  "))
}
function kv(rows: [string, string][], width = Math.max(...rows.map((r) => r[0].length)) + 2) {
  for (const [k, v] of rows) console.log(k.padEnd(width) + v)
}
// A change prints one line, or the server's object (or {"ok": true}) with --json.
const said = (flags: Record<string, string>, r: unknown, text: string) =>
  flags.json ? pjson(r && typeof r === "object" && Object.keys(r).length ? r : { ok: true }) : console.log(text)
// What will go on stderr (one line, then the items), then the shared prompt.
async function ask(flags: Record<string, string>, text: string, items: string[] = []) {
  if (flags.yes) return
  console.error([text, ...items.map((i) => `  ${i}`)].join("\n"))
  await confirm(flags, "Continue? [y/N] ")
}
const onOff = (v: string | undefined, a: string, b: string) => {
  if (v !== a && v !== b) throw new Fail(`Say ${a} or ${b}.`, 2)
  return v === a
}

// Errors on these routes are { error, message }: print the message, 4 for a missing scope.
async function bapi(c: Ctx, method: string, path: string, body?: unknown): Promise<any> {
  try {
    return await fapi(c, method, path, body)
  } catch (e) {
    if (e instanceof HttpFail && e.status !== 401) throw new HttpFail(plainMsg(e), /Run `nimbus login` again to allow/.test(e.message) ? 4 : 1, e.status)
    throw e
  }
}
const rapi = (c: Ctx, method: string, path: string, body?: unknown) => bapi(c, method, `/registry${path}`, body)
// A text answer (logs, CSV, SPDX).
async function btext(c: Ctx, path: string): Promise<string> {
  if (!c.token) throw new Fail("Not signed in. Run `nimbus login` or set NIMBUS_TOKEN.", 4)
  let res: Response
  try { res = await fetch(`${c.server}/api/v1${path}`, { headers: { authorization: `Bearer ${c.token}` } }) } catch (e) { throw new Fail(`Cannot reach ${c.server}: ${(e as Error).message}`) }
  if (res.ok) return res.text()
  const j = (await res.json().catch(() => ({}))) as { message?: string; error?: string | { message?: string } }
  const msg = j.message || (typeof j.error === "object" ? j.error?.message : "") || res.statusText
  throw new Fail(msg, res.status === 401 || /Run `nimbus login` again to allow/.test(msg) ? 4 : 1)
}

// ---- help ----
const insertAfter = (a: string[], x: string, y: string) => (a.splice(a.indexOf(x) + 1, 0, y), a)
// Command names in the order of the index page ("s3" right after "buckets").
const COMMANDS = () => insertAfter([...HELP_PAGES.index.matchAll(/^  ([a-z0-9]+) {2,}/gm)].map((m) => m[1]), "buckets", "s3")
const SUBS: Record<string, string[]> = {
  buckets: ["ls", "create", "mark", "rm", "unmark", "rename", "info", "quiet", "quota", "cors", "lifecycle", "public", "metrics", "activity", "keys", "cp", "sync", "presign"],
  registry: ["login", "logout", "claim", "ls", "create", "info", "rm", "rename", "archive", "unarchive", "visibility", "description", "readme", "block-critical", "tags", "immutable", "tokens", "access", "orgs", "build", "builds", "triggers", "scan", "sbom", "trash", "cleanup", "webhooks"],
}
const KEYS_SUBS = ["ls", "create", "rotate", "disable", "enable", "revoke", "info"]
function lev(a: string, b: string) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[b.length]
}
// The nearest name within 2 edits; the first in list order wins a tie.
function nearest(word: string, list: string[]) {
  let best: string | undefined, bd = 3
  for (const x of list) { const d = lev(word, x); if (d < bd) { bd = d; best = x } }
  return best
}
function unknownCommand(word: string): never {
  const h = nearest(word, COMMANDS())
  console.error(`nimbus: '${word}' is not a command.${h ? ` Did you mean '${h}'?` : ""}\nRun 'nimbus help' for the list.`)
  throw new Fail("", 2)
}
function unknownSub(typed: string, word: string, list: string[]): never {
  const h = nearest(word, list)
  console.error(`nimbus ${typed}: '${word}' is not a command.${h ? ` Did you mean '${h}'?` : ""}\nRun 'nimbus help ${typed}'.`)
  throw new Fail("", 2)
}
// The most specific page: s3 cp -> buckets-cp, else buckets.
function helpPage(words: string[]) {
  const w = words.slice(0, 3).map((x, i) => (i === 0 && x === "s3" ? "buckets" : x))
  for (let n = w.length; n > 0; n--) { const p = HELP_PAGES[w.slice(0, n).join("-")]; if (p) return p }
  return HELP_PAGES.index
}
function helpCmd(words: string[]) {
  if (words.length) {
    if (!COMMANDS().includes(words[0])) unknownCommand(words[0])
    const subs = SUBS[words[0] === "s3" ? "buckets" : words[0]]
    if (subs && words[1] && !subs.includes(words[1])) unknownSub(words[0], words[1], subs)
  }
  process.stdout.write(helpPage(words))
}
// A command that needs a subcommand: its page on stderr, exit 2.
function needSub(...words: string[]): never {
  process.stderr.write(helpPage(words))
  throw new Fail("", 2)
}

// ---- whoami ----
async function whoami(flags: Record<string, string>) {
  const c = ctx(flags)
  const w = (await (await call(c, "GET", "/whoami")).json()) as any
  if (flags.json) return pjson(w)
  if (w.type !== "user" || !w.access) return console.log(`${w.type === "machine" ? "token" : w.email || w.name} (${w.type}) on ${c.server}`)
  const sz = sizeOf(flags)
  const u = w.usage ?? {}
  console.log(`${w.email ?? w.name}${w.email && w.name ? ` (${w.name})` : ""}`)
  kv([
    ["server", `${w.server ?? c.server}${w.version ? ` (Nimbus ${w.version})` : ""}`],
    ["cli", CLI_VERSION],
    ["device", [w.device, w.signedInAt && `signed in ${when(w.signedInAt)}`].filter(Boolean).join(", ") || "-"],
    ["expires", w.expiresAt ? when(w.expiresAt) : "never"],
  ], 9)
  console.log("\naccess")
  for (const s of ["files", "secrets", "buckets", "registry"]) {
    const a = w.access[s] ?? { ok: false, reason: "" }
    console.log(a.ok ? `  ✓ ${s}` : `  ✗ ${s.padEnd(8)}   ${a.reason}`.trimEnd())
  }
  console.log("\nusage")
  const r = u.registry ?? {}
  kv([
    ["storage", !u.quota ? `${sz(u.used ?? 0)} (no limit)` : `${sz(u.used ?? 0)} of ${sz(u.quota)} (${Math.round(((u.used ?? 0) * 100) / u.quota)}%)`],
    ["buckets", String(u.buckets ?? 0)],
    ["registry", r.namespace == null ? "no name yet" : `${r.namespace}, ${r.repos ?? 0} repositories, ${sz(r.used ?? 0)}${r.quota != null ? ` of ${sz(r.quota)}` : ""}`],
  ].map(([k, v]) => ["  " + k, v]) as [string, string][], 12)
}

// ---- buckets ----
async function getBucket(c: Ctx, name: string): Promise<any> {
  try { return await bapi(c, "GET", `/buckets/${enc(name)}`) } catch (e) {
    if (e instanceof HttpFail && e.status === 404) throw new Fail(`No bucket named ${name}.`)
    throw e
  }
}
const canWrite = (b: any, name: string) => { if (b.role === "viewer") throw new Fail(`Your role on ${name} is viewer, so it is read only.`) }
// s3://BUCKET/KEY or BUCKET/KEY. `slash`: the key ended in "/" (a prefix).
function s3Arg(a: string) {
  const r = a.startsWith("s3://") ? a.slice(5) : a
  const i = r.indexOf("/")
  const bucket = i < 0 ? r : r.slice(0, i)
  const parts = (i < 0 ? "" : r.slice(i + 1).replace(/^\/+/, "")).split("/")
  const slash = parts.length > 1 && parts[parts.length - 1] === ""
  const segs = parts.filter((s, k) => !(k === parts.length - 1 && s === ""))
  if (!bucket) throw new Fail("Name a bucket: s3://BUCKET/KEY.", 2)
  if (segs.some((s) => s === "" || s === "..")) throw new Fail(`${a} has an empty part or "..".`, 2)
  return { bucket, key: segs.join("/"), slash }
}
const s3url = (bucket: string, key: string) => `s3://${bucket}${key ? "/" + key : ""}`
async function listObjs(c: Ctx, bucket: string, prefix: string) {
  const out: any[] = []
  let cursor = ""
  do {
    const r = await bapi(c, "GET", `/buckets/${enc(bucket)}/objects?prefix=${enc(prefix)}${cursor ? `&cursor=${enc(cursor)}` : ""}`)
    out.push(...r.items)
    cursor = r.next ?? ""
  } while (cursor)
  return out
}
// The file or folder at KEY, walking down from the bucket's folder; null when it isn't there.
async function lookup(c: Ctx, b: any, key: string): Promise<{ kind: "file" | "folder"; id: string; size: number } | null> {
  if (!key) return { kind: "folder", id: b.nodeId, size: 0 }
  const segs = key.split("/")
  let acc = ""
  for (let i = 0; i < segs.length; i++) {
    const items = await listObjs(c, b.name, acc)
    const want = acc + segs[i]
    if (i === segs.length - 1) {
      const f = items.find((x) => !x.folder && x.key === want)
      if (f) return { kind: "file", id: f.nodeId, size: f.size }
      const d = items.find((x) => x.folder && x.key === want + "/")
      return d ? { kind: "folder", id: d.nodeId, size: 0 } : null
    }
    if (!items.some((x) => x.folder && x.key === want + "/")) return null
    acc = want + "/"
  }
  return null
}
async function treeOf(c: Ctx, id: string) {
  const t = (await bapi(c, "GET", `/tree?folder=${id}`)) as { entries: TreeEntry[]; truncated: boolean }
  if (t.truncated) throw new Fail("That folder is too big to handle in one go.")
  return t.entries
}

const PERMS = ["list", "read", "write", "delete"]
function parseSize(v: string) {
  const m = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/i.exec(v.trim())
  const u: Record<string, number> = { "": 1, B: 1, K: 1024, KB: 1024, M: 1024 ** 2, MB: 1024 ** 2, G: 1024 ** 3, GB: 1024 ** 3, T: 1024 ** 4, TB: 1024 ** 4, P: 1024 ** 5, PB: 1024 ** 5 }
  if (!m || !(m[2].toUpperCase() in u)) throw new Fail("SIZE is like 500MB, 10GB or off.", 2)
  return Math.floor(Number(m[1]) * u[m[2].toUpperCase()])
}
const ruleText = (n: number) => (n ? plural(n, "rule") : "none")

async function keyOf(c: Ctx, id: string) {
  const keys = ((await bapi(c, "GET", "/s3-keys")) as { keys: any[] }).keys
  const m = keys.filter((k) => k.id === id || (id.length >= 4 && k.id.startsWith(id)) || k.accessKeyId === id || k.name === id)
  if (!m.length) throw new Fail(`No key matches ${id}.`)
  const exact = m.find((k) => k.id === id)
  if (m.length > 1 && !exact) throw new Fail(`${id} matches more than one key. Use the full id.`)
  return exact ?? m[0]
}

// The secret of a new or rotated key: the block, --env lines or an AWS profile; --save-to-secret keeps it in Secrets.
// --save-to-secret is checked before a key is made, so a bad one never costs a secret.
function saveTarget(flags: Record<string, string>) {
  const keep = flags["save-to-secret"]
  if (!keep) return null
  const [project, env, ...rest] = keep.split("/")
  if (!project || !env || rest.length) throw new Fail("--save-to-secret is PROJECT/ENV.", 2)
  return { project, env }
}
// The new key as asked; with --save-to-secret it goes into Secrets too and the secret row is left out
// (unless --env or --aws-profile asked for it). A failed save prints the key in full and exits 1.
async function keyOut(c: Ctx, flags: Record<string, string>, verb: string, name: string, r: any) {
  const t = saveTarget(flags)
  let saved = "", err = ""
  if (t) {
    try {
      const res = await call(c, "POST", "/secrets", { body: { ...t, path: "/", set: { S3_ACCESS_KEY_ID: r.accessKeyId, S3_SECRET_ACCESS_KEY: r.secret, S3_ENDPOINT: r.endpoint } } })
      saved = res.status === 202 ? `waiting for approval in ${flags["save-to-secret"]}` : `saved to ${flags["save-to-secret"]} as S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY and S3_ENDPOINT`
    } catch (e) {
      err = (e as Error).message
    }
  }
  const hide = !!saved && !flags.env && !flags["aws-profile"]
  if (flags.json) pjson(r)
  else if (flags.env) console.log(`AWS_ACCESS_KEY_ID=${r.accessKeyId}\nAWS_SECRET_ACCESS_KEY=${r.secret}\nAWS_ENDPOINT_URL=${r.endpoint}\nAWS_REGION=${r.region}`)
  else if (flags["aws-profile"]) console.log(`[${flags["aws-profile"]}]\naws_access_key_id = ${r.accessKeyId}\naws_secret_access_key = ${r.secret}\nregion = ${r.region}\nendpoint_url = ${r.endpoint}`)
  else {
    console.log(`${verb} key ${name} (${id8(r.id)})`)
    kv([["access key id", r.accessKeyId], ...(hide ? [] : [["secret access key", r.secret] as [string, string]]), ["endpoint", r.endpoint], ["region", r.region]], 19)
  }
  if (!hide) console.error("The secret is shown once. Keep it now.")
  if (err) throw new Fail(err)
  if (saved) (flags.json ? console.error : console.log)(saved)
}

const actRow = (r: any, sz: (n: number) => string) => [when(r.at), r.op, dash(r.status), r.bytes == null ? "-" : sz(r.bytes), r.keyName ?? "-", r.ip ?? "-", r.objectKey ?? "-"]
const ACT_HEAD = ["TIME", "OP", "STATUS", "BYTES", "KEY", "IP", "OBJECT"]

async function keysCmd(c: Ctx, flags: Record<string, string>, pos: string[], typed: string) {
  const sub = pos[2]
  if (!sub) needSub("buckets", "keys")
  const sz = sizeOf(flags)
  const ID_USAGE: Record<string, string> = { rotate: "rotate ID [--grace 0|1h|24h|7d] [--yes]", revoke: "revoke ID [--yes]" }
  const idArg = () => { if (pos.length !== 4) throw new Fail(`Usage: nimbus buckets keys ${ID_USAGE[sub] ?? `${sub} ID`}`, 2); return keyOf(c, pos[3]) }
  if (!KEYS_SUBS.includes(sub)) unknownSub(`${typed} keys`, sub, KEYS_SUBS)
  if (sub === "ls") {
    const r = await bapi(c, "GET", "/s3-keys")
    if (flags.json) return pjson(r)
    if (!r.keys.length) return console.log("No access keys.")
    table([["ID", "NAME", "ACCESS KEY", "PERMS", "BUCKETS", "EXPIRES", "LAST USED", "STATUS"], ...r.keys.map((k: any) => [id8(k.id), k.name, k.accessKeyId, csv(k.perms), k.allBuckets ? "all" : csv(k.buckets), k.expiresAt ? day(k.expiresAt) : "never", k.lastUsedAt ? when(k.lastUsedAt) : "never", k.disabled ? "disabled" : k.expired ? "expired" : "active"])])
    return
  }
  if (sub === "create") {
    if (pos.length > 3) throw new Fail("Usage: nimbus buckets keys create [--bucket NAME]... [--all] [--read-only | --perms list,read,write,delete] [--prefix P] [--ip CIDR]... [--expires 30d|12h|YYYY-MM-DD|never] [--name N] [--env | --aws-profile NAME] [--save-to-secret PROJECT/ENV]", 2)
    const buckets = (flags.bucket ?? "").split(",").filter(Boolean)
    if (!buckets.length && !flags.all) throw new Fail("Pick --bucket NAME (repeat it) or --all.", 2)
    if (flags.perms && flags["read-only"]) throw new Fail("Use --read-only or --perms, not both.", 2)
    const perms = flags["read-only"] ? ["list", "read"] : flags.perms ? flags.perms.split(",").filter(Boolean) : PERMS
    if (!perms.length || perms.some((p) => !PERMS.includes(p))) throw new Fail("--perms is list, read, write and delete, comma-separated.", 2)
    let expiry = "never"
    const ex = flags.expires ?? "never"
    if (/^\d{4}-\d{2}-\d{2}$/.test(ex)) expiry = ex
    else if (ex !== "never") {
      if (!/^\d+[mhd]$/.test(ex)) throw new Fail("--expires is like 30d, 12h, 2027-01-31 or never.", 2)
      expiry = day(new Date(Date.now() + durationMinutes(ex, "--expires") * 60000).toISOString())
    }
    if (flags.env && flags["aws-profile"]) throw new Fail("Use --env or --aws-profile, not both.", 2)
    saveTarget(flags)
    const name = flags.name ?? "nimbus cli"
    const ips = (flags.ip ?? "").split(",").filter(Boolean)
    const r = await bapi(c, "POST", "/s3-keys", { name, perms, ...(flags.all ? { allBuckets: true } : { buckets }), expiry, ...(flags.prefix ? { prefix: flags.prefix } : {}), ...(ips.length ? { allowedIps: ips } : {}) })
    return keyOut(c, flags, "created", name, r)
  }
  const grace = flags.grace ?? "24h"
  const secs: Record<string, number> = { "0": 0, "1h": 3600, "24h": 86400, "7d": 604800 }
  if (sub === "rotate" && !(grace in secs)) throw new Fail("--grace is 0, 1h, 24h or 7d.", 2)
  if (sub === "rotate" && flags.env && flags["aws-profile"]) throw new Fail("Use --env or --aws-profile, not both.", 2)
  if (sub === "rotate") saveTarget(flags)
  const k = await idArg()
  const label = `${k.name} (${id8(k.id)})`
  if (sub === "rotate") {
    await ask(flags, `Rotate key ${label}? The old secret stops working ${grace === "0" ? "now" : `in ${grace}`}.`)
    return keyOut(c, flags, "rotated", k.name, await bapi(c, "POST", `/s3-keys/${k.id}/rotate`, { graceSeconds: secs[grace] }))
  }
  if (sub === "disable" || sub === "enable") return said(flags, await bapi(c, "PATCH", `/s3-keys/${k.id}`, { disabled: sub === "disable" }), `${sub}d key ${label}`)
  if (sub === "revoke") {
    await ask(flags, `Revoke key ${label}? Anything using it stops working.`)
    return said(flags, await bapi(c, "DELETE", `/s3-keys/${k.id}`), `revoked key ${label}`)
  }
  const r = await bapi(c, "GET", `/s3-keys/${k.id}`)
  if (flags.json) return pjson(r)
  const x = r.key
  kv([
    ["id", x.id], ["name", x.name], ["access key", x.accessKeyId], ["perms", csv(x.perms)], ["buckets", x.allBuckets ? "all" : csv(x.buckets)],
    ["prefix", dash(x.prefix)], ["addresses", x.allowedIps?.length ? csv(x.allowedIps) : "any"],
    ["status", x.disabled ? "disabled" : x.expired ? "expired" : "active"], ["expires", x.expiresAt ? when(x.expiresAt) : "never"],
    ["created", when(x.createdAt)], ["rotated", x.rotatedAt ? when(x.rotatedAt) : "never"],
    ...(x.oldSecretUntil ? [["old secret", `works until ${when(x.oldSecretUntil)}`] as [string, string]] : []),
    ["last used", x.lastUsedAt ? `${when(x.lastUsedAt)} from ${x.lastIp ?? "-"}` : "never"],
    ["requests", `${r.points.reduce((n: number, p: any) => n + p.reads + p.writes + p.lists + p.deletes, 0)} in the last 7 days`],
  ], 13)
  if (r.rows?.length) { console.log(); table([ACT_HEAD, ...r.rows.map((a: any) => actRow(a, sz))]) }
}

// Two sides of cp/sync: s3:// marks the bucket side; without it, a path that exists here is local.
function sides(a: string, b: string) {
  if (a.startsWith("s3://") && b.startsWith("s3://")) throw new Fail("Copy between buckets isn't supported.", 2)
  const up = b.startsWith("s3://") || (!a.startsWith("s3://") && existsSync(a))
  return up ? { up, local: a, remote: b } : { up, local: b, remote: a }
}

async function s3Ls(c: Ctx, flags: Record<string, string>, arg: string) {
  const { bucket, key } = s3Arg(arg)
  await getBucket(c, bucket)
  const prefix = key ? key + "/" : ""
  const files: [string, number][] = []
  const dirs: string[] = []
  if (flags.recursive) {
    const walk = async (p: string) => { for (const i of await listObjs(c, bucket, p)) i.folder ? await walk(i.key) : files.push([i.key, i.size]) }
    await walk(prefix)
  } else {
    for (const i of await listObjs(c, bucket, prefix)) i.folder ? dirs.push(i.key.slice(prefix.length)) : files.push([i.key.slice(prefix.length), i.size])
  }
  if (!files.length && !dirs.length && key) {
    const f = await lookup(c, { name: bucket, nodeId: "" }, key)
    if (f?.kind === "file") files.push([flags.recursive ? key : key.split("/").pop()!, f.size])
  }
  dirs.sort(bcmp)
  files.sort((a, b) => bcmp(a[0], b[0]))
  for (const d of dirs) console.log(`d\t-\t${d}`)
  for (const [k, s] of files) console.log(`f\t${s}\t${k}`)
}

async function s3Cp(c: Ctx, flags: Record<string, string>, pos: string[]) {
  if (!pos[2] || !pos[3]) throw new Fail("Usage: nimbus buckets cp SRC DST [--recursive]", 2)
  stray(pos, 4, "Usage: nimbus buckets cp SRC DST [--recursive]", false)
  const s = sides(pos[2], pos[3])
  const { bucket, key, slash } = s3Arg(s.remote)
  const b = await getBucket(c, bucket)
  if (s.up) {
    canWrite(b, bucket)
    let st
    try { st = statSync(s.local) } catch { throw new Fail(`No such file or folder: ${s.local}`, 2) }
    let jobs: Job[]
    if (st.isDirectory()) {
      if (!flags.recursive) throw new Fail(`${s.local} is a folder. Add --recursive.`, 2)
      jobs = collect([s.local], "", { photos: false, takeout: false, albums: false })
      const root = basename(resolve(s.local)) + "/"
      jobs.forEach((j) => { j.remote = rjoin(key, j.remote.slice(root.length)) })
    } else {
      jobs = collect([s.local], "", { photos: false, takeout: false, albums: false })
      if (!key || slash) jobs[0].remote = rjoin(key, basename(s.local))
      else jobs[0].remote = key
    }
    jobs.forEach((j) => { j.scope = b.nodeId })
    return summary(jobs.length ? await uploadAll(c, jobs, { n: jobsOf(flags), skip: false, photos: false, conflict: "version", parent: b.nodeId, show: (r) => s3url(bucket, r) }) : { uploaded: 0, skipped: 0, failed: 0 })
  }
  const node = await lookup(c, b, key)
  if (!node) throw new Fail(`${s3url(bucket, key)} isn't there.`)
  const n = { downloaded: 0, skipped: 0, failed: 0 }
  const get = async (id: string, dest: string, size: number, v?: string | null) => {
    try { await fetchTo(c, id, dest, size, v); n.downloaded++; console.log(`downloaded ${dest} (${size})`) } catch (e) { n.failed++; console.log(`failed ${dest}: ${(e as Error).message}`) }
  }
  if (node.kind === "file") {
    await get(node.id, existsSync(s.local) && statSync(s.local).isDirectory() ? join(s.local, basename(key)) : s.local, node.size)
  } else {
    if (!flags.recursive) throw new Fail(`${s3url(bucket, key)} is a folder. Add --recursive.`, 2)
    for (const e of await treeOf(c, node.id)) {
      if (!safeRel(e.path)) { n.failed++; console.log(`failed ${e.path}: unsafe path from the server`); continue }
      const dest = join(s.local, ...e.path.split("/"))
      // A folder is checked as if it held a file, so its own name may not be a link either.
      try { safeLocal(s.local, e.kind === "folder" ? `${e.path}/x` : e.path) } catch (err) {
        if (e.kind === "file") { n.failed++; console.log(`failed ${dest}: ${(err as Error).message}`) }
        continue
      }
      if (e.kind === "folder") { mkdirSync(dest, { recursive: true }); continue }
      if (existsSync(dest) && statSync(dest).size === e.size) { n.skipped++; console.log(`skipped ${dest}`); continue }
      await get(e.id, dest, e.size, e.versionId)
    }
  }
  console.log(`${n.downloaded} downloaded, ${n.skipped} skipped, ${n.failed} failed`)
  if (n.failed) process.exitCode = 1
}

async function s3Sync(c: Ctx, flags: Record<string, string>, pos: string[]) {
  const usage = "Usage: nimbus buckets sync SRC DST [--delete] [--dry-run] [--exclude PAT]..."
  if (!pos[2] || !pos[3]) throw new Fail(usage, 2)
  stray(pos, 4, usage, false)
  const s = sides(pos[2], pos[3])
  const { bucket, key } = s3Arg(s.remote)
  const b = await getBucket(c, bucket)
  const ex = splitExclude(flags.exclude)
  const dry = !!flags["dry-run"]
  const isDir = existsSync(s.local) && statSync(s.local).isDirectory()
  if (s.up ? !isDir : existsSync(s.local) && !isDir) throw new Fail(`Not a folder: ${s.local}`, 2)
  const node = await lookup(c, b, key)
  if (node?.kind === "file") throw new Fail(`${s3url(bucket, key)} is a file.`, 2)
  if (s.up) {
    canWrite(b, bucket)
    const ign = makeIgnore(s.local, ex)
    const top = resolve(s.local)
    const jobs = collect([s.local], "", { photos: false, takeout: false, albums: false, strict: true, skip: (abs, isDir) => ign(relative(top, abs).split(sep).join("/"), isDir) })
    const root = basename(top) + "/"
    jobs.forEach((j) => { j.remote = j.remote.slice(root.length); j.scope = b.nodeId })
    await pool(jobs, jobsOf(flags), async (j) => { j.sha = await sha256File(j.local).catch(() => { throw new Fail(`Can't read ${j.local}. Nothing was changed.`) }) })
    const remote = node ? (await treeOf(c, node.id)).filter((e) => !ign(e.path, e.kind === "folder")) : []
    const d = syncDiff(jobs.map((j) => ({ rel: j.remote, sha: j.sha!, size: j.size })), remote)
    if (!flags.delete) d.trash = []
    const full = (p: string) => rjoin(key, p)
    const url = (p: string) => s3url(bucket, full(p))
    if (dry) {
      d.trash.forEach((t) => console.log(`would trash ${url(t.path)}`))
      d.upload.forEach((p) => console.log(`would upload ${url(p)}`))
      return console.log(`dry run: ${d.upload.length} to upload, ${d.trash.length} to trash`)
    }
    if (d.trash.length) await ask(flags, `Move ${d.trash.length} item(s) under ${s3url(bucket, key)}/ to the Trash?`, d.trash.map((t) => url(t.path)))
    for (let i = 0; i < d.trash.length; i += 1000) {
      const chunk = d.trash.slice(i, i + 1000)
      await bapi(c, "POST", "/items/trash", { ids: chunk.map((t) => t.id) })
      chunk.forEach((t) => console.log(`trashed ${url(t.path)}`))
    }
    const up = new Set(d.upload)
    const todo = jobs.filter((j) => up.has(j.remote)).map((j) => ({ ...j, remote: full(j.remote) }))
    const n = todo.length ? await uploadAll(c, todo, { n: jobsOf(flags), skip: false, photos: false, conflict: "version", parent: b.nodeId, show: (r) => s3url(bucket, r) }) : { uploaded: 0, skipped: 0, failed: 0 }
    console.log(`${n.uploaded} uploaded, ${d.trash.length} trashed, ${n.failed} failed`)
    if (n.failed) process.exitCode = 1
    return
  }
  if (!node) throw new Fail(`${s3url(bucket, key)} isn't there.`)
  const exists = existsSync(s.local)
  const ign = exists ? makeIgnore(s.local, ex) : ignoreRules(ex)
  const src = (await treeOf(c, node.id)).filter((e) => !ign(e.path, e.kind === "folder"))
  const have = exists ? scanLocal(resolve(s.local), ign).files : new Map<string, LEnt>()
  const srcFiles = src.filter((e) => e.kind === "file")
  const names = new Set(srcFiles.map((e) => e.path))
  const dirs = new Set(srcFiles.flatMap((e) => e.path.split("/").slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join("/"))))
  const gone = flags.delete ? [...have.keys()].filter((p) => !(have.get(p)!.kind === "file" ? names : dirs).has(p)).sort() : []
  const del = gone.filter((p) => !gone.some((q) => p.startsWith(q + "/")))
  const copy: TreeEntry[] = []
  for (const e of srcFiles) {
    const l = have.get(e.path)
    if (l && l.kind === "file" && l.size === e.size && (!e.sha256 || (await sha256File(l.abs)) === e.sha256)) continue
    copy.push(e)
  }
  const at = (p: string) => join(s.local, ...p.split("/"))
  if (dry) {
    del.forEach((p) => console.log(`would delete ${at(p)}`))
    copy.forEach((e) => console.log(`would download ${at(e.path)}`))
    return console.log(`dry run: ${copy.length} to download, ${del.length} to delete`)
  }
  if (del.length) await ask(flags, `Delete ${del.length} item(s) in ${s.local} for good?`, del.map(at))
  for (const p of del) { rmSync(at(p), { recursive: true, force: true }); console.log(`deleted ${at(p)}`) }
  let ok = 0, failed = 0
  for (const e of copy) {
    try { await fetchTo(c, e.id, safeLocal(s.local, e.path), e.size, e.versionId); ok++; console.log(`downloaded ${at(e.path)} (${e.size})`) } catch (err) { failed++; console.log(`failed ${at(e.path)}: ${(err as Error).message}`) }
  }
  console.log(`${ok} downloaded, ${del.length} deleted, ${failed} failed`)
  if (failed) process.exitCode = 1
}

async function s3Rm(c: Ctx, flags: Record<string, string>, pos: string[]) {
  if (!pos[2]) throw new Fail("Usage: nimbus buckets rm s3://BUCKET/KEY [--recursive] [--yes]", 2)
  stray(pos, 3, "Usage: nimbus buckets rm s3://BUCKET/KEY [--recursive] [--yes]", false)
  const { bucket, key } = s3Arg(pos[2])
  const b = await getBucket(c, bucket)
  canWrite(b, bucket)
  const trash = (ids: string[]) => bapi(c, "POST", "/items/trash", { ids })
  const node = await lookup(c, b, key)
  if (!node) throw new Fail(`${s3url(bucket, key)} isn't there.`)
  if (node.kind === "file") return said(flags, await trash([node.id]), `trashed ${s3url(bucket, key)}`)
  if (!flags.recursive) throw new Fail(`${s3url(bucket, key)} is a folder. Add --recursive.`, 2)
  if (!key) {
    const top = await listObjs(c, bucket, "")
    if (top.length) await ask(flags, `Move ${top.length} item(s) under s3://${bucket}/ to the Trash?`, top.slice(0, 10).map((i) => i.key))
    for (const i of top) { await trash([i.nodeId]); console.log(`trashed ${s3url(bucket, i.key)}`) }
    return
  }
  const files = (await treeOf(c, node.id)).filter((e) => e.kind === "file")
  await ask(flags, `Move ${files.length} item(s) under ${s3url(bucket, key)}/ to the Trash?`, files.slice(0, 10).map((e) => e.path))
  said(flags, await trash([node.id]), `trashed ${s3url(bucket, key)}/`)
}

async function bucketsCmd(flags: Record<string, string>, pos: string[]) {
  const typed = pos[0]
  const sub = pos[1]
  if (!sub) needSub("buckets")
  if (!SUBS.buckets.includes(sub)) unknownSub(typed, sub, SUBS.buckets)
  const c = ctx(flags)
  const sz = sizeOf(flags)
  const name = pos[2]
  // MIN to N words in pos (the command and subcommand count), else the usage.
  const need = (usage: string, n = 3, min = n) => { if (pos.length < min) throw new Fail(`Usage: nimbus buckets ${usage}`, 2); stray(pos, n, `Usage: nimbus buckets ${usage}`, false) }
  const bn = () => enc(name)
  const patch = (body: unknown) => bapi(c, "PATCH", `/buckets/${bn()}/settings`, body)
  switch (sub) {
    case "ls": {
      if (name) return s3Ls(c, flags, name)
      const r = await bapi(c, "GET", "/buckets")
      if (flags.json) return pjson(r)
      if (!r.buckets.length) return console.log("No buckets.")
      return table([["NAME", "SIZE", "OBJECTS", "ROLE", "OWNER", "CREATED"], ...r.buckets.map((x: any) => [x.name, sz(x.bytes), String(x.objects), x.gone ? "hidden" : x.role, x.owner ?? "-", when(x.createdAt)])])
    }
    case "create": {
      need("create NAME [--quiet]")
      const r = await bapi(c, "POST", "/buckets", { name, quiet: !!flags.quiet })
      return said(flags, r, `created bucket ${r.name ?? name}`)
    }
    case "mark": {
      need("mark PATH --name NAME [--quiet]")
      if (!flags.name) throw new Fail("--name is needed.", 2)
      const p = cleanRemote(name)
      const n = await resolveRemote(c, p)
      if (!n) throw new Fail(`/${p} isn't in My files.`)
      if (n.kind !== "folder" || !n.id) throw new Fail(`/${p} isn't a folder.`)
      return said(flags, await bapi(c, "POST", "/buckets", { name: flags.name, nodeId: n.id, quiet: !!flags.quiet }), `marked /${p} as bucket ${flags.name}`)
    }
    case "rm":
      if (name && (name.startsWith("s3://") || name.includes("/"))) return s3Rm(c, flags, pos)
    // fall through: a bucket name
    case "unmark": {
      need(`${sub} NAME [--yes]`)
      await ask(flags, `Stop using ${name} as an S3 bucket? Its files stay in My files.`)
      return said(flags, await bapi(c, "DELETE", `/buckets/${bn()}`), `removed bucket ${name}`)
    }
    case "rename": {
      need("rename OLD NEW", 4)
      const r = await bapi(c, "PATCH", `/buckets/${bn()}`, { name: pos[3] })
      said(flags, r, `renamed bucket ${name} -> ${pos[3]}`)
      return console.error(`Apps that use ${name} must switch to ${pos[3]}.`)
    }
    case "quiet": {
      need("quiet NAME on|off", 4)
      const on = onOff(pos[3], "on", "off")
      return said(flags, await bapi(c, "PATCH", `/buckets/${bn()}`, { quiet: on }), `${name} is ${on ? "" : "not "}quiet`)
    }
    case "info": {
      need("info NAME")
      const r = await getBucket(c, name)
      if (flags.json) return pjson(r)
      const cf = r.config ?? {}
      const objs = plural(r.objects, "object")
      return kv([
        ["bucket", r.name], ["folder", r.path], ["role", r.role],
        ...(r.owner ? [["owner", r.owner] as [string, string]] : []),
        ["size", `${sz(r.bytes)}, ${objs}${r.allBytes > r.bytes ? ` (${sz(r.allBytes)} with old versions)` : ""}`],
        ["quiet", r.quiet ? "on" : "off"], ["quota", cf.quotaBytes ? sz(cf.quotaBytes) : "none"], ["public", cf.publicUrl ? cf.publicUrl : "off"],
        ["cors", ruleText(cf.cors?.length ?? 0)], ["lifecycle", ruleText(cf.lifecycle?.length ?? 0)],
        ["created", when(r.createdAt)], ["endpoint", r.endpoint], ["region", r.region],
      ])
    }
    case "quota": {
      need("quota NAME SIZE|off", 4)
      const bytes = pos[3] === "off" ? null : parseSize(pos[3])
      return said(flags, await patch({ quotaBytes: bytes }), `quota for ${name}: ${bytes == null ? "off" : sz(bytes)}`)
    }
    case "cors":
    case "lifecycle": {
      need(`${sub} NAME FILE.json|-|--clear|--show`, 4, 3)
      if (flags.show) return pjson(((await getBucket(c, name)).config?.[sub]) ?? [])
      if (flags.clear) return said(flags, await patch({ [sub]: [] }), `cleared ${sub} for ${name}`)
      if (!pos[3]) throw new Fail(`Usage: nimbus buckets ${sub} NAME FILE.json|-|--clear|--show`, 2)
      let rules: unknown
      try { rules = JSON.parse(readFileSync(pos[3] === "-" ? 0 : pos[3], "utf8")) } catch { throw new Fail(`${pos[3]} isn't valid JSON.`) }
      if (!Array.isArray(rules)) throw new Fail(`${pos[3]} isn't valid JSON.`)
      return said(flags, await patch({ [sub]: rules }), `set ${plural(rules.length, "rule")} of ${sub} for ${name}`)
    }
    case "public": {
      need("public NAME on|off [--new-url]", 4)
      const on = onOff(pos[3], "on", "off")
      const r = await patch({ public: { on, ...(flags["new-url"] ? { regenerate: true } : {}) } })
      return flags.json ? pjson(r) : console.log(on ? r.url : `public off for ${name}`)
    }
    case "metrics": {
      need("metrics NAME [--range 24h|7d|30d|1y]")
      const range = flags.range ?? "7d"
      if (!["24h", "7d", "30d", "1y"].includes(range)) throw new Fail("--range is 24h, 7d, 30d or 1y.", 2)
      const r = await bapi(c, "GET", `/buckets/${bn()}/metrics?range=${range}`)
      if (flags.json) return pjson(r)
      const t = r.totals, st = r.storage?.at(-1)
      kv([
        ["bucket", name], ["range", range],
        ["requests", `${t.requests} (${t.reads} reads, ${t.writes} writes, ${t.lists} lists, ${t.deletes} deletes)`],
        ["traffic", `in ${sz(t.bytesIn)}, out ${sz(t.bytesOut)}`], ["errors", `4xx ${t.e4xx}, 5xx ${t.e5xx}`],
        ["storage", st ? `${sz(st.bytes)}, ${plural(st.objects, "object")}` : "-"],
      ])
      for (const [k, h, withBytes] of [["topKeys", "top keys", true], ["topIps", "top addresses", false], ["topAgents", "top clients", false]] as const)
        if (r[k]?.length) {
          console.log(`\n${h} (30 days)`)
          table([["NAME", "REQUESTS", ...(withBytes ? ["TRAFFIC"] : [])], ...r[k].map((x: any) => [x.label, String(x.requests), ...(withBytes ? [sz(x.bytes)] : [])])])
        }
      return
    }
    case "activity": {
      need("activity NAME [--limit N] [--errors] [--follow]")
      const limit = Number(flags.limit ?? 20)
      if (!/^\d+$/.test(flags.limit ?? "20") || limit < 1 || limit > 200) throw new Fail("--limit is 1 to 200.", 2)
      const errs = flags.errors ? "&errorsOnly=1" : ""
      const r = await bapi(c, "GET", `/buckets/${bn()}/activity?limit=${limit}${errs}`)
      if (flags.json && !flags.follow) return pjson(r)
      const flat = (x: any) => actRow(x, sz).join("  ")
      if (!flags.follow) return r.rows.length ? table([ACT_HEAD, ...r.rows.map((x: any) => actRow(x, sz))]) : console.log("No activity.")
      process.on("SIGINT", () => process.exit(0))
      // ponytail: rows sharing the last row's millisecond can be missed (the server's since is strictly newer).
      let since: string = r.rows[0]?.at ?? "" // none yet: the first poll returns whatever is new (no client clock)
      r.rows.slice().reverse().forEach((x: any) => console.log(flat(x)))
      for (;;) {
        await sleep(2000)
        try {
          const n = await bapi(c, "GET", `/buckets/${bn()}/activity?limit=50${since ? `&since=${enc(since)}` : ""}${errs}`)
          if (n.rows.length) { n.rows.slice().reverse().forEach((x: any) => console.log(flat(x))); since = n.rows[0].at }
        } catch {}
      }
    }
    case "keys": return keysCmd(c, flags, pos, typed)
    case "cp": return s3Cp(c, flags, pos)
    case "sync": return s3Sync(c, flags, pos)
    case "presign": {
      need("presign s3://BUCKET/KEY [--expires 1h]")
      const { bucket, key } = s3Arg(name)
      if (!key) throw new Fail(`Usage: nimbus buckets presign s3://BUCKET/KEY [--expires 1h]`, 2)
      let secs = 0
      try { secs = durationMinutes(flags.expires ?? "1h", "--expires") * 60 } catch {}
      if (secs < 1 || secs > 604800) throw new Fail("--expires is like 90m, 12h or 7d, up to 7d.", 2)
      const r = await bapi(c, "POST", `/buckets/${enc(bucket)}/presign`, { key, seconds: secs })
      return flags.json ? pjson(r) : console.log(r.url)
    }
  }
}

// ---- registry ----
const POLICY_KEYS: [string, string][] = [["keepLast", "keep-last"], ["untaggedDays", "untagged-days"], ["notPulledDays", "not-pulled-days"], ["keepPattern", "keep-pattern"], ["deletePattern", "delete-pattern"]]
const policyText = (p: any) => POLICY_KEYS.filter(([k]) => p?.[k] != null && p[k] !== "").map(([k, n]) => `${n}=${p[k]}`).join(" ")
const digest19 = (d: unknown) => String(d ?? "").slice(0, 19)
const repoName = (a: string | undefined) => {
  if (!a || !/^[^/:\s]+\/[^/:\s][^:\s]*$/.test(a)) throw new Fail("REPO is namespace/name.", 2)
  return a
}
const repoTag = (a: string | undefined) => {
  const i = (a ?? "").lastIndexOf(":")
  const split = i > 0 && !a!.slice(i + 1).includes("/")
  return { repo: repoName(split ? a!.slice(0, i) : a), tag: split ? a!.slice(i + 1) : "" }
}
const rq = (repo: string) => `?repo=${enc(repo)}`
// An id, or a unique start of at least 8 characters, in a list already fetched.
function pickId<T extends { id: string }>(list: T[], id: string, what: string): T {
  const exact = list.find((x) => x.id === id)
  if (exact) return exact
  const m = id.length >= 8 ? list.filter((x) => x.id.startsWith(id)) : []
  if (m.length > 1) throw new Fail(`${id} matches more than one ${what}.`, 2)
  if (!m.length) throw new Fail(`No such ${what}: ${id}`)
  return m[0]
}
const took = (b: any) => {
  if (!b.finishedAt || !b.startedAt) return "-"
  const s = Math.max(0, Math.round((Date.parse(b.finishedAt) - Date.parse(b.startedAt)) / 1000))
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`
}
async function buildId(c: Ctx, id: string) {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id
  return pickId(((await rapi(c, "GET", "/builds?limit=100")) as { builds: any[] }).builds, id, "build").id
}
const have = (tool: string) => !spawnSync(tool, ["--version"], { stdio: "ignore" }).error

// Follow a build's log until it ends (rules in "Registry builds"); returns its final status and reason.
async function followBuild(server: string, id: string, auth: Record<string, string>, out: (s: string) => void) {
  let seq = -1
  let status = ""
  let reason: string | null = null
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const ev = await fetch(`${server}/api/v1/registry/builds/${id}/events?from=${seq}`, { headers: auth })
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
            out(d.text)
          } else if (type === "status") {
            status = d.status
            reason = d.reason
          } else if (type === "end") return { status, reason }
        }
      }
    } catch (e) {
      if (e instanceof Fail) throw e
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
  throw new Fail("Lost the connection to the server. Check the build in the web app.")
}
const buildEnd = (r: { status: string; reason: string | null }) => {
  if (r.status === "success") return true
  console.error(`Build ${r.status}${r.reason ? `: ${r.reason}` : ""}`)
  process.exitCode = 1
  return false
}

const EXPIRY: Record<string, string> = { "30d": "30", "90d": "90", "365d": "365", never: "never" }
async function registryLogin(c: Ctx, flags: Record<string, string>) {
  const host = hostname()
  const ex = flags.expires ?? "90d"
  if (!(ex in EXPIRY)) throw new Fail("--expires is 30d, 90d, 365d or never.", 2)
  const nod = !!flags["no-docker"]
  if (!nod && !have("docker")) throw new Fail("docker isn't installed. Use --no-docker to print the token instead.")
  const r = await rapi(c, "POST", "/login", { host, readOnly: !!flags["read-only"], expiresDays: ex === "never" ? null : Number(EXPIRY[ex]) })
  if (nod) {
    if (flags.json) pjson(r)
    else console.log(r.token)
    return console.error(`Use it with: docker login ${r.registry} -u nimbus`)
  }
  // With --json only the JSON goes to stdout.
  const say = (s: string) => (flags.json ? console.error(s) : console.log(s))
  for (const tool of ["docker", "podman"].filter(have)) {
    const l = spawnSync(tool, ["login", r.registry, "-u", "nimbus", "--password-stdin"], { input: r.token, encoding: "utf8" })
    if (l.status === 0) { say(`logged in to ${r.registry} with ${tool}`); continue }
    if (tool === "podman") { console.error("nimbus: podman login failed."); continue }
    process.stderr.write(`${l.stdout ?? ""}${l.stderr ?? ""}`)
    await rapi(c, "DELETE", `/login?host=${enc(host)}`).catch(() => {})
    throw new Fail("docker login failed.")
  }
  if (flags.json) pjson(r)
  say(`token ${r.name}: ${r.access === "pull" ? "pull only" : "push+pull"}, ${r.expiresAt ? `expires ${day(r.expiresAt)}` : "never expires"}`)
}
async function registryLogout(c: Ctx, flags: Record<string, string>) {
  const host = hostname()
  const r = await rapi(c, "DELETE", `/login?host=${enc(host)}`)
  for (const tool of ["docker", "podman"].filter(have)) spawnSync(tool, ["logout", r.registry], { stdio: "ignore" })
  if (flags.json) return pjson(r)
  if (r.revoked > 0) console.log(`revoked the token CLI on ${host}`)
  console.log(`logged out of ${r.registry}`)
}

async function registryCmd(flags: Record<string, string>, pos: string[]) {
  const sub = pos[1]
  if (!sub) needSub("registry")
  if (!SUBS.registry.includes(sub)) unknownSub(pos[0], sub, SUBS.registry)
  const c = ctx(flags)
  const sz = sizeOf(flags)
  const a = pos.slice(2)
  const usage = (u: string): never => { throw new Fail(`Usage: nimbus registry ${u}`, 2) }
  // MIN to MAX words after the subcommand, else its usage.
  const n = (min: number, max: number, u: string) => { if (a.length < min || a.length > max) usage(u) }
  const list = (r: unknown) => flags.json && (pjson(r), true)
  switch (sub) {
    case "login": n(0, 0, "login [--read-only] [--expires 30d|90d|365d|never] [--no-docker]"); return registryLogin(c, flags)
    case "logout": n(0, 0, "logout"); return registryLogout(c, flags)
    case "claim": {
      n(1, 1, "claim NAME")
      const ok = await rapi(c, "GET", `/name?name=${enc(a[0])}`)
      if (ok.ok === false) throw new Fail(ok.error)
      return said(flags, await rapi(c, "POST", "/name", { name: a[0] }), `claimed ${a[0]}`)
    }
    case "ls": {
      const r = await rapi(c, "GET", "/repos")
      if (list(r)) return
      if (!r.repos.length) return console.log("No repositories.")
      return table([["REPO", "ROLE", "VISIBILITY", "TAGS", "SIZE", "PUSHED"], ...r.repos.map((x: any) => [x.fullName, x.role, `${x.isPublic ? "public" : "private"}${x.archived ? " (archived)" : ""}`, String(x.tags), sz(x.bytes), when(x.pushedAt)])])
    }
    case "create": {
      n(1, 1, "create REPO [--public] [--description TEXT]")
      const repo = repoName(a[0])
      return said(flags, await rapi(c, "POST", "/repos", { repo, public: !!flags.public, description: flags.description }), `created ${repo}`)
    }
    case "info": {
      n(1, 1, "info REPO")
      const repo = repoName(a[0])
      const r = await rapi(c, "GET", `/repo${rq(repo)}`)
      if (list(r)) return
      const cleanup = r.policy ? `${policyText(r.policy)} (this repository)` : r.nsPolicy ? `${policyText(r.nsPolicy)} (registry name)` : "-"
      return kv([
        ["repo", r.fullName], ["visibility", r.isPublic ? "public" : "private"], ["role", r.role], ["description", dash(r.description)],
        ["archived", r.archived ? "yes" : "no"], ["tags", String(r.tags)], ["size", sz(r.bytes)], ["immutable", dash(r.immutablePattern)],
        ["block-critical", r.blockCritical ? "on" : "off"], ["cleanup", cleanup],
        ...(r.moved ? [["moved", `was ${r.moved.from} until ${when(r.moved.until)}`] as [string, string]] : []),
        ["readme", r.readme?.source === "custom" ? "custom" : r.readme?.source === "annotation" ? "from image" : "none"],
      ])
    }
    case "rm": {
      n(1, 1, "rm REPO [--yes]")
      const repo = repoName(a[0])
      const r = await rapi(c, "GET", `/repo${rq(repo)}`)
      await ask(flags, `Delete ${repo} (${r.tags} tags, ${sz(r.bytes)})? It stays in Trash for 7 days.`)
      return said(flags, await rapi(c, "DELETE", `/repo${rq(repo)}`), `deleted ${repo} (in Trash for 7 days)`)
    }
    case "rename": {
      n(2, 2, "rename REPO NEW")
      const repo = repoName(a[0])
      const to = a[1].includes("/") ? a[1] : `${repo.split("/")[0]}/${a[1]}`
      return said(flags, await rapi(c, "PATCH", "/repo", { repo, rename: to }), `renamed ${repo} to ${to} (the old name still works for 30 days)`)
    }
    case "archive":
    case "unarchive": {
      n(1, 1, `${sub} REPO`)
      const repo = repoName(a[0])
      return said(flags, await rapi(c, "PATCH", "/repo", { repo, archived: sub === "archive" }), `${sub}d ${repo}`)
    }
    case "visibility": {
      n(2, 2, "visibility REPO public|private")
      const repo = repoName(a[0])
      const pub = onOff(a[1], "public", "private")
      return said(flags, await rapi(c, "PATCH", "/repo", { repo, public: pub }), `${repo} is now ${pub ? "public" : "private"}`)
    }
    case "description": {
      n(2, 2, "description REPO TEXT")
      const repo = repoName(a[0])
      return said(flags, await rapi(c, "PATCH", "/repo", { repo, description: a[1] }), `updated ${repo}`)
    }
    case "readme": {
      n(1, 2, "readme REPO [FILE|-|--clear]")
      const repo = repoName(a[0])
      if (flags.clear) return said(flags, await rapi(c, "PATCH", "/repo", { repo, readme: null }), `reset the README of ${repo}`)
      if (a[1] === undefined) {
        const r = await rapi(c, "GET", `/repo${rq(repo)}`)
        if (list(r)) return
        return void (r.readme?.markdown && process.stdout.write(r.readme.markdown))
      }
      let text: string
      try { text = readFileSync(a[1] === "-" ? 0 : a[1], "utf8") } catch { throw new Fail(`Can't read ${a[1]}.`) }
      if (Buffer.byteLength(text) > 65536) throw new Fail("The README can be 64 KB at most.", 2)
      return said(flags, await rapi(c, "PATCH", "/repo", { repo, readme: text }), `updated the README of ${repo}`)
    }
    case "block-critical": {
      n(2, 2, "block-critical REPO on|off")
      const repo = repoName(a[0])
      const on = onOff(a[1], "on", "off")
      return said(flags, await rapi(c, "PATCH", "/repo", { repo, blockCritical: on }), on ? `${repo} blocks pulls of images with critical findings` : `${repo} no longer blocks pulls`)
    }
    case "tags": {
      if (a[0] === "rm") {
        if (a.length < 2) usage("tags rm REPO:TAG... [--yes]")
        const t = a.slice(1).map(repoTag)
        if (t.some((x) => !x.tag)) throw new Fail("Name a tag: REPO:TAG.", 2)
        const repo = t[0].repo
        if (t.some((x) => x.repo !== repo)) throw new Fail("Name one repository.", 2)
        const tags = t.map((x) => x.tag)
        await ask(flags, `Delete ${tags.length} tag(s) from ${repo}: ${tags.join(", ")}`)
        const all = { deleted: [] as string[], skipped: [] as { tag: string; error: string }[] }
        for (let i = 0; i < tags.length; i += 200) {
          const r = await rapi(c, "POST", "/tags/delete", { repo, tags: tags.slice(i, i + 200) })
          all.deleted.push(...r.deleted)
          all.skipped.push(...r.skipped)
        }
        if (flags.json) pjson(all)
        else {
          all.deleted.forEach((x) => console.log(`deleted ${repo}:${x}`))
          all.skipped.forEach((x) => console.error(`skipped ${repo}:${x.tag}: ${x.error}`))
        }
        if (all.skipped.length) process.exitCode = 1
        return
      }
      n(1, 1, "tags REPO | tags rm REPO:TAG...")
      const repo = repoName(a[0])
      const r = await rapi(c, "GET", `/tags${rq(repo)}`)
      if (list(r)) return
      if (!r.tags.length) return console.log("No tags.")
      const scan = (t: any) => (t.scan?.status === "done" ? `C${t.scan.critical} H${t.scan.high} M${t.scan.medium} L${t.scan.low}` : dash(t.scan?.status))
      return table([["TAG", "DIGEST", "SIZE", "PLATFORMS", "PUSHED", ...(r.scan ? ["SCAN"] : []), "FLAGS"], ...r.tags.map((t: any) => [t.name, digest19(t.digest), sz(t.bytes), t.platforms?.length ? csv(t.platforms) : "-", when(t.pushedAt), ...(r.scan ? [scan(t)] : []), t.immutable ? "immutable" : "-"])])
    }
    case "immutable": {
      n(1, Infinity, "immutable REPO [PATTERN... | --clear]")
      const repo = repoName(a[0])
      if (a.length === 1 && !flags.clear) {
        const r = await rapi(c, "GET", `/repo${rq(repo)}`)
        if (list(r)) return
        return console.log(r.immutablePattern || "No immutable pattern.")
      }
      if (flags.clear) return said(flags, await rapi(c, "PATCH", "/repo", { repo, immutable: "" }), `${repo} has no immutable tags now`)
      const pats = a.slice(1)
      if (pats.length > 1 && pats.some((p) => p.startsWith("re:"))) throw new Fail("A regular expression can't be combined with other patterns.", 2)
      return said(flags, await rapi(c, "PATCH", "/repo", { repo, immutable: pats.join(",") }), `immutable tags of ${repo}: ${pats.join(",")}`)
    }
    case "tokens": {
      const op = a[0] ?? "ls"
      if (op === "create") {
        n(2, 2, "tokens create NAME [--access pull|push|delete] [--repo REPO]... [--expires 30d|90d|365d|never]")
        const access = flags.access ?? "pull"
        if (!["pull", "push", "delete"].includes(access)) throw new Fail("--access is pull, push or delete.", 2)
        const ex = flags.expires ?? "90d"
        if (!(ex in EXPIRY)) throw new Fail("--expires is 30d, 90d, 365d or never.", 2)
        const repos = (flags.repo ?? "").split(",").filter(Boolean)
        const r = await rapi(c, "POST", "/tokens", { name: a[1], access, ...(repos.length ? { repos } : {}), expiry: EXPIRY[ex] })
        if (flags.json) return pjson(r)
        console.log(r.token)
        return console.error(`created token ${a[1]} (${access}, ${repos.length ? repos.join(", ") : "all repositories"}, ${ex === "never" ? "never expires" : `expires in ${EXPIRY[ex]} days`})`)
      }
      if (op === "revoke") {
        n(2, Infinity, "tokens revoke ID... [--yes]")
        const all = ((await rapi(c, "GET", "/tokens")) as { tokens: any[] }).tokens
        const hit = a.slice(1).map((id) => pickId(all, id, "token"))
        await ask(flags, "Revoke:", hit.map((t) => `${t.name} (${id8(t.id)})`))
        for (const t of hit) { await rapi(c, "DELETE", `/tokens/${t.id}`); console.log(`revoked ${t.name}`) }
        return
      }
      if (op !== "ls") usage("tokens [ls] | create NAME | revoke ID...")
      n(0, 1, "tokens [ls]")
      const r = await rapi(c, "GET", "/tokens")
      if (list(r)) return
      if (!r.tokens.length) return console.log("No tokens.")
      return table([["ID", "NAME", "ACCESS", "REPOS", "EXPIRES", "LAST USED"], ...r.tokens.map((t: any) => [id8(t.id), t.name, t.access, t.allRepos ? "all" : csv(t.repos), t.expired ? "expired" : t.expiresAt ? when(t.expiresAt) : "never", t.lastUsedAt ? when(t.lastUsedAt) : "never"])])
    }
    case "access": {
      n(1, Infinity, "access REPO [add EMAIL ROLE | rm EMAIL | team TEAM ROLE|none]")
      const repo = repoName(a[0])
      const op = a[1]
      if (op === "add") {
        n(4, 4, "access REPO add EMAIL ROLE")
        if (!["read", "write", "admin"].includes(a[3])) throw new Fail("ROLE is read, write or admin.", 2)
        return said(flags, await rapi(c, "POST", "/access", { repo, email: a[2], role: a[3] }), `${a[2]} is now ${a[3]} on ${repo}`)
      }
      if (op === "rm") {
        n(3, 3, "access REPO rm EMAIL [--yes]")
        await ask(flags, `Remove ${a[2]} from ${repo}?`)
        return said(flags, await rapi(c, "DELETE", `/access?repo=${enc(repo)}&email=${enc(a[2])}`), `removed ${a[2]} from ${repo}`)
      }
      if (op === "team") {
        n(4, 4, "access REPO team TEAM ROLE|none")
        if (!["read", "write", "admin", "none"].includes(a[3])) throw new Fail("ROLE is read, write, admin or none.", 2)
        const none = a[3] === "none"
        return said(flags, await rapi(c, "POST", "/access/team", { repo, team: a[2], role: none ? null : a[3] }), none ? `${a[2]} no longer has access to ${repo}` : `${a[2]} now has ${a[3]} on ${repo}`)
      }
      if (op) usage("access REPO [add EMAIL ROLE | rm EMAIL | team TEAM ROLE|none]")
      n(1, 1, "access REPO")
      const r = await rapi(c, "GET", `/access${rq(repo)}`)
      if (list(r)) return
      if (!r.collaborators.length) console.log("No collaborators.")
      else table([["NAME", "EMAIL", "ROLE"], ...r.collaborators.map((x: any) => [x.name, x.email, x.role])])
      if (r.orgTeams?.length) {
        console.log()
        if (!r.teams.length) console.log("No teams.")
        else table([["TEAM", "ROLE"], ...r.teams.map((x: any) => [x.name, x.role])])
      }
      return
    }
    case "orgs": {
      if (a[0] === "members") {
        const org = a[1]
        if (!org) usage("orgs members ORG [add EMAIL ROLE | rm EMAIL]")
        if (a[2] === "add") {
          n(5, 5, "orgs members ORG add EMAIL ROLE")
          if (!["owner", "write", "read"].includes(a[4])) throw new Fail("ROLE is owner, write or read.", 2)
          return said(flags, await rapi(c, "POST", "/orgs", { org, email: a[3], role: a[4] }), `${a[3]} is now ${a[4]} in ${org}`)
        }
        if (a[2] === "rm") {
          n(4, 4, "orgs members ORG rm EMAIL [--yes]")
          await ask(flags, `Remove ${a[3]} from ${org}?`)
          return said(flags, await rapi(c, "DELETE", `/orgs?org=${enc(org)}&email=${enc(a[3])}`), `removed ${a[3]} from ${org}`)
        }
        if (a[2]) usage("orgs members ORG [add EMAIL ROLE | rm EMAIL]")
        const r = await rapi(c, "GET", `/orgs?org=${enc(org)}`)
        if (list(r)) return
        return r.members.length ? table([["NAME", "EMAIL", "ROLE"], ...r.members.map((x: any) => [x.name, x.email, x.role])]) : console.log("No members.")
      }
      if (a[0] && a[0] !== "ls") usage("orgs [ls] | members ORG [add EMAIL ROLE | rm EMAIL]")
      const r = await rapi(c, "GET", "/orgs")
      if (list(r)) return
      return r.orgs.length ? table([["NAME", "ROLE", "MEMBERS", "REPOS"], ...r.orgs.map((o: any) => [o.name, o.role, String(o.members), String(o.repos)])]) : console.log("No orgs.")
    }
    case "builds": {
      const op = a[0]
      if (["info", "logs", "cancel", "rerun"].includes(op)) {
        n(2, 2, `builds ${op} ID`)
        const id = await buildId(c, a[1])
        if (op === "cancel") return said(flags, await rapi(c, "POST", `/builds/${id}/cancel`), `cancelled ${id8(id)}`)
        if (op === "rerun") { const r = await rapi(c, "POST", `/builds/${id}/rerun`); return said(flags, r, `started build ${id8(r.id)}`) }
        if (op === "logs") {
          if (!flags.follow) {
            const t = await btext(c, `/registry/builds/${id}/log`)
            return void (t && process.stdout.write(t.endsWith("\n") ? t : t + "\n"))
          }
          if (!c.token) throw new Fail("Not signed in. Run `nimbus login` or set NIMBUS_TOKEN.", 4)
          buildEnd(await followBuild(c.server, id, { authorization: `Bearer ${c.token}` }, (s) => console.log(s)))
          return
        }
        const b = await rapi(c, "GET", `/builds/${id}`)
        if (list(b)) return
        return kv([
          ["id", b.id], ["repo", b.repo], ["status", b.status], ...(b.reason ? [["reason", b.reason] as [string, string]] : []), ["trigger", dash(b.trigger)], ["ref", dash(b.ref)],
          ["commit", dash(b.commit)], ["tags", b.tags?.length ? csv(b.tags) : "-"], ["digest", dash(b.digest)], ["rule", dash(b.rule)], ["by", dash(b.who)],
          ["created", when(b.createdAt)], ["started", when(b.startedAt)], ["finished", when(b.finishedAt)],
        ])
      }
      n(0, 1, "builds [REPO] [--limit N]")
      const lim = flags.limit ?? "30"
      if (!/^\d+$/.test(lim) || !Number(lim)) throw new Fail("--limit is a number from 1 to 100.", 2)
      const limit = Math.min(100, Number(lim))
      const r = await rapi(c, "GET", `/builds?limit=${limit}${op ? `&repo=${enc(repoName(op))}` : ""}`)
      if (list(r)) return
      if (!r.builds.length) return console.log("No builds.")
      return table([["ID", "REPO", "STATUS", "TRIGGER", "REF", "TAGS", "CREATED", "TOOK"], ...r.builds.map((b: any) => [id8(b.id), b.repo, b.status, dash(b.trigger), dash(b.ref), b.tags?.length ? csv(b.tags) : "-", when(b.createdAt), took(b)])])
    }
    case "triggers": {
      n(1, Infinity, "triggers REPO | triggers run REPO [RULE] [--branch NAME | --tag NAME]")
      const run = a[0] === "run"
      if (run) n(2, 3, "triggers run REPO [RULE] [--branch NAME | --tag NAME]")
      else n(1, 1, "triggers REPO")
      const repo = repoName(run ? a[1] : a[0])
      const r = await rapi(c, "GET", `/triggers${rq(repo)}`)
      if (run) {
        if (flags.branch && flags.tag) throw new Fail("Use --branch or --tag, not both.", 2)
        const rule = a[2] ? pickId(r.rules, a[2], "rule").id : undefined
        const ref = flags.branch ? { type: "branch", name: flags.branch } : flags.tag ? { type: "tag", name: flags.tag } : undefined
        const x = await rapi(c, "POST", "/triggers/run", { repo, rule, ref })
        return said(flags, x, `started build ${id8(x.id)}`)
      }
      if (list(r)) return
      const s = r.source
      kv([["source", s ? (s.url ? `${s.kind} ${s.url}` : s.kind) : "none"], ...(s?.webhookUrl ? [["webhook", s.webhookUrl] as [string, string]] : [])])
      console.log()
      if (!r.rules.length) return console.log("No build rules.")
      return table([["RULE", "TYPE", "PATTERN", "TAGS", "PLATFORMS", "SCHEDULE", "ENABLED"], ...r.rules.map((x: any) => [id8(x.id), x.sourceType, dash(x.pattern), x.tags?.length ? csv(x.tags) : "-", x.platforms?.length ? csv(x.platforms) : "-", dash(x.schedule), x.enabled ? "yes" : "no"])])
    }
    case "scan": {
      n(1, 1, "scan REPO:TAG [--rescan] | scan REPO --all")
      const { repo, tag } = repoTag(a[0])
      const off = () => new Fail("Scanning isn't turned on on this server.")
      if (flags.all) {
        const r = await rapi(c, "GET", `/tags${rq(repo)}`)
        if (!r.scan) throw off()
        if (list(r)) return
        if (!r.tags.length) return console.log("No tags.")
        return table([["TAG", "STATUS", "CRITICAL", "HIGH", "MEDIUM", "LOW", "SCANNED"], ...r.tags.map((t: any) => { const s = t.scan; return [t.name, dash(s?.status), dash(s?.critical), dash(s?.high), dash(s?.medium), dash(s?.low), s?.scannedAt ? when(s.scannedAt) : "-"] })])
      }
      if (!tag) throw new Fail("scan needs REPO:TAG, or REPO --all.", 2)
      if (flags.rescan) return said(flags, await rapi(c, "POST", "/scan", { repo, tag }), `scan queued for ${repo}:${tag}`)
      const r = await rapi(c, "GET", `/scan?repo=${enc(repo)}&tag=${enc(tag)}`)
      if (r.scan === "off") throw off()
      if (list(r)) return
      const done = r.status === "done"
      kv([
        ["image", `${repo}:${tag} (${digest19(r.digest)})`], ["status", r.status ?? "not scanned"],
        ...(done ? [["critical", String(r.critical)], ["high", String(r.high)], ["medium", String(r.medium)], ["low", String(r.low)], ["scanned", when(r.scannedAt)]] as [string, string][] : []),
        ...(r.error ? [["error", r.error] as [string, string]] : []),
      ])
      if (r.vulns?.length) { console.log(); table([["ID", "SEVERITY", "PACKAGE", "INSTALLED", "FIXED", "TITLE"], ...r.vulns.map((v: any) => [dash(v.id), dash(v.severity), dash(v.pkg), dash(v.installed), dash(v.fixed), dash(v.title)])]) }
      return
    }
    case "sbom": {
      n(1, 1, "sbom REPO:TAG [--format table|csv|spdx-json]")
      const { repo, tag } = repoTag(a[0])
      if (!tag) throw new Fail("sbom needs REPO:TAG.", 2)
      const fmt = flags.format ?? "table"
      if (!["table", "csv", "spdx-json"].includes(fmt)) throw new Fail("--format is table, csv or spdx-json.", 2)
      const q = `repo=${enc(repo)}&tag=${enc(tag)}`
      if (fmt !== "table" && !flags.json) return void process.stdout.write(await btext(c, `/registry/sbom?${q}&format=${fmt}`))
      const r = await rapi(c, "GET", `/sbom?${q}`)
      if (list(r)) return
      if (!r.source) return console.log("No package list for that image.")
      return table([["NAME", "VERSION", "TYPE", "LICENSES"], ...r.packages.map((p: any) => [p.name, dash(p.version), dash(p.type), p.licenses?.length ? csv(p.licenses) : "-"])])
    }
    case "trash": {
      const op = a[0] ?? "ls"
      const U: Record<string, [number, number, string]> = { ls: [0, 1, "trash [ls]"], restore: [2, 2, "trash restore ID [--as NAME]"], rm: [2, Infinity, "trash rm ID... [--yes]"], empty: [1, 1, "trash empty [--yes]"] }
      if (!U[op]) usage("trash [ls] | restore ID [--as NAME] | rm ID... | empty")
      n(...U[op])
      const r = (await rapi(c, "GET", "/trash")) as { trash: any[] }
      const what = (t: any) => `${t.kind} ${t.label}${t.repo ? ` (${t.repo})` : ""}`
      if (op === "ls") {
        if (list(r)) return
        return r.trash.length ? table([["ID", "KIND", "NAME", "REPO", "DELETED", "LEFT"], ...r.trash.map((t) => [id8(t.id), t.kind, t.label, dash(t.repo), when(t.deletedAt), `${t.daysLeft}d`])]) : console.log("The registry trash is empty.")
      }
      if (op === "restore") {
        const t = pickId(r.trash, a[1], "trash item")
        try {
          const x = await rapi(c, "POST", "/trash/restore", { id: t.id, ...(flags.as ? { as: flags.as } : {}) })
          return said(flags, x, `restored ${x.kind} ${x.label}`)
        } catch (e) {
          if (e instanceof HttpFail && e.status === 409) { console.error(`nimbus: ${e.message}\nUse --as NAME to restore it under another name.`); throw new Fail("", 1) }
          throw e
        }
      }
      if (op === "rm") {
        const hit = a.slice(1).map((id) => pickId(r.trash, id, "trash item"))
        await ask(flags, "Delete for good:", hit.map(what))
        for (const t of hit) { await rapi(c, "DELETE", `/trash?id=${enc(t.id)}`); console.log(`deleted ${t.label}`) }
        return
      }
      if (!r.trash.length) return console.log("The registry trash is empty.")
      await ask(flags, `Delete everything in the registry trash for good (${r.trash.length} items)?`, r.trash.map(what))
      const x = await rapi(c, "DELETE", "/trash")
      if (flags.json) pjson(x)
      else {
        console.log(`emptied the registry trash (${x.purged} items)`)
        ;(x.skipped ?? []).forEach((s: any) => console.error(`kept ${s.label}: ${s.error}`))
      }
      if (x.skipped?.length) process.exitCode = 1
      return
    }
    case "cleanup": {
      n(1, Infinity, "cleanup REPO [set ... | --inherit | --preview | --run]")
      const repo = repoName(a[0])
      if (flags.preview && flags.run) throw new Fail("Use --preview or --run, not both.", 2)
      if (a[1] === "set") {
        let policy: Record<string, unknown> | null = null
        if (!flags.inherit) {
          policy = {}
          for (const [k, n] of POLICY_KEYS) if (flags[n] !== undefined) policy[k] = /Pattern$/.test(k) ? flags[n] : Number(flags[n])
          if (!Object.keys(policy).length) throw new Fail("Give at least one of --keep-last, --untagged-days, --not-pulled-days, --keep-pattern, --delete-pattern, or --inherit.", 2)
        }
        return said(flags, await rapi(c, "PUT", "/cleanup", { repo, policy }), policy ? `updated the cleanup policy of ${repo}` : `${repo} follows its registry name's cleanup policy`)
      }
      n(1, 1, "cleanup REPO [set ... | --inherit | --preview | --run]")
      if (flags.preview || flags.run) {
        const p = await rapi(c, "GET", `/cleanup/preview${rq(repo)}`)
        if (flags.preview) {
          if (list(p)) return
          return p.tags.length || p.untagged.length ? table([["KIND", "NAME"], ...p.tags.map((t: string) => ["tag", t]), ...p.untagged.map((d: string) => ["untagged image", digest19(d)])]) : console.log("Nothing would be cleaned up.")
        }
        if (!p.tags.length && !p.untagged.length) return console.log("Nothing to clean up.")
        await ask(flags, `Move ${p.tags.length} tags and ${p.untagged.length} untagged images of ${repo} to Trash?`, [...p.tags.map((t: string) => `tag ${t}`), ...p.untagged.map((d: string) => `untagged image ${digest19(d)}`)])
        const x = await rapi(c, "POST", "/cleanup", { repo })
        return said(flags, x, `moved ${x.tags} tags and ${x.untagged} untagged images to Trash`)
      }
      const r = await rapi(c, "GET", `/cleanup${rq(repo)}`)
      if (list(r)) return
      return kv([["policy", r.policy ? `${policyText(r.policy)} (this repository)` : r.nsPolicy ? `${policyText(r.nsPolicy)} (registry name)` : "none"]])
    }
    case "webhooks": {
      const scope = a[0]
      n(1, Infinity, "webhooks REPO|NAMESPACE [add URL | rm ID | enable ID | disable ID | test ID | log ID]")
      const q = scope.includes("/") ? `repo=${enc(repoName(scope))}` : `namespace=${enc(scope)}`
      const op = a[1]
      const hooks = async () => ((await rapi(c, "GET", `/webhooks?${q}`)) as { hooks: any[] }).hooks
      if (op === "add") {
        n(3, 3, "webhooks REPO|NAMESPACE add URL [--events push,delete,scan,build]")
        const events = (flags.events ?? "push,delete,scan,build").split(",").filter(Boolean)
        const r = await rapi(c, "POST", "/webhooks", { [scope.includes("/") ? "repo" : "namespace"]: scope, url: a[2], events })
        if (flags.json) return pjson(r)
        console.log(r.secret)
        return console.error(`added webhook ${id8(r.id)}. The signing secret is shown once.`)
      }
      if (op) {
        if (!["rm", "enable", "disable", "test", "log"].includes(op)) usage("webhooks REPO|NAMESPACE [add URL | rm ID | enable ID | disable ID | test ID | log ID]")
        n(3, 3, `webhooks REPO|NAMESPACE ${op} ID`)
        const h = pickId(await hooks(), a[2], "webhook")
        if (op === "rm") {
          await ask(flags, `Remove webhook ${id8(h.id)} (${h.url})?`)
          return said(flags, await rapi(c, "DELETE", `/webhooks/${h.id}`), `removed webhook ${id8(h.id)}`)
        }
        if (op === "test") {
          const r = await rapi(c, "POST", `/webhooks/${h.id}/test`)
          if (flags.json) pjson(r)
          else if (r.ok) console.log(`test delivered (HTTP ${r.status})`)
          else console.error(`test failed: ${r.error}`)
          if (!r.ok) process.exitCode = 1
          return
        }
        if (op === "log") {
          const r = await rapi(c, "GET", `/webhooks/${h.id}`)
          if (list(r)) return
          return r.deliveries.length ? table([["AT", "EVENT", "STATUS", "TRIES", "RESULT"], ...r.deliveries.map((d: any) => [when(d.at), d.event, dash(d.status), String(d.attempts), d.delivered ? "ok" : dash(d.error)])]) : console.log("No deliveries.")
        }
        return said(flags, await rapi(c, "PATCH", `/webhooks/${h.id}`, { enabled: op === "enable" }), `${op}d webhook ${id8(h.id)}`)
      }
      n(1, 1, "webhooks REPO|NAMESPACE")
      const r = { hooks: await hooks() }
      if (list(r)) return
      return r.hooks.length ? table([["ID", "REPO", "URL", "EVENTS", "ENABLED"], ...r.hooks.map((h) => [id8(h.id), dash(h.repo), h.url, csv(h.events), h.enabled ? "yes" : "no"])]) : console.log("No webhooks.")
    }
  }
}

async function main() {
  // -j N (or -jN) is --jobs N.
  let dd = false
  const argv = process.argv.slice(2).flatMap((a) => (a === "--" ? ((dd = true), [a]) : dd ? [a] : a === "-h" ? ["--help"] : a === "-j" ? ["--jobs"] : a === "-b" ? ["--bytes"] : /^-j\d+$/.test(a) ? ["--jobs", a.slice(2)] : [a]))
  const first = argv.find((a) => !a.startsWith("-"))
  const { flags, pos, rest } = parse(argv, first === "buckets" || first === "s3" ? new Set([...BOOL, "env"]) : BOOL)
  const cmd = pos[0]
  if (!cmd || flags.help) return helpCmd(pos)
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
      if (pos[1] !== "cert") throw new Fail(`Usage: nimbus ssh cert --project P --principal user\nRun 'nimbus help' for the list.`, 2)
      return sshCert(flags)
    case "dynamic": return dynamic(flags, pos)
    case "kms": return kms(flags, pos)
    case "share": return share(flags, pos)
    case "webhooks": return webhooks(flags, pos)
    case "push": return push(flags, pos)
    case "buckets": case "s3": return bucketsCmd(flags, pos)
    case "help": return helpCmd(pos.slice(1))
    case "registry":
      if (pos[1] !== "build") return registryCmd(flags, pos)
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
    default: return unknownCommand(cmd)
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
