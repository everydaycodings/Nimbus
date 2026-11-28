package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeNimbus is just enough of the server for the commands: My files as a map of full path -> bytes.
type fakeNimbus struct {
	mu      sync.Mutex
	files   map[string][]byte
	dirs    map[string]bool
	uploads map[string]*fakeUpload
	posts   []string // "METHOD path" of every write call
	srv     *httptest.Server
	events  chan struct{} // each value is one `event: files` on the SSE stream
}

type fakeUpload struct {
	path, conflict string
	size           int
	data           []byte
}

func newFake(t *testing.T) *fakeNimbus {
	f := &fakeNimbus{files: map[string][]byte{}, dirs: map[string]bool{}, uploads: map[string]*fakeUpload{}, events: make(chan struct{}, 8)}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.srv.Close)
	cfg := t.TempDir()
	t.Setenv("NIMBUS_CONFIG_DIR", cfg)
	t.Setenv("XDG_DATA_HOME", filepath.Join(cfg, "data"))
	t.Setenv("NIMBUS_SERVER", f.srv.URL)
	t.Setenv("NIMBUS_TOKEN", "nmu_test")
	return f
}

func (f *fakeNimbus) put(p, s string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.files[p] = []byte(s)
	for d := filepath.ToSlash(filepath.Dir(p)); d != "." && d != "/"; d = filepath.ToSlash(filepath.Dir(d)) {
		f.dirs[d] = true
	}
}

func (f *fakeNimbus) get(p string) (string, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	b, ok := f.files[p]
	return string(b), ok
}

