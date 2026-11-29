# Command line guides

Whole tasks, start to finish. Each one works the same with the Go binary, the Node CLI and `nimbus.sh`. Every command and flag is in the [reference](reference.md).

## Keep a laptop folder in sync both ways

Edit on your laptop, on the web or on your phone, and the same folder matches everywhere, even while you're offline in between.

```bash
nimbus sync add ~/Documents Documents --two-way
nimbus sync --dry-run          # see what the first run would do
nimbus sync                    # run it
nimbus sync service install    # keep it running from now on
```

```output
added Documents: /home/you/Documents <-> /Documents (two-way)
== Documents
would download Notes/meeting.md
would upload Taxes/2025.pdf
dry run: 1 to upload, 1 to download, 0 to trash, 0 to remove, 0 conflicts
installed nimbus-sync.service (running)
```

- The first run never deletes anything. Files that match on both sides are just remembered, and files that differ are kept as two copies.
- After that, a change on either side is copied across, and a delete on one side follows on the other. A file changed on one side and deleted on the other is kept: a change beats a delete.
- Changed on both sides since the last run? Both versions stay: yours goes up next to the server's as `report (conflict, laptop).docx`, and the server's comes down as `report.docx`.
- Files removed here because they were deleted elsewhere go to a sync trash (`~/.local/share/nimbus/sync-trash/`, on macOS `~/Library/Application Support/nimbus/sync-trash/`), and files removed on the server go to your Nimbus trash. Nothing is deleted for good.
- If one run would delete more than half of what it tracks, or more than 10 files, it stops and asks you to check. A pulled-out drive or a moved folder looks like a mass delete. Rerun with `--force` when it really is one.
- The service watches the folder and the server, and syncs about 2 seconds after things settle. It also does a full check every 10 minutes. On Linux it's a systemd user service; `loginctl enable-linger $USER` keeps it running while you're logged out. On macOS it's a launch agent, and on Windows a task that starts when you sign in.

Skip files you don't want synced with a `.nimbusignore` in the folder. It uses gitignore-style patterns and syncs along with your files:

```text
node_modules/
*.tmp
/build/
!build/keep.txt
```

## Back up a database every night

Pipe the dump straight in. Nothing needs saving first.

```bash
# crontab -e
0 3 * * * pg_dump -Fc mydb | NIMBUS_TOKEN=nmu_… nimbus upload - --name "mydb-$(date +\%F).dump" --to Backups/postgres
```

```output
uploaded Backups/postgres/mydb-2026-11-28.dump (48211337)
1 uploaded, 0 skipped, 0 failed
```

The CLI writes stdin to a temporary file, hashes it and resumes if the connection drops, so it needs free disk space the size of the dump. If tonight's dump is byte-for-byte the same as an earlier one, it's skipped. To keep a month, clear out the old ones from time to time:

```bash
nimbus ls Backups/postgres
nimbus rm Backups/postgres/mydb-2026-10-01.dump
```

## Import Google Photos from Takeout

Bring a whole Google Photos library across, with dates, places, descriptions and albums.

```bash
nimbus upload ~/Takeout/"Google Photos" --photos --takeout --album-per-folder
```

- `--photos` files each photo and video into `Camera/YYYY/MM` by the date it was taken, the same folders phone backup uses.
- `--takeout` reads the `.json` Google writes next to each photo for the date, the place and the description, and doesn't upload the `.json` files.
- `--album-per-folder` turns each Takeout album folder into a Nimbus album.
- Stopped halfway? Run the same command again. Photos already uploaded are skipped by their contents.

## Share a build for 7 days

Put a file somewhere and hand out a link that stops working after a week, with a password.

```bash
nimbus upload dist/app-1.4.0.zip --to Releases
nimbus link Releases/app-1.4.0.zip --expires 7d --password
```

```output
uploaded Releases/app-1.4.0.zip (31544120)
1 uploaded, 0 skipped, 0 failed
https://nimbus.example.com/s/Hq2rT9xLk4Ws
```

The password is printed on the terminal's error output as `Password: …`, so it doesn't end up wherever the link goes. Send it another way. See who opened the link and turn it off when you're done:

```bash
nimbus link list Releases/app-1.4.0.zip
nimbus link log 3f1c…
nimbus link revoke https://nimbus.example.com/s/Hq2rT9xLk4Ws
```

To collect files instead, make an upload-only link on a folder: `nimbus link Inbox/scans --request`.

## Send big files to someone

A transfer is a copy that expires, sent by email with its own link, separate from your files.

```bash
nimbus transfer ~/Videos/wedding --to alex@example.com --days 7 --message "All the raw clips"
nimbus transfer --remote Projects/brief.pdf Projects/assets --link
```

```output
added wedding/ceremony.mp4 (2214433012)
added wedding/party.mp4 (1730021194)
https://nimbus.example.com/t/aY7mQ2cR
```

`nimbus transfer list` shows each transfer's status and downloads, `transfer log ID` shows who downloaded, and `transfer revoke ID` turns it off at once.

## Undo a bad delete

Something went to the trash that shouldn't have: a slip with `rm`, or a sync run before you noticed.

```bash
nimbus trash                        # newest first, with where each came from
nimbus trash restore Photos/2024/beach.jpg
nimbus trash restore --since 30m    # everything trashed in the last half hour
```

```output
7c2e…	f	2.4 MB	2026-11-28T09:14:03.120Z	Photos/2024/beach.jpg
9a01…	d	-	2026-11-28T09:14:03.120Z	Photos/2024/raw/
restored /Photos/2024/beach.jpg
```

