package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// ---- SyncRulesTest.kt, case by case ("" is Kotlin's null) ----

func d(l, r, b string) syncKind { return decide(l, r, b, true) }

func TestDecide(t *testing.T) {
	cases := []struct {
		name    string
		l, r, b string
		two     bool
		want    syncKind
	}{
		{"nothing changed", "a", "a", "a", true, kNoop},
		{"nothing at all", "", "", "", true, kNoop},
		{"upload on change", "b", "a", "a", true, kUpload},
		{"download on change", "a", "b", "a", true, kDownload},
		{"new here", "a", "", "", true, kUpload},
		{"new there", "", "a", "", true, kDownload},
		{"both changed", "b", "c", "a", true, kConflict},
		{"both new and different", "b", "c", "", true, kConflict},
		{"both changed alike", "b", "b", "a", true, kAdopt},
		{"both new alike", "b", "b", "", true, kAdopt},
		{"delete remote", "", "a", "a", true, kDeleteRemote},
		{"delete local", "a", "", "a", true, kDeleteLocal},
		{"forget", "", "", "a", true, kForget},
		{"change beats delete there", "", "b", "a", true, kDownload},
		{"change beats delete here", "b", "", "a", true, kUpload},
		{"one-way new", "a", "", "", false, kUpload},
		{"one-way changed", "b", "a", "a", false, kUpload},
		{"one-way unchanged", "a", "", "a", false, kNoop},
		{"one-way deleted here keeps the backup", "", "a", "a", false, kNoop},
		{"one-way gone both", "", "", "a", false, kNoop},
	}
	for _, c := range cases {
		if got := decide(c.l, c.r, c.b, c.two); got != c.want {
			t.Errorf("%s: got %v want %v", c.name, got, c.want)
		}
	}
}

func TestConflictPath(t *testing.T) {
	none := map[string]bool{}
	cases := []struct{ path, dev, want string }{
		{"docs/report.docx", "Pixel 8", "docs/report (conflict, Pixel 8).docx"},
		{"notes", "Pixel 8", "notes (conflict, Pixel 8)"},
		{".env", "Pixel 8", ".env (conflict, Pixel 8)"},
		{"a.tar.gz", "Pixel 8", "a.tar (conflict, Pixel 8).gz"},
		{"a.txt", "a/b", "a (conflict, a_b).txt"},
		{"a.txt", " ", "a (conflict, computer).txt"}, // blank device: "phone" in Android, "computer" here
		{"a.txt", "", "a (conflict, computer).txt"},
		{"a.txt", strings.Repeat("x", 50), "a (conflict, " + strings.Repeat("x", 40) + ").txt"},
	}
	for _, c := range cases {
		if got := conflictPath(c.path, c.dev, none); got != c.want {
			t.Errorf("%s/%q: got %q want %q", c.path, c.dev, got, c.want)
		}
	}
	taken := map[string]bool{"a (conflict, p).txt": true}
	if got := conflictPath("a.txt", "p", taken); got != "a (conflict, p, 2).txt" {
		t.Error(got)
	}
	taken["a (conflict, p, 2).txt"] = true
	if got := conflictPath("a.txt", "p", taken); got != "a (conflict, p, 3).txt" {
		t.Error(got)
	}
	if got := conflictPath("A.txt", "p", map[string]bool{"a (conflict, p).txt": true}); got != "A (conflict, p, 2).txt" {
		t.Error(got)
	}
}