func shaOf(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func (f *fakeNimbus) remove(p string) {
	delete(f.files, p)
	delete(f.dirs, p)
	for k := range f.files {
		if strings.HasPrefix(k, p+"/") {
			delete(f.files, k)
		}
	}
	for k := range f.dirs {
		if strings.HasPrefix(k, p+"/") {
			delete(f.dirs, k)
		}
	}
}

func reply(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func idPath(id string) string { return strings.TrimPrefix(id, "id:") }

func (f *fakeNimbus) serve(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/api/v1/files/events" {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		for {
			select {
			case <-f.events:
				fmt.Fprint(w, "event: files\ndata: {}\n\n")
				w.(http.Flusher).Flush()
			case <-time.After(time.Second):
				fmt.Fprint(w, ": ping\n\n")
				w.(http.Flusher).Flush()
			case <-r.Context().Done():
				return
			}
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	p := strings.TrimPrefix(r.URL.Path, "/api/v1")
	q := r.URL.Query()
	if r.Method != "GET" && r.Method != "HEAD" {
		f.posts = append(f.posts, r.Method+" "+p)
	}
	var body map[string]any
	if (r.Method == "POST" || r.Method == "PATCH") && strings.HasPrefix(r.URL.Path, "/api/v1") {
		_ = json.NewDecoder(r.Body).Decode(&body)
	}
	switch {
	case p == "/secrets/whoami":
		reply(w, map[string]any{"type": "user", "email": "me@example.com"})
	case p == "/instance":
		reply(w, map[string]any{"tusUrl": f.srv.URL + "/tus/"})
	case p == "/path":
		path := strings.Trim(q.Get("p"), "/")
		switch {
		case path == "":
			reply(w, map[string]any{"id": nil, "kind": "folder", "name": "", "size": 0})
		case f.dirs[path]:
			reply(w, map[string]any{"id": "id:" + path, "kind": "folder", "name": filepath.Base(path), "size": 0})
		case f.files[path] != nil:
			reply(w, map[string]any{"id": "id:" + path, "kind": "file", "name": filepath.Base(path), "size": len(f.files[path])})
		default:
			w.WriteHeader(404)
			reply(w, map[string]any{"error": "not_found", "message": "Not found"})
		}
	case p == "/tree":
		root := ""
		if id := q.Get("folder"); id != "" {
			root = idPath(id) + "/"
		}
		var es []map[string]any
		for d := range f.dirs {
			if strings.HasPrefix(d, root) && d != strings.TrimSuffix(root, "/") {
				es = append(es, map[string]any{"id": "id:" + d, "path": strings.TrimPrefix(d, root), "kind": "folder", "size": 0, "sha256": nil})
			}
		}
		for k, b := range f.files {
			if strings.HasPrefix(k, root) {
				es = append(es, map[string]any{"id": "id:" + k, "path": strings.TrimPrefix(k, root), "kind": "file", "size": len(b), "sha256": shaOf(b), "versionId": "v1"})
			}
		}
		sort.Slice(es, func(i, j int) bool { return es[i]["path"].(string) < es[j]["path"].(string) })
		reply(w, map[string]any{"entries": es, "truncated": false})
	case p == "/items/trash":
		for _, id := range body["ids"].([]any) {
			f.remove(idPath(id.(string)))
		}
		reply(w, map[string]any{})
	case p == "/uploads/folders":
		for _, d := range body["paths"].([]any) {
			for x := d.(string); x != "." && x != "/" && x != ""; x = filepath.ToSlash(filepath.Dir(x)) {
				f.dirs[x] = true
			}
		}
		reply(w, map[string]any{})
	case p == "/uploads/exists":
		var ms []any
		for _, it := range body["items"].([]any) {
			ms = append(ms, nil)
			_ = it
		}
		reply(w, map[string]any{"matches": ms})
	case p == "/uploads/plan":
		reply(w, map[string]any{"token": "tok", "conflicts": []any{}, "rejected": []any{}})
	case p == "/uploads/finish":
		u := f.uploads[body["uploadUrl"].(string)]
		if u == nil || len(u.data) != u.size || shaOf(u.data) != body["sha256"] {
			w.WriteHeader(400)
			reply(w, map[string]any{"error": "bad", "message": "upload incomplete"})
			return
		}
		f.files[u.path] = u.data
		for d := filepath.ToSlash(filepath.Dir(u.path)); d != "." && d != "/"; d = filepath.ToSlash(filepath.Dir(d)) {
			f.dirs[d] = true
		}
		reply(w, map[string]any{})
	case strings.HasPrefix(p, "/items/") && strings.HasSuffix(p, "/preview"):
		id := strings.TrimSuffix(strings.TrimPrefix(p, "/items/"), "/preview")
		reply(w, map[string]any{"url": f.srv.URL + "/blob/" + id, "versionId": "v1", "sha256": shaOf(f.files[idPath(id)])})
	case strings.HasPrefix(r.URL.Path, "/blob/"):
		_, _ = w.Write(f.files[idPath(strings.TrimPrefix(r.URL.Path, "/blob/"))])
	case r.URL.Path == "/tus/" && r.Method == "POST":
		size, _ := strconv.Atoi(r.Header.Get("Upload-Length"))
		u := &fakeUpload{size: size}
		for _, kv := range strings.Split(r.Header.Get("Upload-Metadata"), ",") {
			k, v, _ := strings.Cut(kv, " ")
			b, _ := base64.StdEncoding.DecodeString(v)
			switch k {
			case "path":
				u.path = string(b)
			case "onConflict":
				u.conflict = string(b)
			}
		}
		url := fmt.Sprintf("%s/tus/%d", f.srv.URL, len(f.uploads)+1)
		f.uploads[url] = u
		w.Header().Set("Location", url)
		w.WriteHeader(201)
	case strings.HasPrefix(r.URL.Path, "/tus/") && r.Method == "PATCH":
		u := f.uploads[f.srv.URL+r.URL.Path]
		b, _ := io.ReadAll(r.Body)
		u.data = append(u.data, b...)
		w.Header().Set("Upload-Offset", strconv.Itoa(len(u.data)))
		w.WriteHeader(204)
	default:
		w.WriteHeader(404)
		reply(w, map[string]any{"error": "not_found", "message": "no route " + p})
	}
}

// ---- helpers ----

func args(a ...string) (map[string]string, []string) {
	flags, pos, _ := parse(a)
	return flags, pos
}

// capture runs fn and returns what it printed on stdout.
func capture(t *testing.T, fn func()) string {
	old := os.Stdout
	r, w, _ := os.Pipe()
	os.Stdout = w
	done := make(chan string)
	go func() { b, _ := io.ReadAll(r); done <- string(b) }()
	fn()
	w.Close()
	os.Stdout = old
	return <-done
}

func exitCode(err error) int {
	if err == nil {
		return 0
	}
	if f, ok := err.(fail); ok {
		return f.code
	}
	return 1
}

func writeLocal(t *testing.T, dir, rel, s string) {
	p := filepath.Join(dir, filepath.FromSlash(rel))
	os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readLocal(dir, rel string) (string, bool) {
	b, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(rel)))
	return string(b), err == nil
}

// ---- commands against a mock list server ----

func TestFindPagesAndFormats(t *testing.T) {
	var queries []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/tags":
			reply(w, map[string]any{"tags": []map[string]any{{"id": "t1", "name": "Trip"}}})
		case "/api/v1/search":
			queries = append(queries, r.URL.RawQuery)
			if r.URL.Query().Get("cursor") == "" {
				reply(w, map[string]any{"items": []map[string]any{
					{"id": "1", "kind": "folder", "name": "Photos", "size": 0, "path": "Photos"},
					{"id": "2", "kind": "file", "name": "a.jpg", "size": 1234, "path": "Photos/a.jpg", "snippet": "see \u0001the\u0002\nbeach"},
				}, "nextCursor": "c2"})
			} else {
				reply(w, map[string]any{"items": []map[string]any{
					{"id": "3", "kind": "file", "name": "notes.txt", "size": 5, "owner": "Sam", "snippet": nil},
				}, "nextCursor": nil})
			}
		}
	}))
	defer srv.Close()
	t.Setenv("NIMBUS_CONFIG_DIR", t.TempDir())
	t.Setenv("NIMBUS_SERVER", srv.URL)
	t.Setenv("NIMBUS_TOKEN", "x")
	flags, pos := args("find", "beach", "--tag", "trip", "--type", "image", "--in", "name,text", "--snippet")
	out := capture(t, func() {
		if err := findCmd(flags, pos); err != nil {
			t.Fatal(err)
		}
	})
	want := "d\t-\tPhotos/\nf\t1234\tPhotos/a.jpg\n\tsee the beach\nf\t5\tshared:Sam/notes.txt\n"
	if out != want {
		t.Fatalf("got %q", out)
	}
	if len(queries) != 2 || !strings.Contains(queries[0], "tag=t1") || !strings.Contains(queries[0], "type=image") || !strings.Contains(queries[0], "found=name%2Ctext") || !strings.Contains(queries[1], "cursor=c2") {
		t.Fatalf("queries %v", queries)
	}
	// Neither a query nor a filter, a bad value, an unknown tag.
	for _, c := range []struct {
		a    []string
		code int
	}{{[]string{"find"}, 2}, {[]string{"find", "x", "--type", "movie"}, 2}, {[]string{"find", "x", "--tag", "nope"}, 1}} {
		flags, pos := args(c.a...)
		if err := findCmd(flags, pos); exitCode(err) != c.code {
			t.Errorf("%v: %v", c.a, err)
		}
	}
}

