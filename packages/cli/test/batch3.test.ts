// Batch 3 (CONTRACT.md): whoami, help, buckets/s3 and registry, against b3-mock.mjs. Node client only.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"

// @ts-ignore plain JS fixture
import { startB3 } from "./b3-mock.mjs"

const CLI = new URL("../src/cli.ts", import.meta.url).pathname
let mock: any
let home: string
before(async () => { mock = await startB3(); home = mkdtempSync(join(tmpdir(), "nimbus-b3-")) })
after(() => mock.close())
const nimbus = (args: string[]) =>
  new Promise<{ stdout: string; stderr: string; status: number | null }>((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { cwd: home, env: { ...process.env, NIMBUS_SERVER: mock.url, NIMBUS_TOKEN: "nmu_test", NIMBUS_CONFIG_DIR: join(home, "cfg") } })
    let stdout = "", stderr = ""
    c.stdout.on("data", (d) => (stdout += d))
    c.stderr.on("data", (d) => (stderr += d))
    c.stdin.end()
    c.on("close", (status) => resolve({ stdout, stderr, status }))
  })

test("whoami prints the account, access and usage", async () => {
  const r = await nimbus(["whoami"])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /^t@example\.com \(Tester\)\nserver {3}http:\/\/127\.0\.0\.1:\d+ \(Nimbus 0\.2\.9\)\ncli {6}0\.1\.0\ndevice {3}box \(linux\), signed in 2026-11-29 \d\d:\d\d\nexpires {2}never\n\naccess\n {2}✓ files\n {2}✓ secrets\n {2}✗ buckets {4}Off on this server\.\n {2}✓ registry\n\nusage\n {2}storage {3}1\.0 GB of 10 GB \(10%\)\n {2}buckets {3}3\n {2}registry {2}ninja, 4 repositories, 300 MB\n$/)
  assert.equal(JSON.parse((await nimbus(["whoami", "--json"])).stdout).usage.buckets, 3)
})

test("help, --help, -h and did you mean", async () => {
  assert.match((await nimbus([])).stdout, /^usage: nimbus <command>/)
  assert.equal((await nimbus(["help", "s3", "cp"])).stdout, (await nimbus(["buckets", "cp", "-h"])).stdout)
  assert.match((await nimbus(["s3", "--help"])).stdout, /^usage: nimbus buckets/)
  const r = await nimbus(["lss"])
  assert.equal(r.status, 2)
  assert.equal(r.stderr, "nimbus: 'lss' is not a command. Did you mean 'ls'?\nRun 'nimbus help' for the list.\n")
  const s = await nimbus(["s3", "cpp"])
  assert.equal(s.status, 2)
  assert.equal(s.stderr, "nimbus s3: 'cpp' is not a command. Did you mean 'cp'?\nRun 'nimbus help s3'.\n")
  assert.equal((await nimbus(["zzzzzz"])).stderr, "nimbus: 'zzzzzz' is not a command.\nRun 'nimbus help' for the list.\n")
})

test("buckets ls, create, keys create --env, rm needs --yes", async () => {
  assert.match((await nimbus(["buckets", "ls"])).stdout, /^NAME {4}SIZE {4}OBJECTS {2}ROLE {3}OWNER {2}CREATED\nphotos {2}2\.0 KB {2}3 {8}owner {2}- {6}2026-11-\d\d \d\d:\d\d\n$/)
  assert.equal((await nimbus(["s3", "create", "cli3n"])).stdout, "created bucket cli3n\n")
  assert.deepEqual(mock.state.created, { name: "cli3n", quiet: false })
  const k = await nimbus(["buckets", "keys", "create", "--bucket", "photos", "--read-only", "--env"])
  assert.equal(k.stdout, "AWS_ACCESS_KEY_ID=NMS3AAAA\nAWS_SECRET_ACCESS_KEY=sekret\nAWS_ENDPOINT_URL=http://s3\nAWS_REGION=us-east-1\n")
  assert.deepEqual(mock.state.key.perms, ["list", "read"])
  assert.deepEqual(mock.state.key.buckets, ["photos"])
  const rm = await nimbus(["buckets", "rm", "photos"])
  assert.equal(rm.status, 2)
  assert.match(rm.stderr, /Add --yes to do this without a prompt\./)
  assert.equal((await nimbus(["buckets", "info", "gone"])).stderr, "nimbus: No bucket named gone.\n")
})

test("s3 cp up and down", async () => {
  const f = join(home, "h.txt")
  writeFileSync(f, "hello")
  const up = await nimbus(["s3", "cp", f, "s3://photos/a/h.txt"])
  assert.equal(up.stdout, "uploaded s3://photos/a/h.txt (5)\n1 uploaded, 0 skipped, 0 failed\n")
  assert.equal(mock.state.plans.at(-1).parentId, "n1")
  const out = join(home, "back.txt")
  const down = await nimbus(["s3", "cp", "s3://photos/a/h.txt", out])
  assert.equal(down.stdout, `downloaded ${out} (5)\n1 downloaded, 0 skipped, 0 failed\n`)
  assert.equal(readFileSync(out, "utf8"), "hello")
  assert.equal((await nimbus(["s3", "ls", "s3://photos", "--recursive"])).stdout, "f\t5\ta/h.txt\n")
})

test("registry ls, tags, tags rm and login --no-docker", async () => {
  assert.match((await nimbus(["registry", "ls"])).stdout, /^REPO {7}ROLE {3}VISIBILITY {2}TAGS {2}SIZE {4}PUSHED\nninja\/app {2}owner {2}private {5}2 {5}4\.0 KB {2}2026-/)
  const t = await nimbus(["registry", "tags", "ninja/app"])
  assert.match(t.stdout, /^TAG  DIGEST {15}SIZE  PLATFORMS {4}PUSHED {12}FLAGS\nv1   sha256:abababababab  10 B  linux\/amd64  2026-/)
  assert.equal((await nimbus(["registry", "tags", "rm", "ninja/app:v1"])).status, 2)
  const rm = await nimbus(["registry", "tags", "rm", "ninja/app:v1", "--yes"])
  assert.equal(rm.stdout, "deleted ninja/app:v1\n")
  const l = await nimbus(["registry", "login", "--no-docker"])
  assert.equal(l.stdout, "NMCRtoken\n")
  assert.equal(l.stderr, "Use it with: docker login reg.example:5000 -u nimbus\n")
  assert.equal(mock.state.login.expiresDays, 90)
})
