# Nimbus Secrets HTTP contract (v1)

The CLIs (Node, Go, bash) and the S2 server both follow this file. Base: `{server}/api/v1/secrets`.
All bodies are JSON (UTF-8). Projects and environments are addressed by `slug`. Folder paths start with `/` (default `/`).

## Auth
`Authorization: Bearer <token>` on every call except `auth/device/*`.
- Machine token: `nms_<random>`. Scoped to project/env/folder, read-only or read-write, may expire, may have an IP allowlist.
- User CLI token: `nmu_<random>`, issued by the device login flow below. Acts as the user.
Tokens are stored hashed server-side.

### Device login
`POST /auth/device/start`  body `{ "deviceName": "laptop (linux)", "scope": ["files", "secrets"] }`
`scope` is what the sign-in asks for: `secrets`, `files` or both (default `["secrets"]`). The server grants what was asked and is available: `secrets` only while Secrets is on with a root key, `files` whenever the CLI is on (so the file commands work with Secrets off). Nothing left: `403`. The approval page (`verifyUrl`, `/cli?code=…`, needs only a signed-in member, not an unlocked Secrets) lists it; the token keeps exactly what was granted. `nimbus login` asks for both and prints `Access: files, secrets.`. A token without `secrets` gets `403` "This server didn't grant Secrets access to this sign-in. Run `nimbus login` again after an admin turns Secrets on." from every Secrets endpoint (exit 4); `whoami` and `logout` work for any token.
-> `200 { "userCode": "ABCD-1234", "verifyUrl": "https://host/secrets/cli?code=ABCD-1234", "pollToken": "<opaque>", "expiresIn": 120, "interval": 2 }`

The user opens `verifyUrl` in a signed-in browser and approves (same approval screen pattern as `lib/device-link.ts`: one-time, ~2 min, only hashes stored).

`POST /auth/device/poll`  body `{ "pollToken": "<opaque>" }`
- `202 { "status": "pending" }`
- `200 { "token": "nmu_...", "user": { "email": "a@b.c", "name": "A" }, "scopes": ["secrets", "files"] }` (once; later polls give 410)
- `403 { "error": { "code": "denied", ... } }` user rejected
- `410 { "error": { "code": "expired", ... } }` expired or already collected

`POST /auth/logout` -> `204`. Revokes the calling token.

`GET /whoami` -> `200 { "type": "user" | "machine", "name": "...", "email": "..."?, "server": "...", "scope": { "project": "slug"?, "env": "slug"?, "path": "/"?, "access": "ro" | "rw" }? }`

## Reads
`GET /projects` -> `200 { "projects": [ { "id": "...", "slug": "web", "name": "Web" } ] }`

`GET /projects/{project}/envs` -> `200 { "envs": [ { "slug": "dev", "name": "Development" } ] }`

`GET /secrets?project={slug}&env={slug}&path=/&expand=true`
-> `200 [ { "key": "DB_URL", "value": "postgres://...", "type": "string", "comment": "" } ]`
- `expand=true`: `${KEY}` / `${env.folder.KEY}` references resolved and the caller's personal overrides applied (user tokens only; machine tokens have none). Without it, raw stored values.
- `type`: `string | number | bool | url | json | pem`. `comment` may be empty.
- Not recursive: only secrets directly in `path`.
- Response headers: `ETag: "<version>"` and `X-Secrets-Version: <version>`. Request `If-None-Match: "<version>"` -> `304` with no body when unchanged.
- Machine tokens: project/env may be omitted when the token is scoped to one.

`GET /secrets/version?project=&env=&path=` -> `200 { "version": 42, "etag": "\"42\"" }`
Cheap change check. `version` is a monotonically increasing integer per project+env, bumped on any write (any folder) in that env, and on changes to personal overrides for user tokens.

`GET /secrets/watch?project=&env=&path=&version=42&timeout=25`
Long-poll (SSE is not used). Holds the request until the version differs from `version` or `timeout` seconds pass (max 60).
-> `200 { "version": 43, "changed": true }` or `200 { "version": 42, "changed": false }` on timeout.
Clients then re-GET `/secrets`.

## Writes (optional for clients)
`POST /secrets` body `{ "project": "web", "env": "dev", "path": "/", "set": { "KEY": "value" }, "delete": ["OLD_KEY"] }`
-> `200 { "created": [], "updated": [], "deleted": [] }`. Needs a read-write machine token or a member who can edit. The shipped CLIs don't use it; it is for scripts.
In a protected environment nothing is written: the answer is `202 { "pending": true, "request": "<change request id>" }` and the change waits for approval in the web app (S3).

## SSH certificates (S4)
`POST /ssh/cert` body `{ "project": "web", "principals": ["deploy"], "ttl": 1, "publicKey": "ssh-ed25519 AAAA..."? }`
-> `200 { "certificate": "ssh-ed25519-cert-v01@openssh.com AAAA... a@b.c", "expiresAt": "2026-01-01T10:00:00.000Z", "serial": 7, "principals": ["deploy"], "keyId": "a@b.c", "privateKey": "-----BEGIN OPENSSH PRIVATE KEY-----..."|null, "publicKey": "..." }`
- Member (user) tokens only; machine tokens get `403`. Needs a Developer or Admin role in the project (`403` for Viewer or environment-limited members) and a set-up SSH CA (`404`).
- `ttl` is hours, 1 to 8. `principals` 1 to 10 names. The key id is the member's email.
- Without `publicKey` Nimbus makes an ed25519 pair and returns the private key once; with it only the certificate is made.
- CLI: `nimbus ssh cert --project P --principal deploy[,root] [--ttl H] [--key FILE.pub] [--out FILE]` writes `KEY-cert.pub` (and the key when it was generated, mode 600) and prints the `ssh -i … -o CertificateFile=…` line. Node, Go and the bash script all implement it.

## Dynamic database credentials (S6a)
A project admin sets up connections (PostgreSQL, MySQL/MariaDB, Redis ACL, MongoDB) in the web app. These issue short-lived database users from the connection's role template. A member's CLI token (Developer or Admin) or a **read-write** machine token may use them; Viewers and read-only tokens get `403`. Machine tokens aren't environment-bound here: any rw token of the project works.

`GET /dynamic?project=` -> `200 { "connections": [{ "id": "...", "name": "orders-db", "engine": "postgres", "defaultTtl": 3600, "maxTtl": 86400 }] }` (TTLs in seconds).

`POST /dynamic` body `{ "project": "web"?, "connection": "orders-db", "ttl": "30m"? }` -> `200 { "leaseId": "uuid", "username": "nim_1a2b3c4d5e6f", "password": "...", "host": "db", "port": 5432, "database": "app", "tls": false, "engine": "postgres", "url": "postgres://nim_...:...@db:5432/app", "expiresAt": "2026-01-01T10:30:00.000Z", "ttl": 1800, "lease": { ... } }`
- `connection` is the name or id. `ttl` is seconds or `90`, `30m`, `2h`, `7d`; default = the connection's default TTL; anything above the connection's max TTL is cut to it (read `ttl`/`expiresAt` in the answer). `502` when the database refuses.
- The password is in this answer; a Developer/Admin can show it again in the web app until the lease ends (audited).
- Nimbus removes the user at `expiresAt` (a delayed job, with the hourly sweep as a backstop, so allow up to a minute of slack).

`PATCH /dynamic` body `{ "project"?, "lease": "uuid", "ttl": "1h"? }` -> `200 { "leaseId", "expiresAt" }`. Extends the lease to now + ttl, never past issue time + max TTL (`409` otherwise).

`DELETE /dynamic?project=&lease=uuid` -> `200 {}`. Revokes at once.

Every issue, renew and revoke is written to the audit log with the token name and IP.
- CLI: `nimbus dynamic get NAME [--project P] [--ttl 1h] [--format env|json|url] [--prefix DB_]` prints `DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD DB_URL DB_LEASE_ID DB_EXPIRES_AT` as quoted lines (default; json and url also), and the lease id and end time on stderr; `nimbus dynamic list`; `nimbus dynamic revoke LEASE_ID`. Node, Go and the bash script all implement it.

Rotation (attach a secret to a database user, rotate by interval or by hand) is configured in the web app only. It writes the new password as a new secret version (history action "rotate"). It skips change requests in protected environments and the project admins are told (the same notice any change to a protected environment sends). On failure the secret keeps its old value and the admins are told.

## KMS (S6b)
Named keys per project; the server holds the material (sealed with the project key) and never returns it. Keys are made, rotated, disabled and deleted by a project admin in the web app (**KMS** tab). Kinds: `aes` (AES-256-GCM: encrypt, decrypt), `ed25519` and `p256` (ECDSA P-256 with SHA-256, IEEE P1363 signature: sign, verify). Binary data is base64 in JSON. Values are text of the form `nkms:v1:<key>:<version>:<base64url>`, so decrypt and verify use the right key version without being told. After a rotation new work uses the latest version; older ciphertext and signatures still open. A disabled key refuses everything.

`GET /kms/keys?project=` -> `200 { "keys": [ { "name": "pay", "kind": "aes", "state": "enabled", "latest": 2 } ] }` (names only; needs at least one `kms:*` scope).

`POST /kms/encrypt` body `{ "project": "web", "key": "pay", "data": "<base64>", "context": "order-7"? }` -> `200 { "ciphertext": "nkms:v1:pay:2:...", "version": 2 }`
`POST /kms/decrypt` body `{ "project", "key", "ciphertext", "context"? }` -> `200 { "data": "<base64>", "version": 1 }`. `context` is bound in (AAD): it must match what encrypt used, else `400`.
`POST /kms/sign` body `{ "project", "key", "data": "<base64>" }` -> `200 { "signature": "nkms:v1:rel:1:...", "version": 1 }`
`POST /kms/verify` body `{ "project", "key", "data": "<base64>", "signature" }` -> `200 { "valid": true, "version": 1 }` (a mismatch is `valid: false`, still `200`).

- `project` may be left out for a machine token. Data up to 1 MB. Responses are `cache-control: no-store`.
- Machine tokens need the scope for each call: `kms:encrypt`, `kms:decrypt`, `kms:sign`, `kms:verify` (set when the token is made; a token with none gets `403` here and keeps working for secrets). A member's CLI token follows their role: Viewers may verify, Developers and Admins all four.
- Errors: `404` no such key or version, `409` the key is disabled or is the wrong kind for the call, `400` bad data or a ciphertext that can't be opened (wrong key, context or tampered; the message never echoes data).
- Every call is audited (`secrets_kms_encrypt|decrypt|sign|verify`) with the key, version and sizes, never the data.
- CLI: `nimbus kms encrypt|decrypt|sign|verify --key K [--project P] [--in FILE | --text S | stdin] [--context S] [--signature SIG] [--out FILE]`; `nimbus kms keys`. `verify` exits 1 on `valid: false`. Node, Go and the bash script all implement it.

## Share links
One-time links to a piece of text, for people without an account (`/s/ns_…`). They belong to the member who made them, so only a member's CLI token (`nmu_`) may use these; machine tokens get `403`. The admin switch for share links applies (`403` when off). The text is sealed on the server; only the link's hash is kept.