func TestTrashRestoreAmbiguityAndIds(t *testing.T) {
	var restored []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/trash":
			reply(w, map[string]any{"items": []map[string]any{
				{"id": "i1", "kind": "file", "name": "a.txt", "size": 1536, "trashedAt": "2026-11-02T10:00:00.000Z", "trashedFrom": "Docs/a.txt"},
				{"id": "i2", "kind": "folder", "name": "Old", "size": 0, "trashedAt": "2026-11-01T10:00:00.000Z", "trashedFrom": "Old"},
				{"id": "i3", "kind": "file", "name": "a.txt", "size": 2, "trashedAt": "2026-10-01T10:00:00.000Z", "trashedFrom": "docs/A.txt"},
			}, "nextCursor": nil})
		case "/api/v1/items/restore":
			var b struct{ Ids []string }
			_ = json.NewDecoder(r.Body).Decode(&b)
			restored = append(restored, b.Ids...)
			reply(w, map[string]any{})
		}
	}))
	defer srv.Close()
	t.Setenv("NIMBUS_CONFIG_DIR", t.TempDir())
	t.Setenv("NIMBUS_SERVER", srv.URL)
	t.Setenv("NIMBUS_TOKEN", "x")

	out := capture(t, func() { flags, pos := args("trash"); _ = trashCmd(flags, pos) })
	if out != "i1\tf\t1.5 KB\t2026-11-02T10:00:00.000Z\tDocs/a.txt\ni2\td\t-\t2026-11-01T10:00:00.000Z\tOld/\ni3\tf\t2 B\t2026-10-01T10:00:00.000Z\tdocs/A.txt\n" {
		t.Fatalf("list: %q", out)
	}
	// The same path twice (compared case-insensitively): exit 2, nothing restored.
	flags, pos := args("trash", "restore", "/docs/a.txt/", "Old")
	err := trashCmd(flags, pos)
	if exitCode(err) != 2 || len(restored) != 0 {
		t.Fatalf("want exit 2 and nothing restored: %v %v", err, restored)
	}
	// A missing target: exit 1, nothing restored (even though the other target exists).
	flags, pos = args("trash", "restore", "Old", "nothing/here")
	if err := trashCmd(flags, pos); exitCode(err) != 1 || len(restored) != 0 {
		t.Fatalf("got %v %v", err, restored)
	}
	// By id and by a unique path; lines follow the trash list's order.
	flags, pos = args("trash", "restore", "Old", "i1")
	out = capture(t, func() {
		if err := trashCmd(flags, pos); err != nil {
			t.Fatal(err)
		}
	})
	if out != "restored /Docs/a.txt\nrestored /Old\n" || strings.Join(restored, ",") != "i1,i2" {
		t.Fatalf("got %q %v", out, restored)
	}
	// rm without a terminal and without --yes refuses.
	pr, pw, _ := os.Pipe()
	oldIn := os.Stdin
	os.Stdin = pr
	defer func() { os.Stdin = oldIn; pw.Close() }()
	flags, pos = args("trash", "rm", "i1")
	if err := trashCmd(flags, pos); exitCode(err) != 2 {
		t.Fatalf("got %v", err)
	}
}