A path that's in the trash more than once prints each id; restore the one you want by id. Local files a two-way sync removed are in the sync trash folder, under the pair's name and the time of the run.

## Get an older version back

Every save keeps the previous version. Look at an old one, or make it current again.

```bash
nimbus versions Docs/plan.docx
nimbus download Docs/plan.docx old-plan.docx --version 3   # look at it first
nimbus versions restore Docs/plan.docx 3                    # make it current again
```

```output
v5	b1e0…	48211	2026-11-27T16:02:11.000Z	You	current	
v4	77ad…	47980	2026-11-26T10:41:52.000Z	You	-	
v3	0c3f…	46102	2026-11-20T08:15:30.000Z	Sam	keep	before the rewrite
restored /Docs/plan.docx to v3
```

`versions keep FILE 3` keeps a version when older ones are cleared, and `versions note FILE 3 "signed copy"` labels it.

## Find files by what's inside them

Search the words in documents, scanned photos and videos, not only the file names.

```bash
nimbus find "boarding pass"                 # names, text in documents and photos, speech in videos
nimbus find receipt --type image --modified month
nimbus find --tag taxes --type pdf          # every PDF with your "taxes" tag
nimbus find "quarterly numbers" --snippet   # and the words around the match
```

```output
f	88213	Travel/2026/boarding-pass.pdf
f	2214001	Camera/2026/03/IMG_4410.JPG
	… your boarding pass for flight NB 207 …
```

Results are pipe-ready: the third column is the path, so `nimbus find … | cut -f3 | xargs -I{} nimbus download {}` fetches everything found. Files shared with you show as `shared:Owner/name`. `--in speech` or `--in picture` looks only at what's said in videos or what photos look like, when the server has those turned on.

## Clean up space

See what fills your quota, then clear old versions and the trash.

```bash
nimbus quota          # what's using your space, by kind
nimbus du             # biggest folders first
nimbus du Videos
nimbus versions prune Docs/big-model.bin   # drop older versions, except kept ones
nimbus trash empty
```

```output
used 47 GB of 50 GB (94%)
images	12 GB
videos	28 GB
docs	2.1 GB
other	1.4 GB
vault	512 MB
versions and trash	3.0 GB
transfers	0 B
28 GB	Videos/
12 GB	Camera/
3.2 GB	Projects/
47 GB	total
```

`du -b` prints raw bytes for scripts. `trash empty` and `versions prune` ask first. In a script, add `--yes`.

## Mirror a website folder every night

One-way sync makes the server folder match the local one: new and changed files go up, and files that exist only on the server go to the trash.

```bash
nimbus sync /srv/www Backups/www --dry-run
# crontab -e
0 2 * * * NIMBUS_TOKEN=nmu_… /usr/local/bin/nimbus sync /srv/www Backups/www >> /var/log/nimbus-sync.log 2>&1
```

If a local file can't be read, it stops before changing anything, so nothing on the server is trashed because sync couldn't see it.

## Use Secrets in GitHub Actions

Give a CI job its secrets at run time, with nothing stored in the repository.

Make a read-only machine token for the project and environment ([Secrets guide](../secrets.md#machine-tokens)), save it as the repository secret `NIMBUS_TOKEN`, then:

```yaml
- run: curl -fsSL https://nimbus.example.com/cli/install.sh | sh
- run: nimbus run --project web --env production -- npm run deploy
  env:
    NIMBUS_SERVER: https://nimbus.example.com
    NIMBUS_TOKEN: ${{ secrets.NIMBUS_TOKEN }}
```

`run` adds the secrets to the command's environment only, forwards signals and exits with the command's code. For a `.env` file instead: `nimbus export --format dotenv > .env`.

## Build a container image from CI

Build on your Nimbus server instead of the CI runner, and push to its registry.

```bash
export NIMBUS_REGISTRY_TOKEN=NMCR…          # a push token: nimbus registry tokens create ci --access push
nimbus registry build . -t team/api:1.4 -t team/api:latest --platform linux/amd64,linux/arm64
```

The folder is packed (honouring `.dockerignore`), built on your Nimbus server and pushed to its registry, and the build log follows in your terminal. It exits 0 when the build succeeded and 1 when it failed, so a CI step fails with it.

## Back up a server to a bucket

Use restic, or anything that speaks S3, with a key that can reach only one bucket.

```bash
nimbus s3 create server-backups
nimbus s3 keys create --name restic --bucket server-backups --perms list,read,write,delete --env > ~/.restic.env
set -a; . ~/.restic.env; set +a
restic -r s3:$AWS_ENDPOINT_URL/server-backups init
restic -r s3:$AWS_ENDPOINT_URL/server-backups backup /etc /srv
```

Without another tool, `nimbus s3 sync /srv/www s3://server-backups/www --delete` copies only what changed. Anything it removes goes to the trash.

## Push images with docker

```bash
nimbus login                                # also signs docker (and podman) in; the token lasts 90 days
docker tag api:dev registry.example.com/me/api:1.4
docker push registry.example.com/me/api:1.4
nimbus registry tags me/api
```

On a machine that only pulls, use `nimbus registry login --read-only`. For Kubernetes, make a long-lived pull token with `nimbus registry tokens create k8s --access pull --expires 365d`.

## Rotate a bucket key without downtime

```bash
nimbus s3 keys rotate restic --grace 24h --env > ~/.restic.env.new
```

The key id stays the same and the old secret keeps working for 24 hours. Put the new secret in place before then. `nimbus s3 keys info restic` shows when the key was last used and from where.