func TestPlan(t *testing.T) {
	got := plan(
		map[string]string{"same": "1", "new": "1", "both": "L", "gone-remote": "1"},
		map[string]string{"same": "1", "both": "R", "added": "1", "gone-local": "1"},
		map[string]string{"same": "1", "both": "0", "gone-remote": "1", "gone-local": "1"},
		true, "Pixel", nil)
	want := []syncAction{
		{"added", kDownload, ""}, {"both", kConflict, "both (conflict, Pixel)"}, {"gone-local", kDeleteRemote, ""},
		{"gone-remote", kDeleteLocal, ""}, {"new", kUpload, ""},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
	// A conflict name never lands on an existing file.
	got = plan(map[string]string{"a.txt": "L"}, map[string]string{"a.txt": "R", "a (conflict, P).txt": "x"}, map[string]string{"a.txt": "0"}, true, "P", nil)
	for _, a := range got {
		if a.kind == kConflict && a.conflictPath != "a (conflict, P, 2).txt" {
			t.Fatal(a.conflictPath)
		}
	}
	// A leftover part file means the local copy is replaced, not uploaded.
	got = plan(map[string]string{"a": "cut"}, map[string]string{"a": "R"}, map[string]string{"a": "R"}, true, "P", map[string]bool{"a": true})
	if !reflect.DeepEqual(got, []syncAction{{"a", kDownload, ""}}) {
		t.Fatal(got)
	}
}

func TestMassDelete(t *testing.T) {
	del := func(n int, k syncKind) (out []syncAction) {
		for i := 0; i < n; i++ {
			out = append(out, syncAction{kind: k})
		}
		return
	}
	cases := []struct {
		acts    []syncAction
		tracked int
		want    bool
	}{
		{del(10, kDeleteRemote), 12, false},
		{del(11, kDeleteRemote), 12, true},
		{del(60, kDeleteLocal), 120, false},
		{del(61, kDeleteLocal), 120, true},
		{append(del(5, kDeleteLocal), del(5, kDeleteRemote)...), 10, false},
	}
	for i, c := range cases {
		if got := massDelete(c.acts, c.tracked); got != c.want {
			t.Errorf("case %d: got %v", i, got)
		}
	}
}

func TestFoldDeletes(t *testing.T) {
	// The server lost folder d and its files: one folder trash on the server's behalf... here: local gone, remote has.
	local := map[string]string{}
	remote := map[string]string{"d": "/", "d/a": "1", "d/sub": "/", "d/sub/b": "2", "e": "/", "e/x": "3"}
	base := map[string]string{"d": "/", "d/a": "1", "d/sub": "/", "d/sub/b": "2", "e": "/", "e/x": "3"}
	acts := plan(local, remote, base, true, "h", nil)
	// e/x changed on the server meanwhile: the change beats the delete, so e stays.
	remote["e/x"] = "4"
	acts = plan(local, remote, base, true, "h", nil)
	out, covered := foldDeletes(acts, local, remote, base)
	kinds := map[string]syncKind{}
	for _, a := range out {
		kinds[a.path] = a.kind
	}
	if kinds["d"] != kDeleteRemote || kinds["e"] != kDownload || kinds["e/x"] != kDownload {
		t.Fatalf("got %v", kinds)
	}
	for _, p := range []string{"d/a", "d/sub", "d/sub/b"} {
		if !covered[p] {
			t.Errorf("%s should be covered", p)
		}
	}
	if covered["d"] || covered["e"] {
		t.Error("the top folder isn't covered")
	}
	// A nested folder that is kept keeps its parents too.
	remote["d/sub/b"] = "9"
	out, covered = foldDeletes(plan(local, remote, base, true, "h", nil), local, remote, base)
	kinds = map[string]syncKind{}
	for _, a := range out {
		kinds[a.path] = a.kind
	}
	if kinds["d"] != kDownload || kinds["d/sub"] != kDownload || kinds["d/a"] != kDeleteRemote || covered["d/a"] {
		t.Fatalf("got %v %v", kinds, covered)
	}
}

// ---- sizes, durations ----

func TestHumanSize(t *testing.T) {
	cases := map[int64]string{
		0: "0 B", 512: "512 B", 1023: "1023 B", 1024: "1.0 KB", 1536: "1.5 KB", 1280: "1.3 KB", // halves round up like toFixed
		10240: "10 KB", 10752: "11 KB", 1048575: "1024 KB", 12 * 1048576: "12 MB", 1572864: "1.5 MB",
		10630044058: "9.9 GB", 1 << 40: "1.0 TB", 5 << 50: "5120 TB", 3300 * 1048576: "3.2 GB",
	}
	for n, want := range cases {
		if got := humanSize(n); got != want {
			t.Errorf("%d: got %q want %q", n, got, want)
		}
	}
	if got := sizeStr(map[string]string{"bytes": "true"}, 1536); got != "1536" {
		t.Error(got)
	}
}

func TestParseDuration(t *testing.T) {
	ok := map[string]time.Duration{"90m": 90 * time.Minute, "12h": 12 * time.Hour, "7d": 7 * 24 * time.Hour, "5": 5 * time.Hour, "0m": 0}
	for in, want := range ok {
		if got, err := parseDuration("expires", in); err != nil || got != want {
			t.Errorf("%s: %v %v", in, got, err)
		}
	}
	for _, bad := range []string{"", "1.5h", "d", "-1h", "7 d", "7w", "99999999999999999999d"} {
		_, err := parseDuration("since", bad)
		f, isFail := err.(fail)
		if !isFail || f.code != 2 || f.msg != "--since is like 90m, 12h or 7d." {
			t.Errorf("%q: %v", bad, err)
		}
	}
}

// ---- ignore ----

func TestIgnorer(t *testing.T) {
	g := newIgnorer("# comment", "", "build/", "*.log", "/root.txt", "docs/*.tmp", "**/cache", "src/**/gen", "!keep.log", "a?c")
	cases := []struct {
		path  string
		isDir bool
		want  bool
	}{
		{".DS_Store", false, true}, {"x/Thumbs.db", false, true}, {"desktop.ini", false, true}, {"a.nimbus-part", false, true},
		{"~$doc.docx", false, true}, {".~lock.a.odt#", false, true}, {"x/y.swp", false, true}, {".nimbus-sync-trash", true, true},
		{".nimbus-sync-trash", false, false}, // trailing slash: folders only
		{"build", true, true}, {"build", false, false}, {"src/build", true, true}, {"build/out.o", false, true},
		{"x.log", false, true}, {"d/x.log", false, true}, {"keep.log", false, false}, {"d/keep.log", false, false},
		{"root.txt", false, true}, {"d/root.txt", false, false},
		{"docs/a.tmp", false, true}, {"docs/sub/a.tmp", false, false}, {"x/docs/a.tmp", false, false},
		{"cache", true, true}, {"a/b/cache", true, true},
		{"src/gen", true, true}, {"src/a/b/gen", false, true}, {"other/gen", false, false},
		{"abc", false, true}, {"a/c", false, false}, {"abbc", false, false},
		{"readme.md", false, false},
	}
	for _, c := range cases {
		if got := g.ignored(c.path, c.isDir); got != c.want {
			t.Errorf("%s dir=%v: got %v want %v", c.path, c.isDir, got, c.want)
		}
	}
	// An ignored folder hides everything under it, even a ! line.
	g2 := newIgnorer("out/", "!out/keep.txt")
	if !g2.ignored("out/keep.txt", false) {
		t.Error("a ! line can't bring back a file in an ignored folder")
	}
	// The last matching line wins.
	g3 := newIgnorer("*.txt", "!a.txt", "a.txt")
	if !g3.ignored("a.txt", false) {
		t.Error("last line should win")
	}
}

func TestDockerIgnore(t *testing.T) {
	di := newDockerIgnore("node_modules\n*.md\n!README.md\n**/*.test.js\n# c\n\nsrc/tmp?\n")
	cases := map[string]bool{
		"node_modules": true, "node_modules/x/y.js": true, "a.md": true, "README.md": false, "docs/a.md": false,
		"a.test.js": true, "src/b/a.test.js": true, "src/tmp1": true, "src/tmp12": false, "Dockerfile": false, "main.go": false,
	}
	for p, want := range cases {
		if got := di.ignored(p); got != want {
			t.Errorf("%s: got %v want %v", p, got, want)
		}
	}
	di = newDockerIgnore("*\n")
	if di.ignored("Dockerfile") || di.ignored(".dockerignore") || !di.ignored("a") {
		t.Error("Dockerfile and .dockerignore are always sent")
	}
}

func TestValidRel(t *testing.T) {
	for _, ok := range []string{"a", "a/b", "a b/c.txt", ".hidden", "ab:c", "1:x"} {
		if !validRel(ok) {
			t.Errorf("%q should be fine", ok)
		}
	}
	for _, bad := range []string{"", "/etc/passwd", "../x", "a/../../x", "a/./b", "a//b", "a/..", `a\b`, "C:/x", "a:b", "a\x00b"} {
		if validRel(bad) {
			t.Errorf("%q should be refused", bad)
		}
	}
}

func TestSafeLocalRefusesLinks(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Skip("no symlinks here")
	}
	if _, err := safeLocal(root, "link/x"); err == nil {
		t.Error("a path through a link must be refused")
	}
	if p, err := safeLocal(root, "a/b"); err != nil || p != filepath.Join(root, "a", "b") {
		t.Error(p, err)
	}
	if _, err := safeLocal(root, "../x"); err == nil {
		t.Error(".. must be refused")
	}
}

