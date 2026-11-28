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
Builds an image on the server (BuildKit) from a local folder and follows the log. Node, Go and the bash script all implement it. Authenticated with a registry push token (`NMCR…`, made under Registry), not the Secrets login: `--token` or `NIMBUS_REGISTRY_TOKEN`. The server is `--server`, `NIMBUS_SERVER` or the saved one.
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