func TestDu(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/path":
			if r.URL.Query().Get("p") == "a.txt" {
				reply(w, map[string]any{"id": "f1", "kind": "file", "name": "a.txt", "size": 1})
				return
			}
			reply(w, map[string]any{"id": nil, "kind": "folder", "name": "", "size": 0})
		case "/api/v1/storage":
			reply(w, map[string]any{"folder": map[string]any{"bytes": 12582912 + 2048 + 2048, "items": []map[string]any{
				{"name": "b", "kind": "file", "size": 2048}, {"name": "Movies", "kind": "folder", "size": 12582912}, {"name": "a", "kind": "file", "size": 2048},
			}}, "usage": map[string]any{"used": 12884901888, "quota": 53687091200, "images": 3328, "videos": 0, "docs": 0, "other": 0, "vault": 0, "extra": 1073741824, "transfers": 0, "registry": 0, "registryQuota": nil}})
		}
	}))
	defer srv.Close()
	t.Setenv("NIMBUS_CONFIG_DIR", t.TempDir())
	t.Setenv("NIMBUS_SERVER", srv.URL)
	t.Setenv("NIMBUS_TOKEN", "x")
	flags, pos := args("du")
	out := capture(t, func() {
		if err := duCmd(flags, pos); err != nil {
			t.Fatal(err)
		}
	})
	if out != "12 MB\tMovies/\n2.0 KB\ta\n2.0 KB\tb\n12 MB\ttotal\n" {
		t.Fatalf("got %q", out)
	}
	flags, pos = args("du", "--bytes")
	out = capture(t, func() { _ = duCmd(flags, pos) })
	if out != "12582912\tMovies/\n2048\ta\n2048\tb\n12587008\ttotal\n" {
		t.Fatalf("got %q", out)
	}
	flags, pos = args("du", "a.txt")
	if err := duCmd(flags, pos); exitCode(err) != 2 {
		t.Fatalf("a file: %v", err)
	}
	flags, pos = args("quota")
	out = capture(t, func() {
		if err := quotaCmd(flags); err != nil {
			t.Fatal(err)
		}
	})
	if out != "used 12 GB of 50 GB (24%)\nimages\t3.3 KB\nvideos\t0 B\ndocs\t0 B\nother\t0 B\nvault\t0 B\nversions and trash\t1.0 GB\ntransfers\t0 B\n" {
		t.Fatalf("got %q", out)
	}
}

// ---- two-way sync against the fake server ----

func twoWay(t *testing.T, f *fakeNimbus, local string, extra ...string) (string, error) {
	flags, pos := args(append([]string{"sync", local, "Sync", "--two-way", "--device", "box"}, extra...)...)
	pairs, header, err := selectPairs(flags, pos)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := getCtx(flags)
	var rerr error
	out := capture(t, func() { rerr = runPairs(c, pairs, flags, header) })
	return out, rerr
}

func TestTwoWaySync(t *testing.T) {
	f := newFake(t)
	local := filepath.Join(t.TempDir(), "mine")
	os.MkdirAll(local, 0o755)
	writeLocal(t, local, "same.txt", "s")
	writeLocal(t, local, "a.txt", "a1")
	writeLocal(t, local, "b.txt", "b1")
	writeLocal(t, local, "c.txt", "c1")
	writeLocal(t, local, "sub/d.txt", "d1")
	writeLocal(t, local, ".nimbusignore", "*.tmp\n")
	writeLocal(t, local, "junk.tmp", "never")
	writeLocal(t, local, ".DS_Store", "never")
	f.put("Sync/s.txt", "from the server")
	f.put("Sync/e.tmp", "never")

	// First run: no state, so nothing is deleted; new files go both ways.
	out, err := twoWay(t, f, local)
	if err != nil {
		t.Fatalf("first run: %v\n%s", err, out)
	}
	for _, want := range []string{"created sub/ (server)\n", "uploaded a.txt (2)\n", "uploaded sub/d.txt (2)\n", "uploaded .nimbusignore (6)\n", "downloaded s.txt (15)\n", "6 uploaded, 1 downloaded, 0 trashed, 0 removed, 0 conflicts, 0 failed\n"} {
		if !strings.Contains(out, want) {
			t.Errorf("first run lacks %q in\n%s", want, out)
		}
	}
	if _, ok := f.get("Sync/junk.tmp"); ok {
		t.Error("an ignored file was uploaded")
	}
	if _, ok := f.get("Sync/.DS_Store"); ok {
		t.Error("a built-in ignored file was uploaded")
	}
	if got, _ := readLocal(local, "s.txt"); got != "from the server" {
		t.Errorf("s.txt: %q", got)
	}
	if _, ok := readLocal(local, "e.tmp"); ok {
		t.Error("an ignored remote file was downloaded")
	}
	// Nothing changed: nothing to do.
	if out, err := twoWay(t, f, local); err != nil || out != "0 uploaded, 0 downloaded, 0 trashed, 0 removed, 0 conflicts, 0 failed\n" {
		t.Fatalf("quiet run: %v %q", err, out)
	}

	// A conflict, a delete each way, a change each way.
	writeLocal(t, local, "a.txt", "a-local")
	f.put("Sync/a.txt", "a-server")
	os.Remove(filepath.Join(local, "b.txt"))
	f.mu.Lock()
	f.remove("Sync/c.txt")
	f.mu.Unlock()
	writeLocal(t, local, "same.txt", "s-new")
	f.put("Sync/s.txt", "server again")
	out, err = twoWay(t, f, local, "--dry-run")
	want := "would upload same.txt\nwould download s.txt\nwould conflict a.txt -> a (conflict, box).txt\nwould trash b.txt\nwould remove c.txt\ndry run: 1 to upload, 1 to download, 1 to trash, 1 to remove, 1 conflicts\n"
	sortedEqual := func(a, b string) bool {
		x, y := strings.Split(a, "\n"), strings.Split(b, "\n")
		sort.Strings(x)
		sort.Strings(y)
		return strings.Join(x, "\n") == strings.Join(y, "\n")
	}
	if err != nil || !sortedEqual(out, want) {
		t.Fatalf("dry run: %v\n%s", err, out)
	}
	if got, _ := readLocal(local, "a.txt"); got != "a-local" {
		t.Error("a dry run changed a file")
	}
	if _, ok := f.get("Sync/b.txt"); !ok {
		t.Error("a dry run trashed a file")
	}

	out, err = twoWay(t, f, local)
	if err != nil {
		t.Fatalf("run 2: %v\n%s", err, out)
	}
	for _, w := range []string{"conflict a.txt -> a (conflict, box).txt\n", "trashed b.txt\n", "removed c.txt (to sync trash)\n", "uploaded same.txt (5)\n", "downloaded s.txt (12)\n", "1 uploaded, 1 downloaded, 1 trashed, 1 removed, 1 conflicts, 0 failed\n"} {
		if !strings.Contains(out, w) {
			t.Errorf("run 2 lacks %q in\n%s", w, out)
		}
	}
	if got, _ := readLocal(local, "a.txt"); got != "a-server" {
		t.Errorf("a.txt now %q", got)
	}
	if got, _ := readLocal(local, "a (conflict, box).txt"); got != "a-local" {
		t.Errorf("conflict copy %q", got)
	}
	if got, _ := f.get("Sync/a (conflict, box).txt"); got != "a-local" {
		t.Errorf("server's conflict copy %q", got)
	}
	if _, ok := f.get("Sync/b.txt"); ok {
		t.Error("b.txt should be trashed on the server")
	}
	if _, ok := readLocal(local, "c.txt"); ok {
		t.Error("c.txt should be gone here")
	}
	trashed := 0
	filepath.Walk(filepath.Join(os.Getenv("XDG_DATA_HOME"), "nimbus", "sync-trash", "mine"), func(p string, info os.FileInfo, err error) error {
		if err == nil && !info.IsDir() && info.Name() == "c.txt" {
			trashed++
		}
		return nil
	})
	if trashed != 1 {
		t.Errorf("c.txt should be in the sync trash once, found %d", trashed)
	}
	if got, _ := f.get("Sync/same.txt"); got != "s-new" {
		t.Errorf("same.txt on the server: %q", got)
	}
	// The state file is private.
	es, _ := os.ReadDir(syncDir())
	for _, e := range es {
		if st, _ := e.Info(); st.Mode().Perm()&0o077 != 0 {
			t.Errorf("%s is %v", e.Name(), st.Mode().Perm())
		}
	}
	// And it settles: another run does nothing.
	if out, err := twoWay(t, f, local); err != nil || out != "0 uploaded, 0 downloaded, 0 trashed, 0 removed, 0 conflicts, 0 failed\n" {
		t.Fatalf("settled run: %v %q", err, out)
	}
}

