# The Nimbus command line

One command, `nimbus`, works with everything on your Nimbus server from a terminal, a script or a CI job: your files and photos, Secrets, and the container registry. Install it once, sign in once, and every command below works.

In the examples, `https://nimbus.example.com` is your Nimbus address.

## Overview

| You want to | Command |
|---|---|
| Back up a folder, or upload a photo archive | `nimbus upload` |
| Bring files back down | `nimbus download` |
| Keep a server folder matching a local one | `nimbus sync` |
| Look around and tidy up | `nimbus ls`, `mkdir`, `mv`, `rm` |
| Run a program with its secrets as environment variables | `nimbus run -- cmd` |
| Write a `.env` file and keep it fresh | `nimbus export`, `nimbus agent` |
| SSH certificates, database logins, KMS, share links | `nimbus ssh cert`, `dynamic`, `kms`, `share` |
| Build a container image on the server | `nimbus registry build` |

## Install

Your server hands out the command line itself. No sign-in is needed to download it, and nothing comes from npm or GitHub.

### One line

Picks the right build for the machine and puts `nimbus` on your PATH. Run it again to update.

```bash
curl -fsSL https://nimbus.example.com/cli/install.sh | sh
```

```powershell
irm https://nimbus.example.com/cli/install.ps1 | iex
```

The first is for Linux and macOS, the second for Windows PowerShell. On Linux and macOS it installs to `/usr/local/bin` when that folder is writable, otherwise to `~/.local/bin`, and tells you if that folder isn't on your PATH yet. Set `NIMBUS_INSTALL_DIR` to choose the folder. On Windows it installs to `%LOCALAPPDATA%\Programs\nimbus` and adds that to your PATH.

### With Node

On a machine that already has Node 20 or newer:

```bash
npm install -g https://nimbus.example.com/cli/download/nimbus-cli.tgz
nimbus --help
```

Or as one file, nothing installed:

```bash
curl -fsSL -o nimbus.mjs https://nimbus.example.com/cli/download/nimbus.mjs
node nimbus.mjs whoami
```

### By hand

Builds for Linux, macOS and Windows, on amd64 and arm64, are at `/cli/download/nimbus-<os>-<arch>`:

```bash
curl -fsSL -o /usr/local/bin/nimbus https://nimbus.example.com/cli/download/nimbus-linux-amd64
chmod +x /usr/local/bin/nimbus
nimbus version
```

<!-- app:downloads -->

### Which form

| Form | Needs | Has |
|---|---|---|
| Go binary (the one-line installer) | Nothing | Everything except `registry build` |
| Node CLI | Node 20 or newer | Everything except `version` |
| `nimbus.sh` | `bash`, `curl`, and `jq` or `python3` | Files, plus `run`, `export`, `agent`, `ssh cert`, `dynamic` and `kms` with a token |

The Go binary and the Node CLI give the same output and exit codes. `nimbus.sh` is a single bash script for machines where you can't install anything:

```bash
curl -fsSL https://nimbus.example.com/api/v1/secrets/cli/nimbus.sh -o nimbus.sh
NIMBUS_SERVER=https://nimbus.example.com NIMBUS_TOKEN=nmu_… bash nimbus.sh ls
```

An admin can switch the command line off for the whole server (Admin, Secrets). Sign-ins and downloads then answer `403`.

## Sign in

On your own computer, sign in as yourself:

```bash
nimbus login --server https://nimbus.example.com
# Open https://nimbus.example.com/cli?code=ABCD-1234
# and confirm the code ABCD-1234
```

Open the link in a browser where you are signed in to Nimbus, check the code matches, and press Approve. The code lasts about two minutes and works once. The terminal stores a token in `~/.config/nimbus/config.json` (mode 600) and prints what it may do:

```text
Signed in as you@example.com.
Access: files, secrets.
```

- **Files** is always there while the command line is on.
- **Secrets** is there only when Secrets is turned on for the server. If an admin turns it on later, run `nimbus login` again.

`nimbus whoami` shows who you are and `nimbus logout` signs the terminal out. The devices signed in as you are listed here and in **Account → Command line**, each with a Sign out button:

<!-- app:devices -->

