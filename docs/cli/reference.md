# Command line reference

Every `nimbus` command, its flags and what it prints. Whole tasks are in [Guides](guides.md); installing and signing in are in [Get started](get-started.md).

Conventions for everything below:

- **Remote paths** start at My files: `Backup/2026` is the folder 2026 inside Backup. Leading and trailing `/` don't matter, and `..` is refused.
- **Output** goes to standard output, one line per item, with fields separated by tabs, so it reads the same on a terminal and in a pipe. Progress, prompts and passwords go to standard error.
- **Durations** are like `90m`, `12h` or `7d`. A bare number is hours.
- Commands that delete for good ask first. In a script, add `--yes`.
- `--json` (on `find`, `du`, `quota`, `trash`, `versions`, `link list`, `transfer list`) prints the server's data as JSON instead.

## Files

### upload

```bash
nimbus upload PATH... [--to DIR] [-j N] [--photos] [--album-per-folder] [--takeout]
nimbus upload - --name NAME [--to DIR]
```

- Folders keep their structure under `--to`, which is created if missing. Four files go up at a time; `-j 8` makes it eight.
- Big files go up in pieces. If the connection drops or you press Ctrl-C, run the same command again and it carries on.
- A file whose bytes are already somewhere in your files is skipped. A different file with the same name gets a new name, like `report (1).pdf`.
- Symlinks inside a folder are skipped, never followed (`skipped symlink PATH`). A symlink you name on the command line is followed.
- `--photos` files photos and videos into `Camera/YYYY/MM` by date taken. `--album-per-folder` makes an album per local folder. `--takeout` reads Google Takeout's `.json` files for date, place and description. A Live Photo's video and `.xmp` sidecars go up next to their photo.
- `-` reads standard input. `--name` is required. It's saved to a temporary file first, so it can be hashed and resumed.

```output
uploaded Backup/taxes/2025.pdf (482113)
skipped Backup/taxes/old.pdf (already uploaded)
failed Backup/taxes/locked.pdf: 403: You can't add files here.
1 uploaded, 1 skipped, 1 failed
```

### download

```bash
nimbus download REMOTE [LOCAL] [--version REF]
```

A folder comes down whole. Without LOCAL it lands in the current folder. A rerun continues files that stopped halfway (`.nimbus-part`) and skips complete ones. You get the original bytes, checked against the server's SHA-256. `--version` (`3`, `v3` or a version id) fetches an older version of a file.

```output
downloaded restore/2025.pdf (482113)
skipped restore/receipts.zip
```

### cat

```bash
nimbus cat REMOTE [--version REF]
```

Writes a file's bytes to standard output and nothing else: `nimbus cat Configs/app.yaml | yq .port`.

### ls, mkdir, mv, rm

```bash
nimbus ls [REMOTE]
nimbus mkdir REMOTE
nimbus mv SRC DST
nimbus rm REMOTE
```

`ls` prints folders first, then files, each in name order. `mkdir` makes missing parents too. `mv` moves into DST when it's a folder, otherwise moves and renames. `rm` moves to the trash.

```output
d	-	2026/
f	482113	2025.pdf
created /Backup/2026
moved /Backup/a.pdf -> /Backup/2026/a.pdf
trashed /Backup/old
```

### find

```bash
nimbus find [QUERY] [--type T] [--modified W] [--in WHERE] [--tag NAME] [--snippet]
```

Searches names, the text in documents and photos, speech in videos and comments, in your files and files shared with you, best match first (up to 50 hits with a query).

| Flag | Values |
|---|---|
| `--type` | `folder` `image` `video` `doc` `pdf` `audio` `code` `archive` `other` |
| `--modified` | `today` `week` `month` `year` |
| `--in` | comma list of `name` `text` `speech` `picture` `comments` |
| `--tag` | one of your tag names |

With a filter and no query, it lists everything that matches, newest first. `--snippet` adds the words around each match on an indented line.

```output
d	-	Travel/2026/
f	88213	Travel/2026/boarding-pass.pdf
f	1204	shared:Sam/itinerary.txt
```

### du, quota

```bash
nimbus du [REMOTE] [-b]
nimbus quota [-b]
```

`du` lists a folder's contents biggest first, then its total. `quota` shows what you use against your limit, by kind. `-b` prints raw bytes.

