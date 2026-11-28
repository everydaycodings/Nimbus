// sync: saved pairs, ignore rules, two-way sync with its state, lock and sync trash, and --watch.
// Same behaviour as the Node and bash clients; see ../cli/CONTRACT.md "Sync, both ways".
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// stopSync is set by SIGTERM/Ctrl-C in --watch: the run in progress finishes its current actions and stops.
var stopSync atomic.Bool

type pairSpec struct {
	Name    string   `json:"name"`
	Local   string   `json:"local"`
	Remote  string   `json:"remote"`
	TwoWay  bool     `json:"twoWay"`
	Exclude []string `json:"exclude"`
	Device  string   `json:"device,omitempty"`
	Root    bool     `json:"root,omitempty"` // saved with --force on the whole of My files
}

func syncDir() string { return filepath.Join(configDir(), "sync") }

func loadPairs() []pairSpec {
	var f struct{ Pairs []pairSpec }
	readJSON(filepath.Join(syncDir(), "pairs.json"), &f)
	return f.Pairs
}

func savePairs(ps []pairSpec) error {
	if ps == nil {
		ps = []pairSpec{}
	}
	if err := os.MkdirAll(syncDir(), 0o700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(map[string]any{"pairs": ps}, "", "  ")
	return writeAtomic(filepath.Join(syncDir(), "pairs.json"), string(b)+"\n")
}

// .nimbusignore in the local folder, then the pair's --exclude patterns; built-ins first.
func pairIgnorer(p pairSpec) *ignorer {
	var lines []string
	if b, err := os.ReadFile(filepath.Join(p.Local, ".nimbusignore")); err == nil {
		lines = strings.Split(string(b), "\n")
	}
	return newIgnorer(append(lines, p.Exclude...)...)
}

// ---- state and lock ----

type stEntry struct {
	Kind  string `json:"kind"`
	Sha   string `json:"sha"`
	Size  int64  `json:"size"`
	Mtime int64  `json:"mtime"`
}

type stLast struct {
	At     string `json:"at"`
	Failed int    `json:"failed"`
}

// What both sides agreed at the end of the last action on each path (and the local hash cache: a file whose
// size and mtime match is not rehashed). Saved after actions (at most every 250 ms, and at the end); a crash loses
// little, and what it loses is found again as ADOPT or FORGET.
type syncState struct {
	mu       sync.Mutex
	file     string
	lastSave time.Time
	dirty    bool
	readOnly bool               // a dry run: nothing is written
	Version  int                `json:"version"`
	Server   string             `json:"server"`
	Email    string             `json:"email"`
	Local    string             `json:"local"`
	Remote   string             `json:"remote"`
	Base     map[string]stEntry `json:"base"`
	Last     stLast             `json:"last"`
}

func stateID(server, email, local, remote string) string {
	sum := sha256.Sum256([]byte(server + "\n" + email + "\n" + local + "\n" + remote))
	return hex.EncodeToString(sum[:])
}

func loadState(id, server, email, local, remote string) *syncState {
	s := &syncState{file: filepath.Join(syncDir(), id+".json")}
	readJSON(s.file, s)
	s.Version, s.Server, s.Email, s.Local, s.Remote = 1, server, email, local, remote
	if s.Base == nil {
		s.Base = map[string]stEntry{}
	}
	return s
}

func (s *syncState) save() {
	if s.readOnly {
		return
	}
	_ = os.MkdirAll(syncDir(), 0o700)
	b, _ := json.Marshal(s)
	_ = writeAtomic(s.file, string(b))
	s.lastSave, s.dirty = time.Now(), false
}

func (s *syncState) touch() {
	if time.Since(s.lastSave) > 250*time.Millisecond {
		s.save()
	} else {
		s.dirty = true
	}
}

func (s *syncState) set(path string, e stEntry) {
	s.mu.Lock()
	s.Base[path] = e
	s.touch()
	s.mu.Unlock()
}

// forget drops a path and everything under it.
func (s *syncState) forget(path string, below bool) {
	s.mu.Lock()
	delete(s.Base, path)
	if below {
		for k := range s.Base {
			if strings.HasPrefix(k, path+"/") {
				delete(s.Base, k)
			}
		}
	}
	s.touch()
	s.mu.Unlock()
}

func (s *syncState) finish(failed int) {
	s.mu.Lock()
	s.Last = stLast{time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), failed}
	s.save()
	s.mu.Unlock()
}

