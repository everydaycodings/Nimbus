package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// batch3 serves the Buckets, Registry and whoami routes in front of the files fake.
func batch3(t *testing.T) (*fakeNimbus, *[]string) {
	f := newFake(t)
	var calls []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := strings.TrimPrefix(r.URL.Path, "/api/v1")
		if r.Method != "GET" {
			calls = append(calls, r.Method+" "+p+"?"+r.URL.RawQuery)
		}
		switch {
		case p == "/secrets/whoami":
			reply(w, map[string]any{"type": "user", "name": "Me", "email": "me@example.com", "version": "0.2.9", "device": "laptop (linux)",
				"signedInAt": "2026-11-29T14:02:00Z", "expiresAt": nil, "scopes": []string{"files", "secrets"},
				"access": map[string]any{"files": map[string]any{"ok": true}, "secrets": map[string]any{"ok": true},
					"buckets": map[string]any{"ok": false, "reason": "Off on this server."}, "registry": map[string]any{"ok": true}},
				"usage": map[string]any{"used": 1288490189, "quota": 10737418240, "buckets": 3,
					"registry": map[string]any{"namespace": "ninja", "repos": 4, "used": 314572800, "quota": nil}}})
		case p == "/buckets" && r.Method == "GET":
			reply(w, map[string]any{"buckets": []any{map[string]any{"name": "backups", "role": "owner", "owner": nil, "bytes": 2048, "objects": 2, "createdAt": "2026-11-17T16:50:20Z"}}})
		case p == "/buckets" && r.Method == "POST":
			reply(w, map[string]any{})
		case p == "/buckets/bk" && r.Method == "GET":
			reply(w, map[string]any{"name": "bk", "nodeId": "id:bk", "role": "owner", "path": "My files / S3 buckets / bk"})
		case p == "/buckets/bk/objects":
			prefix := r.URL.Query().Get("prefix")
			f.mu.Lock()
			var items []any
			seen := map[string]bool{}
			for k, b := range f.files {
				if !strings.HasPrefix(k, prefix) {
					continue
				}
				rest := strings.TrimPrefix(k, prefix)
				if d, _, ok := strings.Cut(rest, "/"); ok {
					if !seen[d] {
						seen[d] = true
						items = append(items, map[string]any{"key": prefix + d + "/", "folder": true, "nodeId": "id:" + prefix + d})
					}
				} else {
					items = append(items, map[string]any{"key": k, "folder": false, "size": len(b), "nodeId": "id:" + k})
				}
			}
			f.mu.Unlock()
			reply(w, map[string]any{"items": items, "next": nil})
		case p == "/s3-keys" && r.Method == "POST":
			reply(w, map[string]any{"id": "edf1a0b3-4546", "accessKeyId": "NMS3AAAA", "secret": "s3cret", "endpoint": "http://h", "region": "us-east-1"})
		case p == "/s3-keys":
			reply(w, map[string]any{"keys": []any{map[string]any{"id": "edf1a0b3-4546", "name": "ci", "accessKeyId": "NMS3AAAA"}}})
		case p == "/registry/repos":
			reply(w, map[string]any{"repos": []any{map[string]any{"fullName": "ninja/app", "role": "owner", "isPublic": false, "tags": 2, "bytes": 1048576, "pushedAt": "2026-11-13T18:23:00Z"}}})
		case p == "/registry/tags/delete":
			reply(w, map[string]any{"deleted": []string{"v1"}, "skipped": []any{map[string]any{"tag": "v2", "error": "immutable"}}})
		case p == "/registry/login" && r.Method == "POST":
			reply(w, map[string]any{"token": "NMCRabc", "name": "CLI on box", "access": "push", "expiresAt": nil, "registry": "reg.example:3408", "username": "nimbus"})
		default:
			f.serve(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("NIMBUS_SERVER", srv.URL)
	return f, &calls
}

// noTTY gives the command a stdin that isn't a terminal.
func noTTY(t *testing.T) {
	r, w, _ := os.Pipe()
	old := os.Stdin
	os.Stdin = r
	t.Cleanup(func() { os.Stdin = old; r.Close(); w.Close() })
}

func run3(t *testing.T, fn func(map[string]string, []string) error, a ...string) (string, error) {
	extraBool = nil
	if a[0] == "buckets" || a[0] == "s3" {
		extraBool = map[string]bool{"env": true}
	}
	flags, pos := args(a...)
	var err error
	out := capture(t, func() { err = fn(flags, pos) })
	return out, err
}

func TestWhoamiBlocks(t *testing.T) {
	batch3(t)
	out, err := run3(t, func(f map[string]string, p []string) error { return whoami(f) }, "whoami")
	want := "me@example.com (Me)\nserver   " + os.Getenv("NIMBUS_SERVER") + " (Nimbus 0.2.9)\ncli      " + version + "\ndevice   laptop (linux), signed in " + fmtTime("2026-11-29T14:02:00Z") +
		"\nexpires  never\n\naccess\n  ✓ files\n  ✓ secrets\n  ✗ buckets    Off on this server.\n  ✓ registry\n\nusage\n  storage   1.2 GB of 10 GB (12%)\n  buckets   3\n  registry  ninja, 4 repositories, 300 MB\n"
	if err != nil || out != want {
		t.Fatalf("err %v\n%s\nwant\n%s", err, out, want)
	}
}

func TestHelpAndDidYouMean(t *testing.T) {
	page, _ := helpPage("buckets-cp")
	out, err := run3(t, func(f map[string]string, p []string) error { return helpCmd(p[1:]) }, "help", "s3", "cp")
	if err != nil || out != page {
		t.Fatalf("help s3 cp: %v %q", err, out)
	}
	if e := unknownCommand("lss"); exitCode(e) != 2 || e.Error() != "'lss' is not a command. Did you mean 'ls'?\nRun 'nimbus help' for the list." {
		t.Fatalf("%v", e)
	}
	if e := unknownSub("s3", "cpp"); e.Error() != "nimbus s3: 'cpp' is not a command. Did you mean 'cp'?\nRun 'nimbus help s3'." {
		t.Fatalf("%v", e)
	}
	if e := unknownCommand("zzzzzz"); strings.Contains(e.Error(), "Did you mean") {
		t.Fatalf("%v", e)
	}
}

func TestBucketsListCreateKeys(t *testing.T) {
	_, calls := batch3(t)
	out, err := run3(t, bucketsCmd, "buckets", "ls")
	if err != nil || !strings.HasPrefix(out, "NAME     SIZE    OBJECTS  ROLE   OWNER  CREATED\nbackups  2.0 KB  2        owner  -      ") {
		t.Fatalf("%v\n%q", err, out)
	}
	out, err = run3(t, bucketsCmd, "s3", "create", "newb")
	if err != nil || out != "created bucket newb\n" {
		t.Fatalf("%v %q", err, out)
	}
	out, err = run3(t, bucketsCmd, "buckets", "keys", "create", "--bucket", "newb", "--env")
	if err != nil || out != "AWS_ACCESS_KEY_ID=NMS3AAAA\nAWS_SECRET_ACCESS_KEY=s3cret\nAWS_ENDPOINT_URL=http://h\nAWS_REGION=us-east-1\n" {
		t.Fatalf("%v %q", err, out)
	}
	if _, err = run3(t, bucketsCmd, "buckets", "keys", "create"); exitCode(err) != 2 {
		t.Fatalf("no bucket: %v", err)
	}
	noTTY(t)
	n := len(*calls)
	if _, err = run3(t, bucketsCmd, "buckets", "keys", "revoke", "ci"); exitCode(err) != 2 || len(*calls) != n {
		t.Fatalf("revoke without a terminal: %v", err)
	}
}

func TestS3CpUpAndDown(t *testing.T) {
	f, _ := batch3(t)
	dir := t.TempDir()
	writeLocal(t, dir, "hello.txt", "hi there")
	out, err := run3(t, bucketsCmd, "s3", "cp", filepath.Join(dir, "hello.txt"), "s3://bk/docs/")
	if err != nil || out != "uploaded s3://bk/docs/hello.txt (8)\n1 uploaded, 0 skipped, 0 failed\n" {
		t.Fatalf("%v %q", err, out)
	}
	if got, _ := f.get("docs/hello.txt"); got != "hi there" {
		t.Fatalf("stored %q", got)
	}
	dst := filepath.Join(t.TempDir(), "back")
	out, err = run3(t, bucketsCmd, "s3", "cp", "s3://bk/docs", dst, "--recursive")
	if err != nil || !strings.Contains(out, "1 downloaded, 0 skipped, 0 failed") {
		t.Fatalf("%v %q", err, out)
	}
	if got, _ := readLocal(dst, "hello.txt"); got != "hi there" {
		t.Fatalf("downloaded %q", got)
	}
	if _, err = run3(t, bucketsCmd, "s3", "cp", "s3://bk/docs", dst); exitCode(err) != 2 {
		t.Fatalf("a folder needs --recursive: %v", err)
	}
	out, err = run3(t, bucketsCmd, "s3", "ls", "s3://bk/docs")
	if err != nil || out != "f\t8\thello.txt\n" {
		t.Fatalf("%v %q", err, out)
	}
}

func TestRegistryLsTagsRmLogin(t *testing.T) {
	_, calls := batch3(t)
	out, err := run3(t, registryCmd, "registry", "ls")
	if err != nil || !strings.HasPrefix(out, "REPO       ROLE   VISIBILITY  TAGS  SIZE    PUSHED\nninja/app  owner  private     2     1.0 MB  ") {
		t.Fatalf("%v %q", err, out)
	}
	noTTY(t)
	if _, err = run3(t, registryCmd, "registry", "tags", "rm", "ninja/app:v1", "ninja/app:v2"); exitCode(err) != 2 {
		t.Fatalf("no --yes: %v", err)
	}
	out, err = run3(t, registryCmd, "registry", "tags", "rm", "ninja/app:v1", "ninja/app:v2", "--yes")
	if out != "deleted ninja/app:v1\n" || exitCode(err) != 1 {
		t.Fatalf("%v %q", err, out)
	}
	if _, err = run3(t, registryCmd, "registry", "tags", "rm", "ninja/app:v1", "ninja/web:v2", "--yes"); exitCode(err) != 2 {
		t.Fatalf("two repos: %v", err)
	}
	out, err = run3(t, registryCmd, "registry", "login", "--no-docker")
	if err != nil || out != "NMCRabc\n" || !strings.Contains(strings.Join(*calls, "|"), "POST /registry/login") {
		t.Fatalf("%v %q", err, out)
	}
}
