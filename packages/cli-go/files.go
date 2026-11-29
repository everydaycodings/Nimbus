// File commands: upload, download, ls, mkdir, rm, mv, sync. Same behaviour and output as the
// Node client (packages/cli/src/cli.ts) and the bash script; see ../cli/CONTRACT.md "File commands".
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

func init() {
	for _, f := range []string{"photos", "album-per-folder", "takeout", "dry-run", "force"} {
		boolFlags[f] = true
	}
}

type meta struct {
	TakenAt     string   `json:"takenAt,omitempty"`
	Lat         *float64 `json:"lat,omitempty"`
	Lng         *float64 `json:"lng,omitempty"`
	Description string   `json:"description,omitempty"`
}
type job struct {
	local, remote, sha, album, token string
	label                            string // what is printed for it, when not remote (s3://BUCKET/KEY)
	parent                           string // a bucket's folder id: the key is under it
	size                             int64
	meta                             *meta
	noResume                         bool // transfers: the token is new every time, so no tus URL is kept
}

func (j *job) name() string { return first(j.label, j.remote) }

type rnode struct {
	ID   *string `json:"id"`
	Kind string  `json:"kind"`
	Name string  `json:"name"`
	Size float64 `json:"size"`
}
type treeEntry struct {
	ID        string  `json:"id"`
	Path      string  `json:"path"`
	Kind      string  `json:"kind"`
	Size      float64 `json:"size"`
	Sha256    *string `json:"sha256"`
	VersionID *string `json:"versionId"` // the version the tree saw: a folder download asks for exactly that one
}
type localFile struct {
	rel, sha string
	size     int64
}
type counts struct{ uploaded, skipped, failed int }

// API calls and tus chunks (8 MB at most): one plain timeout.
var httpClient = &http.Client{Timeout: 5 * time.Minute}

// Downloads can take hours, so no overall timeout: the headers must come within a minute, and the body
// may not stall for longer than dlIdle (idleReader).
var dlClient = func() *http.Client {
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.ResponseHeaderTimeout = time.Minute
	return &http.Client{Transport: t}
}()

const dlIdle = 2 * time.Minute

// Each Read pushes the stall timer back; when it fires, the request's context is cancelled.
type idleReader struct {
	r io.Reader
	t *time.Timer
}

func (i idleReader) Read(p []byte) (int, error) {
	i.t.Reset(dlIdle)
	return i.r.Read(p)
}

// ---- pure rules (tested in files_test.go) ----

func cleanRemote(p string) (string, error) {
	var parts []string
	for _, s := range strings.Split(p, "/") {
		if s == "" || s == "." {
			continue
		}
		if s == ".." {
			return "", failf(2, "Remote paths can't contain \"..\": %s", p)
		}
		parts = append(parts, s)
	}
	return strings.Join(parts, "/"), nil
}

func rjoin(p ...string) string {
	var out []string
	for _, s := range p {
		if s != "" {
			out = append(out, s)
		}
	}
	return strings.Join(out, "/")
}

const suppMeta = "supplemental-metadata"

// The Takeout sidecar for a media file: `a.jpg.json`, `a.jpg.supplemental-metadata.json` (Takeout cuts
// that name short on long files), `a-edited.jpg` -> `a.jpg.json`, `a(1).jpg` -> `a.jpg(1).json`.
func findSidecar(name string, has func(string) bool) string {
	stem, ext := name, ""
	if i := strings.LastIndex(name, "."); i > 0 {
		stem, ext = name[:i], name[i:]
	}
	bases := []string{name}
	if strings.HasSuffix(stem, "-edited") {
		bases = append(bases, strings.TrimSuffix(stem, "-edited")+ext)
	}
	if m := dupRE.FindStringSubmatch(stem); m != nil {
		bases = append(bases, m[1]+ext+"("+m[2]+")")
	}
	for _, b := range bases {
		if has(b + ".json") {
			return b + ".json"
		}
		for k := len(suppMeta); k > 0; k-- {
			if n := b + "." + suppMeta[:k] + ".json"; has(n) {
				return n
			}
		}
	}
	return ""
}

var dupRE = regexp.MustCompile(`^(.*)\((\d+)\)$`)

func parseTakeout(data []byte) *meta {
	var j struct {
		PhotoTakenTime struct{ Timestamp any } `json:"photoTakenTime"`
		GeoData        struct{ Latitude, Longitude float64 }
		GeoDataExif    struct{ Latitude, Longitude float64 }
		Description    string
	}
	if json.Unmarshal(data, &j) != nil {
		return nil
	}
	m := meta{}
	ts := 0.0
	switch v := j.PhotoTakenTime.Timestamp.(type) {
	case string:
		ts, _ = strconv.ParseFloat(v, 64)
	case float64:
		ts = v
	}
	if ts > 0 {
		m.TakenAt = time.Unix(int64(ts), 0).UTC().Format("2006-01-02T15:04:05.000Z")
	}
	for _, g := range []struct{ Latitude, Longitude float64 }{j.GeoData, j.GeoDataExif} {
		lat, lng := g.Latitude, g.Longitude
		if (lat != 0 || lng != 0) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180 {
			m.Lat, m.Lng = &lat, &lng
			break
		}
	}
	m.Description = strings.TrimSpace(j.Description)
	if m.TakenAt == "" && m.Lat == nil && m.Description == "" {
		return nil
	}
	return &m
}