// lockPair: STATEID.lock holds our pid. A live pid refuses; a dead pid's lock is taken over atomically
// (own pid to a temp file, renamed over the lock only while it still holds the same dead pid).
func lockPair(file string) (func(), error) {
	_ = os.MkdirAll(filepath.Dir(file), 0o700)
	me := fmt.Sprintf("%d\n", os.Getpid())
	release := func() { os.Remove(file) }
	for try := 0; try < 5; try++ {
		f, err := os.OpenFile(file, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err == nil {
			f.WriteString(me)
			f.Close()
			return release, nil
		}
		if !os.IsExist(err) {
			return nil, failf(1, "%v", err)
		}
		old, rerr := os.ReadFile(file)
		if rerr != nil {
			continue // vanished: try the create again
		}
		pid, _ := strconv.Atoi(strings.TrimSpace(string(old)))
		if pid > 0 && pid != os.Getpid() && pidAlive(pid) {
			return nil, failf(1, "This folder is already syncing (pid %d).", pid)
		}
		if pid <= 0 { // a writer may be between create and write
			if fi, e := os.Stat(file); e == nil && time.Since(fi.ModTime()) < 5*time.Second {
				return nil, failf(1, "This folder is already syncing.")
			}
		}
		tmp := fmt.Sprintf("%s.%d.tmp", file, os.Getpid())
		if err := os.WriteFile(tmp, []byte(me), 0o600); err != nil {
			return nil, failf(1, "%v", err)
		}
		if cur, _ := os.ReadFile(file); string(cur) != string(old) {
			os.Remove(tmp)
			continue
		}
		if err := os.Rename(tmp, file); err != nil {
			os.Remove(tmp)
			continue
		}
		if cur, _ := os.ReadFile(file); string(cur) == me {
			return release, nil
		}
	}
	return nil, failf(1, "This folder is already syncing.")
}

func whoamiEmail(c ctx) (string, error) {
	_, b, _, err := call(c, "GET", "/whoami", nil, true, nil)
	if err != nil {
		return "", err
	}
	var w struct{ Email string }
	_ = json.Unmarshal(b, &w)
	return w.Email, nil
}

func pairStateID(c ctx, p pairSpec) (id, email string, err error) {
	if email, err = whoamiEmail(c); err != nil {
		return
	}
	return stateID(c.server, email, p.Local, p.Remote), email, nil
}

// syncTrashRoot: where two-way sync moves files the server deleted.
func syncTrashRoot() string {
	home, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "windows":
		return filepath.Join(first(os.Getenv("LOCALAPPDATA"), filepath.Join(home, "AppData", "Local")), "nimbus", "sync-trash")
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "nimbus", "sync-trash")
	}
	return filepath.Join(first(os.Getenv("XDG_DATA_HOME"), filepath.Join(home, ".local", "share")), "nimbus", "sync-trash")
}

// moveAway renames src to dst, or copies and deletes across devices.
func moveAway(src, dst string) error {
	if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
		return err
	}
	if os.Rename(src, dst) == nil {
		return nil
	}
	if err := copyTree(src, dst); err != nil {
		os.RemoveAll(dst)
		return err
	}
	return os.RemoveAll(src)
}

func copyTree(src, dst string) error {
	st, err := os.Lstat(src)
	if err != nil {
		return err
	}
	switch {
	case st.Mode()&os.ModeSymlink != 0:
		l, err := os.Readlink(src)
		if err != nil {
			return err
		}
		return os.Symlink(l, dst)
	case st.IsDir():
		if err := os.MkdirAll(dst, st.Mode().Perm()|0o700); err != nil {
			return err
		}
		es, err := os.ReadDir(src)
		if err != nil {
			return err
		}
		for _, e := range es {
			if err := copyTree(filepath.Join(src, e.Name()), filepath.Join(dst, e.Name())); err != nil {
				return err
			}
		}
		return nil
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, st.Mode().Perm())
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	return err
}

