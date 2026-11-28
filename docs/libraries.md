# Libraries

A library shows a folder on the server's disk (a photo archive, a NAS mount) in one member's Photos and Files. It is
read-only: Nimbus never renames, moves, edits or deletes what is on the disk, and the files do not count against the
member's storage (Storage shows them separately). Everything else works: thumbnails, previews, search and text in
images, faces, albums, stars, tags, comments, share links, Cast, downloads, and Copy to My files.

## Add one

1. Mount the folder. `./setup.sh` asks ("Libraries") and writes `docker-compose.override.yml`, mounting each folder
   read-only into the app and the worker at `/libraries/<name>`. It can also raise `fs.inotify.max_user_watches`, which
   the live watcher needs for a big archive. Then run `docker compose up -d`.
   By hand, add to `docker-compose.override.yml`: `volumes: ["/mnt/photos:/libraries/photos:ro"]` under both `app` and `worker`.
2. Admin → Storage → Libraries → Add library. Pick the folder, name it, choose the owner (an active member). The
   library appears as a folder in the owner's My files and its photos in the timeline. Tick "Make an album for each
   folder" to get an album per folder that holds photos or videos.

## How it stays in step

- A scan lists the folder, then reads it in batches of 500 files. It runs when you add the library, on Scan now,
  nightly at 02:30, and shortly after a change (the worker watches the folder, waits 5 seconds, then reads what changed).
- A file whose size or modified time changed is read again (thumbnail, text, metadata, virus scan).
- A file that is gone from the disk shows as Offline (greyed, only Details works). It is removed after 30 days, or at
  once with Remove offline files. A file that comes back is online again.
- A scan stops, and changes nothing, if the folder is missing or empty (an unmounted disk). Admin → Health shows it.
- Hidden files and folders (starting with `.`), `@eaDir`, `#recycle`, `$RECYCLE.BIN` and `lost+found` are skipped. Symbolic
  links are not followed.
- A photo that is also an upload of the same bytes shows once in Photos (the upload). Clean up lists these under
  "Also in a library" so the upload can go.
- Deleting a library removes its entries, thumbnails, albums and shares from Nimbus. The disk is never touched.

## Good to know

- Library files are hashed and virus-scanned by the worker's minute sweeps, a few at a time, so a very large library
  takes a while to finish. Thumbnails come first.
- A library file can only be changed on disk. A name that differs from another in the same folder only by capitals
  is skipped (Nimbus names ignore case); the scan reports it.
- Two workers: give `library` to the second one (`WORKER_QUEUES`, see the commented `worker-heavy` in
  `docker-compose.yml`), and give it the same mounts.

## Develop locally

Set `LIBRARIES_ROOT` in `apps/web/.env.local` to a folder holding one sub-folder per library, e.g.
`LIBRARIES_ROOT=/home/me/libraries`. Run `npm run worker` as usual; the server and worker read the same path.