var imgRE = regexp.MustCompile(`(?i)\.(jpe?g|heic|heif|png|dng|cr2|cr3|nef|arw|webp|avif|gif|tiff?)$`)
var stemRE = regexp.MustCompile(`\.[^.]*$`)

func stemOf(n string) string { return stemRE.ReplaceAllString(strings.ToLower(n), "") }

// A live photo's .MOV/.MP4 or an .xmp sidecar belongs to the photo it names; this returns that photo ("" if none).
func companionOf(name string, names []string) string {
	lower := strings.ToLower(name)
	if strings.HasSuffix(lower, ".mov") || strings.HasSuffix(lower, ".mp4") {
		for _, n := range names {
			if imgRE.MatchString(n) && stemOf(n) == stemOf(name) {
				return n
			}
		}
	} else if strings.HasSuffix(lower, ".xmp") {
		base := name[:len(name)-4]
		for _, n := range names {
			if n == base {
				return n
			}
		}
		for _, n := range names {
			if imgRE.MatchString(n) && stemOf(n) == strings.ToLower(base) {
				return n
			}
		}
	}
	return ""
}

func monthDir(t time.Time) string {
	t = t.Local()
	return fmt.Sprintf("Camera/%d/%02d", t.Year(), int(t.Month()))
}

// What `sync` does: upload what is new or changed (by SHA-256; by size when the server has no hash),
// trash remote files and folders that aren't local any more (only the top one of a removed tree).
func syncDiff(local []localFile, remote []treeEntry) (upload []string, trash []treeEntry) {
	files, dirs, byPath := map[string]bool{}, map[string]bool{}, map[string]treeEntry{}
	for _, l := range local {
		files[l.rel] = true
		parts := strings.Split(l.rel, "/")
		for i := 1; i < len(parts); i++ {
			dirs[strings.Join(parts[:i], "/")] = true
		}
	}
	for _, r := range remote {
		byPath[r.Path] = r
	}
	for _, l := range local {
		r, ok := byPath[l.rel]
		same := ok && r.Kind == "file" && ((r.Sha256 != nil && *r.Sha256 == l.sha) || (r.Sha256 == nil && int64(r.Size) == l.size))
		if !same {
			upload = append(upload, l.rel)
		}
	}
	var gone []string
	for _, r := range remote {
		if (r.Kind == "file" && !files[r.Path]) || (r.Kind != "file" && !dirs[r.Path]) {
			gone = append(gone, r.Path)
		}
	}
	sort.Strings(gone)
	for _, p := range gone {
		top := true
		for _, q := range gone {
			if strings.HasPrefix(p, q+"/") {
				top = false
				break
			}
		}
		if top {
			trash = append(trash, byPath[p])
		}
	}
	return
}

type listing struct {
	sorted []string
	set    map[string]bool
}