// safeLocal: root/rel when rel is a clean relative path and no folder on the way is a symlink, so what the
// server sent never lands outside the pair's folder.
func safeLocal(root, rel string) (string, error) {
	if !validRel(rel) {
		return "", fmt.Errorf("unsafe path from the server")
	}
	cur := root
	parts := strings.Split(rel, "/")
	for _, s := range parts[:len(parts)-1] {
		cur = filepath.Join(cur, s)
		if st, err := os.Lstat(cur); err == nil && st.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("unsafe path: %s is a link", s)
		}
	}
	return filepath.Join(cur, parts[len(parts)-1]), nil
}

// ---- local scan ----

type lfile struct {
	folder      bool
	size, mtime int64
	sha         string
}

// scanLocal lists the pair's folder. `broken` are files named by a leftover NAME.nimbus-part. Anything it can't
// read stops the run before anything changes, so a folder it couldn't see isn't taken for deleted.
func scanLocal(root string, ig *ignorer) (map[string]*lfile, map[string]bool, error) {
	out, broken := map[string]*lfile{}, map[string]bool{}
	var walk func(abs, rel string) error
	walk = func(abs, rel string) error {
		es, err := os.ReadDir(abs)
		if err != nil {
			return failf(1, "Can't read %s. Nothing was changed.", abs)
		}
		for _, e := range es {
			name := e.Name()
			r := rjoin(rel, name)
			p := filepath.Join(abs, name)
			st, err := os.Lstat(p)
			if err != nil {
				return failf(1, "Can't read %s. Nothing was changed.", p)
			}
			if strings.HasSuffix(name, ".nimbus-part") && !st.IsDir() {
				broken[strings.TrimSuffix(r, ".nimbus-part")] = true
			}
			if ig.ignored(r, st.IsDir()) || st.Mode()&os.ModeSymlink != 0 {
				continue
			}
			if st.IsDir() {
				out[r] = &lfile{folder: true}
				if err := walk(p, r); err != nil {
					return err
				}
			} else if st.Mode().IsRegular() {
				out[r] = &lfile{size: st.Size(), mtime: st.ModTime().UnixMilli()}
			}
		}
		return nil
	}
	return out, broken, walk(root, "")
}

// ---- foldDeletes: the folder rules of the plan ----

func isDelete(k syncKind) bool { return k == kDeleteRemote || k == kDeleteLocal }