func TestTwoWayMassDeleteGuardAndFolders(t *testing.T) {
	f := newFake(t)
	local := filepath.Join(t.TempDir(), "mine")
	for i := 0; i < 12; i++ {
		writeLocal(t, local, fmt.Sprintf("many/f%02d.txt", i), "x")
	}
	writeLocal(t, local, "keep.txt", "k")
	if out, err := twoWay(t, f, local); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if _, ok := f.get("Sync/many/f11.txt"); !ok {
		t.Fatal("not uploaded")
	}
	// The whole folder goes locally: one folder trash, but 12 files + folder is still one delete (the topmost),
	// so it isn't a mass delete. Delete every file but leave the folder: that is.
	for i := 0; i < 12; i++ {
		os.Remove(filepath.Join(local, "many", fmt.Sprintf("f%02d.txt", i)))
	}
	out, err := twoWay(t, f, local)
	if exitCode(err) != 1 || !strings.Contains(err.Error(), "This run would trash 12 on the server and remove 0 here (of 14 tracked). Check both folders, then run again with --force.") {
		t.Fatalf("want the guard: %v\n%s", err, out)
	}
	if !strings.Contains(out, "would trash many/f00.txt\n") {
		t.Errorf("the would lines come first: %q", out)
	}
	if _, ok := f.get("Sync/many/f00.txt"); !ok {
		t.Error("the guard must change nothing")
	}
	out, err = twoWay(t, f, local, "--force")
	if err != nil || !strings.Contains(out, "12 trashed") {
		t.Fatalf("forced: %v\n%s", err, out)
	}
	if _, ok := f.get("Sync/many/f00.txt"); ok {
		t.Error("--force should trash them")
	}

	// A folder deleted locally with everything in it: one `trashed many/` line, and the files are only forgotten.
	g := newFake(t)
	local2 := filepath.Join(t.TempDir(), "two")
	writeLocal(t, local2, "dir/a.txt", "1")
	writeLocal(t, local2, "dir/deep/b.txt", "2")
	writeLocal(t, local2, "x.txt", "x")
	if out, err := twoWay(t, g, local2); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	os.RemoveAll(filepath.Join(local2, "dir"))
	out, err = twoWay(t, g, local2)
	if err != nil || out != "trashed dir/\n0 uploaded, 0 downloaded, 1 trashed, 0 removed, 0 conflicts, 0 failed\n" {
		t.Fatalf("folder delete: %v\n%q", err, out)
	}
	if _, ok := g.get("Sync/dir/deep/b.txt"); ok {
		t.Error("the folder's files should be gone from the server")
	}
	// One file added inside on the server meanwhile: the folder stays, and comes back here.
	g.put("Sync/dir2/a.txt", "1")
	out, err = twoWay(t, g, local2)
	if err != nil || !strings.Contains(out, "created dir2/ (here)") || !strings.Contains(out, "downloaded dir2/a.txt (1)") {
		t.Fatalf("%v\n%q", err, out)
	}
	os.RemoveAll(filepath.Join(local2, "dir2"))
	g.put("Sync/dir2/new.txt", "n") // changed on the server since: the delete doesn't apply to it
	out, err = twoWay(t, g, local2)
	if err != nil || !strings.Contains(out, "created dir2/ (here)") || !strings.Contains(out, "downloaded dir2/new.txt (1)") || !strings.Contains(out, "trashed dir2/a.txt\n") {
		t.Fatalf("%v\n%q", err, out)
	}
	if _, ok := g.get("Sync/dir2/new.txt"); !ok {
		t.Error("a file the server gained must survive a local folder delete")
	}
	if _, ok := g.get("Sync/dir2/a.txt"); ok {
		t.Error("the file deleted here should be trashed")
	}
}