// The files to send for `upload`: each argument is a file (kept by name) or a folder (kept with its tree).
// Symlinks inside a folder are skipped (a "skipped symlink" line), never followed, so a link loop can't recurse.
// `strict` (sync): anything that can't be read stops it, so a file it couldn't see isn't trashed on the server.
//
// `skip` (sync's ignore rules) is asked about each entry with its path starting at the folder's own name.
func collectJobs(args []string, to string, photos, takeout, albums, strict bool, skip func(rel string, isDir bool) bool) ([]*job, error) {
	var jobs []*job
	lists := map[string]*listing{}
	unreadable := ""
	var links []string
	names := func(d string) *listing {
		if l, ok := lists[d]; ok {
			return l
		}
		l := &listing{set: map[string]bool{}}
		es, err := os.ReadDir(d)
		if err != nil && unreadable == "" {
			unreadable = d
		}
		for _, e := range es {
			l.sorted = append(l.sorted, e.Name())
			l.set[e.Name()] = true
		}
		sort.Strings(l.sorted)
		lists[d] = l
		return l
	}
	one := func(abs, rel string) error {
		name, dir := filepath.Base(abs), filepath.Dir(abs)
		if takeout && strings.HasSuffix(strings.ToLower(name), ".json") {
			return nil
		}
		metaOf := func(f string) *meta {
			if !takeout {
				return nil
			}
			sc := findSidecar(f, func(n string) bool { return names(dir).set[n] })
			if sc == "" {
				return nil
			}
			b, err := os.ReadFile(filepath.Join(dir, sc))
			if err != nil {
				return nil
			}
			return parseTakeout(b)
		}
		own := metaOf(name)
		remote := rjoin(to, rel)
		st, err := os.Stat(abs)
		if err != nil {
			return nil
		}
		if photos {
			master := companionOf(name, names(dir).sorted)
			if master == "" {
				master = name
			}
			m := own
			if master != name {
				m = metaOf(master)
			}
			when := time.Time{}
			if m != nil && m.TakenAt != "" {
				when, _ = time.Parse(time.RFC3339, m.TakenAt)
			} else if ms, err := os.Stat(filepath.Join(dir, master)); err == nil {
				when = ms.ModTime()
			}
			remote = monthDir(when) + "/" + name
		}
		j := &job{local: abs, remote: remote, size: st.Size(), meta: own}
		if albums {
			j.album = filepath.Base(dir)
		}
		jobs = append(jobs, j)
		return nil
	}
	var walk func(abs, rel string) error
	walk = func(abs, rel string) error {
		l := names(abs)
		if strict && unreadable != "" {
			return failf(1, "Can't read %s. Nothing was changed.", unreadable)
		}
		for _, n := range l.sorted {
			p := filepath.Join(abs, n)
			st, err := os.Lstat(p)
			if err != nil {
				if strict {
					return failf(1, "Can't read %s. Nothing was changed.", p)
				}
				continue
			}
			if skip != nil && skip(rel+"/"+n, st.IsDir()) {
				continue
			}
			if st.Mode()&os.ModeSymlink != 0 {
				links = append(links, p)
			} else if st.IsDir() {
				if err := walk(p, rel+"/"+n); err != nil {
					return err
				}
			} else if st.Mode().IsRegular() {
				if err := one(p, rel+"/"+n); err != nil {
					return err
				}
			}
		}
		return nil
	}
	for _, a := range args {
		st, err := os.Stat(a)
		if err != nil {
			return nil, failf(2, "No such file or folder: %s", a)
		}
		abs, _ := filepath.Abs(a)
		if st.IsDir() {
			if err := walk(abs, filepath.Base(abs)); err != nil {
				return nil, err
			}
		} else if st.Mode().IsRegular() {
			if err := one(abs, filepath.Base(abs)); err != nil {
				return nil, err
			}
		}
	}
	// Printed once everything was read, so a stopped sync prints none.
	for _, p := range links {
		fmt.Printf("skipped symlink %s\n", p)
	}
	return jobs, nil
}

// ---- http ----

// fcall: a call to /api/v1 (not /secrets) with the saved bearer. Retries network errors, 429 and 5xx.
// Returns the status even on an error, so a 404 can be told apart.
func fcall(c ctx, method, path string, body, out any) (int, error) {
	if c.token == "" {
		return 0, failf(4, "Not signed in. Run `nimbus login` or set NIMBUS_TOKEN.")
	}
	var payload []byte
	if body != nil {
		payload, _ = json.Marshal(body)
	}
	for i := 1; ; i++ {
		var rd io.Reader
		if payload != nil {
			rd = bytes.NewReader(payload)
		}
		req, _ := http.NewRequest(method, c.server+"/api/v1"+path, rd)
		req.Header.Set("Accept", "application/json")
		req.Header.Set("Authorization", "Bearer "+c.token)
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := httpClient.Do(req)
		if err != nil {
			if i < 4 {
				time.Sleep(time.Duration(i) * time.Second)
				continue
			}
			return 0, failf(1, "Cannot reach %s: %v", c.server, err)
		}
		b, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode < 300 {
			if out != nil {
				_ = json.Unmarshal(b, out)
			}
			return res.StatusCode, nil
		}
		if (res.StatusCode == 429 || res.StatusCode >= 500) && i < 4 {
			d := time.Duration(i) * time.Second
			if res.StatusCode == 429 {
				d *= 15
			}
			time.Sleep(d)
			continue
		}
		var e struct {
			Message string
			Error   json.RawMessage
		}
		_ = json.Unmarshal(b, &e)
		msg := e.Message
		if msg == "" {
			var o struct{ Message string }
			_ = json.Unmarshal(e.Error, &o)
			msg = o.Message
		}
		msg = first(msg, http.StatusText(res.StatusCode))
		if res.StatusCode == 401 {
			return 401, failf(4, "Unauthorized: %s. Run `nimbus login`.", strings.TrimSuffix(msg, "."))
		}
		return res.StatusCode, failf(1, "%d: %s", res.StatusCode, msg)
	}
}

func resolveRemote(c ctx, p string) (*rnode, error) {
	var n rnode
	st, err := fcall(c, "GET", "/path?p="+url.QueryEscape(p), nil, &n)
	if st == 404 {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &n, nil
}

func mustResolve(c ctx, p string) (*rnode, error) {
	n, err := resolveRemote(c, p)
	if err == nil && n == nil {
		err = failf(1, "Not found: /%s", p)
	}
	return n, err
}

func idOf(n *rnode) string {
	if n.ID == nil {
		return ""
	}
	return *n.ID
}

func forEach[T any](items []T, n int, fn func(T)) {
	var wg sync.WaitGroup
	ch := make(chan T)
	for i := 0; i < n && i < len(items); i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for it := range ch {
				fn(it)
			}
		}()
	}
	for _, it := range items {
		ch <- it
	}
	close(ch)
	wg.Wait()
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// ---- upload engine ----