```output
28 GB	Videos/
12 GB	Camera/
3.2 GB	Projects/
47 GB	total
used 47 GB of 50 GB (94%)
images	12 GB
videos	28 GB
docs	2.1 GB
other	1.4 GB
vault	512 MB
versions and trash	3.0 GB
transfers	0 B
```

## Sync

### sync (one way)

```bash
nimbus sync LOCALDIR REMOTEDIR [--dry-run] [--force] [--exclude P,...] [-j N]
```

Makes REMOTEDIR match LOCALDIR: new and changed files go up (a changed file becomes a new version), and files only on the server go to the trash. It compares contents, not dates. If anything local can't be read, it stops before changing anything. `/` (all of My files) needs `--force`.

```output
trashed /Backups/www/old.html
uploaded Backups/www/index.html (5120)
1 uploaded, 1 trashed, 0 failed
```

### sync --two-way

```bash
nimbus sync LOCALDIR REMOTEDIR --two-way [--dry-run] [--force] [--device NAME] [--exclude P,...] [-j N]
```

Copies changes both ways and remembers what both sides looked like at the last run, so it can tell an edit from a delete.

| Since the last run | What happens |
|---|---|
| Changed on one side | Copied to the other |
| Deleted on one side, untouched on the other | Deleted on the other: to your Nimbus trash, or here to the sync trash |
| Changed on one side, deleted on the other | Kept: the change wins |
| Changed on both | Both kept: yours as `NAME (conflict, DEVICE).ext`, the server's as `NAME` |
| New on both, same contents | Just remembered |

- Empty folders sync too. A folder is only removed when everything in it was removed.
- The first run (or after moving the folder) deletes nothing and keeps differing files as conflicts.
- More than 10 deletes, or more than half of what it tracks, stops the run with nothing changed. Check, then add `--force`.
- `--device` names this machine in conflict copies (default: the hostname).
- The sync trash is `~/.local/share/nimbus/sync-trash/PAIR/YYYYMMDD-HHMMSS/`. On macOS it's `~/Library/Application Support/nimbus/sync-trash/` and on Windows `%LOCALAPPDATA%\nimbus\sync-trash\`.
- Its memory lives in `~/.config/nimbus/sync/`. Two runs of the same folder never overlap.

```output
uploaded Taxes/2025.pdf (482113)
downloaded Notes/meeting.md (2210)
created Photos/ (server)
trashed Old/draft.md
removed Scratch/tmp.txt (to sync trash)
conflict plan.docx -> plan (conflict, laptop).docx
1 uploaded, 1 downloaded, 1 trashed, 1 removed, 1 conflicts, 0 failed
```

### Saved pairs

```bash
nimbus sync add LOCALDIR REMOTEDIR [--two-way] [--name N] [--exclude P,...] [--device D]
nimbus sync list
nimbus sync remove NAME
nimbus sync status
nimbus sync [NAME]
```

`sync` alone runs every saved pair, and `sync NAME` runs one. `remove` forgets a pair and leaves the files alone.

```output
Documents	two-way	/home/you/Documents	/Documents	2026-11-28T09:30:12.000Z ok
www	one-way	/srv/www	/Backups/www	never
service: running
```

### Watching and the service

```bash
nimbus sync [NAME | LOCALDIR REMOTEDIR] --watch
nimbus sync service install | uninstall | status
```

`--watch` keeps syncing until Ctrl-C. It watches the local folder and listens to the server for changes, runs about 2 seconds after things settle, and does a full check every 10 minutes. Each run starts with a `== NAME HH:MM:SS` line.

`sync service install` keeps `nimbus sync --watch` running for every saved pair: a systemd user service on Linux (`nimbus-sync.service`; see its log with `journalctl --user -u nimbus-sync`), a launch agent on macOS (log in `~/Library/Logs/nimbus-sync.log`), or a task that starts when you sign in on Windows.

### Ignoring files

Every sync skips `.DS_Store`, `Thumbs.db`, `desktop.ini`, `*.nimbus-part`, Office's `~$` files, LibreOffice's `.~lock` files and `*.swp`. Add your own in a `.nimbusignore` in the local folder, or with `--exclude`:

