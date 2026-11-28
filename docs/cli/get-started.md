# Get started with the Nimbus command line

One command, `nimbus`, works with everything on your Nimbus server from a terminal, a script or a CI job: your files and photos, two-way folder sync, share links and transfers, Secrets, and the container registry. Install it once, sign in once, and every command in the [reference](reference.md) works.

In the examples, `https://nimbus.example.com` is your Nimbus address.

## What it can do

| You want to | Command |
|---|---|
| Back up a folder, or a whole photo archive | `nimbus upload` |
| Keep a folder the same on your laptop and on Nimbus | `nimbus sync --two-way`, and `sync service install` to keep it running |
| Find a file by name, by the words inside it, or by what's in a photo | `nimbus find` |
| Share a file with a link, or send files to someone's inbox | `nimbus link`, `nimbus transfer` |
| Bring back something you deleted, or an older version | `nimbus trash restore`, `nimbus versions restore` |
| See what fills your space | `nimbus du`, `nimbus quota` |
| Pipe data in and out | `pg_dump … \| nimbus upload - --name db.sql`, `nimbus cat` |
| Run a program with its secrets as environment variables | `nimbus run -- cmd` |
| Build a container image on the server | `nimbus registry build` |

## Install

Your server hands out the command line itself. No sign-in is needed to download it, and nothing comes from npm or GitHub.

### One line

Picks the right build for the machine and puts `nimbus` on your PATH. Run it again to update.

```bash os=linux
curl -fsSL https://nimbus.example.com/cli/install.sh | sh
```

```bash os=macos
curl -fsSL https://nimbus.example.com/cli/install.sh | sh
```

```powershell os=windows
irm https://nimbus.example.com/cli/install.ps1 | iex
```

On Linux and macOS it installs to `/usr/local/bin` when that folder is writable, otherwise to `~/.local/bin`, and tells you if that folder isn't on your PATH yet. Set `NIMBUS_INSTALL_DIR` to choose the folder. On Windows it installs to `%LOCALAPPDATA%\Programs\nimbus` and adds that to your PATH.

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

| Form | Needs | Good for |
|---|---|---|
| Go binary (the one-line installer) | Nothing | Everyday use, servers, `sync service` |
| Node CLI | Node 20 or newer | Machines that already have Node |
| `nimbus.sh` | `bash`, `curl`, and `jq` or `python3` | Machines where you can't install anything |

All three have every command, and print the same output and exit codes, so a script written against one works with the others. `sync --watch` in `nimbus.sh` uses `inotifywait` (Linux) or `fswatch` (macOS) when they're installed, and checks every 5 seconds when they aren't.

```bash
curl -fsSL https://nimbus.example.com/api/v1/secrets/cli/nimbus.sh -o nimbus.sh
NIMBUS_SERVER=https://nimbus.example.com NIMBUS_TOKEN=nmu_… bash nimbus.sh ls
```

An admin can switch the command line off for the whole server (Admin, Secrets). Sign-ins and downloads then answer `403`.

## Sign in

On your own computer, sign in as yourself:

```bash
nimbus login --server https://nimbus.example.com
```

```output
Open https://nimbus.example.com/cli?code=ABCD-1234
and confirm the code ABCD-1234
```

Open the link in a browser where you are signed in to Nimbus, check the code matches, and press Approve. The code lasts about two minutes and works once. Only approve a code you asked for yourself: approving gives that terminal your account. The terminal stores a token in `~/.config/nimbus/config.json` (mode 600) and prints what it may do:

```output
Signed in as you@example.com.
Access: files, secrets.
```

- **Files** is always there while the command line is on. It covers everything on this page except Secrets, and never your Vault.
- **Secrets** is there only when Secrets is turned on for the server. If an admin turns it on later, run `nimbus login` again.

`nimbus whoami` shows who you are and `nimbus logout` signs the terminal out. Every device signed in as you is on the **Devices** tab of the Command line page and in **Account → Command line**, each with a Sign out button.

On servers and in CI, skip `login` and set `NIMBUS_TOKEN` instead: a token from `nimbus login` on another machine for files, or a [machine token](../secrets.md#machine-tokens) for Secrets.

## Your first five minutes

```bash
nimbus ls                                  # what's in My files
nimbus upload ~/Documents/taxes --to Backup
nimbus find invoice --type pdf             # by name or by the words inside
nimbus link Backup/taxes/2025.pdf --expires 7d
nimbus quota
```

```output
d	-	Backup/
d	-	Camera/
f	18233	notes.md
uploaded Backup/taxes/2025.pdf (482113)
uploaded Backup/taxes/receipts.zip (9120442)
2 uploaded, 0 skipped, 0 failed
f	482113	Backup/taxes/2025.pdf
https://nimbus.example.com/s/Qm3kX8cN2pV7
used 12 GB of 50 GB (24%)
…
```

Next: whole tasks in [Guides](guides.md), and every command and flag in the [Reference](reference.md).

## Update and remove

```bash
nimbus update               # the latest nimbus from your server, in place
nimbus uninstall            # signs out, stops sync service, removes nimbus and ~/.config/nimbus (asks first; --yes skips)
```

`update` downloads from the server you signed in to (or `--server`, or `NIMBUS_SERVER`), never from one a project's `.nimbus.json` names. It works for every install form: the Go binary replaces itself, an npm install runs `npm install -g` again, and `nimbus.mjs` and `nimbus.sh` replace their own file. When the file sits in a folder you can't write to, like `/usr/local/bin`, run it with `sudo`.

`nimbus.sh uninstall` deletes only the script (and its sync service). A sign-in that `nimbus login` saved stays until you run `nimbus logout` or sign it out on the Devices tab.

On Windows, `nimbus uninstall` signs out and removes the settings, then tells you where `nimbus.exe` is: Windows doesn't let a running program delete itself.