func TestTwoWayRefusesUnsafeServerPaths(t *testing.T) {
	f := newFake(t)
	local := filepath.Join(t.TempDir(), "mine")
	os.MkdirAll(local, 0o755)
	f.put("Sync/ok.txt", "ok")
	f.put("Sync/../../escape.txt", "bad")
	f.files["Sync/../escape2.txt"] = []byte("bad")
	out, err := twoWay(t, f, local)
	if exitCode(err) != 1 || !strings.Contains(out, "failed ../escape2.txt: unsafe path from the server") || !strings.Contains(out, "downloaded ok.txt (2)") {
		t.Fatalf("%v\n%s", err, out)
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(local), "escape2.txt")); err == nil {
		t.Fatal("a file escaped the folder")
	}
}

func TestLockRefusesALivePid(t *testing.T) {
	dir := t.TempDir()
	lock := filepath.Join(dir, "x.lock")
	os.WriteFile(lock, []byte(strconv.Itoa(os.Getppid())+"\n"), 0o600)
	if os.Getppid() > 1 {
		if _, err := lockPair(lock); exitCode(err) != 1 || !strings.Contains(err.Error(), "already syncing (pid ") {
			t.Fatalf("got %v", err)
		}
	}
	os.WriteFile(lock, []byte("2147483646\n"), 0o600) // not a live pid: taken over
	unlock, err := lockPair(lock)
	if err != nil {
		t.Fatal(err)
	}
	unlock()
	if _, err := os.Stat(lock); err == nil {
		t.Error("the lock should be released")
	}
}

// ---- one-way with ignores, saved pairs ----

func TestOneWayIgnoresAndPairs(t *testing.T) {
	f := newFake(t)
	local := filepath.Join(t.TempDir(), "src")
	writeLocal(t, local, "a.txt", "a")
	writeLocal(t, local, "skip/x.txt", "x")
	writeLocal(t, local, "Thumbs.db", "t")
	f.put("Dst/gone.txt", "g")
	f.put("Dst/skip/y.txt", "y") // ignored remotely too: not trashed
	flags, pos := args("sync", "add", local, "Dst", "--exclude", "skip/", "--exclude", "*.bak", "--name", "src1")
	out := capture(t, func() {
		if err := syncCmd(flags, pos); err != nil {
			t.Fatal(err)
		}
	})
	if out != "added src1: "+local+" -> /Dst (one-way)\n" {
		t.Fatalf("got %q", out)
	}
	if err := syncCmd(flags, pos); exitCode(err) != 2 {
		t.Fatalf("a taken name: %v", err)
	}
	flags, pos = args("sync")
	out = capture(t, func() {
		if err := syncCmd(flags, pos); err != nil {
			t.Fatal(err)
		}
	})
	if out != "== src1\ntrashed /Dst/gone.txt\nuploaded Dst/a.txt (1)\n1 uploaded, 1 trashed, 0 failed\n" {
		t.Fatalf("got %q", out)
	}
	if _, ok := f.get("Dst/skip/y.txt"); !ok {
		t.Error("an ignored remote file must stay")
	}
	if _, ok := f.get("Dst/Thumbs.db"); ok {
		t.Error("built-in ignore")
	}
	flags, pos = args("sync", "list")
	out = capture(t, func() { _ = syncCmd(flags, pos) })
	if !strings.HasPrefix(out, "src1\tone-way\t"+local+"\t/Dst\t20") || !strings.HasSuffix(out, "Z ok\n") {
		t.Fatalf("list: %q", out)
	}
	flags, pos = args("sync", "remove", "src1")
	out = capture(t, func() { _ = syncCmd(flags, pos) })
	if out != "removed src1\n" || len(loadPairs()) != 0 {
		t.Fatalf("remove: %q", out)
	}
	if es, _ := os.ReadDir(syncDir()); len(es) != 1 { // only pairs.json is left
		t.Errorf("state files left: %v", es)
	}
	flags, pos = args("sync")
	if err := syncCmd(flags, pos); exitCode(err) != 2 {
		t.Fatalf("no pairs: %v", err)
	}
}