const tusPart = 8 * 1024 * 1024

func isTTY() bool {
	st, err := os.Stderr.Stat()
	return err == nil && st.Mode()&os.ModeCharDevice != 0
}

// Hash, skip what the server has (unless skip is off), plan once, then send n at a time with tus.
// Prints one line per file; returns the counts.
func uploadAll(c ctx, all []*job, n int, skip, photos bool, conflict string) (counts, error) {
	var cnt counts
	var mu sync.Mutex
	failJob := func(j *job, msg string) {
		mu.Lock()
		cnt.failed++
		mu.Unlock()
		fmt.Printf("failed %s: %s\n", j.name(), msg)
	}
	var unhashed []*job
	for _, j := range all {
		if j.sha == "" {
			unhashed = append(unhashed, j)
		}
	}
	forEach(unhashed, n, func(j *job) {
		sha, err := sha256File(j.local)
		if err != nil {
			failJob(j, "couldn't read the file")
			return
		}
		j.sha = sha
	})
	var jobs []*job
	for _, j := range all {
		if j.sha != "" {
			jobs = append(jobs, j)
		}
	}
	if skip {
		var keep []*job
		for i := 0; i < len(jobs); i += 200 {
			chunk := jobs[i:min(i+200, len(jobs))]
			items := make([]map[string]string, len(chunk))
			for k, j := range chunk {
				items[k] = map[string]string{"sha256": j.sha}
			}
			var r struct{ Matches []json.RawMessage }
			if _, err := fcall(c, "POST", "/uploads/exists", map[string]any{"items": items}, &r); err != nil {
				return cnt, err
			}
			for k, j := range chunk {
				if k < len(r.Matches) && string(r.Matches[k]) != "null" {
					cnt.skipped++
					fmt.Printf("skipped %s (already uploaded)\n", j.name())
				} else {
					keep = append(keep, j)
				}
			}
		}
		jobs = keep
	}
	var todo []*job
	for i := 0; i < len(jobs); i += 5000 {
		chunk := jobs[i:min(i+5000, len(jobs))]
		entries := make([]map[string]any, len(chunk))
		for k, j := range chunk {
			entries[k] = map[string]any{"path": j.remote, "size": j.size}
		}
		body := map[string]any{"parentId": nil, "entries": entries}
		if chunk[0].parent != "" {
			body["parentId"] = chunk[0].parent
		}
		if photos {
			body["purpose"] = "camera"
		}
		var plan struct {
			Error    string
			Token    string
			Rejected []struct{ Path, Reason string }
		}
		if _, err := fcall(c, "POST", "/uploads/plan", body, &plan); err != nil {
			return cnt, err
		}
		if plan.Error != "" {
			return cnt, failf(1, "%s", plan.Error)
		}
		bad := map[string]string{}
		for _, r := range plan.Rejected {
			bad[r.Path] = r.Reason
		}
		for _, j := range chunk {
			if msg, ok := bad[j.remote]; ok {
				failJob(j, msg)
			} else {
				j.token = plan.Token
				todo = append(todo, j)
			}
		}
	}
	if len(todo) == 0 {
		return cnt, nil
	}
	var inst struct{ TusUrl string }
	if res, err := httpClient.Get(c.server + "/api/v1/instance"); err == nil {
		_ = json.NewDecoder(res.Body).Decode(&inst)
		res.Body.Close()
	}
	if inst.TusUrl == "" {
		return cnt, failf(1, "Cannot reach %s", c.server)
	}
	var sent int64
	done := 0
	forEach(todo, n, func(j *job) {
		err := sendOne(c, inst.TusUrl, j, conflict, func(b int64) {
			mu.Lock()
			sent += b
			mu.Unlock()
		})
		mu.Lock()
		done++
		d, s := done, sent
		if err == nil {
			cnt.uploaded++
		}
		mu.Unlock()
		if err != nil {
			failJob(j, err.Error())
		} else {
			fmt.Printf("uploaded %s (%d)\n", j.name(), j.size)
		}
		if isTTY() {
			fmt.Fprintf(os.Stderr, "\r%d/%d files, %.1f MB sent   ", d, len(todo), float64(s)/1048576)
		}
	})
	if isTTY() {
		fmt.Fprintln(os.Stderr)
	}
	return cnt, nil
}

