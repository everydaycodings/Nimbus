import assert from "node:assert/strict"
import { test } from "node:test"

import { installPs1, installSh } from "./cli-install.ts"

test("installers carry the server address and the right download path", () => {
  const sh = installSh("https://cloud.example.com/")
  assert.match(sh, /SERVER='https:\/\/cloud\.example\.com'/)
  assert.match(sh, /\/api\/v1\/secrets\/cli\/download\/nimbus-\$os-\$arch"/)
  const ps = installPs1("http://192.168.0.5:3000")
  assert.match(ps, /\$server = 'http:\/\/192\.168\.0\.5:3000'/)
  assert.match(ps, /nimbus-windows-\$arch\.exe/)
})

test("an address that could break out of the quotes is refused", () => {
  assert.throws(() => installSh("https://x.com/'; rm -rf ~; '"))
  assert.throws(() => installPs1("https://x.com/$(whoami)"))
  assert.throws(() => installSh("ftp://x.com"))
})