func TestUploadFromStdin(t *testing.T) {
	f := newFake(t)
	pr, pw, _ := os.Pipe()
	pw.WriteString("hello")
	pw.Close()
	old := os.Stdin
	os.Stdin = pr
	defer func() { os.Stdin = old }()
	flags, pos := args("upload", "-", "--name", "n.txt", "--to", "D")
	out := capture(t, func() {
		if err := uploadCmd(flags, pos); err != nil {
			t.Fatal(err)
		}
	})
	if out != "uploaded D/n.txt (5)\n1 uploaded, 0 skipped, 0 failed\n" {
		t.Fatalf("got %q", out)
	}
	if got, _ := f.get("D/n.txt"); got != "hello" {
		t.Fatalf("server has %q", got)
	}
	for _, bad := range [][]string{{"upload", "-"}, {"upload", "-", "--name", "x", "--photos"}, {"upload", "-", "b.txt", "--name", "x"}} {
		flags, pos := args(bad...)
		if err := uploadCmd(flags, pos); exitCode(err) != 2 {
			t.Errorf("%v: %v", bad, err)
		}
	}
	// cat and download --version
	f.put("D/n.txt", "hello")
	flags, pos = args("download", "D/n.txt", filepath.Join(t.TempDir(), "x.txt"))
	if err := downloadCmd(flags, pos); err != nil && exitCode(err) != 0 {
		t.Fatal(err)
	}
}

func TestLinkVersionsAndTransferLists(t *testing.T) {
	var calls []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.Method+" "+r.URL.Path)
		switch {
		case r.URL.Path == "/api/v1/path":
			reply(w, map[string]any{"id": "f1", "kind": "file", "name": "a.txt", "size": 3})
		case r.Method == "POST" && r.URL.Path == "/api/v1/items/f1/links":
			var b map[string]any
			_ = json.NewDecoder(r.Body).Decode(&b)
			if b["password"] != "pw" || b["name"] != "Team" {
				t.Errorf("body %v", b)
			}
			reply(w, map[string]any{"id": "L1"})
		case r.Method == "PATCH" && r.URL.Path == "/api/v1/links/L1":
			var b map[string]any
			_ = json.NewDecoder(r.Body).Decode(&b)
			if b["allowDownload"] != false || b["expiresAt"] == nil {
				t.Errorf("patch %v", b)
			}
			reply(w, map[string]any{})
		case r.URL.Path == "/api/v1/items/f1/shares":
			reply(w, map[string]any{"links": []map[string]any{
				{"id": "L0", "token": "old", "name": "", "expiresAt": nil, "hasPassword": false, "allowView": true, "allowDownload": true, "allowUpload": false, "viewCount": 2, "downloadCount": 1},
				{"id": "L1", "token": "tok1", "name": "Team", "expiresAt": "2026-12-01T00:00:00.000Z", "hasPassword": true, "allowView": true, "allowDownload": false, "allowUpload": true, "viewCount": 0, "downloadCount": 0},
			}})
		case r.URL.Path == "/api/v1/items/f1/versions":
			reply(w, map[string]any{"versions": []map[string]any{
				{"id": "vid3", "number": 3, "size": 30, "createdAt": "2026-11-03T00:00:00.000Z", "uploadedBy": "Ann", "note": "final", "keep": true, "current": true},
				{"id": "vid2", "number": 2, "size": 20, "createdAt": "2026-11-02T00:00:00.000Z", "uploadedBy": nil, "note": nil, "keep": false, "current": false},
			}})
		case r.Method == "POST" && r.URL.Path == "/api/v1/versions/vid2/current":
			reply(w, map[string]any{})
		case r.URL.Path == "/api/v1/transfers":
			reply(w, map[string]any{"transfers": []map[string]any{{"id": "T1", "title": nil, "status": "active", "fileCount": 2, "bytes": 2048, "downloads": 1, "expiresAt": "2026-12-01T00:00:00.000Z"}}, "options": map[string]any{"enabled": true, "maxDays": 30, "email": false}})
		default:
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	t.Setenv("NIMBUS_CONFIG_DIR", t.TempDir())
	t.Setenv("NIMBUS_SERVER", srv.URL)
	t.Setenv("NIMBUS_TOKEN", "x")
	run := func(a ...string) string {
		flags, pos := args(a...)
		var err error
		out := capture(t, func() {
			switch pos[0] {
			case "link":
				err = linkCmd(flags, pos)
			case "versions":
				err = versionsCmd(flags, pos)
			case "transfer":
				err = transferCmd(flags, pos)
			}
		})
		if err != nil {
			t.Fatalf("%v: %v", a, err)
		}
		return out
	}
	if got := run("link", "a.txt", "--name", "Team", "--password=pw", "--expires", "7d", "--no-download"); got != srv.URL+"/s/tok1\n" {
		t.Errorf("link: %q", got)
	}
	want := "L0\t" + srv.URL + "/s/old\t2\t1\tnever\tview,download\t\nL1\t" + srv.URL + "/s/tok1\t0\t0\t2026-12-01T00:00:00.000Z\tview,upload,password\tTeam\n"
	if got := run("link", "list", "a.txt"); got != want {
		t.Errorf("link list: %q", got)
	}
	if got := run("versions", "a.txt"); got != "v3\tvid3\t30\t2026-11-03T00:00:00.000Z\tAnn\tcurrent,keep\tfinal\nv2\tvid2\t20\t2026-11-02T00:00:00.000Z\t-\t-\t\n" {
		t.Errorf("versions: %q", got)
	}
	if got := run("versions", "restore", "a.txt", "v2"); got != "restored /a.txt to v2\n" {
		t.Errorf("restore: %q", got)
	}
	if got := run("transfer", "list"); got != "T1\tactive\t2\t2048\t1\t2026-12-01T00:00:00.000Z\t\n" {
		t.Errorf("transfer list: %q", got)
	}
	flags, pos := args("versions", "a.txt", "v9")
	_ = flags
	flags, pos = args("versions", "restore", "a.txt", "v9")
	if err := versionsCmd(flags, pos); exitCode(err) != 1 || err.Error() != "/a.txt has no version v9." {
		t.Errorf("no such version: %v", err)
	}
	// transfer: needs --to or --link; email isn't set up on this server; days over the cap.
	flags, pos = args("transfer", "x")
	if err := transferCmd(flags, pos); exitCode(err) != 2 {
		t.Errorf("no --to/--link: %v", err)
	}
	flags, pos = args("transfer", "x", "--to", "a@b.c")
	if err := transferCmd(flags, pos); exitCode(err) != 1 || err.Error() != "This server can't send email; use --link." {
		t.Errorf("no email: %v", err)
	}
	flags, pos = args("transfer", "x", "--link", "--days", "31")
	if err := transferCmd(flags, pos); exitCode(err) != 2 || err.Error() != "This server keeps transfers up to 30 days." {
		t.Errorf("days: %v", err)
	}
}