func sendOne(c ctx, tus string, j *job, conflict string, onBytes func(int64)) error {
	sum := sha256.Sum256([]byte(c.server + "\n" + j.parent + j.remote + "\n" + j.sha))
	state := filepath.Join(configDir(), "uploads", hex.EncodeToString(sum[:]))
	if j.noResume {
		state = ""
	}
	upURL := ""
	if state != "" {
		b, _ := os.ReadFile(state)
		upURL = strings.TrimSpace(string(b))
	}
	dropState := func() {
		if state != "" {
			os.Remove(state)
		}
	}
	f, err := os.Open(j.local)
	if err != nil {
		return err
	}
	defer f.Close()
	var offset int64
	attempt := func() error {
		if upURL != "" {
			req, _ := http.NewRequest("HEAD", upURL, nil)
			req.Header.Set("Tus-Resumable", "1.0.0")
			res, err := httpClient.Do(req)
			if err != nil {
				return err
			}
			res.Body.Close()
			switch {
			case res.StatusCode < 300:
				offset, _ = strconv.ParseInt(res.Header.Get("Upload-Offset"), 10, 64)
			case res.StatusCode == 404 || res.StatusCode == 410:
				upURL = ""
				dropState()
			default:
				return fmt.Errorf("%d", res.StatusCode)
			}
		}
		if upURL == "" {
			var md []string
			for _, kv := range [][2]string{{"filename", filepath.Base(j.remote)}, {"token", j.token}, {"path", j.remote}, {"onConflict", conflict}} {
				if kv[1] == "" && kv[0] == "onConflict" {
					continue
				}
				md = append(md, kv[0]+" "+base64.StdEncoding.EncodeToString([]byte(kv[1])))
			}
			req, _ := http.NewRequest("POST", tus, nil)
			req.Header.Set("Tus-Resumable", "1.0.0")
			req.Header.Set("Upload-Length", strconv.FormatInt(j.size, 10))
			req.Header.Set("Upload-Metadata", strings.Join(md, ","))
			res, err := httpClient.Do(req)
			if err != nil {
				return err
			}
			res.Body.Close()
			if res.StatusCode != 201 {
				return fmt.Errorf("The server refused the upload (%d).", res.StatusCode)
			}
			base, _ := url.Parse(tus)
			loc, err := base.Parse(res.Header.Get("Location"))
			if err != nil {
				return err
			}
			upURL, offset = loc.String(), 0
			if state != "" {
				_ = os.MkdirAll(filepath.Dir(state), 0o700)
				_ = os.WriteFile(state, []byte(upURL+"\n"), 0o600)
			}
		}
		for offset < j.size {
			end := offset + tusPart
			if end > j.size {
				end = j.size
			}
			buf := make([]byte, end-offset)
			if _, err := f.ReadAt(buf, offset); err != nil {
				return err
			}
			req, _ := http.NewRequest("PATCH", upURL, bytes.NewReader(buf))
			req.Header.Set("Tus-Resumable", "1.0.0")
			req.Header.Set("Content-Type", "application/offset+octet-stream")
			req.Header.Set("Upload-Offset", strconv.FormatInt(offset, 10))
			res, err := httpClient.Do(req)
			if err != nil {
				return err
			}
			res.Body.Close()
			if res.StatusCode != 204 {
				return fmt.Errorf("%d", res.StatusCode)
			}
			offset = end
			onBytes(int64(len(buf)))
		}
		return nil
	}
	for i := 0; ; i++ {
		err := attempt()
		if err == nil {
			break
		}
		if i >= 4 {
			return err
		}
		time.Sleep(time.Duration(i+1) * time.Second)
	}
	body := map[string]any{"uploadUrl": upURL, "sha256": j.sha}
	if j.meta != nil {
		body["meta"] = j.meta
	}
	if j.album != "" {
		body["album"] = j.album
	}
	if _, err := fcall(c, "POST", "/uploads/finish", body, nil); err != nil {
		return err
	}
	dropState()
	return nil
}

func jobsOf(flags map[string]string) int {
	if n, _ := strconv.Atoi(flags["jobs"]); n > 0 {
		return n
	}
	return 4
}

func uploadCmd(flags map[string]string, pos []string) error {
	paths := pos[1:]
	if len(paths) == 0 {
		return failf(2, "Usage: nimbus upload <paths...> [--to DIR] [--photos] [--album-per-folder] [--takeout] [-j N]   (or: - --name NAME)")
	}
	stdin := len(paths) == 1 && paths[0] == "-"
	if !stdin && has(paths, "-") {
		return failf(2, "- (stdin) must be the only path.")
	}
	if stdin && flags["name"] == "" {
		return failf(2, "upload - needs --name NAME.")
	}
	if stdin && (flags["photos"] != "" || flags["takeout"] != "" || flags["album-per-folder"] != "") {
		return failf(2, "--photos, --takeout and --album-per-folder don't work with stdin.")
	}
	conflict := first(flags["on-conflict"], "rename")
	if conflict != "rename" && conflict != "version" {
		return failf(2, "--on-conflict is rename or version.")
	}
	if flags["photos"] != "" && flags["to"] != "" {
		return failf(2, "Use --photos or --to, not both.")
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	to, err := cleanRemote(flags["to"])
	if err != nil {
		return err
	}
	var jobs []*job
	if stdin {
		tmp, size, err := spoolStdin()
		if err != nil {
			return failf(1, "%v", err)
		}
		defer os.Remove(tmp)
		name, err := cleanRemote(flags["name"])
		if err != nil {
			return err
		}
		jobs = []*job{{local: tmp, remote: rjoin(to, name), size: size}}
	} else if jobs, err = collectJobs(paths, to, flags["photos"] != "", flags["takeout"] != "", flags["album-per-folder"] != "", false, nil); err != nil {
		return err
	}
	var n counts
	if len(jobs) > 0 {
		if n, err = uploadAll(c, jobs, jobsOf(flags), true, flags["photos"] != "", conflict); err != nil {
			return err
		}
	}
	fmt.Printf("%d uploaded, %d skipped, %d failed\n", n.uploaded, n.skipped, n.failed)
	if n.failed > 0 {
		return fail{"", 1}
	}
	return nil
}

// spoolStdin saves stdin to a temporary file (0600, removed by the caller) so it can be hashed and resumed.
func spoolStdin() (string, int64, error) {
	f, err := os.CreateTemp("", "nimbus-stdin-*")
	if err != nil {
		return "", 0, err
	}
	n, err := io.Copy(f, os.Stdin)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(f.Name())
		return "", 0, err
	}
	return f.Name(), n, nil
}