// ---- registry build ----

func TestBuildArgs(t *testing.T) {
	o, err := buildArgs([]string{"dir", "-t", "me/app:1.0", "-t", "me/app", "--platform", "linux/amd64,linux/arm64", "--build-arg=K=V", "--build-arg", "A=B", "-f", "Dockerfile.x", "--token", "NMCRabc"})
	if err != nil {
		t.Fatal(err)
	}
	if o.dir != "dir" || !reflect.DeepEqual(o.tags, []string{"me/app:1.0", "me/app"}) || !reflect.DeepEqual(o.platforms, []string{"linux/amd64", "linux/arm64"}) ||
		!reflect.DeepEqual(o.args, []string{"K=V", "A=B"}) || o.file != "Dockerfile.x" || o.token != "NMCRabc" {
		t.Fatalf("got %+v", o)
	}
	if _, err := buildArgs([]string{"--nope"}); err == nil {
		t.Error("unknown option")
	}
	if o, _ := buildArgs([]string{"tag"}); o.dir != "tag" { // a folder named like a flag is a folder
		t.Errorf("got %+v", o)
	}
	for in, want := range map[string][]string{"me/app": {"me/app", ""}, "me/app:2": {"me/app", "2"}} {
		m := tagRE.FindStringSubmatch(in)
		if m == nil || m[1] != want[0] || m[2] != want[1] {
			t.Errorf("%s: %v", in, m)
		}
	}
	if tagRE.MatchString("justname") || tagRE.MatchString("a/b:c:d") {
		t.Error("bad tags must not match")
	}
}