func TestTwoWayClashLeavesEverythingBelowAlone(t *testing.T) {
	f := newFake(t)
	local := filepath.Join(t.TempDir(), "mine")
	writeLocal(t, local, "notes/a.md", "a")
	writeLocal(t, local, "keep.txt", "k")
	if out, err := twoWay(t, f, local); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	os.RemoveAll(filepath.Join(local, "notes"))
	writeLocal(t, local, "notes", "now a file")
	out, err := twoWay(t, f, local)
	if exitCode(err) != 1 || out != "failed notes: a file on one side and a folder on the other\n0 uploaded, 0 downloaded, 0 trashed, 0 removed, 0 conflicts, 1 failed\n" {
		t.Fatalf("%v\n%q", err, out)
	}
	if _, ok := f.get("Sync/notes/a.md"); !ok {
		t.Error("the server copy below the clash must stay")
	}
}

func TestLockTakeoverAndFreshEmptyLock(t *testing.T) {
	lock := filepath.Join(t.TempDir(), "x.lock")
	os.WriteFile(lock, nil, 0o600) // just created, pid not written yet
	if _, err := lockPair(lock); exitCode(err) != 1 {
		t.Fatalf("a fresh empty lock must refuse: %v", err)
	}
	old := time.Now().Add(-time.Minute)
	os.Chtimes(lock, old, old)
	unlock, err := lockPair(lock)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(lock); strings.TrimSpace(string(b)) != strconv.Itoa(os.Getpid()) {
		t.Errorf("lock holds %q", b)
	}
	unlock()
}

func TestSyncAddRootNeedsForceThenRunsWithout(t *testing.T) {
	f := newFake(t)
	local := filepath.Join(t.TempDir(), "mine")
	writeLocal(t, local, "a.txt", "a")
	flags, pos := args("sync", "add", local, "/", "--two-way", "--name", "all")
	if err := syncAdd(flags, pos); exitCode(err) != 2 || !strings.Contains(err.Error(), "That would sync the whole of My files. Name") {
		t.Fatalf("got %v", err)
	}
	flags, pos = args("sync", "add", local, "/", "--two-way", "--name", "all", "--force")
	capture(t, func() {
		if err := syncAdd(flags, pos); err != nil {
			t.Fatal(err)
		}
	})
	if ps := loadPairs(); len(ps) != 1 || !ps[0].Root {
		t.Fatalf("pairs %+v", ps)
	}
	flags, pos = args("sync", "all")
	pairs, header, _ := selectPairs(flags, pos)
	c, _ := getCtx(flags)
	var rerr error
	capture(t, func() { rerr = runPairs(c, pairs, flags, header) })
	if rerr != nil {
		t.Fatalf("a saved root pair runs without --force: %v", rerr)
	}
	if _, ok := f.get("a.txt"); !ok {
		t.Error("not uploaded")
	}
}
