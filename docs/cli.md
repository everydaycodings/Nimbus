# The Nimbus command line

One command, `nimbus`, works with everything on your Nimbus server from a terminal, a script or a CI job: files and photos, two-way folder sync, search, share links and transfers, trash and versions, Secrets, S3 buckets and the container registry. The same docs are in the app under **More → Command line**, with your server's address already filled in.

- [Get started](cli/get-started.md): install, sign in, your first five minutes.
- [Guides](cli/guides.md): whole tasks, such as a laptop folder synced both ways, nightly database backups, a Google Photos import, sharing a build, undoing a delete, freeing up space, backing up to a bucket and pushing images with docker.
- [Reference](cli/reference.md): every command, its flags, what it prints, environment variables and exit codes.

The HTTP contract all three clients (Go, Node, bash) follow is [`packages/cli/CONTRACT.md`](../packages/cli/CONTRACT.md).