On servers and in CI, skip `login` and set `NIMBUS_TOKEN` instead: a token from `nimbus login` on another machine for files, or a [machine token](secrets.md#machine-tokens) for Secrets.

## Your files

Everything here works the same in the Go binary, the Node CLI and `nimbus.sh`. Remote paths start at My files: `Backup/2026` is the folder 2026 inside Backup.

### Upload

```bash
nimbus upload ~/Documents/taxes --to Backup
nimbus upload report.pdf photos/ notes.md --to Inbox
```

- Folders keep their structure. `--to` is created if it doesn't exist.
- Four files go up at a time; `-j 8` makes it eight.
- Big files go up in pieces. If the connection drops or you press Ctrl-C, run the same command again and it carries on where it stopped.
- A file whose bytes are already somewhere in your files is skipped, so a rerun only sends what's new. A different file with the same name gets a new name, like `report (1).pdf`.
- Symlinks inside a folder are skipped, never followed, and each prints a `skipped symlink` line. A symlink you name on the command line is followed.

### Photos

```bash
nimbus upload ~/Pictures --photos
nimbus upload ~/Pictures/Trips --photos --album-per-folder
```

- `--photos` puts each photo and video into `Camera/YYYY/MM` by the date it was taken, the same folders phone backup uses.
- `--album-per-folder` makes an album for each local folder (or adds to the one with that name) and puts its photos in it.
- A Live Photo's video (`IMG_1234.MOV` next to `IMG_1234.HEIC`) and an `.xmp` sidecar go up next to their photo, so Nimbus pairs them.

### Google Takeout

```bash
nimbus upload ~/Takeout/"Google Photos" --photos --takeout --album-per-folder
```

`--takeout` reads the `.json` file Google writes next to each photo for the date taken, the position and the description, and doesn't upload the `.json` files themselves. It understands the shortened and `(1)` names Takeout uses. With `--album-per-folder`, each Takeout album folder becomes a Nimbus album.

### Download

```bash
nimbus download Backup/taxes ~/restore
nimbus download Backup/taxes/2025.pdf
```

A folder comes down whole. Without a local path, it lands in the current folder. A rerun continues files that stopped halfway and skips ones already complete. You get the original bytes (a camera RAW file, not its preview), and each file is checked against the server's SHA-256, so a half-finished file from an older version starts over instead of mixing the two.

### Look around and tidy up

```bash
nimbus ls                     # My files
nimbus ls Backup              # d for folders, f for files, with sizes
nimbus mkdir Backup/2026      # makes missing parents too
nimbus mv Backup/a.pdf Backup/2026
nimbus mv Backup/old-name Backup/new-name
nimbus rm Backup/old          # to the trash
```

`rm` moves to the trash. You can restore from the Trash page in the app for as long as your server keeps trash.

### Sync

```bash
nimbus sync ~/site Sites/site --dry-run
nimbus sync ~/site Sites/site
```

Makes the server folder match the local one: new and changed files go up, and files that exist only on the server go to the trash. Nothing is deleted for good. `--dry-run` prints what it would do without doing it. Run it from cron for a nightly mirror:

```bash
# crontab -e
0 2 * * * NIMBUS_TOKEN=nmu_… /usr/local/bin/nimbus sync /srv/www Backups/www >> /var/log/nimbus-sync.log 2>&1
```

Sync compares contents, not dates. It only goes one way: changes made on the server are overwritten at the next run.

- If a local file or folder can't be read, sync stops before changing anything, so nothing on the server is trashed because sync couldn't see it.
- Symlinks are skipped, as with `upload`.
- `nimbus sync ~/dir /` would mirror into the whole of My files, so it needs `--force`.

## Secrets

These need the Secrets access from `nimbus login`, or a machine token. What projects, environments, machine tokens and the rest are is in the [Secrets guide](secrets.md).

### Pick a project and environment

Every Secrets command takes `--project`, `--env` and `--path` (a folder, default `/`). To avoid repeating them, write a `.nimbus.json` in your repository:

```bash
nimbus init --project web --env development
```

```json
{ "project": "web", "env": "development", "path": "/" }
```

It holds no secrets, so commit it. A machine token tied to one project and one environment needs none of this.

### Use them

```bash
# Run a program with the secrets as environment variables
nimbus run --env development -- npm start

# See the names (values are masked unless you add --plain)
nimbus secrets
nimbus secrets --plain

# Write them out: dotenv (default), json or yaml
nimbus export --env production --format dotenv > .env

# Keep a file up to date; run a command each time it changes
nimbus agent --env production --out /srv/app/.env --on-change "systemctl restart app"
```

- `run` starts your command with the secrets added to its environment, forwards Ctrl-C and `SIGTERM`, and exits with its code.
- `export` and `agent` quote every value, so spaces, `#`, quotes and newlines survive any dotenv parser.
- `agent` checks every 30 seconds (`--interval SECONDS`) and only rewrites the file when something changed, atomically, with mode 600. `--once` writes and exits.

### More

```bash
nimbus ssh cert --project web --principal deploy --ttl 2          # SSH certificate, 1 to 8 hours
nimbus dynamic get orders-db --project web --ttl 30m --format env # a database login that expires
nimbus kms encrypt --key pay --project web --text "card 4242"     # encrypt without holding the key
nimbus share "the wifi password" --expires 1h --views 1           # one-time link
nimbus webhooks --env production                                  # project admins
nimbus push run --env production                                  # copy the .env to a server over SSH
```

Each of these is explained in the Secrets guide: [SSH](secrets.md#ssh), [Dynamic secrets, KMS and share links](secrets.md#dynamic-secrets-kms-and-share-links), [Webhooks](secrets.md#webhooks) and [Server push](secrets.md#server-push-over-ssh).

## Container registry

```bash
export NIMBUS_REGISTRY_TOKEN=NMCR…          # a push token from the Registry page, under Tokens
nimbus registry build . -t team/api:1.4 -t team/api:latest
```

Builds an image on your Nimbus server from a local folder and pushes it to the Nimbus registry, following the build log until it ends. Node CLI only. The registry must be on, with builds enabled.

- The folder must hold a `Dockerfile`, or the file named with `-f`. `.dockerignore` is honoured.
- `-t NAMESPACE/REPO[:TAG]` names the image. Repeat it for more tags of the same repository.
- `--platform linux/arm64` builds for another platform; `--build-arg K=V` passes a build argument.
- If the connection drops it picks up the log after the last line it saw. It exits 0 when the build succeeded and 1 when it failed or was cancelled.

## Settings and exit codes

### Environment variables

| Name | Meaning |
|---|---|
| `NIMBUS_TOKEN` | The token to use. Wins over the saved sign-in. |
| `NIMBUS_SERVER` | The server address. `--server` wins over it; it wins over `.nimbus.json` and the saved sign-in. |
| `NIMBUS_PROJECT`, `NIMBUS_ENV` | Default Secrets project and environment. |
| `NIMBUS_REGISTRY_TOKEN` | Push token for `registry build`. |
| `NIMBUS_CONFIG_DIR` | Where the sign-in is kept. Default `$XDG_CONFIG_HOME/nimbus`, then `~/.config/nimbus`. |
| `NIMBUS_INSTALL_DIR` | Where the one-line installer puts `nimbus`. |

Files: `~/.config/nimbus/config.json` holds the server and token (written by `login`). `~/.config/nimbus/uploads/` remembers unfinished uploads so they can continue. `.nimbus.json` in the working folder holds the Secrets project, environment, path and optionally `server`.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Success |
| 1 | Error, including some files failing in `upload`, `download` or `sync` |
| 2 | Wrong usage, or a missing flag or server |
| 3 | Your Secrets section is locked. Unlock it in the web app. |
| 4 | Not signed in, the token was rejected, or it has no access to Secrets |
| 127 | `run` could not start the command |
| 128+n | `run` only: the command died from signal n |

### Update and remove

```bash
nimbus update               # the latest nimbus from your server, in place
nimbus uninstall            # signs out, then removes nimbus and ~/.config/nimbus (asks first; --yes skips that)
```

`update` downloads from the server you signed in to (or `--server`, or `NIMBUS_SERVER`), never from one a project's `.nimbus.json` names. It works for every install form: the Go binary replaces itself, an npm install runs `npm install -g` again, and `nimbus.mjs` and `nimbus.sh` replace their own file. When the file sits in a folder you can't write to, like `/usr/local/bin`, run it with `sudo`.

`nimbus.sh uninstall` deletes only the script. A sign-in that `nimbus login` saved stays until you run `nimbus logout` or sign it out in Account → Command line.

On Windows, `nimbus uninstall` signs out and removes the settings, then tells you where `nimbus.exe` is: Windows doesn't let a running program delete itself.

## Build from source

For people running Nimbus from a checkout. The Docker image builds all of this, so a server started from it offers every download without these steps.

```bash
npm run cli:build
```

This builds the Node CLI (`packages/cli/dist/cli.js` and `packages/cli/release/nimbus-cli.tgz`) and cross-compiles the Go binaries into `packages/cli-go/dist/` inside a `golang:1.23` container (Docker is needed; Go itself is not). Both follow one HTTP contract, `packages/cli/CONTRACT.md`. `npm test` in `packages/cli` and `make test` in `packages/cli-go` run the tests; `scripts/cli-parity.sh` runs the file commands through all three clients against a server and compares the results.