// ---- download ----

// The original bytes (?download=1: a RAW's own file, not its preview), of `version` when given (a folder's tree).
// A part file left from another version would splice two versions, so the result is checked against the
// served version's SHA-256 and started over on a mismatch.
func fetchTo(c ctx, id, dest string, size int64, version *string) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return err
	}
	if size == 0 {
		return os.WriteFile(dest, nil, 0o644)
	}
	part := dest + ".nimbus-part"
	for attempt := 0; ; attempt++ {
		err := func() error {
			var have int64
			if st, err := os.Stat(part); err == nil {
				have = st.Size()
			}
			if have > size {
				os.Remove(part)
				have = 0
			}
			q := "/items/" + id + "/preview?download=1"
			if version != nil && *version != "" {
				q += "&v=" + url.QueryEscape(*version)
			}
			var p struct {
				Url    string
				Sha256 *string
			}
			if _, err := fcall(c, "GET", q, nil, &p); err != nil {
				return fail{err.Error(), 1}
			}
			if have < size {
				dctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				idle := time.AfterFunc(dlIdle, cancel)
				defer idle.Stop()
				req, _ := http.NewRequestWithContext(dctx, "GET", p.Url, nil)
				if have > 0 {
					req.Header.Set("Range", fmt.Sprintf("bytes=%d-", have))
				}
				res, err := dlClient.Do(req)
				if err != nil {
					return err
				}
				defer res.Body.Close()
				if res.StatusCode != 200 && res.StatusCode != 206 {
					return fail{fmt.Sprintf("%d: couldn't download %s", res.StatusCode, dest), 1}
				}
				flag := os.O_CREATE | os.O_WRONLY | os.O_TRUNC
				if have > 0 && res.StatusCode == 206 {
					flag = os.O_CREATE | os.O_WRONLY | os.O_APPEND
				}
				out, err := os.OpenFile(part, flag, 0o644)
				if err != nil {
					return err
				}
				_, err = io.Copy(out, idleReader{res.Body, idle})
				out.Close()
				if err != nil {
					return err
				}
			}
			if st, err := os.Stat(part); err != nil || st.Size() != size {
				return fmt.Errorf("short download")
			}
			if p.Sha256 != nil && *p.Sha256 != "" {
				if got, err := sha256File(part); err != nil || got != *p.Sha256 {
					os.Remove(part)
					return fmt.Errorf("the downloaded file doesn't match the server's (it changed meanwhile)")
				}
			}
			return os.Rename(part, dest)
		}()
		if err == nil {
			return nil
		}
		if _, isFail := err.(fail); isFail || attempt >= 3 {
			return err
		}
		time.Sleep(time.Duration(attempt+1) * time.Second)
	}
}