- One pattern per line. `#` starts a comment.
- `name` matches at any depth. `/name` and `dir/name` are relative to the folder.
- `dir/` matches folders only. `*` and `?` stay within one folder name; `**` spans folders.
- `!pattern` brings back something an earlier line excluded. The last matching line wins.

## Sharing

### link

```bash
nimbus link REMOTE [--expires D] [--password[=PW]] [--name LABEL] [--no-download] [--request]
nimbus link list REMOTE
nimbus link revoke ID|URL
nimbus link log ID [--limit N]
```

Makes a public link anyone can open, by default for viewing and downloading with no expiry (your server may require a password or cap how long links last). `--password` alone makes one up and prints it on standard error. `--no-download` allows viewing only. `--request` on a folder makes an upload-only link that collects files.

```output
https://nimbus.example.com/s/Hq2rT9xLk4Ws
3f1c…	https://nimbus.example.com/s/Hq2rT9xLk4Ws	12	4	2026-12-05T09:00:00.000Z	view,download,password	release
2026-11-28T10:02:41.000Z	download	203.0.113.7	app-1.4.0.zip
```

### transfer

```bash
nimbus transfer PATH... (--to EMAIL[,EMAIL] | --link) [--remote] [--days N] [--password[=PW]] [--downloads N] [--title T] [--message M]
nimbus transfer list
nimbus transfer revoke ID
nimbus transfer log ID
```

Sends a copy that expires, by email or as a link, without putting anything in your files. Local files and folders are uploaded into it. With `--remote` the paths are files already in Nimbus, copied on the server. `--downloads` caps full downloads. Defaults to 7 days, or your server's limit if that's shorter. If any file fails, nothing is sent.

```output
added report.pdf (482113)
https://nimbus.example.com/t/aY7mQ2cR
b81e…	active	2	1214433	3	2026-12-05T09:00:00.000Z	Raw clips
```

### share

```bash
nimbus share ["TEXT"] [--expires 1d] [--views 1] [--password[=PW]] [--label L]
nimbus share list
nimbus share revoke ID
```