// foldDeletes applies "a folder is deleted only when everything below it is deleted the same way (or gone from
// both sides)": otherwise the folder is kept and re-created on the other side. `covered` are the paths whose
// delete is part of a folder delete above them (they are only forgotten).
func foldDeletes(acts []syncAction, local, remote, base map[string]string) ([]syncAction, map[string]bool) {
	kinds := map[string]syncKind{}
	for _, a := range acts {
		kinds[a.path] = a.kind
	}
	seen := map[string]bool{}
	for _, m := range []map[string]string{local, remote, base} {
		for k := range m {
			seen[k] = true
		}
	}
	keys := make([]string, 0, len(seen))
	for k := range seen {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var folders []string
	for _, a := range acts {
		if isDelete(a.kind) && (local[a.path] == "/" || remote[a.path] == "/") {
			folders = append(folders, a.path)
		}
	}
	sort.SliceStable(folders, func(i, j int) bool { return depth(folders[i]) > depth(folders[j]) })
	below := func(f string, fn func(string) bool) bool {
		for i := sort.SearchStrings(keys, f+"/"); i < len(keys) && strings.HasPrefix(keys[i], f+"/"); i++ {
			if !fn(keys[i]) {
				return false
			}
		}
		return true
	}
	for _, f := range folders {
		same := kinds[f]
		if !below(f, func(k string) bool { return kinds[k] == same || kinds[k] == kForget }) {
			if same == kDeleteRemote {
				kinds[f] = kDownload
			} else {
				kinds[f] = kUpload
			}
		}
	}
	covered := map[string]bool{}
	out := make([]syncAction, len(acts))
	for i, a := range acts {
		a.kind = kinds[a.path]
		out[i] = a
		if isDelete(a.kind) && (local[a.path] == "/" || remote[a.path] == "/") {
			below(a.path, func(k string) bool { covered[k] = true; return true })
		}
	}
	return out, covered
}

// ---- two-way run ----

type runOpts struct {
	dryRun, force bool
	jobs          int
}

func optsOf(flags map[string]string) runOpts {
	return runOpts{flags["dry-run"] != "", flags["force"] != "", jobsOf(flags)}
}

type twRun struct {
	c        ctx
	p        pairSpec
	o        runOpts
	st       *syncState
	loc      map[string]*lfile
	rem      map[string]treeEntry
	mu       sync.Mutex
	up, down int
	trashed  int
	removed  int
	confl    int
	failed   int
	stamp    string
}

func (r *twRun) failPath(path, msg string) {
	r.mu.Lock()
	r.failed++
	r.mu.Unlock()
	fmt.Printf("failed %s: %s\n", path, msg)
}

func (r *twRun) count(n *int) {
	r.mu.Lock()
	*n++
	r.mu.Unlock()
}

func slash(path string, folder bool) string {
	if folder {
		return path + "/"
	}
	return path
}

func remoteStamp(e treeEntry) string {
	switch {
	case e.Kind != "file":
		return "/"
	case e.Sha256 != nil && *e.Sha256 != "":
		return *e.Sha256
	}
	return "v:" + deref(e.VersionID)
}

func syncTwoWay(c ctx, p pairSpec, o runOpts) (int, error) {
	if p.Remote == "" && !o.force && !p.Root {
		return -1, failf(2, "That would sync the whole of My files. Name a folder, or add --force.")
	}
	if st, err := os.Stat(p.Local); err != nil || !st.IsDir() {
		return -1, failf(2, "Not a folder: %s", p.Local)
	}
	ig := pairIgnorer(p)
	id, email, err := pairStateID(c, p)
	if err != nil {
		return -1, err
	}
	if !o.dryRun {
		unlock, err := lockPair(filepath.Join(syncDir(), id+".lock"))
		if err != nil {
			return -1, err
		}
		defer unlock()
	}
	st := loadState(id, c.server, email, p.Local, p.Remote)
	st.readOnly = o.dryRun
	r := &twRun{c: c, p: p, o: o, st: st, stamp: time.Now().Format("20060102-150405")}

	// Local side: scan, then hash what changed since the cache was made.
	loc, broken, err := scanLocal(p.Local, ig)
	if err != nil {
		return -1, err
	}
	r.loc = loc
	var todo []string
	for path, f := range loc {
		if f.folder {
			continue
		}
		if e, ok := st.Base[path]; ok && e.Kind == "file" && e.Size == f.size && e.Mtime == f.mtime {
			f.sha = e.Sha
		} else {
			todo = append(todo, path)
		}
	}
	sort.Strings(todo)
	var herr error
	var hmu sync.Mutex
	forEach(todo, o.jobs, func(path string) {
		sha, err := sha256File(filepath.Join(p.Local, filepath.FromSlash(path)))
		hmu.Lock()
		defer hmu.Unlock()
		if err != nil {
			herr = failf(1, "Can't read %s. Nothing was changed.", filepath.Join(p.Local, filepath.FromSlash(path)))
			return
		}
		loc[path].sha = sha
	})
	if herr != nil {
		return -1, herr
	}

	// Remote side.
	node, err := resolveRemote(c, p.Remote)
	if err != nil {
		return -1, err
	}
	if node != nil && node.Kind == "file" {
		return -1, failf(1, "/%s is a file.", p.Remote)
	}
	var tree struct {
		Entries   []treeEntry
		Truncated bool
	}
	if node != nil {
		q := "/tree"
		if id := idOf(node); id != "" {
			q += "?folder=" + id
		}
		if _, err := fcall(c, "GET", q, nil, &tree); err != nil {
			return -1, err
		}
	}
	if tree.Truncated {
		return -1, failf(1, "That remote folder is too big to compare in one go.")
	}
	r.rem = map[string]treeEntry{}
	for _, e := range tree.Entries {
		if !validRel(e.Path) {
			r.failPath(e.Path, "unsafe path from the server")
			continue
		}
		if !ig.ignored(e.Path, e.Kind != "file") {
			r.rem[e.Path] = e
		}
	}

	localS, remoteS, baseS := map[string]string{}, map[string]string{}, map[string]string{}
	for path, f := range loc {
		localS[path] = f.sha
		if f.folder {
			localS[path] = "/"
		}
	}
	for path, e := range r.rem {
		remoteS[path] = remoteStamp(e)
	}
	for path, e := range st.Base {
		baseS[path] = e.Sha
		if e.Kind == "folder" {
			baseS[path] = "/"
		}
	}
	// A file on one side and a folder on the other: leave it, and everything under it, alone.
	var clashes []string
	for path, l := range localS {
		if rm := remoteS[path]; rm != "" && (l == "/") != (rm == "/") {
			clashes = append(clashes, path)
		}
	}
	sort.Strings(clashes)
	for _, c := range clashes {
		r.failPath(c, "a file on one side and a folder on the other")
	}
	for _, c := range clashes {
		for _, m := range []map[string]string{localS, remoteS, baseS} {
			for k := range m {
				if k == c || strings.HasPrefix(k, c+"/") {
					delete(m, k)
				}
			}
		}
	}
	device := first(p.Device, hostName())
	acts := plan(localS, remoteS, baseS, true, device, broken)
	acts, covered := foldDeletes(acts, localS, remoteS, baseS)

	var creates, files, deletes, settles []syncAction
	var effective []syncAction
	for _, a := range acts {
		folder := localS[a.path] == "/" || remoteS[a.path] == "/"
		switch {
		case isDelete(a.kind) && covered[a.path]: // forgotten with the folder above it
		case a.kind == kAdopt || a.kind == kForget:
			settles = append(settles, a)
		case isDelete(a.kind):
			deletes = append(deletes, a)
			effective = append(effective, a)
		case folder:
			creates = append(creates, a)
		default:
			files = append(files, a)
		}
	}
	sort.SliceStable(creates, func(i, j int) bool { return depth(creates[i].path) < depth(creates[j].path) })
	sort.SliceStable(deletes, func(i, j int) bool { return depth(deletes[i].path) > depth(deletes[j].path) })

	isFolder := func(path string) bool { return localS[path] == "/" || remoteS[path] == "/" }
	if o.dryRun {
		n := r.dryRun(creates, files, deletes, isFolder, remoteS)
		fmt.Printf("dry run: %d to upload, %d to download, %d to trash, %d to remove, %d conflicts\n", n[0], n[1], n[2], n[3], n[4])
		return 0, nil
	}
	if massDelete(effective, len(st.Base)) && !o.force {
		r.dryRun(creates, files, deletes, isFolder, remoteS)
		t, h := 0, 0
		for _, a := range effective {
			if a.kind == kDeleteRemote {
				t++
			} else {
				h++
			}
		}
		return -1, failf(1, "This run would trash %d on the server and remove %d here (of %d tracked). Check both folders, then run again with --force.", t, h, len(st.Base))
	}

	for _, a := range settles {
		r.settle(a, isFolder(a.path))
	}
	if node == nil && p.Remote != "" {
		if _, err := fcall(c, "POST", "/uploads/folders", map[string]any{"parentId": nil, "paths": []string{p.Remote}}, nil); err != nil {
			return -1, err
		}
	}
	for _, a := range creates {
		if stopSync.Load() {
			break
		}
		r.createFolder(a)
	}
	r.runFiles(files, remoteS)
	if !stopSync.Load() {
		r.runDeletes(deletes, isFolder)
	}
	st.finish(r.failed)
	fmt.Printf("%d uploaded, %d downloaded, %d trashed, %d removed, %d conflicts, %d failed\n", r.up, r.down, r.trashed, r.removed, r.confl, r.failed)
	if r.failed > 0 {
		return r.failed, fail{"", 1} // the summary line already says how many
	}
	return 0, nil
}

func hostName() string {
	h, _ := os.Hostname()
	return h
}

// settle applies the actions that print nothing: ADOPT (remember what both sides agree on) and FORGET.
func (r *twRun) settle(a syncAction, folder bool) {
	switch {
	case a.kind == kAdopt && folder:
		r.st.set(a.path, stEntry{Kind: "folder"})
	case a.kind == kAdopt:
		f := r.loc[a.path]
		r.st.set(a.path, stEntry{"file", f.sha, f.size, f.mtime})
	default:
		r.st.forget(a.path, false)
	}
}

// dryRun prints the `would` lines in run order and returns the counts: upload, download, trash, remove, conflicts.
func (r *twRun) dryRun(creates, files, deletes []syncAction, isFolder func(string) bool, remoteS map[string]string) [5]int {
	var n [5]int
	for _, a := range creates {
		side := "here"
		if a.kind == kUpload {
			side = "server"
		}
		fmt.Printf("would create %s/ (%s)\n", a.path, side)
	}
	for _, a := range files {
		switch a.kind {
		case kUpload:
			fmt.Printf("would upload %s\n", a.path)
			n[0]++
		case kDownload:
			fmt.Printf("would download %s\n", a.path)
			n[1]++
		case kConflict:
			fmt.Printf("would conflict %s -> %s\n", a.path, a.conflictPath)
			n[4]++
		}
	}
	for _, a := range deletes {
		if a.kind == kDeleteRemote {
			fmt.Printf("would trash %s\n", slash(a.path, isFolder(a.path)))
			n[2]++
		} else {
			fmt.Printf("would remove %s\n", slash(a.path, isFolder(a.path)))
			n[3]++
		}
	}
	return n
}

func (r *twRun) createFolder(a syncAction) {
	if a.kind == kUpload {
		var res struct{ Error string }
		if _, err := fcall(r.c, "POST", "/uploads/folders", map[string]any{"parentId": nil, "paths": []string{rjoin(r.p.Remote, a.path)}}, &res); err != nil || res.Error != "" {
			r.failPath(a.path+"/", first(res.Error, errText(err)))
			return
		}
		r.st.set(a.path, stEntry{Kind: "folder"})
		fmt.Printf("created %s/ (server)\n", a.path)
		return
	}
	dest, err := safeLocal(r.p.Local, a.path)
	if err == nil {
		err = os.MkdirAll(dest, 0o755)
	}
	if err != nil {
		r.failPath(a.path+"/", err.Error())
		return
	}
	r.st.set(a.path, stEntry{Kind: "folder"})
	fmt.Printf("created %s/ (here)\n", a.path)
}

func errText(err error) string {
	if err == nil {
		return ""
	}
	return err.Error()
}

// runFiles: uploads, downloads and conflicts, n at a time.
func (r *twRun) runFiles(files []syncAction, remoteS map[string]string) {
	if len(files) == 0 {
		return
	}
	var jobs []*job
	jobOf := map[string]*job{}
	for _, a := range files {
		f := r.loc[a.path]
		switch a.kind {
		case kUpload:
			jobOf[a.path] = &job{local: filepath.Join(r.p.Local, filepath.FromSlash(a.path)), remote: rjoin(r.p.Remote, a.path), size: f.size, sha: f.sha}
		case kConflict:
			jobOf[a.path] = &job{local: filepath.Join(r.p.Local, filepath.FromSlash(a.conflictPath)), remote: rjoin(r.p.Remote, a.conflictPath), size: f.size, sha: f.sha}
		default:
			continue
		}
		jobs = append(jobs, jobOf[a.path])
	}
	rejected := map[string]string{}
	tus := ""
	if len(jobs) > 0 {
		var err error
		if rejected, tus, err = r.planUploads(jobs); err != nil {
			rejected = map[string]string{}
			for _, a := range files {
				if j := jobOf[a.path]; j != nil {
					rejected[j.remote] = err.Error()
				}
			}
		}
	}
	forEach(files, r.o.jobs, func(a syncAction) {
		if stopSync.Load() {
			return
		}
		j := jobOf[a.path]
		if j != nil && rejected[j.remote] != "" {
			r.failPath(a.path, rejected[j.remote])
			return
		}
		switch a.kind {
		case kUpload:
			if err := sendOne(r.c, tus, j, "version", func(int64) {}); err != nil {
				r.failPath(a.path, err.Error())
				return
			}
			r.st.set(a.path, stEntry{"file", j.sha, j.size, r.loc[a.path].mtime})
			r.count(&r.up)
			fmt.Printf("uploaded %s (%d)\n", a.path, j.size)
		case kDownload:
			if err := r.download(a.path); err != nil {
				r.failPath(a.path, err.Error())
				return
			}
			r.count(&r.down)
			fmt.Printf("downloaded %s (%d)\n", a.path, int64(r.rem[a.path].Size))
		case kConflict:
			from, err := safeLocal(r.p.Local, a.path)
			if err == nil {
				if _, serr := os.Lstat(j.local); serr == nil {
					err = fmt.Errorf("%s already exists", a.conflictPath)
				}
			}
			if err == nil {
				err = os.Rename(from, j.local)
			}
			if err == nil {
				err = sendOne(r.c, tus, j, "rename", func(int64) {})
			}
			if err != nil {
				r.failPath(a.path, err.Error())
				return
			}
			r.st.set(a.conflictPath, stEntry{"file", j.sha, j.size, r.loc[a.path].mtime})
			if err := r.download(a.path); err != nil {
				r.failPath(a.path, err.Error())
				return
			}
			r.count(&r.confl)
			fmt.Printf("conflict %s -> %s\n", a.path, a.conflictPath)
		}
	})
}

// planUploads asks the server where each file may go (one plan per 5000 files); returns the refused ones and
// the tus address.
func (r *twRun) planUploads(jobs []*job) (map[string]string, string, error) {
	rejected := map[string]string{}
	for i := 0; i < len(jobs); i += 5000 {
		chunk := jobs[i:min(i+5000, len(jobs))]
		entries := make([]map[string]any, len(chunk))
		for k, j := range chunk {
			entries[k] = map[string]any{"path": j.remote, "size": j.size}
		}
		var pl struct {
			Error    string
			Token    string
			Rejected []struct{ Path, Reason string }
		}
		if _, err := fcall(r.c, "POST", "/uploads/plan", map[string]any{"parentId": nil, "entries": entries}, &pl); err != nil {
			return nil, "", err
		}
		if pl.Error != "" {
			return nil, "", fmt.Errorf("%s", pl.Error)
		}
		for _, x := range pl.Rejected {
			rejected[x.Path] = x.Reason
		}
		for _, j := range chunk {
			j.token = pl.Token
		}
	}
	var inst struct{ TusUrl string }
	if res, err := httpClient.Get(r.c.server + "/api/v1/instance"); err == nil {
		_ = json.NewDecoder(res.Body).Decode(&inst)
		res.Body.Close()
	}
	if inst.TusUrl == "" {
		return nil, "", fmt.Errorf("Cannot reach %s", r.c.server)
	}
	return rejected, inst.TusUrl, nil
}

func (r *twRun) download(path string) error {
	e := r.rem[path]
	dest, err := safeLocal(r.p.Local, path)
	if err != nil {
		return err
	}
	if err := fetchTo(r.c, e.ID, dest, int64(e.Size), e.VersionID); err != nil {
		return err
	}
	st, err := os.Stat(dest)
	if err != nil {
		return err
	}
	r.st.set(path, stEntry{"file", remoteStamp(e), st.Size(), st.ModTime().UnixMilli()})
	return nil
}

// runDeletes: the topmost deleted folders and the files deleted on their own, deepest first; the server trashes
// first, then the local removals.
func (r *twRun) runDeletes(deletes []syncAction, isFolder func(string) bool) {
	var remote, local []syncAction
	for _, a := range deletes {
		if a.kind == kDeleteRemote {
			remote = append(remote, a)
		} else {
			local = append(local, a)
		}
	}
	for i := 0; i < len(remote); i += 1000 {
		chunk := remote[i:min(i+1000, len(remote))]
		ids := make([]string, len(chunk))
		for k, a := range chunk {
			ids[k] = r.rem[a.path].ID
		}
		if _, err := fcall(r.c, "POST", "/items/trash", map[string]any{"ids": ids}, nil); err != nil {
			for _, a := range chunk {
				r.failPath(a.path, err.Error())
			}
			continue
		}
		for _, a := range chunk {
			r.st.forget(a.path, true)
			r.count(&r.trashed)
			fmt.Printf("trashed %s\n", slash(a.path, isFolder(a.path)))
		}
	}
	for _, a := range local {
		if stopSync.Load() {
			return
		}
		src, err := safeLocal(r.p.Local, a.path)
		if err == nil {
			err = moveAway(src, filepath.Join(syncTrashRoot(), safeName(first(r.p.Name, filepath.Base(r.p.Local))), r.stamp, filepath.FromSlash(a.path)))
		}
		if err != nil {
			r.failPath(a.path, err.Error())
			continue
		}
		r.st.forget(a.path, true)
		r.count(&r.removed)
		fmt.Printf("removed %s (to sync trash)\n", slash(a.path, isFolder(a.path)))
	}
}

func safeName(s string) string {
	return strings.Map(func(r rune) rune {
		if r == '/' || r == '\\' || r < 32 || r == ':' {
			return '_'
		}
		return r
	}, s)
}