func TestPackTar(t *testing.T) {
	dir := t.TempDir()
	long := strings.Repeat("deep/", 30) + "file.txt" // over 100 characters: PAX header
	write := func(p, s string) {
		p = filepath.Join(dir, filepath.FromSlash(p))
		os.MkdirAll(filepath.Dir(p), 0o755)
		os.WriteFile(p, []byte(s), 0o644)
	}
	write("Dockerfile", "FROM scratch\n")
	write(".dockerignore", "*.md\nsecret\n")
	write("a.md", "ignored")
	write("secret/key", "ignored")
	write("src/main.go", "package main")
	write(long, "long")
	files, err := buildFiles(dir, "Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	var buf bytes.Buffer
	if err := packTar(files, &buf); err != nil {
		t.Fatal(err)
	}
	gz, err := gzip.NewReader(&buf)
	if err != nil {
		t.Fatal(err)
	}
	tr := tar.NewReader(gz)
	got := map[string]string{}
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(tr)
		got[h.Name] = string(b)
	}
	want := map[string]string{"Dockerfile": "FROM scratch\n", ".dockerignore": "*.md\nsecret\n", "src/main.go": "package main", long: "long"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v", got)
	}
}

// ---- service files ----

func TestServiceFiles(t *testing.T) {
	u := systemdUnit("/usr/local/bin/nimbus", "")
	for _, want := range []string{"[Unit]\nDescription=Nimbus sync\nAfter=network-online.target", "ExecStart=/usr/local/bin/nimbus sync --watch\nRestart=on-failure\nRestartSec=30", "WantedBy=default.target"} {
		if !strings.Contains(u, want) {
			t.Errorf("missing %q in\n%s", want, u)
		}
	}
	if strings.Contains(u, "Environment=") {
		t.Error("no Environment line without a config dir")
	}
	u = systemdUnit(`/opt/my "apps"/100%/nimbus`, "/home/me/my cfg")
	if !strings.Contains(u, `ExecStart="/opt/my \"apps\"/100%%/nimbus" sync --watch`) || !strings.Contains(u, `Environment="NIMBUS_CONFIG_DIR=/home/me/my cfg"`) {
		t.Errorf("got\n%s", u)
	}
	p := launchdPlist("/Applications/a&b/nimbus", "", "/tmp/x.log")
	if !strings.Contains(p, "<string>/Applications/a&amp;b/nimbus</string><string>sync</string><string>--watch</string>") || !strings.Contains(p, "<key>KeepAlive</key><true/>") {
		t.Errorf("got\n%s", p)
	}
}