func downloadCmd(flags map[string]string, pos []string) error {
	if len(pos) < 2 {
		return failf(2, "Usage: nimbus download <remote> [local]")
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	remote, err := cleanRemote(pos[1])
	if err != nil {
		return err
	}
	node, err := mustResolve(c, remote)
	if err != nil {
		return err
	}
	ref := flags["version"]
	if ref != "" && node.Kind != "file" {
		return failf(2, "Versions are for files.")
	}
	if node.Kind == "file" {
		dest := node.Name
		if len(pos) > 2 {
			dest = pos[2]
			if st, err := os.Stat(dest); err == nil && st.IsDir() {
				dest = filepath.Join(dest, node.Name)
			}
		}
		size, vid := int64(node.Size), (*string)(nil)
		if ref != "" {
			v, err := versionFor(c, node, remote, ref)
			if err != nil {
				return err
			}
			size, vid = int64(v.Size), &v.ID
		}
		if err := fetchTo(c, idOf(node), dest, size, vid); err != nil {
			return err
		}
		fmt.Printf("downloaded %s (%d)\n", dest, size)
		return nil
	}
	base := first(node.Name, "files")
	if len(pos) > 2 {
		base = pos[2]
	}
	var tree struct {
		Entries   []treeEntry
		Truncated bool
	}
	q := "/tree"
	if id := idOf(node); id != "" {
		q += "?folder=" + id
	}
	if _, err := fcall(c, "GET", q, nil, &tree); err != nil {
		return err
	}
	if tree.Truncated {
		return failf(1, "That folder is too big to download in one go. Download parts of it.")
	}
	if err := os.MkdirAll(base, 0o755); err != nil {
		return err
	}
	failed := 0
	for _, e := range tree.Entries {
		if !validRel(e.Path) { // a path from the server never leaves the folder
			failed++
			fmt.Printf("failed %s: unsafe path from the server\n", e.Path)
			continue
		}
		dest := filepath.Join(base, filepath.FromSlash(e.Path))
		if e.Kind == "folder" {
			_ = os.MkdirAll(dest, 0o755)
			continue
		}
		if st, err := os.Stat(dest); err == nil && st.Size() == int64(e.Size) {
			fmt.Printf("skipped %s\n", dest)
			continue
		}
		if err := fetchTo(c, e.ID, dest, int64(e.Size), e.VersionID); err != nil {
			failed++
			fmt.Printf("failed %s: %v\n", dest, err)
		} else {
			fmt.Printf("downloaded %s (%d)\n", dest, int64(e.Size))
		}
	}
	if failed > 0 {
		return fail{"", 1}
	}
	return nil
}

// ---- ls, mkdir, rm, mv ----

func lsCmd(flags map[string]string, pos []string) error {
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	arg := ""
	if len(pos) > 1 {
		arg = pos[1]
	}
	remote, err := cleanRemote(arg)
	if err != nil {
		return err
	}
	node, err := mustResolve(c, remote)
	if err != nil {
		return err
	}
	if node.Kind == "file" {
		fmt.Printf("f\t%d\t%s\n", int64(node.Size), node.Name)
		return nil
	}
	var items []struct {
		Name, Kind string
		Size       float64
		Shortcut   bool
	}
	cursor := ""
	for {
		path := "/files?limit=1000"
		if id := idOf(node); id != "" {
			path = "/folders/" + id + "?limit=1000"
		}
		if cursor != "" {
			path += "&cursor=" + url.QueryEscape(cursor)
		}
		var r struct {
			Items []struct {
				Name, Kind string
				Size       float64
				Shortcut   bool
			}
			NextCursor *string
		}
		if _, err := fcall(c, "GET", path, nil, &r); err != nil {
			return err
		}
		items = append(items, r.Items...)
		if r.NextCursor == nil || *r.NextCursor == "" {
			break
		}
		cursor = *r.NextCursor
	}
	sort.SliceStable(items, func(i, j int) bool {
		a, b := items[i], items[j]
		if a.Kind != b.Kind {
			return a.Kind == "folder"
		}
		return a.Name < b.Name
	})
	for _, i := range items {
		if i.Shortcut {
			continue
		}
		if i.Kind == "folder" {
			fmt.Printf("d\t-\t%s/\n", i.Name)
		} else {
			fmt.Printf("f\t%d\t%s\n", int64(i.Size), i.Name)
		}
	}
	return nil
}

func mkdirCmd(flags map[string]string, pos []string) error {
	arg := ""
	if len(pos) > 1 {
		arg = pos[1]
	}
	p, err := cleanRemote(arg)
	if err != nil {
		return err
	}
	if p == "" {
		return failf(2, "Usage: nimbus mkdir <remote>")
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	var r struct{ Error string }
	if _, err := fcall(c, "POST", "/uploads/folders", map[string]any{"parentId": nil, "paths": []string{p}}, &r); err != nil {
		return err
	}
	if r.Error != "" {
		return failf(1, "%s", r.Error)
	}
	fmt.Printf("created /%s\n", p)
	return nil
}

func rmCmd(flags map[string]string, pos []string) error {
	arg := ""
	if len(pos) > 1 {
		arg = pos[1]
	}
	p, err := cleanRemote(arg)
	if err != nil {
		return err
	}
	if p == "" {
		return failf(2, "Usage: nimbus rm <remote>   (moves it to the trash)")
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	n, err := mustResolve(c, p)
	if err != nil {
		return err
	}
	if _, err := fcall(c, "POST", "/items/trash", map[string]any{"ids": []string{idOf(n)}}, nil); err != nil {
		return err
	}
	fmt.Printf("trashed /%s\n", p)
	return nil
}

func upOf(p string) string {
	i := strings.LastIndex(p, "/")
	if i < 0 {
		return ""
	}
	return p[:i]
}

func mvCmd(flags map[string]string, pos []string) error {
	if len(pos) < 3 {
		return failf(2, "Usage: nimbus mv <src> <dst>")
	}
	src, err := cleanRemote(pos[1])
	if err != nil {
		return err
	}
	dst, err := cleanRemote(pos[2])
	if err != nil {
		return err
	}
	if src == "" {
		return failf(2, "Usage: nimbus mv <src> <dst>")
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	node, err := mustResolve(c, src)
	if err != nil {
		return err
	}
	into, err := resolveRemote(c, dst)
	if err != nil {
		return err
	}
	// An existing folder takes the item in; otherwise dst names the new parent folder and name.
	target, parent := dst, into
	if into != nil && into.Kind == "folder" {
		target = rjoin(dst, node.Name)
	} else if parent, err = mustResolve(c, upOf(dst)); err != nil {
		return err
	}
	if parent.Kind != "folder" {
		return failf(1, "/%s is a file.", upOf(dst))
	}
	name := target[strings.LastIndex(target, "/")+1:]
	if name != node.Name {
		if _, err := fcall(c, "PATCH", "/items/"+idOf(node), map[string]string{"name": name}, nil); err != nil {
			return err
		}
	}
	from, err := mustResolve(c, upOf(src))
	if err != nil {
		return err
	}
	if idOf(from) != idOf(parent) {
		var pid any
		if id := idOf(parent); id != "" {
			pid = id
		}
		if _, err := fcall(c, "POST", "/items/move", map[string]any{"ids": []string{idOf(node)}, "parentId": pid}, nil); err != nil {
			return err
		}
	}
	fmt.Printf("moved /%s -> /%s\n", src, target)
	return nil
}

// ---- sync ----

// syncOneWay mirrors p.Local into p.Remote: uploads what is new or changed, trashes what is gone locally.
func syncOneWay(c ctx, p pairSpec, flags map[string]string) (int, error) {
	remote := p.Remote
	if remote == "" && flags["force"] == "" && !p.Root {
		return -1, failf(2, "That would mirror into the whole of My files and trash everything else there. Name a folder, or add --force.")
	}
	if st, err := os.Stat(p.Local); err != nil || !st.IsDir() {
		return -1, failf(2, "Not a folder: %s", p.Local)
	}
	ig := pairIgnorer(p)
	rootName := filepath.Base(p.Local) + "/"
	skip := func(rel string, isDir bool) bool { return ig.ignored(strings.TrimPrefix(rel, rootName), isDir) }
	jobs, err := collectJobs([]string{p.Local}, "", false, false, false, true, skip)
	if err != nil {
		return -1, err
	}
	for _, j := range jobs {
		j.remote = strings.TrimPrefix(j.remote, rootName)
	}
	var hashErr error
	var hashMu sync.Mutex
	forEach(jobs, jobsOf(flags), func(j *job) {
		sha, err := sha256File(j.local)
		if err != nil {
			hashMu.Lock()
			hashErr = failf(1, "Can't read %s. Nothing was changed.", j.local)
			hashMu.Unlock()
			return
		}
		j.sha = sha
	})
	if hashErr != nil {
		return -1, hashErr
	}
	node, err := resolveRemote(c, remote)
	if err != nil {
		return -1, err
	}
	if node != nil && node.Kind == "file" {
		return -1, failf(1, "/%s is a file.", remote)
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
	var kept []treeEntry
	for _, e := range tree.Entries {
		if !ig.ignored(e.Path, e.Kind != "file") {
			kept = append(kept, e)
		}
	}
	tree.Entries = kept
	local := make([]localFile, len(jobs))
	for i, j := range jobs {
		local[i] = localFile{j.remote, j.sha, j.size}
	}
	upload, trash := syncDiff(local, tree.Entries)
	if flags["dry-run"] != "" {
		for _, t := range trash {
			fmt.Printf("would trash /%s\n", rjoin(remote, t.Path))
		}
		for _, p := range upload {
			fmt.Printf("would upload /%s\n", rjoin(remote, p))
		}
		fmt.Printf("dry run: %d to upload, %d to trash\n", len(upload), len(trash))
		return 0, nil
	}
	for i := 0; i < len(trash); i += 1000 {
		chunk := trash[i:min(i+1000, len(trash))]
		ids := make([]string, len(chunk))
		for k, t := range chunk {
			ids[k] = t.ID
		}
		if _, err := fcall(c, "POST", "/items/trash", map[string]any{"ids": ids}, nil); err != nil {
			return -1, err
		}
		for _, t := range chunk {
			fmt.Printf("trashed /%s\n", rjoin(remote, t.Path))
		}
	}
	up := map[string]bool{}
	for _, p := range upload {
		up[p] = true
	}
	var todo []*job
	for _, j := range jobs {
		if up[j.remote] {
			cp := *j
			cp.remote = rjoin(remote, j.remote)
			todo = append(todo, &cp)
		}
	}
	var n counts
	if len(todo) > 0 {
		if n, err = uploadAll(c, todo, jobsOf(flags), false, false, "version"); err != nil {
			return -1, err
		}
	}
	fmt.Printf("%d uploaded, %d trashed, %d failed\n", n.uploaded, len(trash), n.failed)
	if n.failed > 0 {
		return n.failed, fail{"", 1}
	}
	return 0, nil
}