A one-time link to a piece of text (from the argument or standard input), for passwords and the like. See [share links](../secrets.md#dynamic-secrets-kms-and-share-links).

## Trash and versions

### trash

```bash
nimbus trash [list]
nimbus trash restore PATH|ID... | --all | --since D
nimbus trash rm PATH|ID... [--yes]
nimbus trash empty [--yes]
```

`trash` lists what's in your trash, newest first, with where each item came from. Restore by that path or by id. A path in the trash more than once prints each id and changes nothing. `--since 30m` restores everything trashed in the last 30 minutes. `rm` and `empty` delete for good, after asking.

```output
7c2e…	f	2.4 MB	2026-11-28T09:14:03.120Z	Photos/2024/beach.jpg
restored /Photos/2024/beach.jpg
deleted /Old/huge.iso
emptied the trash (14 items)
```

### versions

```bash
nimbus versions REMOTE
nimbus versions restore REMOTE REF
nimbus versions keep REMOTE REF [--off]
nimbus versions note REMOTE REF "TEXT"
nimbus versions rm REMOTE REF [--yes]
nimbus versions prune REMOTE [--yes]
```

REF is a version number (`3` or `v3`) or its id. `restore` makes that version current again. `keep` protects it from `prune`, which deletes every older version except kept ones. `rm` deletes one older version.

```output
v5	b1e0…	48211	2026-11-27T16:02:11.000Z	You	current	
v3	0c3f…	46102	2026-11-20T08:15:30.000Z	Sam	keep	before the rewrite
restored /Docs/plan.docx to v3
deleted 4 older versions
```

## Secrets

These need Secrets access from `nimbus login`, or a machine token. Projects, environments and tokens are explained in the [Secrets guide](../secrets.md).

```bash
nimbus init --project web --env development            # writes .nimbus.json (no secrets in it; commit it)
nimbus run --env development -- npm start              # the secrets as environment variables
nimbus secrets [--plain]                               # names, values masked unless --plain
nimbus export --env production --format dotenv > .env  # dotenv, json or yaml
nimbus agent --env production --out /srv/app/.env --on-change "systemctl restart app"
nimbus ssh cert --project web --principal deploy --ttl 2
nimbus dynamic get orders-db --project web --ttl 30m --format env
nimbus kms encrypt --key pay --project web --text "card 4242"
nimbus webhooks --env production
nimbus push run --env production
```

Every Secrets command takes `--project`, `--env` and `--path` (default `/`), or reads them from `.nimbus.json`. `run` forwards signals and exits with its command's code. `export` and `agent` quote every value. `agent` checks every 30 seconds (`--interval`) and rewrites the file atomically with mode 600.

## Buckets (S3)

`nimbus buckets` and `nimbus s3` are the same command. These commands need Buckets access from `nimbus login`, and the S3 API turned on for your server. The object commands also use Files access. Buckets shared with you work with your role on them.

### Buckets and settings

```bash
nimbus s3 ls                                   # your buckets and ones shared with you
nimbus s3 create backups [--quiet]             # a new bucket (--quiet: no request log)
nimbus s3 mark /Projects/site --name www       # use a folder you already have
nimbus s3 info backups
nimbus s3 rename backups backups-2026
nimbus s3 rm backups                           # stops being a bucket; its files stay in My files
nimbus s3 quota backups 50GB                   # or off
nimbus s3 cors www cors.json                   # --show, --clear, or - for stdin
nimbus s3 lifecycle backups rules.json
nimbus s3 public www on [--new-url]            # needs an admin to allow public buckets
nimbus s3 metrics backups --range 7d           # 24h, 7d, 30d or 1y
nimbus s3 activity backups --errors --follow
```

### Access keys

```bash
nimbus s3 keys ls
nimbus s3 keys create --bucket backups --perms list,read,write --expires 90d --env
nimbus s3 keys create --all --read-only --aws-profile nimbus     # a ~/.aws/credentials block
nimbus s3 keys rotate restic --grace 24h       # same key id, new secret; the old one works for 24h
nimbus s3 keys disable|enable|revoke|info restic
```

A key is named by its id (or its first 4+ characters), its `NMS3…` access key id or its name. The secret is printed once. `--save-to-secret PROJECT/ENV` also stores it in Secrets. Other options are `--prefix P` to limit the key to one folder and `--ip CIDR` (repeatable) to limit where it can be used from.

### Objects

```bash
nimbus s3 ls s3://backups/2026/ [--recursive]
nimbus s3 cp dump.sql.gz s3://backups/2026/
nimbus s3 cp s3://backups/2026/dump.sql.gz .
nimbus s3 cp ./site s3://www --recursive
nimbus s3 sync ./photos s3://photos [--delete] [--dry-run] [--exclude '*.tmp']
nimbus s3 rm s3://backups/old.tar [--recursive]
nimbus s3 presign s3://backups/2026/dump.sql.gz --expires 12h
```

`s3://` can be left off (`backups/2026/dump.sql.gz`). Copying onto a key that exists makes a new version, and `rm` moves objects to the trash, so both can be undone. `sync` is one-way, like `aws s3 sync`. Use `nimbus sync` to sync both ways.

## Registry

These need Registry access from `nimbus login`. REPO is `NAMESPACE/NAME`. Org repositories work with your role in the org.

### registry login

```bash
nimbus registry login [--read-only] [--expires 30d|90d|365d|never] [--no-docker]
nimbus registry logout
```

`nimbus login` already signs docker in to your Nimbus registry, and podman too when it's installed, so `docker push` works right after you sign in. It makes a registry token for this computer that can push and pull and lasts 90 days. The token shows on the Registry page under Access. `nimbus login --no-docker` skips this, and `nimbus logout` signs docker out again. `registry login` does the same step on its own, so you can change it (`--read-only`, `--expires`) or retry it. Running it again replaces the old token.

### Repositories and tags

```bash
nimbus registry ls
nimbus registry create me/api [--public] [--description "Orders API"]
nimbus registry info me/api
nimbus registry rename me/api me/orders        # the old name keeps working for 30 days
nimbus registry archive|unarchive me/api
nimbus registry visibility me/api public
nimbus registry readme me/api README.md        # no file: print it
nimbus registry tags me/api
nimbus registry tags rm me/api:old me/api:test
nimbus registry immutable me/api 'v*'          # tags matching it can't be overwritten or deleted
nimbus registry rm me/api                      # to the trash for 7 days
```

### Tokens and access

```bash
nimbus registry tokens
nimbus registry tokens create k8s-pull --access pull --repo me/api --expires 365d
nimbus registry tokens revoke k8s-pull
nimbus registry access me/api add sam@example.com write     # read, write or admin
nimbus registry access me/api rm sam@example.com
nimbus registry orgs members acme add sam@example.com read
```

### registry build and builds

```bash
nimbus registry build DIR -t NAMESPACE/REPO[:TAG] [-t ...] [-f Dockerfile] [--platform linux/amd64[,linux/arm64]] [--build-arg K=V]
nimbus registry builds [me/api]
nimbus registry builds logs 1a2b3c4d --follow
nimbus registry builds cancel|rerun 1a2b3c4d
nimbus registry triggers me/api
nimbus registry triggers run me/api --branch main
```

`registry build` builds an image on your Nimbus server from a local folder, pushes it to the Nimbus registry and follows the build log. It uses your `nimbus login`. In CI it can use a push token in `NIMBUS_REGISTRY_TOKEN` (or `--token`) instead. `.dockerignore` is honoured. It exits 0 when the build succeeded and 1 when it failed, was cancelled or was stopped.

### Scans, trash, cleanup and webhooks

```bash
nimbus registry scan me/api:1.4 [--rescan]
nimbus registry scan me/api --all
nimbus registry sbom me/api:1.4 --format spdx-json > sbom.json
nimbus registry trash | trash restore ID | trash empty
nimbus registry cleanup me/api set --keep-last 10 --untagged-days 7
nimbus registry cleanup me/api --preview | --run
nimbus registry webhooks me/api add https://ci.example.com/hook --events push,scan
```

## Account and settings

### login, logout, whoami, update, uninstall

```bash
nimbus login [--server URL] [--no-docker]
nimbus logout
nimbus whoami [--json]
nimbus update
nimbus uninstall [--yes]
```

See [Get started](get-started.md#sign-in). `whoami` shows who you are, the server and CLI versions, and what this sign-in can do: Files, Secrets, Buckets and Registry, each with the reason when one is missing. It also shows your storage, buckets and registry usage. A sign-in made before Buckets and Registry existed can't use them until you run `nimbus login` again.

### help

```bash
nimbus help                  # every command, grouped
nimbus help s3 cp            # one command
nimbus s3 cp -h              # the same
```

### Environment variables

| Name | Meaning |
|---|---|
| `NIMBUS_TOKEN` | The token to use. Wins over the saved sign-in. |
| `NIMBUS_SERVER` | The server address. `--server` wins over it; it wins over `.nimbus.json` and the saved sign-in. |
| `NIMBUS_PROJECT`, `NIMBUS_ENV` | Default Secrets project and environment. |
| `NIMBUS_REGISTRY_TOKEN` | Push token for `registry build`. |
| `NIMBUS_CONFIG_DIR` | Where the sign-in, sync pairs and sync memory are kept. Default `$XDG_CONFIG_HOME/nimbus`, then `~/.config/nimbus`. |
| `NIMBUS_INSTALL_DIR` | Where the one-line installer puts `nimbus`. |

Files in `~/.config/nimbus/`: `config.json` (server and token, mode 600), `uploads/` (unfinished uploads, so they can continue), and `sync/` (saved pairs and what each pair looked like at its last run). `.nimbus.json` in the working folder holds the Secrets project, environment, path and optionally `server`.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Error, including some files failing in `upload`, `download`, `sync` or `transfer`, a sync stopped by the mass-delete check, or an answer of no at a prompt |
| 2 | Wrong usage, a missing flag or server, or an ambiguous path in the trash |
| 3 | Your Secrets section is locked. Unlock it in the web app. |
| 4 | Not signed in, the token was rejected, or it lacks the access needed |
| 127 | `run` could not start the command |
| 128+n | `run` only: the command died from signal n |

## Build from source

For people running Nimbus from a checkout. The Docker image builds all of this.

```bash
npm run cli:build
```

This builds the Node CLI (`packages/cli/dist/cli.js`, `packages/cli/release/nimbus-cli.tgz`) and cross-compiles the Go binaries into `packages/cli-go/dist/` inside a `golang:1.23` container (Docker needed, Go not). All three clients follow one HTTP contract, `packages/cli/CONTRACT.md`. `npm test` in `packages/cli` and `make test` in `packages/cli-go` run the tests. `scripts/cli-parity.sh` runs the commands through all three clients against a server and compares their output.