`POST /shares` body `{ "text": "...", "minutes": 1440, "maxViews": 1, "password": "..."?, "label": "..."? }` -> `200 { "token": "ns_...", "url": "https://host/s/ns_..." }`. `minutes` 60 to 43200 (1 hour to 30 days), `maxViews` 1 to 100, text up to 100,000 characters.
`GET /shares` -> `200 { "shares": [ { "id", "label", "state": "active|viewed|expired|revoked", "views", "maxViews", "password": bool, "expiresAt", "createdAt", "firstViewedAt" } ], "enabled": true }` (the caller's links, newest first, at most 100).
`DELETE /shares?id=<id>` -> `200 { "ok": true }` (`404` when it isn't the caller's or is already revoked).
- CLI (Node, Go): `nimbus share ["TEXT" | stdin] [--expires 1d] [--views 1] [--password | --password=PW] [--label L]` prints the URL. `--expires` is `90m`, `12h`, `7d` (a bare number is hours; default 1 day). A bare `--password` makes one up and prints it on stderr; a stray second word is refused (exit 2) so `--password secret "text"` can't share the password. `nimbus share list`, `nimbus share revoke ID`.

## Webhooks and server push
The same routes the web app uses. With a bearer token, `{project}` and `{env}` may be slugs or ids. A member's CLI token needs the **Admin** role in the project (as in the web app; `403` otherwise). Machine tokens get `403`, except for `POST …/push` (push now): a **read-write** token whose scope includes that environment may trigger it, so a deploy step can push after writing. It runs the stored target only; it can't see or change the host, key or command, and reads nothing back but the result. Every call is audited with the token name and IP (lists too).

Webhooks, per environment (`{base}` = `/projects/{project}/envs/{env}/webhooks`):
`GET {base}` -> `200 { "hooks": [ { "id", "url", "enabled" } ], "deliveries": [ { "id", "webhookId", "event", "status", "httpStatus", "message", "attempts", "at", "keys": [] } ] }` (last 30 deliveries).
`POST {base}` body `{ "url": "https://..." }` -> `200 { "id", "secret": "whsec_..." }`. The signing secret is in this answer only.
`PATCH {base}/{id}` body `{ "url"?, "enabled"? }` -> `200 { "ok": true }`. `DELETE {base}/{id}` -> `200 { "ok": true }`.
`POST {base}/{id}/test` -> `200 { "status": "delivered" | "failed", "httpStatus": 200 | null, "message": null | "..." }` (sends one signed `test` delivery now).
Deliveries are `POST`s with `x-nimbus-event`, `x-nimbus-delivery` and `x-nimbus-signature: sha256=<hex HMAC of the body with the secret>`; the body is `{ "event": "secrets.changed" | "test", "project": { "id", "slug", "name" }, "env": { "slug", "name" }, "keys": [...], "at" }`, key names only. A change that reaches an environment only through a reference (below) sends `keys: []`.

Server push, one target per environment (`{base}` = `/projects/{project}/envs/{env}/push`):
`GET /projects/{project}/push` -> `200 { "targets": [ { "env": "production", "host", "port", "username", "path", "auto", "lastAt", "lastOk", "lastMessage" } ] }`.
`GET {base}` -> `200 { "push": { "host", "port", "username", "path", "keyId", "postCommand", "auto", "hostKey", "lastAt", "lastOk", "lastMessage" } | null }`. The key never comes back.
`PUT {base}` body `{ "host", "port": 22, "username", "path", "privateKey"? | "keyId"?, "postCommand": "", "auto": false, "forgetHostKey"? }` -> `200 { "ok": true }`. Leave the key out to keep the stored one; `keyId` is a key on the project's SSH tab. `auto` pushes after every change.
`POST {base}` -> `200 { "ok": true, "message": "Wrote /srv/app/.env, ran the command" }` or `502` with the reason (host key changed, login refused, command failed).
`DELETE {base}` -> `200 { "ok": true }`.
- CLI (Node, Go): `nimbus webhooks [list] | add URL | remove ID | test ID` (a failed test exits 1) and `nimbus push list | set --host H --user U --path FILE [--port 22] [--key FILE | --key-id ID] [--command CMD] [--auto] | run | remove`, all with `--project` and `--env` (or `.nimbus.json`; `push list` needs only the project).

## Registry builds (`nimbus registry build`)
Builds an image on the server (BuildKit) from a local folder and follows the log. Node, Go and the bash script all implement it. Authenticated with a registry push token (`NMCR…`, made under Registry): `--token` or `NIMBUS_REGISTRY_TOKEN`; with neither, the saved `nimbus login` token is sent instead (needs the `registry` scope, exit 4 without it; the member acts with their whole reach, like New repository on the web). The server is `--server`, `NIMBUS_SERVER` or the saved one.
`nimbus registry build DIR -t NAMESPACE/REPO[:TAG] [-t …] [-f Dockerfile] [--platform linux/amd64[,linux/arm64]] [--build-arg K=V]` (all repeatable except `-f`). Every `-t` names the same repository; a missing tag is `latest`. The folder is packed as a tar.gz honouring `.dockerignore` (patterns relative to DIR; `*`, `?`, `**`, `!` re-includes; the last match wins; `Dockerfile` and `.dockerignore` are always sent), streamed, 2 GB at most. Exit 0 when the build succeeded, 1 when it failed, was cancelled or stopped (the reason is printed), 2 usage, 4 no token or unauthorized.
- `POST /api/v1/registry/builds?repo=ns/name&tag=1.0&tag=latest&platform=linux/arm64&arg=K%3DV&file=Dockerfile`, `Authorization: Bearer NMCR…`, body: the tar.gz (`application/gzip`, chunked) -> `200 {"id": "<uuid>"}`. The repository is created on the first build when the namespace is the caller's. `400` bad tags, platform or arguments, builds off on this server, or a folder over 2 GB (the message says which), `401` bad token, `403` the token can't push to that repository, `503` the registry isn't turned on.
- `GET /api/v1/registry/builds/{id}/events[?from=N]`, same bearer -> Server-Sent Events. `event: line` `{"seq": 12, "text": "#5 …"}` (`id:` is the seq; a reconnect with `Last-Event-ID` or `?from=` continues after it), `event: status` `{"status": "queued|waiting|running|success|failed|cancelled|stopped", "reason": "…"|null}` whenever it changes (`waiting` carries "Waiting: server busy (RAM 92%, limit 80%)"; a build the guard stopped carries "Stopped to protect the server: …"), and `event: end` `{}` after the final status. Secret values never appear in the log.

## File commands (`files` scope)
A CLI token (`nmu_`) that holds the `files` scope may call these `/api/v1` routes (not under `/secrets`); any other route answers `401`. The shapes are the Android app's, documented in `apps/web/app/api/v1/README.md`. They act on the member's own My files. Errors here are `{ "error": "<code>", "message": "..." }`.
- `GET /instance` (no token) -> `{ "tusUrl": "https://host/files/" }`
- `GET /path?p=Photos/2024` -> `{ "id": "uuid" | null, "kind": "file" | "folder", "name", "size" }`; an empty path is My files (`id: null`); `404` when nothing is there (names match case-insensitively).
- `GET /files` (My files) and `GET /folders/{id}` -> `{ "items": [...], "nextCursor": "..." | null }` (`?limit=1000&cursor=`).
- `GET /tree[?folder={id}]` -> `{ "entries": [{ "id", "path", "kind", "size", "sha256" }], "truncated": false }`, everything below, paths relative.
- `POST /uploads/folders` `{ "parentId": null, "paths": ["a/b"] }` = mkdir -p. `POST /items/trash` `{ "ids": [...] }`. `PATCH /items/{id}` `{ "name" }`. `POST /items/move` `{ "ids": [...], "parentId": "uuid" | null }`.
- `GET /items/{id}/preview?download=1[&v=<versionId>]` -> `{ "url": "<short-lived storage URL>", "versionId", "sha256" }`: the original bytes (a RAW's own file, not its JPEG preview); the URL takes `Range` requests (that is how `download` resumes). A folder download passes the tree's `versionId`. When `sha256` is set, the finished file is checked against it; on a mismatch (a part file left from another version) the part is deleted and the download starts over once.
- Upload: `POST /uploads/exists` `{ "items": [{ "sha256" }] }` -> `{ "matches": [match | null] }` (up to 200 per call); `POST /uploads/plan` `{ "parentId": null, "purpose"?: "camera", "entries": [{ "path", "size" }] }` -> `{ "token", "conflicts", "rejected": [{ "path", "reason" }], "error"? }` (`path` is the full remote path; `purpose: "camera"` makes the top `Camera` folder the system photo folder); then tus at `tusUrl`: `POST` with `Upload-Length` and `Upload-Metadata` (`filename`, `token`, `path`, `onConflict` = `rename` | `version`, base64), `HEAD` for the offset, `PATCH` chunks (`Upload-Offset`, `application/offset+octet-stream`); then `POST /uploads/finish` `{ "uploadUrl", "sha256", "meta"?: { "takenAt": ISO, "lat", "lng", "description" }, "album"?: "name" }`. `meta.takenAt`, `lat` and `lng` are stored on the version (the date wins over EXIF); `album` puts the photo in the member's album of that name, made on first use.

Commands (identical in Node, Go and bash; output goes to stdout, one line per file, so it reads the same on a terminal and in a pipe; progress on a terminal goes to stderr). Remote paths are relative to My files; leading and trailing `/` are ignored; `..` is refused (exit 2).
- `upload PATH... [--to DIR] [--photos] [--album-per-folder] [--takeout] [-j N]`: a file keeps its name, a folder keeps its tree (with its own name) under `--to`. Every file is hashed (SHA-256) first and skipped when `exists` says the server already has those bytes (any path). Uploads run `N` at a time (default 4), resumable: the tus URL is kept in `~/.config/nimbus/uploads/` until `finish`, and a rerun continues from the server's offset. Name clashes keep both (`name (1).ext`). Empty folders are not sent. Symlinks inside a folder are skipped, never followed (`skipped symlink ABSPATH`, printed after the folder was read); a symlink named as an argument is followed. bash also skips names with a tab or newline (`skipped PATH: ...`); the server refuses control characters in names anyway. Lines: `uploaded REMOTE (SIZE)`, `skipped REMOTE (already uploaded)`, `failed REMOTE: MESSAGE`, then `N uploaded, N skipped, N failed`; exit 1 if any failed.
  - `--photos`: files go to `Camera/YYYY/MM/NAME` (the Camera system folder, like phone backup), the month of the date taken (Takeout date, else the file's modified time, local time zone); `--to` is not allowed with it.
  - `--album-per-folder`: `album` is the name of the file's own folder.
  - `--takeout`: every `*.json` is skipped. A media file reads `NAME.json`, `NAME.supplemental-metadata.json` (also cut short, `NAME.supplemental-metad.json`), `STEM-edited.EXT` -> `STEM.EXT.json`, `STEM(1).EXT` -> `STEM.EXT(1).json`. From it: `photoTakenTime.timestamp` -> `takenAt`, `geoData` (else `geoDataExif`; 0/0 means none) -> `lat`/`lng`, `description`.
  - A live photo's `.MOV`/`.MP4` (same stem as an image) and an `.xmp` (`NAME.EXT.xmp` or `NAME.xmp`) are ordinary files in the same folder; with `--photos` they take their photo's month.
- `download REMOTE [LOCAL]`: a file goes to `LOCAL` (a folder: inside it) or its name; a folder comes down whole into `LOCAL` or its name. Each file is written to `NAME.nimbus-part` and continued with `Range: bytes=N-`, then renamed. Existing files of the same size are skipped. Lines: `downloaded PATH (SIZE)`, `skipped PATH`, `failed PATH: MESSAGE`.
- `ls [REMOTE]`: `d<TAB>-<TAB>NAME/` for folders first, then `f<TAB>SIZE<TAB>NAME`, each in byte order.
- `mkdir REMOTE` (also the parents): `created /REMOTE`. `rm REMOTE` moves it to the trash: `trashed /REMOTE`. `mv SRC DST`: into `DST` when that is a folder, else `DST` is the new path (move and rename): `moved /SRC -> /DST`. A missing path exits 1.
- `sync LOCALDIR REMOTEDIR [--dry-run] [--force]`: one-way mirror. An empty REMOTEDIR (`/`, all of My files) is refused with exit 2 unless `--force`. Any local file or folder it can't read stops it before anything changes: `nimbus: Can't read PATH. Nothing was changed.` (exit 1). A local file is uploaded when the remote has no file at that path or its SHA-256 differs (by size when the server has no hash yet; a changed file becomes a new version); a remote file or folder with no local counterpart is moved to the trash (only the top of a removed tree), never deleted. Trashing happens first. Lines: `trashed /PATH`, `uploaded PATH (SIZE)`, then `N uploaded, N trashed, N failed`. With `--dry-run`: `would trash /PATH`, `would upload /PATH`, `dry run: N to upload, N to trash`. Empty local folders are not created.
- Exit codes as above: 4 when the token is missing, revoked or has no `files` scope (run `nimbus login` again).
- The bash script has no live progress and matches a live photo / `.xmp` to its photo by the same-case file name; it needs `curl`, `sha256sum` (or `shasum`), `xargs`, and `jq` or `python3`.
- `scripts/cli-parity.sh` runs all three against a server and diffs the results; `packages/cli/test/files-e2e.test.ts` does the same against a mock.

## More file commands (`files` scope, batch 2026-11)
Same rules as "File commands": identical bytes in Node, Go and bash on stdout; prompts, progress and hints on stderr; remote paths cleaned the same way (`..` exits 2); exit 4 for a missing/revoked/`files`-less token. These routes accept the CLI token: `/search`, `/tags`, `/trash`, `/trash/empty`, `/items/restore`, `/items/delete`, `/items/{id}/versions`, `/versions/{vid}[/current]`, `/items/{id}/links`, `GET /items/{id}/shares`, `/links/{id}[/events]`, `/storage`, `GET /shared`, `/transfers/**`, `/files/events`.

Common pieces:
- **SIZE (human)**: base 1024, units `B KB MB GB TB`; bytes print as an integer (`512 B`); otherwise one decimal below 10 and none from 10 up (`1.5 MB`, `12 MB`, `9.9 GB`): `formatBytes` in `packages/shared/file-rules.ts`. Lines that already print sizes (`uploaded X (SIZE)`, `ls`) keep raw bytes; only `du`, `quota` and `trash list` use human sizes, and `-b`/`--bytes` makes them raw.
- **Durations** (`--expires`, `--since`): `90m`, `12h`, `7d`, a bare number is hours. Anything else exits 2 `--expires is like 90m, 12h or 7d.` (with the flag's own name).
- **Dates** print as the server's ISO string, unchanged.
- **Confirm**: commands that delete for good ask `… [y/N] ` on stderr when stdin is a terminal; `y`/`yes` goes ahead, anything else prints `Nothing was changed.` and exits 1. Without a terminal and without `--yes`: exit 2 `Add --yes to do this without a prompt.`.
- **Password**: `--password` alone makes one up (16 base64url characters from 12 random bytes) and prints `Password: PW  (send it another way)` on stderr; `--password=PW` uses PW. A stray extra word after the expected arguments exits 2 (as `share`).
- **Short flags**: `-b` is `--bytes`, `-j N` is `--jobs N` (as before).
- **--json** (find, du, quota, trash list, versions, link list, transfer list): valid JSON (a pretty-printed array or object) with the server's fields; not byte-compared across clients.
- Paths printed with a leading `/` are remote paths in My files.

### link
`nimbus link REMOTE [--name L] [--password[=PW]] [--expires D] [--no-download] [--request]`
1. `POST /items/{id}/links` `{ name?, password?, request? }` -> `{ id }`.
2. Only when `--expires` or `--no-download` is given: `PATCH /links/{id}` `{ expiresAt?: now+D as ISO, allowDownload?: false }`.
3. `GET /items/{id}/shares`; the link with that `id` gives `token`. Print `SERVER/s/TOKEN`.
Default: view + download, no expiry (server rules win: a required password or a capped expiry answer 400 with the reason, exit 1). `--request` makes an upload-only link on a folder (a file request); on a file the server's 400 is printed.
- `nimbus link list REMOTE` -> one line per link: `ID<TAB>URL<TAB>VIEWS<TAB>DOWNLOADS<TAB>EXPIRES|never<TAB>FLAGS<TAB>NAME`. FLAGS: comma list in this order of `view`, `download`, `upload`, `password` (those that apply), `-` when none. Server order.
- `nimbus link revoke ID|URL` -> `DELETE /links/{id}`; prints `revoked ID`. A URL (or bare `ns`/link token, anything with `/s/`) is turned into the id by walking `GET /shared?by=me` (items with `hasLink`) and their `GET /items/{id}/shares`; none matches: exit 1 `No link of yours has that address.`.
- `nimbus link log ID [--limit N]` -> `GET /links/{id}/events?limit=N` (default 20, max 500): `AT<TAB>KIND<TAB>IP|-<TAB>DETAIL` (empty detail prints nothing after the tab).

### find
`nimbus find [QUERY] [--type T] [--modified W] [--in WHERE] [--tag NAME] [--snippet] [--json]`
- `GET /search?q=QUERY` plus `type` (`folder image video doc pdf audio code archive other`), `modified` (`today week month year`), `found` (`--in`: comma list of `name,text,speech,picture,comments`), `tag` (the id of my tag whose name matches NAME case-insensitively from `GET /tags`; no such tag: exit 1 `No tag named NAME.`). Neither QUERY nor a filter: exit 2. Bad `--type`/`--modified`/`--in` value: exit 2 listing the allowed ones.
- Pages through `nextCursor` (`limit=1000`) until done; with text the server stops at 50 hits.
- One line per hit, server order: `d<TAB>-<TAB>PATH/` for a folder, `f<TAB>SIZE<TAB>PATH` for a file (raw bytes). PATH is the hit's `path` (mine), else `shared:OWNER/NAME`.
- `--snippet`: when the hit has a `snippet`, a second line: a TAB, then the snippet with `\u0001`/`\u0002` removed and any newline as a space.
- Nothing found: no output, exit 0.

### trash
`trash list` items carry `trashedFrom` (the path in My files they were trashed from).
- `nimbus trash [list] [-b] [--json]`: every page of `GET /trash` (`limit=1000`), newest first: `ID<TAB>d|f<TAB>SIZE<TAB>TRASHED_AT<TAB>PATH` (SIZE human, `-` for a folder; PATH = `trashedFrom`, a folder ends in `/`).
- `nimbus trash restore TARGET... | --all | --since D`: TARGET is an item id or a path, compared to `trashedFrom` case-insensitively after cleaning. A path matching several items: on stderr `PATH is in the trash N times:` then `ID<TAB>TRASHED_AT` lines; exit 2, nothing restored. A target not found: exit 1 `Not in the trash: TARGET`, nothing restored. All targets are resolved before anything changes. `--since D`: everything with `trashedAt` within the last D. `POST /items/restore {ids}` in chunks of 1000; then `restored /PATH` per item in the trash list's order. A 400 (names now taken) prints the server's message, exit 1.
- `nimbus trash rm TARGET... [--yes]`: same targets; confirm `Delete N item(s) for good? [y/N] `; `POST /items/delete {ids}`; `deleted /PATH` each.
- `nimbus trash empty [--yes]`: confirm `Delete everything in the trash (N items) for good? [y/N] `; `POST /trash/empty`; prints `emptied the trash (N items)`. An empty trash prints `The trash is empty.` and exits 0 without asking.

### versions
A version ref is `3`, `v3` or a version id. No such version: exit 1 `/REMOTE has no version REF.`. A folder: exit 2 `Versions are for files.`.
- `nimbus versions REMOTE [--json]`: `GET /items/{id}/versions`, newest first: `vN<TAB>ID<TAB>SIZE(raw)<TAB>CREATED<TAB>UPLOADER|-<TAB>FLAGS<TAB>NOTE`. FLAGS: `current`, `keep`, `current,keep` or `-`.
- `nimbus versions restore REMOTE REF`: `POST /versions/{vid}/current`; `restored /REMOTE to vN`.
- `nimbus versions keep REMOTE REF [--off]`: `PATCH /versions/{vid} {keep}`; `kept vN` / `unkept vN`.
- `nimbus versions note REMOTE REF "TEXT"`: `PATCH {note}` (`""` clears); `noted vN`.
- `nimbus versions rm REMOTE REF [--yes]`: confirm `Delete vN of /REMOTE for good? [y/N] `; `DELETE /versions/{vid}`; `deleted vN`.
- `nimbus versions prune REMOTE [--yes]`: confirm `Delete every older version of /REMOTE except kept ones? [y/N] `; `DELETE /items/{id}/versions`; `deleted N older versions`.
- `download REMOTE [LOCAL] --version REF` and `cat REMOTE --version REF`: `?v=<vid>` on the preview call; files only.

### du, quota
- `nimbus du [REMOTE] [-b] [--json]`: a folder (empty = My files) -> `GET /storage[?folder=id]`; `folder.items` sorted by size descending, then name in byte order: `SIZE<TAB>NAME` (a folder's name ends in `/`), then `SIZE<TAB>total` (`folder.bytes`). A file: exit 2 `du works on folders.`.
- `nimbus quota [-b] [--json]`: from `usage`:
```
used 12 GB of 50 GB (24%)
images	3.1 GB
videos	6.0 GB
docs	1.2 GB
other	800 MB
vault	0 B
versions and trash	1.0 GB
transfers	0 B
```
  No quota: first line `used 12 GB (no limit)`. Percent = `floor(used * 100 / quota)`. With `registryQuota` or `registry > 0` a last line `registry	SIZE` (` of SIZE` when it has a quota).

### cat, stdin upload
- `nimbus cat REMOTE [--version REF]`: the file's bytes to stdout, nothing else. A folder: exit 2 `cat works on files.`.
- `nimbus upload - --name NAME [--to DIR] [--on-conflict rename]`: stdin is saved to a temporary file (the system temp folder, removed afterwards), then uploaded like a file called NAME: hashed, skipped when the server has those bytes (`skipped DIR/NAME (already uploaded)`), resumable while the temp file is there. `-` must be the only path; `--name` is required (exit 2); `--photos`, `--takeout` and `--album-per-folder` aren't allowed with it (exit 2). A clash keeps both (`NAME (1).ext`).

### transfer
`nimbus transfer PATH... [--remote] [--to EMAIL[,EMAIL]] [--link] [--days N] [--password[=PW]] [--downloads N] [--title T] [--message M]`
- Needs `--to` and/or `--link` (exit 2). `--remote`: every PATH is a path in My files (copied on the server); without it every PATH is local (a folder is sent with its tree; the file paths keep the folder's own name, as `upload`).
- `GET /transfers` first: `options.enabled` false -> exit 1 `Transfers are off on this server.`; `--to` without `options.email` -> exit 1 `This server can't send email; use --link.`. `--days` default `min(7, maxDays)`; above `maxDays` exits 2 `This server keeps transfers up to MAX days.`.
- `POST /transfers {nodeIds, title, message, days, password, downloadLimit, emails, link}` -> `{id}`. For each local file: `POST /transfers/{id}/files {name, size}` -> `{token}`; tus as uploads (metadata `filename`, `token`, `path` = relative path); `POST /uploads/finish {uploadUrl, sha256}`; prints `added PATH (SIZE raw)`. Any failure: `failed PATH: MESSAGE`, then `POST /transfers/{id}/revoke` and exit 1 (no half transfer is sent).
- `POST /transfers/{id}/finalise` -> `{transfer}`. Prints `SERVER/t/LINKTOKEN` when it has a link; on stderr `Emailed a@b.c, c@d.e.` when it has emails.
- `nimbus transfer list [--json]`: `ID<TAB>STATUS<TAB>FILES<TAB>BYTES<TAB>DOWNLOADS<TAB>EXPIRES<TAB>TITLE` newest first.
- `nimbus transfer revoke ID`: `revoked ID`. `nimbus transfer log ID`: `GET /transfers/{id}` events: `AT<TAB>WHO<TAB>KIND<TAB>IP|-<TAB>DETAIL`.

## Sync, both ways (`sync`)
### Ignoring
Both modes skip, on both sides (never uploaded, downloaded, trashed or removed):
- Built in: `.DS_Store`, `Thumbs.db`, `desktop.ini`, `*.nimbus-part`, `~$*`, `.~lock.*#`, `*.swp`, `.nimbus-sync-trash/`.
- `LOCALDIR/.nimbusignore` (itself synced like any file) and `--exclude P[,P...]`.
- Pattern rules (gitignore style): one per line, `#` comments and blank lines skipped; `!` re-includes; the last matching line wins; a trailing `/` matches folders only; a pattern with no `/` except a trailing one matches that name at any depth; otherwise it is relative to LOCALDIR (a leading `/` is dropped); `*` is any run of characters but `/`, `?` one character but `/`, `**` any number of folders. A folder that is ignored hides everything under it.
One-way `sync` applies the same ignores (an ignored remote file is not trashed).

### Two-way
`nimbus sync LOCALDIR REMOTEDIR --two-way [--dry-run] [--force] [--device NAME] [--exclude P] [-j N]`
State: `CONFIG/sync/STATEID.json`, STATEID = lowercase hex SHA-256 of `SERVER\nUSER_EMAIL\nABS_LOCALDIR\nREMOTEDIR` (`USER_EMAIL` from `/whoami`). It holds, per path relative to the pair, `{ kind: "file"|"folder", sha, size, mtime }`: `base` (what both sides agreed at the end of the last action on it) and the local hash cache. Saved after every action (crash-safe; a rerun carries on). `STATEID.lock` holds the pid; a live pid means `nimbus: This folder is already syncing (pid N).` exit 1; a dead pid's lock is taken over.

Each side becomes a map path -> stamp: a file's stamp is its SHA-256 (local: rehashed only when size or mtime differ from the cache; remote: the tree's `sha256`, or `v:VERSIONID` when null), a folder's stamp is `/`. Then for every path in local ∪ remote ∪ base (sorted in byte order), `decide(local, remote, base)` exactly as Android's `SyncRules.decide(twoWay = true)` (`apps/mobile/modules/nimbus-android/.../SyncRules.kt`):
```
local==null && remote==null -> base!=null ? FORGET : NOOP
remote==null -> local==base ? DELETE_LOCAL : UPLOAD
local==null  -> base==remote ? DELETE_REMOTE : DOWNLOAD
local==remote -> base==local ? NOOP : ADOPT
base==null -> CONFLICT
local==base -> DOWNLOAD
remote==base -> UPLOAD
else CONFLICT
```
- **broken**: a local `PATH.nimbus-part` beside a path the server has: DOWNLOAD regardless.
- **Folders**: UPLOAD = create the remote folder (`POST /uploads/folders`), DOWNLOAD = create the local one; empty folders sync. A folder DELETE_* happens only when every path below it is also a delete of the same kind (or FORGET/NOOP-absent); then only the topmost such folder is trashed or removed and the paths below are just forgotten. Otherwise the folder is kept (and re-created on the other side if needed: treated as ADOPT/UPLOAD/DOWNLOAD).
- **A file on one side and a folder on the other** at the same path: `failed PATH: a file on one side and a folder on the other` (counted as failed), untouched.
- **CONFLICT**: `conflictPath(path, device, taken)` exactly as Android (`report (conflict, HOST).docx`, `, 2` …; device = `--device`, else the hostname; `/`, `\` and control characters become `_`, trimmed, max 40, empty -> `phone`… for the CLI empty -> `computer`; `taken` = every path on either side, lowercased). The local file is renamed to the conflict path, uploaded there (a new file), then the server's file is downloaded to PATH. Both paths end in base.
- UPLOAD of a file the server has: new version (`onConflict: version`); of a new path: `rename` never fires (the path is free).
- DELETE_REMOTE: `POST /items/trash`. DELETE_LOCAL: moved (rename, else copy+delete across devices) to `SYNCTRASH/PAIRNAME/YYYYMMDD-HHMMSS/PATH`, SYNCTRASH = `$XDG_DATA_HOME/nimbus/sync-trash` (default `~/.local/share/nimbus/sync-trash`; macOS `~/Library/Application Support/nimbus/sync-trash`; Windows `%LOCALAPPDATA%\nimbus\sync-trash`), PAIRNAME = the saved pair's name or the local folder's name, the timestamp in local time, one per run.
- **Mass delete** (`massDelete` exactly as Android: more than `max(10, |base| / 2)` DELETE_LOCAL or more than that many DELETE_REMOTE, counting the paths that are actually trashed/removed): nothing changes; prints the `would …` lines, then on stderr `nimbus: This run would trash N on the server and remove N here (of M tracked). Check both folders, then run again with --force.` and exits 1. `--force` goes ahead.
- **First run** (no state): base is empty, so equal files are adopted, differing ones become conflicts, and nothing is deleted.
- Order: folders to create (shallowest first), then file actions (`-j N` at a time, default 4), then deletes (deepest first, only the topmost of a removed tree).
- Lines (paths relative to the pair, no leading `/`, a folder ends in `/`): `uploaded PATH (SIZE)`, `downloaded PATH (SIZE)`, `created PATH/` (either side; the line says which with ` (server)` or ` (here)`), `trashed PATH` (server), `removed PATH (to sync trash)`, `conflict PATH -> CONFLICTPATH`, `failed PATH: MESSAGE`; then `N uploaded, N downloaded, N trashed, N removed, N conflicts, N failed`. Exit 1 when failed > 0. ADOPT and FORGET print nothing.
- `--dry-run`: `would upload PATH`, `would download PATH`, `would create PATH/ (server|here)`, `would trash PATH`, `would remove PATH`, `would conflict PATH -> CONFLICTPATH`, then `dry run: N to upload, N to download, N to trash, N to remove, N conflicts`. Changes nothing, state included.
- The remote root not existing: created (two-way only). REMOTEDIR empty (all of My files) needs `--force` as one-way does.
- Test table: every case in `SyncRulesTest.kt` (decide, conflictPath with device `computer` for the blank case, plan order, broken, massDelete) is a unit test in Node and Go; bash runs the same table through a `nimbus.sh __rules` hidden subcommand fed from the test.

### Saved pairs
`CONFIG/sync/pairs.json`: `{ "pairs": [ { "name", "local" (absolute), "remote", "twoWay", "exclude": [] , "device"? } ] }`.
- `nimbus sync add LOCALDIR REMOTEDIR [--two-way] [--name N] [--exclude P] [--device D]`: name defaults to the local folder's name (a taken name exits 2 `A pair called N exists.`); prints `added N: LOCAL <-> /REMOTE (two-way)` or `-> /REMOTE (one-way)`. Doesn't run it.
- `nimbus sync list`: `NAME<TAB>two-way|one-way<TAB>LOCAL<TAB>/REMOTE<TAB>LAST` with LAST = `never` or `ISO ok` / `ISO N failed` (from the pair's state).
- `nimbus sync remove NAME`: `removed N` (its state file goes too; files untouched).
- `nimbus sync` with no folders runs every saved pair in order, each preceded by `== NAME` on stdout; `nimbus sync NAME` runs one. No pairs: exit 2 with the usage.
- `nimbus sync status`: `sync list` plus a last line `service: running|stopped|not installed`.

### Watch
`nimbus sync [NAME | LOCALDIR REMOTEDIR [--two-way]] --watch`: runs once, then keeps going until Ctrl-C (or SIGTERM: finishes the current action, saves state, exits 0).
- Local changes: Node `fs.watch(dir, { recursive: true })` (falls back to polling every 5 s where recursive isn't supported); Go `github.com/fsnotify/fsnotify` (adding new subfolders as they appear); bash `inotifywait -m -r -q` (Linux) or `fswatch -r` (macOS) when installed, else polling every 5 s (a size+mtime listing compared to the last). Events for ignored paths are dropped.
- Server changes: `GET /api/v1/files/events` (SSE, bearer): any `event: files` line. Reconnects after 1, 2, 4 … 60 s. Unchanged error handling (401: exit 4).
- A change of either kind starts a run of the affected pair(s) 2 s after the last change (debounce); changes during a run are kept for the next one. Every pair also runs every 10 minutes regardless.
- Before each run: `== NAME HH:MM:SS` (local time) on stdout; the run's lines follow.

### Service
`nimbus sync service install|uninstall|status`: keeps `nimbus sync --watch` (all saved pairs) running for this user.
- Linux: `~/.config/systemd/user/nimbus-sync.service`:
```
[Unit]
Description=Nimbus sync
After=network-online.target

[Service]
ExecStart=ABS_NIMBUS sync --watch
Restart=on-failure
RestartSec=30

[Install]
WantedBy=default.target
```
  (`Environment=NIMBUS_CONFIG_DIR=…` when that is set; ABS_NIMBUS = the absolute program, for Node `ABS_NODE ABS_CLI_JS`, for bash `ABS_BASH ABS_NIMBUS_SH`.) Then `systemctl --user daemon-reload` and `systemctl --user enable --now nimbus-sync.service`; prints `installed nimbus-sync.service (running)` and on stderr `To keep it running while you're logged out: loginctl enable-linger $USER`.
- macOS: `~/Library/LaunchAgents/org.nimbus.sync.plist` (`ProgramArguments`, `RunAtLoad`, `KeepAlive`, logs to `~/Library/Logs/nimbus-sync.log`); `launchctl bootstrap gui/UID PLIST` (bootout first if loaded); prints `installed org.nimbus.sync (running)`.
- Windows (Node, Go): `schtasks /Create /TN "Nimbus sync" /SC ONLOGON /TR "\"ABS\" sync --watch" /F` then `schtasks /Run /TN "Nimbus sync"`; prints `installed Nimbus sync (running)`.
- `uninstall` stops and removes it: `removed nimbus-sync.service` (or the macOS/Windows name). `status`: `running`, `stopped` or `not installed`. No saved pairs at install: exit 2 `Add a pair first: nimbus sync add LOCALDIR REMOTEDIR`.
- `nimbus uninstall` also removes the service.

### Resolved details (all three clients)
- Messages for a declined prompt, not-found and ambiguity go to stderr. `restored`/`deleted` lines are `/PATH` with no trailing `/`, printed after each successful chunk.
- `find` joins several words into one query. A first word that names a subcommand (`list revoke log restore keep note rm prune add remove status service`) is one; a file with that name needs `./NAME`.
- `link`: if the PATCH for `--expires`/`--no-download` fails, the new link is deleted and the command fails. `link revoke X`: a uuid is the id; anything else is a token looked up through `/shared?by=me`.
- `upload -` prints the usual lines and totals; `--on-conflict rename|version`; `--name` may hold `/` (`..` refused).
- `transfer` prints `added` lines in argument order; the first failure stops it and revokes the draft.
- `sync NAME` and bare `sync` print `== NAME` before each pair; an ad-hoc `sync LOCAL REMOTE` doesn't. Under `--watch` every run prints `== NAME HH:MM:SS` (ad hoc: the local folder's name). An unknown pair exits 2 `No pair called N.`.
- STATEID input: server without a trailing `/`, the `/whoami` email, LOCALDIR absolute (symlinks not resolved), REMOTEDIR cleaned. State file: `{ version: 1, server, email, local, remote, base: { PATH: { kind, sha, size, mtime (ms) } }, last: { at, failed } }`; `base` doubles as the hash cache; `sync list` finds a pair's state by `local` + `remote`, needing no sign-in. One-way runs write only `last`; dry runs write nothing.
- Totals don't count `created` lines; a conflict counts once, as a conflict; a removed folder counts once. The mass-delete check counts topmost deletes, prints the `would …` lines without the dry-run summary, then the message (exit 1); `--dry-run` never trips it.
- A folder that must be kept under DELETE_REMOTE becomes DOWNLOAD, under DELETE_LOCAL becomes UPLOAD. A file/folder clash prints and counts its failed line (also in a dry run, outside its summary).
- Server tree paths that are absolute or have `..`, `.`, empty parts, `\`, NUL or a drive prefix: `failed PATH: unsafe path from the server` (also in folder `download`). Writes never pass through a symlinked local folder.
- Ignore lines are trimmed and case-sensitive, without `[...]` classes; built-ins, then `.nimbusignore`, then `--exclude` (repeatable or comma-separated), so `!` can re-include a built-in. A leftover `NAME.nimbus-part` still marks NAME broken.
- Service: the systemd unit is always under `~/.config/systemd/user/`; `uninstall` when not installed prints `not installed` (exit 0).
- Watch: events of either kind that arrive during a run (its own writes included) start one more run after it, so nothing is missed (that run is normally quiet); a folder made during a run is watched too; Ctrl-C acts as SIGTERM (exit 0); the SSE stream times out after 90 s of silence (the server pings every 25 s); reconnect backoff 1 to 60 s; 401 exits 4; other errors print and the loop goes on.
- `registry build` always sends `Dockerfile`, `.dockerignore` and the `-f` file; the first log connection has no `?from=`, reconnects send `?from=SEQ` and `Last-Event-ID`; it gives up after 20 reconnects.

## Batch 3: Buckets, Registry, whoami, help (2026-11-29)
Shared rules for every command in this batch (all three clients, same bytes):
- **Sign-in.** `nimbus login` asks for `["files", "secrets", "buckets", "registry"]` and prints `Access: …` with what was granted, as before. Then, when `registry` was granted, `--no-docker` wasn't given and docker is on PATH, it does what `registry login` does with its defaults (push+pull, 90 days; the token is `CLI on HOSTNAME`, so it replaces an older one) and prints the same lines (`logged in to REGISTRY with docker`, podman too when installed, then `token CLI on HOSTNAME: …`). That step never fails the sign-in: any error (no registry name yet, docker login failed) is one stderr line `nimbus: docker isn't signed in to the registry: MESSAGE Run \`nimbus registry login\` to try again.` and the exit stays 0. No docker, or no `registry` scope: nothing is printed. `nimbus logout` first does `registry logout`'s work quietly (`DELETE /registry/login?host=HOSTNAME`, then `TOOL logout REGISTRY` for docker and podman; every failure ignored) and prints `logged out of REGISTRY` before `Signed out.` when a token was revoked. The bash client has no `login`/`logout`. The server grants `buckets` while the S3 API is set up and on (`S3API_DOMAIN` + admin switch) and `registry` while the registry is set up and on. Approval screen lines: see `components/secrets/device-panel.tsx`.
- **Scope errors.** Routes for these commands use `withScope(req, "buckets" | "registry", …)` (`apps/web/lib/api.ts`). A sign-in without the scope gets `403 {"error":"no_scope","message":"This sign-in can't use Buckets. Run `nimbus login` again to allow Buckets and Registry."}` (the flat files-API error shape `{error, message}`, which every route in this batch uses). The CLI prints the message to stderr and exits 4. Missing or bad token: 401, exit 4. The member's feature off (S3 or registry disabled for them, or off on the server): `403 forbidden` with the reason, exit 1.
- **Bearer.** Every route under `/api/v1/buckets/**` and the new `/api/v1/registry/**` routes take `Authorization: Bearer nmu_…` (and the web session). `registry build` also takes the login token now, while `NMCR…` via `--token`/`NIMBUS_REGISTRY_TOKEN` still works.
- **Error bodies.** New routes answer `{error, message}`; the older registry build routes still answer `{error: {code, message}}` for `NMCR` tokens. Clients print `error.message ?? message`. Build logs (`/builds/{id}`, `/log`, `/events`) need write access to the repository.
- **`--json`.** Every new command takes `--json`. It prints the server's JSON for that call (`MarshalIndent`, two spaces, one trailing newline). For commands that change something, it prints the changed object or `{"ok": true}`. With `--json`, nothing else goes to stdout.
- **Tables.** Lists print a header row in capitals, then one row per item. Columns are separated by two spaces and padded to the widest cell (no padding on the last column). Sizes follow the files commands (`sizeStr`, `--bytes` for raw numbers), and times are `YYYY-MM-DD HH:MM` in local time. An empty list prints `No buckets.` / `No repositories.` (and so on) and exits 0.
- **Confirm.** Risky commands (remove a bucket, revoke/rotate a key, delete a repo/tag/token/webhook, empty the trash, cleanup run, `s3 rm --recursive`, `s3 sync --delete` when anything would be deleted) list what will go on stderr, then ask `Continue? [y/N] ` through the existing `confirm` helper. No terminal and no `--yes`: exit 2 `Add --yes to do this without a prompt.` A no: exit 1 `Nothing was changed.`.
- **Shared.** Bucket and repo lists include shared-with-me buckets and org repos with the caller's role (`ROLE` column; `OWNER` for buckets shared with you). The server enforces the role.
- **Names.** `nimbus buckets …` and `nimbus s3 …` are the same command. `s3://BUCKET/KEY` and `BUCKET/KEY` both name an object, and a bare `BUCKET` is the bucket.
- **Usage errors.** Too few or too many words: stderr `nimbus: Usage: nimbus buckets|registry SUB SIGNATURE` (the signature from the help page; always `buckets`, also when typed as `s3`; no stray-word hint), exit 2. A bare group (`buckets`, `registry`, `buckets keys`) prints its help page on stderr, exit 2. An unknown third word: `nimbus s3 keys: 'zz' is not a command. Did you mean 'ls'?` / `Run 'nimbus help s3 keys'.`. Flags are checked before the server is asked (for example `--grace`, `--save-to-secret`, `--limit`).
- **No terminal** means stdin is not a terminal (`/dev/null` and `NUL` count as none).

### whoami
`GET /api/v1/secrets/whoami` (any sign-in). For a user token it also returns:
`{ "version": "0.2.x", "device": "laptop (linux)"|null, "signedInAt": ISO|null, "expiresAt": null, "scopes": [...], "access": { "secrets": {"ok": true}|{"ok": false, "reason": "…"}, "files": …, "buckets": …, "registry": … }, "usage": { "used": N, "quota": N|null, "buckets": N, "registry": { "namespace": "name"|null, "repos": N, "used": N, "quota": N|null } } }`.
The reasons are `Off on this server.`, ``Run `nimbus login` again to allow it.`` and `An admin turned it off for you.`.
Output (user):
```
you@example.com (Your Name)
server   https://host (Nimbus 0.2.x)
cli      0.2.x
device   laptop (linux), signed in 2026-11-29 14:02
expires  never

access
  ✓ files
  ✓ secrets
  ✗ buckets   Off on this server.
  ✓ registry

usage
  storage   1.2 GB of 10 GB (12%)        # or "1.2 GB (no limit)"
  buckets   3
  registry  ninja, 4 repositories, 300 MB   # or "no name yet" / "300 MB of 1 GB"
```
`storage` says `(no limit)` when `quota` is null or 0, and the percentage is rounded; `registry` is just `no name yet` without a namespace. The access rows are always in the order files, secrets, buckets, registry, and a reason is padded to start after `registry` + 3 spaces. A machine token keeps today's one line. An older server without `access` keeps today's one line too. `--json` prints the response.

### help
- The only source is `packages/cli/help/`: `index.txt` (`nimbus help` and bare `nimbus`), plus `<command>.txt` and `<command>-<sub>.txt` (for example `s3.txt`, `s3-cp.txt`, `registry-login.txt`). `node scripts/gen-cli-help.mjs` writes `packages/cli-go/help/` (go:embed), `packages/cli/src/help.ts`, and the block between `# BEGIN HELP` / `# END HELP` in `nimbus.sh`. `--check` exits 1 when any of them is stale.
- `nimbus help`, `nimbus help CMD [SUB]`, `nimbus CMD --help`, `nimbus CMD -h` and `nimbus CMD SUB -h` print the most specific file that exists (`s3 cp` → `s3-cp.txt`, else `s3.txt`) to stdout, exit 0. `s3` and `buckets` share files: the source is `buckets*.txt`, and `s3*` resolves to it.
- Unknown command: stderr `nimbus: 'lss' is not a command. Did you mean 'ls'?` (or without the hint), then `Run 'nimbus help' for the list.`, exit 2. The hint is the command or alias with the smallest Levenshtein distance ≤ 2, ties broken by list order. An unknown subcommand works the same: `nimbus s3: 'cpp' is not a command. Did you mean 'cp'?` / `Run 'nimbus help s3'.`.
- `index.txt` groups commands under `Files`, `Sync`, `Buckets (S3)`, `Registry`, `Secrets`, `Account`, one line each: `  NAME  summary`, padded.

## Buckets (`buckets`, alias `s3`)
Needs the `buckets` scope (`withScope`, see Batch 3). Data commands (`ls`, `cp`, `sync`, `rm` on `s3://`) also need `files`: bytes, folders and trash go through the existing files API, so versions, trash and activity behave as in the web. Shared rules (`--json`, tables, confirm, exit codes, SIZE) are in "Batch 3". Errors are `{ "error": "<code>", "message": "..." }`; the CLI prints `nimbus: MESSAGE` to stderr and exits 1 (4 for 401 and `no_scope`). S3 off on the server or for the member: `403 forbidden` with `The S3 API is off on this server.` or `An admin turned S3 off for you.`.

### Server routes (`/api/v1/buckets`, bearer `nmu_` or web session)
Buckets are addressed by NAME. Names are unique per member and cover own and shared-with-me buckets alike (a shared folder is marked by its viewer under their own name), so there are no clashes.
- `GET /buckets` -> `{ "buckets": [BucketRow], "endpoint", "region" }`. BucketRow: `{ id, nodeId, name, quiet, role: "owner"|"editor"|"viewer", owner: null|"Name", path, bytes, objects, createdAt, gone }`. `gone`: its folder is in the trash or no longer shared; hidden from S3 clients.
- `POST /buckets` `{ "name", "quiet"?: false, "nodeId"?: uuid }` -> `{}` or `{ "name" }`. No `nodeId`: makes the folder `My files/S3 buckets/NAME`. With `nodeId`: marks that existing folder (own or shared with the member). `400 refused` with the web's message (bad name, name taken, folder already a bucket, Vault or trashed folder).
- `GET /buckets/{name}` -> BucketRow plus `allBytes` (with old versions), `config`: `{ quotaBytes, defaultQuotaBytes, bytes, cors: [rule], lifecycle: [rule], lastRun, publicAllowed, publicUrl }`, `endpoint`, `region`. `404 not-found`.
- `PATCH /buckets/{name}` `{ "name"?, "quiet"? }` -> `{ "name" }` (rename and/or quiet).
- `DELETE /buckets/{name}` -> `{}`. Only stops it being a bucket: the folder and files stay in My files; keys that named it lose it. Allowed even when S3 was turned off for the member.
- `GET /buckets/{name}/objects?prefix=a/b/&cursor=` -> `{ "items": [{ key, folder, size, etag, at, nodeId, versions }], "next": null|"cursor" }`. 100 per page. `prefix` is empty or ends in `/` (`400` otherwise). `key` is the full key; a folder is one item with a trailing `/`; `nodeId` is the file's or folder's id in the files API.
- `POST /buckets/{name}/presign` `{ "key", "seconds" }` (1 to 604800) -> `{ "url" }`; `400` `Make an access key to share links.` when the member has no unrestricted key that can read the bucket.
- `PATCH /buckets/{name}/settings` any of `{ "quotaBytes": N|null, "cors": [rule], "lifecycle": [rule], "public": { "on": bool, "regenerate"?: bool } }` -> `{ "ok": true }` (`+ "url"` when `public` was sent). Applied in that order; the first `400 refused` stops it and earlier fields stay changed. `[]` clears cors or lifecycle. Rule shapes and limits are the web's (`CorsRule`, `LifecycleRule` in `lib/s3api/bucket-config.ts`; quota 1 MB to 1 PB).
- `GET /buckets/{name}/metrics?range=24h|7d|30d|1y` (default `7d`) -> `{ range, points: [{ at, reads, writes, lists, deletes, bytesIn, bytesOut, e4xx, e5xx }], totals: { …same, requests }, storage: [{ day, bytes, objects }], topKeys: [{ label, id?, requests, bytes }], topIps, topAgents }` (tops and storage cover 30 days).
- `GET /buckets/{name}/activity?limit=50&cursor=&since=ISO&op=&errorsOnly=1` -> `{ "rows": [{ id, at, op, bucket, objectKey, keyName, accessKeyId, keyId, status, bytes, ip, agent }], "next" }`, newest first; `since` keeps only rows newer than that time.
- `GET /s3-keys` -> `{ "keys": [KeyRow], "endpoint", "region" }`. KeyRow: `{ id, name, accessKeyId, perms: ["list","read","write","delete"], prefix, allowedIps, allBuckets, buckets: [names], expiresAt, expired, createdAt, rotatedAt, oldSecretUntil, disabled, lastUsedAt, lastIp, … }`.
- `POST /s3-keys` `{ "name", "perms": [..], "allBuckets"?, "buckets"?: [names], "expiry"?: "never"|"30"|"90"|"365"|"YYYY-MM-DD", "prefix"?, "allowedIps"?: [cidr], "rotateEveryDays"?: N|null }` -> `{ id, accessKeyId, secret, endpoint, region }` (the secret is shown once). `404` for an unknown bucket name, `400` for the web's validation messages.
- `GET /s3-keys/{id}` -> `{ key: KeyRow, points: [hourly usage, 7d], rows: [last 10 calls] }`. `PATCH` `{ "disabled": bool }` -> `{}`. `DELETE` -> `{}` (revoke; repeating is fine). `POST /s3-keys/{id}/rotate` `{ "graceSeconds": 0|3600|86400|604800 }` (default 86400) -> `{ id, accessKeyId, secret, endpoint, region }`.
- No route saves a key into Secrets: the CLI writes it with `POST /secrets` (`secrets` scope).

### Mapping `s3://BUCKET/KEY` to the files API
`GET /buckets/{name}` gives `nodeId` (the bucket's folder) and `role`. Every files call uses that id as the root, never a path, so shared-with-me buckets work the same (the files API enforces the share). `viewer`: the CLI refuses writes up front (`nimbus: Your role on BUCKET is viewer, so it is read only.`, exit 1).
- **List** a prefix: `GET /buckets/{name}/objects?prefix=` (S3-style, one level). A whole tree below a prefix: `GET /tree?folder={nodeId of the prefix folder}` (the folder's `nodeId` comes from `objects`; empty prefix: the bucket's `nodeId`) -> `{ id, path, kind, size, sha256 }` with paths relative to that folder.
- **Upload** `a/b/c.txt`: `POST /uploads/plan { parentId: nodeId, entries: [{ path: "a/b/c.txt", size }] }`, tus with `path` metadata `a/b/c.txt` and `onConflict=version` (a key that exists gets a new version, as S3 overwrite does; there is no account-wide `POST /uploads/exists` check: a file the account has elsewhere must still land at the key), `POST /uploads/finish`. Folders along the key are made by the plan (mkdir -p is `POST /uploads/folders { parentId: nodeId, paths }`).
- **Download**: never outside LOCAL and never through a symlinked local folder (`failed PATH: unsafe path: NAME is a link`, as `sync` does). The file's id from `objects` (`nodeId`) or `/tree` (`id`), then `GET /items/{id}/preview?download=1` as `download` does.
- **Delete**: `POST /items/trash { ids }`. A key goes to the Trash (restorable); a prefix is its folder item. The bucket folder itself is never trashed by the CLI.
- Keys with an empty segment or `..` are refused (exit 2 `s3://BUCKET/KEY has an empty part or "..".`; one trailing `/` marks a prefix; no bucket: `Name a bucket: s3://BUCKET/KEY.`). A file and a folder with the same name can't both exist in the files API (`a` and `a/b`): the server's message is printed.

### Common
- `BUCKET` args are a bucket name (also `s3://BUCKET`). `KEY`/`PREFIX` use `/`; leading `/` ignored. An unknown bucket exits 1 `nimbus: No bucket named NAME.` (client text for a 404).
- **KEY ID args** (`ID`): the full id, an id prefix of 4 or more characters, the access key id (`NMS3…`) or the key's name, matched against `GET /s3-keys`. No match: exit 1 `nimbus: No key matches ID.`; several: exit 1 `nimbus: ID matches more than one key. Use the full id.`
- Table cells: SIZE human (or raw with `--bytes`), times `YYYY-MM-DD HH:MM` local, none shown as `-`. The short id in tables and messages is the first 8 characters, written `ID8`.
- Info blocks (`info`, `keys info`, `metrics`) are `LABEL` padded with spaces to the longest label in that block plus 2, then the value.

### Buckets
- `buckets ls`: `GET /buckets`. Table `NAME  SIZE  OBJECTS  ROLE  OWNER  CREATED` (OWNER `-` for own; a `gone` bucket shows ROLE `hidden`). Empty: `No buckets.`
- `buckets create NAME [--quiet]`: `POST /buckets`. stdout `created bucket NAME`. (`--quiet`: no S3 request logging.) There is no `--in`; to use an existing folder, `mark`.
- `buckets mark PATH --name NAME [--quiet]`: PATH is in My files (`GET /path?p=`, so also needs `files`); `POST /buckets { name, nodeId }`. Missing `--name`: exit 2 `--name is needed.` A path that is missing: exit 1 `nimbus: /PATH isn't in My files.`; a file: `nimbus: /PATH isn't a folder.` stdout `marked /PATH as bucket NAME`.
- `buckets rm NAME [--yes]` (alias `unmark`): confirm on stderr, first `Stop using NAME as an S3 bucket? Its files stay in My files.` then `Continue? [y/N] `; `DELETE /buckets/{name}`; stdout `removed bucket NAME`.
- `buckets rename OLD NEW`: `PATCH { name }`; stdout `renamed bucket OLD -> NEW`. Apps using the old name stop working; the CLI prints that to stderr as `Apps that use OLD must switch to NEW.`
- `buckets quiet NAME on|off`: `PATCH { quiet }`; stdout `NAME is quiet` / `NAME is not quiet`. Another word: exit 2 `Say on or off.`
- `buckets info NAME`: `GET /buckets/{name}`. Rows, in this order (`owner` only when shared with you):
```
bucket     NAME
folder     My files / S3 buckets / NAME
role       owner
owner      Alex                        # shared with you only
size       1.2 GB, 3 objects (1.5 GB with old versions)
quiet      off
quota      none                        # or 5 MB
public     off                         # or the URL
cors       none                        # or 2 rules (1 rule)
lifecycle  none                        # or 1 rule
created    2026-11-17 16:50
endpoint   http://host
region     us-east-1
```
`size` is `SIZE, N objects` (`1 object`), with ` (SIZE with old versions)` only when `allBytes` is larger. `--bytes` gives raw bytes.

### Settings
- `buckets quota NAME SIZE|off`: SIZE is a number with an optional unit `B|K|KB|M|MB|G|GB|T|TB|P|PB` (base 1024, case-insensitive, decimals allowed after a digit, rounded down to whole bytes; a bare number is bytes); `PATCH settings { quotaBytes }`. stdout `quota for NAME: 5 MB` / `quota for NAME: off`. Bad SIZE: exit 2 `SIZE is like 500MB, 10GB or off.`
- `buckets cors NAME FILE.json|-|--clear|--show` and `buckets lifecycle NAME FILE.json|-|--clear|--show`: FILE (or `-` for stdin) holds a JSON array of rules in the server's shape; unreadable or invalid JSON: exit 1 `nimbus: FILE isn't valid JSON.` `--show` prints the current rules as JSON (`MarshalIndent`, two spaces, trailing newline; `[]` when none) and sends nothing. `--clear` sends `[]`. stdout `set N rule(s) of cors for NAME` / `cleared cors for NAME` (`lifecycle` likewise; `1 rule`, `N rules`). Server refusals (`Rule 1 isn't valid.`) exit 1.
- `buckets public NAME on|off [--new-url]`: `PATCH settings { public: { on, regenerate } }`. stdout the URL (`on`; `--new-url` makes a fresh one and the old stops working) or `public off for NAME`. When an admin hasn't allowed public buckets: exit 1 with the server's message.

### Metrics and activity
- `buckets metrics NAME [--range 24h|7d|30d|1y]`: `GET .../metrics`. Bad range: exit 2 `--range is 24h, 7d, 30d or 1y.` Block (label width 10):
```
bucket    NAME
range     7d
requests  12 (8 reads, 3 writes, 1 lists, 0 deletes)
traffic   in 1.2 MB, out 3.4 MB
errors    4xx 0, 5xx 0
storage   1.2 GB, 3 objects                 # last storage row, else -
```
then, for each non-empty list of `topKeys`, `topIps`, `topAgents`, a blank line, the heading `top keys (30 days)` / `top addresses (30 days)` / `top clients (30 days)` and a table `NAME  REQUESTS` (keys also `TRAFFIC`, the size of `bytes`; `NAME` is `label`).
- `buckets activity NAME [--limit N] [--errors] [--follow]`: `GET .../activity?limit=N` (default 20, 1 to 200; `--errors` adds `errorsOnly=1`). Table `TIME  OP  STATUS  BYTES  KEY  IP  OBJECT` (KEY is `keyName` or `-`; OBJECT is `objectKey` or `-`; BYTES human). Newest first. Empty: `No activity.`
  `--follow`: prints the newest N rows oldest first with no header, as lines of the same fields joined by two spaces (no padding), then polls `?limit=50&since=<at of the last row>` every 2 s (no `since` until a row was seen, so the client's clock never matters) and prints new rows the same way; reconnects quietly on errors; Ctrl-C exits 0.

### Keys
- `buckets keys ls`: `GET /s3-keys`. Table `ID  NAME  ACCESS KEY  PERMS  BUCKETS  EXPIRES  LAST USED  STATUS`. ID is `ID8`; PERMS comma-joined (`list,read`); BUCKETS `all` or the names comma-joined; EXPIRES `YYYY-MM-DD` local or `never`; LAST USED a time or `never`; STATUS `disabled` (wins), `expired`, else `active`. Empty: `No access keys.`
- `buckets keys create [--bucket NAME]… [--all] [--read-only | --perms list,read,write,delete] [--prefix P] [--ip CIDR]… [--expires 30d|12h|YYYY-MM-DD|never] [--name N] [--env | --aws-profile NAME] [--save-to-secret PROJECT/ENV]`
  - Needs `--bucket` or `--all` (else exit 2 `Pick --bucket NAME (repeat it) or --all.`). `--perms` (comma-separated, any of the four, unknown word exit 2) defaults to all four; `--read-only` is `list,read`; giving both exits 2. `--name` defaults to `nimbus cli`. `--ip` is repeatable (or comma-separated). `--expires` default `never`; a duration is turned into the local date of now plus that time, rounded up to a whole day (the key lasts to the end of that day); a date is sent as is. `--env` and `--aws-profile` together exit 2.
  - `POST /s3-keys`; the bucket names go in `buckets`. stdout, default:
```
created key NAME (ID8)
access key id      NMS3XXXXXXXXXXXXXXXX
secret access key  xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
endpoint           http://host
region             us-east-1
```
  (label width 19) and on stderr `The secret is shown once. Keep it now.` `--env` replaces stdout with exactly four lines `AWS_ACCESS_KEY_ID=…`, `AWS_SECRET_ACCESS_KEY=…`, `AWS_ENDPOINT_URL=…`, `AWS_REGION=us-east-1` (no quoting). `--aws-profile NAME` replaces it with an ini block:
```
[NAME]
aws_access_key_id = NMS3…
aws_secret_access_key = …
region = us-east-1
endpoint_url = http://host
```
  `--json` prints the server JSON (with the secret).
  - `--save-to-secret PROJECT/ENV`: checked before the key is made (exit 2 `--save-to-secret is PROJECT/ENV.`); after creating, `POST /secrets { project, env, path: "/", set: { S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_ENDPOINT } }` (needs the `secrets` scope). The default block then leaves out its `secret access key` row and the stderr note (`--env`/`--aws-profile`/`--json` still print the secret); stdout `saved to PROJECT/ENV as S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY and S3_ENDPOINT` (`202 pending`: `waiting for approval in PROJECT/ENV`; on stderr with `--json`). If saving fails, the key is printed in full anyway, then `nimbus: MESSAGE` (a locked vault: `Secrets are locked. Unlock them in the web app: URL`) and the exit code is 1.
- `buckets keys rotate ID [--grace 0|1h|24h|7d] [--yes] [--env | --aws-profile NAME] [--save-to-secret PROJECT/ENV]`: default grace `24h` (else exit 2 `--grace is 0, 1h, 24h or 7d.`). Confirm: `Rotate key NAME (ID8)? The old secret stops working in 24h.` (grace 0: `…stops working now.`); `POST /s3-keys/{id}/rotate { graceSeconds }`; stdout like create with `rotated key NAME (ID8)`.
- `buckets keys disable ID` / `enable ID`: `PATCH { disabled }`; stdout `disabled key NAME (ID8)` / `enabled key NAME (ID8)`.
- `buckets keys revoke ID [--yes]`: confirm `Revoke key NAME (ID8)? Anything using it stops working.`; `DELETE`; stdout `revoked key NAME (ID8)`.
- `buckets keys info ID`: `GET /s3-keys/{id}`. Rows (label width 13; a `-` for none):
```
id           edf1a0b3-4546-4ed3-b30b-a77aeaccd75b
name         NAME
access key   NMS3…
perms        list,read
buckets      all                  # or names, comma-joined
prefix       -
addresses    any                  # or the CIDRs, comma-joined
status       active
expires      2026-12-28 19:44     # or never
created      2026-11-28 19:44
rotated      never
old secret   works until 2026-11-29 19:44     # only while oldSecretUntil is set
last used    2026-11-28 20:01 from 10.0.0.5   # or never
requests     12 in the last 7 days            # sum of points
```
then, when `rows` is not empty, a blank line and the `activity` table of those rows.

### Data (`s3://`)
`s3://BUCKET/KEY` and `BUCKET/KEY` both work where a remote is expected; a path that exists locally wins over `BUCKET/KEY` only when the argument has no `s3://`. Sizes in lines are raw bytes, as in the files commands. Writes need role `owner` or `editor`.
- `buckets ls [s3://BUCKET[/PREFIX]] [--recursive]`: no argument is `buckets ls`. Otherwise one level of the prefix (trailing `/` optional) from `objects`: `d<TAB>-<TAB>NAME/` then `f<TAB>SIZE<TAB>NAME` (names relative to the prefix, byte order, folders first). `--recursive`: files only, `f<TAB>SIZE<TAB>KEY` with the full key from the bucket, in byte order (the client walks `objects` folder by folder). Nothing there: no output, exit 0.
- `buckets cp SRC DST [--recursive]`: exactly one side is `s3://`. Copying between buckets: exit 2 `Copy between buckets isn't supported.`
  - Local to bucket: DST is a key, or a prefix when it is empty or ends in `/` (the file keeps its name). A folder needs `--recursive` (exit 2 `PATH is a folder. Add --recursive.`) and its contents (not the folder itself) go under the prefix. Upload rules and symlink skipping are `upload`'s, without its already-uploaded check; existing keys get a new version. Lines `uploaded s3://BUCKET/KEY (SIZE)`, `failed s3://BUCKET/KEY: MESSAGE` (an unreadable file: `couldn't read the file`, as in `upload`), then `N uploaded, N skipped, N failed`; exit 1 if any failed.
  - Bucket to local: a key goes to LOCAL (a folder: inside it) as `download` does; a prefix needs `--recursive` (exit 2 `s3://BUCKET/PREFIX is a folder. Add --recursive.`) and its contents come down into LOCAL. Lines `downloaded PATH (SIZE)`, `skipped PATH`, `failed PATH: MESSAGE`, then `N downloaded, N skipped, N failed`. A missing key: exit 1 `nimbus: s3://BUCKET/KEY isn't there.`
- `buckets sync SRC DST [--delete] [--dry-run] [--exclude PAT]…`: one way, local to bucket or bucket to local (a prefix or `s3://BUCKET`); two-way is `nimbus sync`. A file is copied when the other side has no file at that relative path, or its size differs, or its SHA-256 differs (bucket hashes from `GET /tree`; size only when the server has no hash yet). This is stricter than aws (no mtime). `--exclude` and the `.nimbusignore` and built-in rules work as in "Ignoring" (on the local side; `--exclude` also filters keys). Like `sync`, any unreadable local file stops it before anything changes (`nimbus: Can't read PATH. Nothing was changed.`, exit 1). Empty folders are not made.
  - `--delete` removes what the destination has and the source doesn't: in a bucket, files go to the Trash (only the top of a removed folder tree; `trashed s3://BUCKET/KEY`); locally, files and folders are removed for good (`deleted PATH`). When anything would go, and not `--dry-run`: on stderr `Move N item(s) under s3://BUCKET/PREFIX/ to the Trash?` (`s3://BUCKET/` for the whole bucket) or `Delete N item(s) in LOCAL for good?`, the items (`s3://BUCKET/KEY` or `LOCAL/PATH`, a folder without a trailing `/`), then `Continue? [y/N] ` (Batch 3 confirm rules; `--yes`). Without `--delete` nothing is removed.
  - Order: removals first, then copies. Lines: `trashed s3://BUCKET/KEY` / `deleted PATH`, `uploaded s3://BUCKET/KEY (SIZE)` / `downloaded PATH (SIZE)`, `failed X: MESSAGE`, then `N uploaded, N trashed, N failed` (to bucket) or `N downloaded, N deleted, N failed` (to local). `--dry-run` prints `would trash …`, `would delete …`, `would upload s3://BUCKET/KEY`, `would download PATH` and `dry run: N to upload, N to trash` / `dry run: N to download, N to delete`. The whole bucket as DST/SRC with `--delete` is allowed (the bucket folder itself is never touched).
- `buckets rm s3://BUCKET/KEY [--recursive] [--yes]`: a key: `POST /items/trash`; stdout `trashed s3://BUCKET/KEY` (no prompt). A prefix needs `--recursive` (exit 2 `s3://BUCKET/PREFIX is a folder. Add --recursive.`): confirm lists up to 10 names on stderr and `Move N item(s) under s3://BUCKET/PREFIX/ to the Trash?` then `Continue? [y/N] `; stdout `trashed s3://BUCKET/PREFIX/`. With an empty prefix (`s3://BUCKET`), each top-level entry is trashed and printed. Things in the Trash can be restored from `nimbus trash`.
- `buckets presign s3://BUCKET/KEY [--expires 1h]`: `POST .../presign { key, seconds }`; `--expires` is a duration as in the files commands (`90m`, `12h`, `7d`; default `1h`; 1 s to 7 d, else exit 2 `--expires is like 90m, 12h or 7d, up to 7d.`). stdout the URL. `--json` prints `{ "url" }`.

## Registry (`registry`)
`nimbus registry …` manages the container registry. Rules: "Batch 3" above (scope errors with exit 4, `--json`, tables, `Continue? [y/N] ` confirm with `--yes`, `ROLE` from the server). Routes live under `{server}/api/v1/registry`, take `Authorization: Bearer nmu_…` (scope `registry`) and the web session. `registry build` is unchanged apart from taking the login token too.
- **Errors** on these routes are `{ "error": "code", "message": "…" }` (flat; the clients print `message`; `registry build`'s two routes keep the nested `{error:{code,message}}`, so read `error.message ?? message`). `403 forbidden` carries why the registry can't be used: `The container registry isn't turned on on this server.`, `An admin turned the registry off.`, `An admin turned the registry off for you.`, or (no name yet) `Pick your registry name at SERVER/registry first.` (`registry claim NAME` fixes that). A role that's too low is `403 forbidden` (`You can only read this repository.`, `You need admin access to this repository.`, `Only an owner of the org can do that.`), a missing or unreadable repo `404 not_found`, anything else `400 bad_request`. All print `message` to stderr and exit 1 (401 and `no_scope` exit 4).
- **REPO** is `namespace/name` (name may hold `/`). **REPO:TAG** splits at the last `:` when what follows has no `/`. A wrong shape exits 2 `REPO is namespace/name.` (both parts non-empty, no `:` or white space, the name doesn't start with `/`). Build, token, trash and webhook IDs are the full id or a start of 8+ characters (`No such build: ID`, `No such trash item: ID`, `ID matches more than one …`, exit 2). Every call sends the repo as `?repo=` (GET, DELETE) or `repo` in the JSON body.
- **Times** `YYYY-MM-DD HH:MM` local; `-` for null. **Sizes** `sizeStr`, `--bytes` for raw. **IDs** are shown as their first 8 characters and accepted as the full id or any unique start of at least 8 (matched against the list the command already fetches; no match exit 1 `No such X: ID`, several exit 2 `ID matches more than one X.`). **Digests** print as the first 19 characters (`sha256:` + 12 hex). **Policy text**: the set keys in this order as `keep-last=N untagged-days=N not-pulled-days=N keep-pattern=P delete-pattern=P` (server keys `keepLast`, `untaggedDays`, `notPulledDays`, `keepPattern`, `deletePattern`), joined by a space.
- **Confirm text.** Wherever a command below says "stderr TEXT, confirm", TEXT is printed on stderr (one line, then any listed items one per line, indented two spaces) and then the shared `Continue? [y/N] ` prompt follows.
- **Key/value blocks** (`info`, `builds info`, `scan`) print `LABEL`, padded with spaces to the widest label in that block, two spaces, then the value. A command that changes something prints one lowercase line on stdout (below), or the server JSON with `--json`.

### Repositories
- `registry claim NAME`: `GET /name?name=` (a refusal prints its `error` text, exit 1), `POST /name {name}`; prints `claimed NAME`. Works for a member without a name (the only call that does).
- `registry ls [--bytes] [--json]`: `GET /repos` -> `{repos: [{fullName, role, isPublic, archived, tags, bytes, pushedAt, description}]}` (yours and orgs'; server order). Table `REPO  ROLE  VISIBILITY  TAGS  SIZE  PUSHED`; VISIBILITY `public` or `private`, plus ` (archived)`. None: `No repositories.`
- `registry create REPO [--public] [--description TEXT]`: `POST /repos {repo, public, description}`; prints `created REPO`. A taken name, one in Trash, a refused public, a description over 100 characters or no right to create there: the server's message, exit 1 (the repo exists already when only the description is refused).
- `registry info REPO [--json]`: `GET /repo?repo=` -> `{fullName, isPublic, role, description, archived, immutablePattern, blockCritical, policy, nsPolicy, moved: {from, until}|null, bytes, tags (a count), readme: {source: "custom"|"annotation"|null, markdown}, …}`. Rows in this order: `repo`, `visibility` (`public`/`private`), `role`, `description` (`-`), `archived` (`yes`/`no`), `tags`, `size`, `immutable` (pattern or `-`), `block-critical` (`on`/`off`), `cleanup` (policy text then ` (this repository)`, else the namespace's then ` (registry name)`, else `-`), `moved` (only when set: `was OLD until TIME`), `readme` (`custom`, `from image` or `none`).
- `registry rm REPO [--yes]`: `GET /repo` for the count, stderr `Delete REPO (N tags, SIZE)? It stays in Trash for 7 days.`, confirm, `DELETE /repo?repo=`; prints `deleted REPO (in Trash for 7 days)`.
- `registry rename REPO NEW`: NEW is `ns/name`, or a bare `name` in REPO's namespace. `PATCH /repo {repo, rename}`; prints `renamed REPO to NEW (the old name still works for 30 days)`.
- `registry archive REPO` / `unarchive REPO`: `PATCH /repo {repo, archived}`; `archived REPO` / `unarchived REPO`.
- `registry visibility REPO public|private`: `PATCH {repo, public}`; `REPO is now public|private`. Anything else exits 2.
- `registry description REPO TEXT`: `PATCH {repo, description}` (`""` clears; 100 characters at most); `updated REPO`.
- `registry readme REPO`: prints the README markdown (`readme.markdown` from `GET /repo`) to stdout unchanged; none prints nothing, exit 0. `registry readme REPO FILE` (`-` is stdin): the file's UTF-8 text (64 KB at most) in `PATCH {repo, readme}`; `updated the README of REPO`. `registry readme REPO --clear`: `readme: null` (goes back to the image's own); `reset the README of REPO`.
- `registry block-critical REPO on|off`: `PATCH {repo, blockCritical}`; `REPO blocks pulls of images with critical findings` / `REPO no longer blocks pulls`.

### Tags
- `registry tags REPO [--bytes] [--json]`: `GET /tags?repo=` -> `{scan: bool, tags: [{name, digest, bytes, platforms[], pushedAt, immutable, scan: {status, critical, high, medium, low, scannedAt}|null}]}`, newest first. Columns `TAG  DIGEST  SIZE  PLATFORMS  PUSHED  SCAN  FLAGS`; PLATFORMS comma-joined or `-`; SCAN only when `scan` is true: `C1 H2 M3 L4` (the counts) when `status` is `done`, else the status (`pending`, `running`, `failed`) or `-`; FLAGS `immutable` or `-`. None: `No tags.`
- `registry tags rm REPO:TAG... [--yes]`: every argument must name the same repo (else exit 2 `Name one repository.`). Stderr `Delete N tag(s) from REPO: a, b, c` then confirm. `POST /tags/delete {repo, tags}` -> `{deleted: [tag], skipped: [{tag, error}]}`. Stdout `deleted REPO:TAG` per deleted tag, stderr `skipped REPO:TAG: ERROR` per skipped one; exit 1 when any was skipped. (The server stops at 200 tags per call; the clients send chunks of 200.)
- `registry immutable REPO`: shows the pattern (`PATTERN` alone on a line from `GET /repo`) or `No immutable pattern.`. `registry immutable REPO PATTERN...`: the patterns joined with `,` (a glob where `*` is any text and `?` one character; a lone `re:REGEX` is a regular expression and can't be combined: exit 2 `A regular expression can't be combined with other patterns.`), `PATCH {repo, immutable}`; `immutable tags of REPO: PATTERN`. `--clear`: sends `""`; `REPO has no immutable tags now`.

### Tokens and login
- `registry tokens [ls] [--json]`: `GET /tokens` -> `{tokens: [{id, name, access, allRepos, repos[], expiresAt, expired, lastUsedAt}]}` (yours, newest first). Columns `ID  NAME  ACCESS  REPOS  EXPIRES  LAST USED`; REPOS `all` or comma-joined; EXPIRES a time, `never` or `expired`; LAST USED a time or `never`. None: `No tokens.`
- `registry tokens create NAME [--access pull|push|delete] [--repo REPO]... [--expires 30d|90d|365d|never]`: defaults `pull`, all repositories, `90d`. `POST /tokens {name, access, repos?, expiry}` where `expiry` is `"30"`, `"90"`, `"365"` or `"never"` (a repo you can't see: 404). Stdout is the token alone (`NMCR…`); stderr `created token NAME (ACCESS, all repositories|a, b, expires in 90 days|never expires)`. A bad `--expires` exits 2 `--expires is 30d, 90d, 365d or never.`.
- `registry tokens revoke ID... [--yes]`: stderr `Revoke:` then one `  NAME (ID8)` per line, then `Continue? [y/N] `, `DELETE /tokens/{id}` each; `revoked NAME`.
- `registry login [--read-only] [--expires 30d|90d|365d|never] [--no-docker]`: `POST /login {host: HOSTNAME, readOnly, expiresDays}` (`expiresDays` 90 by default, `null` for never) -> `{token, name: "CLI on HOSTNAME", access: "push"|"pull", expiresAt, registry: "host:port", url, username: "nimbus"}`. HOSTNAME is the machine's name (`os.hostname()`). Without `--no-docker`, docker is looked for before the token is asked for. The server first revokes this member's older token with the same name, so a second login replaces the first. The token is pull+push (`--read-only`: pull). Then for each of `docker` and then `podman` found on PATH (docker is required unless `--no-docker`; podman only when installed): run `TOOL login REGISTRY -u nimbus --password-stdin` with the token on stdin (the tool's own output is shown only when it fails) and print `logged in to REGISTRY with TOOL`; a failed podman only warns (`nimbus: podman login failed.` on stderr). With `--json` the server's JSON is the only stdout: these lines and the `token …` line go to stderr. After that `token CLI on HOSTNAME: push+pull, expires 2027-02-26` (`pull only`; `never expires`; the date is `expiresAt` as local `YYYY-MM-DD`) on stdout. `--no-docker`: touches no tool, prints the token alone on stdout and on stderr `Use it with: docker login REGISTRY -u nimbus`. No docker (and not `--no-docker`): the token is revoked again (`DELETE /login?host=HOSTNAME`), exit 1 `docker isn't installed. Use --no-docker to print the token instead.`; a failed `docker login` does the same and exits 1 `docker login failed.`. A development server may answer plain http on `localhost`, which docker accepts.
- `registry logout`: `DELETE /login?host=HOSTNAME` -> `{revoked: N, registry}`, then `TOOL logout REGISTRY` for docker and podman on PATH (their failures are ignored). Prints `logged out of REGISTRY` (and `revoked the token CLI on HOSTNAME` when `revoked` > 0, before it).

### Access
Needs admin of the repository (the server says `You need admin access to this repository.`).
- `registry access REPO [--json]`: `GET /access?repo=` -> `{collaborators: [{name, email, role}], teams: [{name, role}] (teams that already reach it), orgTeams: [{id, name}]}`. Table `NAME  EMAIL  ROLE` (none: `No collaborators.`). When `orgTeams` is not empty a blank line, then table `TEAM  ROLE` of `teams` (none: `No teams.`).
- `registry access REPO add EMAIL ROLE`: ROLE `read|write|admin`. `POST /access {repo, email, role}` adds or changes; `EMAIL is now ROLE on REPO`.
- `registry access REPO rm EMAIL [--yes]`: stderr `Remove EMAIL from REPO?` list, confirm, `DELETE /access?repo=&email=`; `removed EMAIL from REPO`.
- `registry access REPO team TEAM ROLE|none`: `POST /access/team {repo, team, role|null}` (org owners; TEAM is its name); `TEAM now has ROLE on REPO` / `TEAM no longer has access to REPO`.
- `registry orgs [ls] [--json]`: `GET /orgs` -> `{orgs: [{name, displayName, role, members, repos}]}`; table `NAME  ROLE  MEMBERS  REPOS`; none `No orgs.`.
- `registry orgs members ORG [--json]`: `GET /orgs?org=` -> `{members: [{name, email, role}]}`; table `NAME  EMAIL  ROLE`. `… ORG add EMAIL owner|write|read`: `POST /orgs {org, email, role}` (adds or changes; owners only); `EMAIL is now ROLE in ORG`. `… ORG rm EMAIL [--yes]`: `DELETE /orgs?org=&email=`; `removed EMAIL from ORG`.

### Builds
- `registry builds [REPO] [--limit N] [--json]`: `GET /builds[?repo=&limit=N]` (default 30, at most 100; without REPO the latest across the repositories you can write to) -> `{builds: [{id, repo, status, trigger, ref, tags[], createdAt, startedAt, finishedAt}], more}`, newest first. Table `ID  REPO  STATUS  TRIGGER  REF  TAGS  CREATED  TOOK`; TAGS comma-joined or `-`; TOOK is `finishedAt - startedAt` as `Ns` below a minute, `Nm Ns` below an hour, else `Nh Nm` (`-` when not finished). None: `No builds.`
- `registry builds info ID [--json]`: `GET /builds/{id}` -> `{id, repo, status, reason, trigger, ref, commit, tags, digest, rule, who, createdAt, startedAt, finishedAt}`. Block rows: `id` (full), `repo`, `status`, `reason` (only when set), `trigger`, `ref`, `commit`, `tags`, `digest`, `rule`, `by`, `created`, `started`, `finished` (`-` for empty values).
- `registry builds logs ID [--follow]`: without `--follow`, `GET /builds/{id}/log` (text/plain) goes to stdout with a final newline when it has any text. With it, `GET /builds/{id}/events` as `registry build` follows it (each `line`'s `text` on stdout; reconnect rules there); exit 0 on `success`, 1 on `failed`, `cancelled` or `stopped` with the reason on stderr.
- `registry builds cancel ID`: `POST /builds/{id}/cancel`; `cancelled ID8`. `registry builds rerun ID`: `POST /builds/{id}/rerun` -> `{id}`; `started build NEWID8`.
- `registry triggers REPO [--json]`: `GET /triggers?repo=` -> `{source: {kind: "github"|"git"|"upload", url, webhookUrl}|null, rules: [{id, sourceType, pattern, tags[], platforms[], schedule, enabled}]}`. Rows `source` (`KIND URL`, or `KIND` for uploads, or `none`), `webhook` (`webhookUrl`; only when set), a blank line, then table `RULE  TYPE  PATTERN  TAGS  PLATFORMS  SCHEDULE  ENABLED` (`yes`/`no`; `-` for empty). No rules: `No build rules.`
- `registry triggers run REPO [RULE] [--branch NAME | --tag NAME]`: `POST /triggers/run {repo, rule?, ref?: {type, name}}` -> `{id}`; `started build ID8`. RULE is a rule id or its start. Needs a connected GitHub/git source and a rule matching the ref (a literal pattern needs no `--branch`/`--tag`); the server's message otherwise, exit 1.

### Scans and SBOM
- `registry scan REPO:TAG [--json]`: `GET /scan?repo=&tag=` -> `{scan: "on"|"off", digest, status, critical, high, medium, low, scannedAt, vulns: [{id, pkg, installed, fixed, severity, title}], error}`. `scan: "off"`: stderr `Scanning isn't turned on on this server.`, exit 1. Block rows `image` (`REPO:TAG (DIGEST19)`), `status` (`not scanned` when the server has no `status`), and when scanned `critical`, `high`, `medium`, `low`, `scanned` (a time); `error` row when set. With vulns: blank line, table `ID  SEVERITY  PACKAGE  INSTALLED  FIXED  TITLE` (`-` for empty), server order.
- `registry scan REPO:TAG --rescan`: `POST /scan {repo, tag}` (writers); `scan queued for REPO:TAG`.
- `registry scan REPO --all [--json]`: from `GET /tags` (its `scan` flag false: the same error as above): table `TAG  STATUS  CRITICAL  HIGH  MEDIUM  LOW  SCANNED`, `-` where there is no scan. A REPO without `:TAG` and without `--all` exits 2 `scan needs REPO:TAG, or REPO --all.`.
- `registry sbom REPO:TAG [--format table|csv|spdx-json] [--json]`: `GET /sbom?repo=&tag=[&format=]`. `table` (default) uses the JSON `{source, packages: [{name, version, type, licenses[]}], truncated}`: columns `NAME  VERSION  TYPE  LICENSES` (comma-joined or `-`); `source` null: `No package list for that image.` (exit 0). `csv` and `spdx-json` write the response body to stdout as is. `--json` prints the JSON form.

### Trash and cleanup
- `registry trash [ls] [--json]`: `GET /trash` -> `{trash: [{kind: "repo"|"tag"|"manifest", id, label, repo, deletedAt, daysLeft}]}`, newest first. Table `ID  KIND  NAME  REPO  DELETED  LEFT` (`LEFT` is `Nd`). Empty: `The registry trash is empty.`
- `registry trash restore ID [--as NAME]`: `POST /trash/restore {id, as?}` -> `{kind, label}`; prints `restored KIND LABEL`. A tag whose name is taken: `409 {error: "conflict"}`; stderr the message and `Use --as NAME to restore it under another name.`, exit 1.
- `registry trash rm ID... [--yes]`: list `KIND LABEL (REPO)`, confirm, `DELETE /trash?id=`; `deleted LABEL`.
- `registry trash empty [--yes]`: empty trash prints `The registry trash is empty.` without asking; else list the items on stderr, confirm, `DELETE /trash` -> `{purged, skipped: [{label, error}]}`; prints `emptied the registry trash (N items)`; stderr `kept LABEL: ERROR` per skipped, exit 1 when any.
- `registry cleanup REPO [--json]`: `GET /cleanup?repo=` -> `{policy, nsPolicy, effective}`. One row `policy`: policy text and ` (this repository)` when `policy` is set, else the namespace's and ` (registry name)`, else `none`.
- `registry cleanup REPO set [--keep-last N] [--untagged-days N] [--not-pulled-days N] [--keep-pattern P] [--delete-pattern P] | --inherit`: `PUT /cleanup {repo, policy: {keepLast, untaggedDays, notPulledDays, keepPattern, deletePattern} | null}` (only the given keys; `--inherit` sends `null`); `updated the cleanup policy of REPO` / `REPO follows its registry name's cleanup policy`. Server limits are in its message (exit 1).
- `registry cleanup REPO --preview [--json]`: `GET /cleanup/preview?repo=` -> `{tags: [name], untagged: [digest]}`; table `KIND  NAME` with `tag` / `untagged image`; none: `Nothing would be cleaned up.`
- `registry cleanup REPO --run [--yes]`: previews first (nothing: `Nothing to clean up.`, exit 0), lists what moves, confirm, `POST /cleanup {repo}` -> `{tags, untagged}`; `moved N tags and M untagged images to Trash` (both numbers always, no plural handling). `--preview` and `--run` together exit 2.

### Webhooks
Only the owner of the registry name manages them (`You can't add webhooks here.`, `You can't change that webhook.`). SCOPE is a REPO, or a bare registry name for the hooks that cover every repo.
- `registry webhooks SCOPE [--json]`: `GET /webhooks?repo=` (or `?namespace=`) -> `{hooks: [{id, url, events[], enabled, repo}]}`. Table `ID  REPO  URL  EVENTS  ENABLED` (`REPO` is the name part or `-`). None: `No webhooks.`
- `registry webhooks SCOPE add URL [--events push,delete,scan,build]`: `POST /webhooks {repo|namespace, url, events}` (default all four) -> `{id, secret}`. Stdout: the secret alone; stderr `added webhook ID8. The signing secret is shown once.`
- `registry webhooks SCOPE rm ID [--yes]`: confirm; `DELETE /webhooks/{id}`; `removed webhook ID8`. `… enable ID` / `… disable ID`: `PATCH /webhooks/{id} {enabled}`; `enabled webhook ID8` / `disabled webhook ID8`.
- `registry webhooks SCOPE test ID`: `POST /webhooks/{id}/test` -> `{ok, status, error}`; `ok`: `test delivered (HTTP 200)`; else stderr `test failed: ERROR` and exit 1. `… log ID`: `GET /webhooks/{id}` -> `{deliveries: [{at, event, status, attempts, error, delivered}]}`; table `AT  EVENT  STATUS  TRIES  RESULT` (STATUS the HTTP code or `-`, RESULT `ok` or the error); none `No deliveries.`
- IDs for `rm`, `enable`, `disable`, `test` and `log` are looked up in `GET /webhooks` for SCOPE.

## Downloads
No token needed; `403` when an admin turned the CLI off, `404` when this server has no such build.
- `GET /cli/download/nimbus-<linux|darwin|windows>-<amd64|arm64>[.exe]`: the Go binary.
- `nimbus update` downloads the same build it is (`/cli/download/nimbus-<os>-<arch>`, `nimbus-cli.tgz` through `npm install -g`, `nimbus.mjs`, or `/api/v1/secrets/cli/nimbus.sh`) from `--server`, `NIMBUS_SERVER` or the saved server (never `.nimbus.json`) and replaces itself; no token needed. `nimbus uninstall [--yes]` asks, runs `logout`, removes the config folder and the program (`nimbus.sh` removes only itself). Both exit 1 on a failed download or a folder it can't write, 2 with no server.
- `GET /cli/download/nimbus.mjs`: the Node CLI as one ESM file (Node 20+, no dependencies): `node nimbus.mjs whoami`.
- `GET /cli/download/nimbus-cli.tgz`: the same as an npm package: `npm i -g https://host/api/v1/secrets/cli/download/nimbus-cli.tgz` puts `nimbus` on the PATH.
- `GET /cli/nimbus.sh`: the bash client.
The Docker image builds all of them (`SECRETS_CLI_DIR=/opt/nimbus-cli`); from a checkout, `npm run cli:build` (Go through `docker run golang:1.23`).

## Server notes (S2)
- `slug` of a project is unique and lowercase; an `id` (UUID) is accepted wherever a project slug is.
- `GET /projects` and `GET /projects/{p}/envs` also answer signed-in browsers (the web app reads the same URLs); the shapes above are the bearer-token view.
- A machine token is scoped to one project, one or more environments and a folder path. Without `env`, a token with exactly one environment uses it; with several the caller must say which. Outside its scope: `403 forbidden`.
- `version` changes when anything in that environment is written, and also when an environment it references (`${prod.KEY}` in one of its values, directly or through other environments; cycles are fine) changes. So `ETag`, `/secrets/version`, `/secrets/watch`, the agent, auto pushes and webhooks follow references. Nimbus works the references out from the values at each write and keeps no copy of them.
- Every 200 from `GET /secrets` is written to the audit log with the token name and IP; `304` and `/secrets/version` are not.
- Token endpoints are rate limited per IP (`429` + `Retry-After`). `auth/device/*` and the downloads answer `403` when an admin turned the CLI off; machine tokens answer `403` when tokens are off.

## Errors
Non-2xx bodies: `{ "error": { "code": "<machine_code>", "message": "<human text>" } }`

| Status | code | Meaning |
|---|---|---|
| 400 | `bad_request` | missing/invalid parameter |
| 401 | `unauthorized` | missing, invalid, expired or revoked token |
| 403 | `forbidden` | token scope, role or policy (CLI disabled, IP not allowed) denies it |
| 404 | `not_found` | unknown project, env or path |
| 423 | `locked` | Secrets section is locked for this user. Body adds `"unlockUrl": "https://host/secrets"`. The user unlocks in the web app (the unlock session is server-enforced); the CLI prints `unlockUrl`, exits 3 and the agent retries on its interval. Machine tokens are never locked. |
| 429 | `rate_limited` | back off; `Retry-After` seconds |
| 5xx | `server_error` | retry |

CLI exit codes: 0 ok, 1 error, 2 usage, 3 locked, 4 not signed in / unauthorized. `run` returns the child's code (128+n for signal n).

All three CLIs print the same bytes. `dotenv` output (export, agent) is sorted by key in code-point order. Its lines and those of `dynamic get` are `KEY="value"`, with `\` `"` `$` and `` ` `` backslash-escaped and newlines written as `\n`, so `. file` or `eval` in a shell never runs a value. The token saved by `nimbus login` is only sent to the server it was saved for; pointing at another server (`--server`, `NIMBUS_SERVER`, `.nimbus.json`) needs `NIMBUS_TOKEN`.
