// Pure rules shared by the new commands: human sizes, durations, ignore patterns (.nimbusignore and
// .dockerignore), and two-way sync's decisions (a port of the Android app's SyncRules.kt). Tested in rules_test.go.
package main

import (
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ---- sizes and durations ----

var sizeUnits = []string{"B", "KB", "MB", "GB", "TB"}

// toFixed rounds halves up like JavaScript's Number.toFixed (Go's %f rounds halves to even), so 1.25 KB reads
// 1.3 KB in every client.
func toFixed(x float64, digits int) string {
	p := math.Pow(10, float64(digits))
	return strconv.FormatFloat(math.Floor(x*p+0.5)/p, 'f', digits, 64)
}

// humanSize is formatBytes in packages/shared/file-rules.ts: base 1024, `512 B`, `1.5 MB`, `12 MB`.
func humanSize(n int64) string {
	x, i := float64(n), 0
	for x >= 1024 && i < len(sizeUnits)-1 {
		x /= 1024
		i++
	}
	if i == 0 {
		return fmt.Sprintf("%d B", n)
	}
	d := 0
	if x < 10 {
		d = 1
	}
	return toFixed(x, d) + " " + sizeUnits[i]
}

// sizeStr is a human size, or raw bytes with -b/--bytes.
func sizeStr(flags map[string]string, n int64) string {
	if flags["bytes"] != "" {
		return strconv.FormatInt(n, 10)
	}
	return humanSize(n)
}

var durRE = regexp.MustCompile(`^(\d+)([mhd]?)$`)

// parseDuration reads 90m, 12h, 7d; a bare number is hours.
func parseDuration(flag, v string) (time.Duration, error) {
	m := durRE.FindStringSubmatch(v)
	if m == nil {
		return 0, failf(2, "--%s is like 90m, 12h or 7d.", flag)
	}
	n, err := strconv.Atoi(m[1])
	if err != nil {
		return 0, failf(2, "--%s is like 90m, 12h or 7d.", flag)
	}
	unit := map[string]time.Duration{"m": time.Minute, "h": time.Hour, "d": 24 * time.Hour, "": time.Hour}[m[2]]
	return time.Duration(n) * unit, nil
}

// ---- paths ----

// validRel: a path the server sent that is safe under a local folder (no "..", not absolute, no empty parts).
func isDriveLetter(p string) bool {
	return len(p) > 1 && p[1] == ':' && (p[0]|0x20 >= 'a' && p[0]|0x20 <= 'z')
}

func validRel(p string) bool {
	if p == "" || strings.HasPrefix(p, "/") || strings.ContainsAny(p, "\\\x00") || isDriveLetter(p) {
		return false
	}
	for _, s := range strings.Split(p, "/") {
		if s == "" || s == "." || s == ".." {
			return false
		}
	}
	return true
}

func depth(p string) int { return strings.Count(p, "/") }

// ---- ignore patterns ----

// glob turns `*`, `?` and `**` into a regular expression; everything else is literal.
func glob(p string) string {
	var sb strings.Builder
	for i := 0; i < len(p); i++ {
		switch {
		case strings.HasPrefix(p[i:], "**/"):
			sb.WriteString("(?:.*/)?")
			i += 2
		case strings.HasPrefix(p[i:], "**"):
			sb.WriteString(".*")
			i++
		case p[i] == '*':
			sb.WriteString("[^/]*")
		case p[i] == '?':
			sb.WriteString("[^/]")
		default:
			sb.WriteString(regexp.QuoteMeta(p[i : i+1]))
		}
	}
	return sb.String()
}

type igRule struct {
	re               *regexp.Regexp
	neg, dirOnly, at bool // at: relative to the folder, not any depth
}

// ignorer is gitignore-style: the last matching line wins, and an ignored folder hides what is under it.
type ignorer struct{ rules []igRule }

var builtinIgnore = []string{".DS_Store", "Thumbs.db", "desktop.ini", "*.nimbus-part", "~$*", ".~lock.*#", "*.swp", ".nimbus-sync-trash/"}

func newIgnorer(lines ...string) *ignorer {
	g := &ignorer{}
	for _, l := range builtinIgnore {
		g.add(l)
	}
	for _, l := range lines {
		g.add(l)
	}
	return g
}

func (g *ignorer) add(line string) {
	l := strings.TrimSpace(line)
	if l == "" || strings.HasPrefix(l, "#") {
		return
	}
	r := igRule{}
	if strings.HasPrefix(l, "!") {
		r.neg, l = true, l[1:]
	}
	if strings.HasSuffix(l, "/") {
		r.dirOnly, l = true, strings.TrimRight(l, "/")
	}
	r.at = strings.Contains(l, "/")
	if l = strings.TrimLeft(l, "/"); l == "" {
		return
	}
	r.re = regexp.MustCompile("^" + glob(l) + "$")
	g.rules = append(g.rules, r)
}

func (g *ignorer) ignored(rel string, isDir bool) bool {
	parts := strings.Split(rel, "/")
	for i := range parts {
		dir := i < len(parts)-1 || isDir
		out := false
		for _, r := range g.rules {
			if r.dirOnly && !dir {
				continue
			}
			t := parts[i]
			if r.at {
				t = strings.Join(parts[:i+1], "/")
			}
			if r.re.MatchString(t) {
				out = !r.neg
			}
		}
		if out {
			return true
		}
	}
	return false
}

// .dockerignore (registry build): patterns relative to the folder; a path is out when it or any parent folder
// matches and no later `!` line says otherwise. Dockerfile and .dockerignore are always sent.
type dockerIgnore struct {
	rules  []igRule
	hasNeg bool
}

func newDockerIgnore(text string) *dockerIgnore {
	d := &dockerIgnore{}
	for _, l := range strings.Split(text, "\n") {
		l = strings.TrimSpace(l)
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		r := igRule{}
		if strings.HasPrefix(l, "!") {
			r.neg, l = true, l[1:]
			d.hasNeg = true
		}
		r.re = regexp.MustCompile("^" + glob(strings.Trim(l, "/")) + "$")
		d.rules = append(d.rules, r)
	}
	return d
}

func (d *dockerIgnore) ignored(rel string) bool {
	if rel == "Dockerfile" || rel == ".dockerignore" {
		return false
	}
	out := false
	parts := strings.Split(rel, "/")
	for i := range parts {
		sub := strings.Join(parts[:i+1], "/")
		for _, r := range d.rules {
			if r.re.MatchString(sub) {
				out = !r.neg
			}
		}
	}
	return out
}

// ---- two-way sync rules (SyncRules.kt) ----

type syncKind int

const (
	kNoop syncKind = iota
	kUpload
	kDownload
	kConflict
	kDeleteRemote
	kDeleteLocal
	kAdopt
	kForget
)

// A side is the file's stamp (its SHA-256, `v:VERSIONID` or `/` for a folder), "" when it isn't there.
func decide(local, remote, base string, twoWay bool) syncKind {
	if !twoWay {
		if local == "" || local == base {
			return kNoop
		}
		return kUpload
	}
	switch {
	case local == "" && remote == "":
		if base != "" {
			return kForget
		}
		return kNoop
	case remote == "":
		if base == local {
			return kDeleteLocal // the server's copy was deleted and ours never changed
		}
		return kUpload // new here, or changed here after the server's was deleted: a change beats a delete
	case local == "":
		if base == remote {
			return kDeleteRemote
		}
		return kDownload
	case local == remote:
		if base == local {
			return kNoop
		}
		return kAdopt
	case base == "":
		return kConflict
	case local == base:
		return kDownload
	case remote == base:
		return kUpload
	}
	return kConflict
}

type syncAction struct {
	path         string
	kind         syncKind
	conflictPath string
}

// plan: everything to do for one pair, in path (byte) order. `broken`: local files a failed download may have
// cut short; they are replaced from the server and never trusted as changes.
func plan(local, remote, base map[string]string, twoWay bool, device string, broken map[string]bool) []syncAction {
	taken := map[string]bool{}
	all := map[string]bool{}
	for p := range local {
		taken[strings.ToLower(p)] = true
		all[p] = true
	}
	for p := range remote {
		taken[strings.ToLower(p)] = true
		all[p] = true
	}
	for p := range base {
		all[p] = true
	}
	paths := make([]string, 0, len(all))
	for p := range all {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	var out []syncAction
	for _, p := range paths {
		k := decide(local[p], remote[p], base[p], twoWay)
		if twoWay && broken[p] && remote[p] != "" {
			k = kDownload
		}
		switch k {
		case kNoop:
		case kConflict:
			beside := conflictPath(p, device, taken)
			taken[strings.ToLower(beside)] = true
			out = append(out, syncAction{p, k, beside})
		default:
			out = append(out, syncAction{path: p, kind: k})
		}
	}
	return out
}

var conflictBad = regexp.MustCompile(`[/\\\x00-\x1f]`)

// "docs/report.docx" -> "docs/report (conflict, HOST).docx"; a second one for the same path adds a number.
func conflictPath(path, device string, taken map[string]bool) string {
	dir, name := "", path
	if i := strings.LastIndex(path, "/"); i >= 0 {
		dir, name = path[:i], path[i+1:]
	}
	stem, ext := name, ""
	if dot := strings.LastIndex(name, "."); dot > 0 {
		stem, ext = name[:dot], name[dot:]
	}
	who := strings.TrimSpace(conflictBad.ReplaceAllString(device, "_"))
	if who == "" {
		who = "computer"
	}
	if r := []rune(who); len(r) > 40 {
		who = string(r[:40])
	}
	for n := 1; ; n++ {
		label := "conflict, " + who
		if n > 1 {
			label += ", " + strconv.Itoa(n)
		}
		c := stem + " (" + label + ")" + ext
		if dir != "" {
			c = dir + "/" + c
		}
		if !taken[strings.ToLower(c)] {
			return c
		}
	}
}

// massDelete: many deletions at once usually mean a folder that wasn't read properly, not a clean-up.
func massDelete(actions []syncAction, tracked int) bool {
	limit := max(10, tracked/2)
	l, r := 0, 0
	for _, a := range actions {
		switch a.kind {
		case kDeleteLocal:
			l++
		case kDeleteRemote:
			r++
		}
	}
	return l > limit || r > limit
}
