// nimbus registry (everything but `build`, which is in registry.go): repositories, tags, tokens, login,
// access, builds, scans, trash, cleanup and webhooks. See ../cli/CONTRACT.md "Registry".
package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

func rcall(c ctx, method, path string, body, out any) ([]byte, error) {
	return nreq(c, method, "/registry"+path, body, out)
}

var repoRe = regexp.MustCompile(`^[^/:\s]+/[^/:\s][^:\s]*$`)

func repoArg(s string) (string, error) {
	if !repoRe.MatchString(s) {
		return "", failf(2, "REPO is namespace/name.")
	}
	return s, nil
}

// regArity checks how many words follow the subcommand (the same rules and usage lines as Node and bash).
func regArity(sub string, a []string) error {
	type ar struct {
		min, max int
		u        string
	}
	const many = 1 << 30
	op := ""
	if len(a) > 0 {
		op = a[0]
	}
	var x ar
	switch sub {
	case "login":
		x = ar{0, 0, "login [--read-only] [--expires 30d|90d|365d|never] [--no-docker]"}
	case "logout":
		x = ar{0, 0, "logout"}
	case "claim":
		x = ar{1, 1, "claim NAME"}
	case "create":
		x = ar{1, 1, "create REPO [--public] [--description TEXT]"}
	case "info":
		x = ar{1, 1, "info REPO"}
	case "rm":
		x = ar{1, 1, "rm REPO [--yes]"}
	case "rename":
		x = ar{2, 2, "rename REPO NEW"}
	case "archive", "unarchive":
		x = ar{1, 1, sub + " REPO"}
	case "visibility":
		x = ar{2, 2, "visibility REPO public|private"}
	case "description":
		x = ar{2, 2, "description REPO TEXT"}
	case "readme":
		x = ar{1, 2, "readme REPO [FILE|-|--clear]"}
	case "block-critical":
		x = ar{2, 2, "block-critical REPO on|off"}
	case "tags":
		x = ar{1, 1, "tags REPO | tags rm REPO:TAG..."}
		if op == "rm" {
			x = ar{2, many, "tags rm REPO:TAG... [--yes]"}
		}
	case "immutable":
		x = ar{1, many, "immutable REPO [PATTERN... | --clear]"}
	case "tokens":
		switch op {
		case "", "ls":
			x = ar{0, 1, "tokens [ls]"}
		case "create":
			x = ar{2, 2, "tokens create NAME [--access pull|push|delete] [--repo REPO]... [--expires 30d|90d|365d|never]"}
		case "revoke":
			x = ar{2, many, "tokens revoke ID... [--yes]"}
		default:
			return usage("registry tokens [ls] | create NAME | revoke ID...")
		}
	case "access":
		if len(a) < 1 {
			return usage("registry access REPO [add EMAIL ROLE | rm EMAIL | team TEAM ROLE|none]")
		}
		sub2 := ""
		if len(a) > 1 {
			sub2 = a[1]
		}
		switch sub2 {
		case "":
			x = ar{1, 1, "access REPO"}
		case "add":
			x = ar{4, 4, "access REPO add EMAIL ROLE"}
		case "rm":
			x = ar{3, 3, "access REPO rm EMAIL [--yes]"}
		case "team":
			x = ar{4, 4, "access REPO team TEAM ROLE|none"}
		default:
			return usage("registry access REPO [add EMAIL ROLE | rm EMAIL | team TEAM ROLE|none]")
		}
	case "orgs":
		switch op {
		case "", "ls":
			return nil
		case "members":
			mu := "orgs members ORG [add EMAIL ROLE | rm EMAIL]"
			if len(a) < 2 {
				return usage("registry " + mu)
			}
			switch {
			case len(a) == 2:
				return nil
			case a[2] == "add":
				x = ar{5, 5, "orgs members ORG add EMAIL ROLE"}
			case a[2] == "rm":
				x = ar{4, 4, "orgs members ORG rm EMAIL [--yes]"}
			default:
				return usage("registry " + mu)
			}
		default:
			return usage("registry orgs [ls] | members ORG [add EMAIL ROLE | rm EMAIL]")
		}
	case "builds":
		x = ar{0, 1, "builds [REPO] [--limit N]"}
		if has([]string{"info", "logs", "cancel", "rerun"}, op) {
			x = ar{2, 2, "builds " + op + " ID"}
		}
	case "triggers":
		x = ar{1, 1, "triggers REPO"}
		if len(a) == 0 {
			x.u = "triggers REPO | triggers run REPO [RULE] [--branch NAME | --tag NAME]"
		} else if op == "run" {
			x = ar{2, 3, "triggers run REPO [RULE] [--branch NAME | --tag NAME]"}
		}
	case "scan":
		x = ar{1, 1, "scan REPO:TAG [--rescan] | scan REPO --all"}
	case "sbom":
		x = ar{1, 1, "sbom REPO:TAG [--format table|csv|spdx-json]"}
	case "trash":
		switch op {
		case "", "ls":
			x = ar{0, 1, "trash [ls]"}
		case "restore":
			x = ar{2, 2, "trash restore ID [--as NAME]"}
		case "rm":
			x = ar{2, many, "trash rm ID... [--yes]"}
		case "empty":
			x = ar{1, 1, "trash empty [--yes]"}
		default:
			return usage("registry trash [ls] | restore ID [--as NAME] | rm ID... | empty")
		}
	case "cleanup":
		x = ar{1, 1, "cleanup REPO [set ... | --inherit | --preview | --run]"}
		if len(a) > 1 && a[1] == "set" {
			x.max = many
		}
	case "webhooks":
		wu := "webhooks REPO|NAMESPACE [add URL | rm ID | enable ID | disable ID | test ID | log ID]"
		if len(a) < 1 {
			return usage("registry " + wu)
		}
		sub2 := ""
		if len(a) > 1 {
			sub2 = a[1]
		}
		switch sub2 {
		case "":
			x = ar{1, 1, "webhooks REPO|NAMESPACE"}
		case "add":
			x = ar{3, 3, "webhooks REPO|NAMESPACE add URL [--events push,delete,scan,build]"}
		case "rm", "enable", "disable", "test", "log":
			x = ar{3, 3, "webhooks REPO|NAMESPACE " + sub2 + " ID"}
		default:
			return usage("registry " + wu)
		}
	default:
		return nil
	}
	if len(a) < x.min || len(a) > x.max {
		return usage("registry " + x.u)
	}
	return nil
}

// repoTag splits REPO:TAG at the last ":" when what follows has no "/". tag is "" without one.
func repoTag(s string) (repo, tag string, err error) {
	if i := strings.LastIndex(s, ":"); i >= 0 && !strings.Contains(s[i+1:], "/") {
		repo, tag = s[:i], s[i+1:]
	} else {
		repo = s
	}
	repo, err = repoArg(repo)
	return
}

func rq(repo string) string { return "repo=" + url.QueryEscape(repo) }

// pickID matches an id (or a start of 8+ characters) against the list and returns its index.
func pickID(ids []string, arg, what string) (int, error) {
	hit := -1
	for i, id := range ids {
		if id == arg {
			return i, nil
		}
		if len(arg) >= 8 && strings.HasPrefix(id, arg) {
			if hit >= 0 {
				return 0, failf(2, "%s matches more than one %s.", arg, what)
			}
			hit = i
		}
	}
	if hit < 0 {
		return 0, failf(1, "No such %s: %s", what, arg)
	}
	return hit, nil
}

func yesNo(b bool) string {
	if b {
		return "yes"
	}
	return "no"
}

func policyText(p map[string]any) string {
	var out []string
	for _, k := range [][2]string{{"keepLast", "keep-last"}, {"untaggedDays", "untagged-days"}, {"notPulledDays", "not-pulled-days"}, {"keepPattern", "keep-pattern"}, {"deletePattern", "delete-pattern"}} {
		if v, ok := p[k[0]]; ok && v != nil && v != "" {
			if f, isNum := v.(float64); isNum {
				v = int64(f)
			}
			out = append(out, fmt.Sprintf("%s=%v", k[1], v))
		}
	}
	return strings.Join(out, " ")
}

func digest19(d string) string { return d[:min(19, len(d))] }

func registryCmd(flags map[string]string, pos []string) error {
	if len(pos) == 1 {
		page, _ := helpPage("registry")
		fmt.Fprint(os.Stderr, page)
		return fail{"", 2}
	}
	sub, a := pos[1], pos[2:]
	if !has(subcommands["registry"], sub) {
		return unknownSub(pos[0], sub)
	}
	if sub == "build" { // `registry build` with options is handled before parsing; this is the bare form
		return registryBuild(nil)
	}
	if err := regArity(sub, a); err != nil {
		return err
	}
	if sub == "login" || sub == "logout" {
		c, err := getCtx(flags)
		if err != nil {
			return err
		}
		return registryLogin(c, flags, sub == "logout")
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	r := &reg{c: c, flags: flags, a: a}
	switch sub {
	case "claim":
		return r.claim()
	case "ls":
		return r.ls()
	case "create":
		return r.create()
	case "info":
		return r.info()
	case "rm":
		return r.rm()
	case "rename", "archive", "unarchive", "visibility", "description", "block-critical":
		return r.patch(sub)
	case "readme":
		return r.readme()
	case "tags":
		return r.tags()
	case "immutable":
		return r.immutable()
	case "tokens":
		return r.tokens()
	case "access":
		return r.access()
	case "orgs":
		return r.orgs()
	case "builds":
		return r.builds()
	case "triggers":
		return r.triggers()
	case "scan":
		return r.scan()
	case "sbom":
		return r.sbom()
	case "trash":
		return r.trash()
	case "cleanup":
		return r.cleanup()
	case "webhooks":
		return r.webhooks()
	}
	return nil
}

type reg struct {
	c     ctx
	flags map[string]string
	a     []string
}

func (r *reg) arg(i int) string {
	if i < len(r.a) {
		return r.a[i]
	}
	return ""
}

func (r *reg) json() bool { return r.flags["json"] != "" }

func (r *reg) repo(i int, u string) (string, error) {
	if i >= len(r.a) {
		return "", usage("registry " + u)
	}
	return repoArg(r.a[i])
}

func (r *reg) claim() error {
	name := r.arg(0)
	if name == "" {
		return usage("registry claim NAME")
	}
	var chk struct{ Error string }
	_, _ = rcall(r.c, "GET", "/name?name="+url.QueryEscape(name), nil, &chk)
	if chk.Error != "" {
		return failf(1, "%s", chk.Error)
	}
	raw, err := rcall(r.c, "POST", "/name", map[string]any{"name": name}, nil)
	if err != nil {
		return err
	}
	done(r.flags, raw, "claimed "+name)
	return nil
}

func (r *reg) ls() error {
	var l struct {
		Repos []struct {
			FullName, Role, PushedAt string
			IsPublic, Archived       bool
			Tags                     int
			Bytes                    float64
		}
	}
	raw, err := rcall(r.c, "GET", "/repos", nil, &l)
	if err != nil {
		return err
	}
	if r.json() {
		printRaw(raw)
		return nil
	}
	if len(l.Repos) == 0 {
		fmt.Println("No repositories.")
		return nil
	}
	var rows [][]string
	for _, x := range l.Repos {
		vis := "private"
		if x.IsPublic {
			vis = "public"
		}
		if x.Archived {
			vis += " (archived)"
		}
		rows = append(rows, []string{x.FullName, x.Role, vis, strconv.Itoa(x.Tags), sizeStr(r.flags, int64(x.Bytes)), fmtTime(x.PushedAt)})
	}
	table([]string{"REPO", "ROLE", "VISIBILITY", "TAGS", "SIZE", "PUSHED"}, rows)
	return nil
}

func (r *reg) create() error {
	repo, err := r.repo(0, "create REPO [--public] [--description TEXT]")
	if err != nil {
		return err
	}
	raw, err := rcall(r.c, "POST", "/repos", map[string]any{"repo": repo, "public": r.flags["public"] != "", "description": r.flags["description"]}, nil)
	if err != nil {
		return err
	}
	done(r.flags, raw, "created "+repo)
	return nil
}

type repoInfo struct {
	FullName, Role, Description string
	IsPublic, Archived          bool
	ImmutablePattern            string
	BlockCritical               bool
	Policy, NsPolicy            map[string]any
	Moved                       *struct{ From, Until string }
	Bytes                       float64
	Tags                        int
	Readme                      struct {
		Source   *string
		Markdown string
	}
}

func (r *reg) getRepo(repo string) (*repoInfo, []byte, error) {
	var i repoInfo
	raw, err := rcall(r.c, "GET", "/repo?"+rq(repo), nil, &i)
	return &i, raw, err
}

func (r *reg) info() error {
	repo, err := r.repo(0, "info REPO")
	if err != nil {
		return err
	}
	i, raw, err := r.getRepo(repo)
	if err != nil {
		return err
	}
	if r.json() {
		printRaw(raw)
		return nil
	}
	vis := "private"
	if i.IsPublic {
		vis = "public"
	}
	cleanup := "-"
	if t := policyText(i.Policy); t != "" {
		cleanup = t + " (this repository)"
	} else if t := policyText(i.NsPolicy); t != "" {
		cleanup = t + " (registry name)"
	}
	readme := map[string]string{"custom": "custom", "annotation": "from image"}[deref(i.Readme.Source)]
	rows := [][2]string{{"repo", i.FullName}, {"visibility", vis}, {"role", i.Role}, {"description", dash(i.Description)},
		{"archived", yesNo(i.Archived)}, {"tags", strconv.Itoa(i.Tags)}, {"size", sizeStr(r.flags, int64(i.Bytes))},
		{"immutable", dash(i.ImmutablePattern)}, {"block-critical", map[bool]string{true: "on", false: "off"}[i.BlockCritical]}, {"cleanup", cleanup}}
	if i.Moved != nil {
		rows = append(rows, [2]string{"moved", fmt.Sprintf("was %s until %s", i.Moved.From, fmtTime(i.Moved.Until))})
	}
	rows = append(rows, [2]string{"readme", first(readme, "none")})
	printBlock(blockWidth(rows), "", rows)
	return nil
}

func (r *reg) rm() error {
	repo, err := r.repo(0, "rm REPO [--yes]")
	if err != nil {
		return err
	}
	i, _, err := r.getRepo(repo)
	if err != nil {
		return err
	}
	if err := ask(r.flags, fmt.Sprintf("Delete %s (%d tags, %s)? It stays in Trash for 7 days.", repo, i.Tags, sizeStr(r.flags, int64(i.Bytes)))); err != nil {
		return err
	}
	raw, err := rcall(r.c, "DELETE", "/repo?"+rq(repo), nil, nil)
	if err != nil {
		return err
	}
	done(r.flags, raw, fmt.Sprintf("deleted %s (in Trash for 7 days)", repo))
	return nil
}

// patch: rename, archive, unarchive, visibility, description and block-critical, all PATCH /repo.
func (r *reg) patch(sub string) error {
	repo, err := r.repo(0, sub+" REPO ...")
	if err != nil {
		return err
	}
	body := map[string]any{"repo": repo}
	var line string
	switch sub {
	case "rename":
		if len(r.a) != 2 {
			return usage("registry rename REPO NEW")
		}
		neu := r.a[1]
		if !strings.Contains(neu, "/") {
			neu = strings.SplitN(repo, "/", 2)[0] + "/" + neu
		}
		body["rename"] = neu
		line = fmt.Sprintf("renamed %s to %s (the old name still works for 30 days)", repo, neu)
	case "archive", "unarchive":
		body["archived"] = sub == "archive"
		line = sub + "d " + repo
	case "visibility":
		if v := r.arg(1); v != "public" && v != "private" {
			return failf(2, "Say public or private.")
		}
		body["public"] = r.a[1] == "public"
		line = fmt.Sprintf("%s is now %s", repo, r.a[1])
	case "description":
		if len(r.a) != 2 {
			return usage("registry description REPO TEXT")
		}
		body["description"] = r.a[1]
		line = "updated " + repo
	case "block-critical":
		on, err := onOff(r.arg(1))
		if err != nil {
			return err
		}
		body["blockCritical"] = on
		line = repo + " no longer blocks pulls"
		if on {
			line = repo + " blocks pulls of images with critical findings"
		}
	}
	raw, err := rcall(r.c, "PATCH", "/repo", body, nil)
	if err != nil {
		return err
	}
	done(r.flags, raw, line)
	return nil
}

func (r *reg) readme() error {
	repo, err := r.repo(0, "readme REPO [FILE|-|--clear]")
	if err != nil {
		return err
	}
	if len(r.a) == 1 && r.flags["clear"] == "" {
		i, raw, err := r.getRepo(repo)
		if err != nil {
			return err
		}
		if r.json() {
			printRaw(raw)
		} else {
			fmt.Print(i.Readme.Markdown)
		}
		return nil
	}
	var text any
	line := "reset the README of " + repo
	if r.flags["clear"] == "" {
		var data []byte
		if r.a[1] == "-" {
			data, err = io.ReadAll(os.Stdin)
		} else {
			data, err = os.ReadFile(r.a[1])
		}
		if err != nil {
			return failf(1, "Can't read %s.", r.a[1])
		}
		if len(data) > 64*1024 {
			return failf(2, "The README can be 64 KB at most.")
		}
		text, line = string(data), "updated the README of "+repo
	}
	raw, err := rcall(r.c, "PATCH", "/repo", map[string]any{"repo": repo, "readme": text}, nil)
	if err != nil {
		return err
	}
	done(r.flags, raw, line)
	return nil
}

// ---- tags ----

func (r *reg) tags() error {
	if r.arg(0) == "rm" {
		return r.tagsRm()
	}
	repo, err := r.repo(0, "tags REPO")
	if err != nil {
		return err
	}
	var t struct {
		Scan bool
		Tags []struct {
			Name, Digest, PushedAt string
			Bytes                  float64
			Platforms              []string
			Immutable              bool
			Scan                   *scanSummary
		}
	}
	raw, err := rcall(r.c, "GET", "/tags?"+rq(repo), nil, &t)
	if err != nil {
		return err
	}
	if r.json() {
		printRaw(raw)
		return nil
	}
	if len(t.Tags) == 0 {
		fmt.Println("No tags.")
		return nil
	}
	head := []string{"TAG", "DIGEST", "SIZE", "PLATFORMS", "PUSHED"}
	if t.Scan {
		head = append(head, "SCAN")
	}
	head = append(head, "FLAGS")
	var rows [][]string
	for _, x := range t.Tags {
		row := []string{x.Name, digest19(x.Digest), sizeStr(r.flags, int64(x.Bytes)), dash(strings.Join(x.Platforms, ",")), fmtTime(x.PushedAt)}
		if t.Scan {
			s := "-"
			if x.Scan != nil {
				s = first(x.Scan.Status, "-")
				if x.Scan.Status == "done" {
					s = fmt.Sprintf("C%d H%d M%d L%d", x.Scan.Critical, x.Scan.High, x.Scan.Medium, x.Scan.Low)
				}
			}
			row = append(row, s)
		}
		row = append(row, map[bool]string{true: "immutable", false: "-"}[x.Immutable])
		rows = append(rows, row)
	}
	table(head, rows)
	return nil
}

type scanSummary struct {
	Status                      string
	Critical, High, Medium, Low int
	ScannedAt                   *string
}

func (r *reg) tagsRm() error {
	args := r.a[1:]
	if len(args) == 0 {
		return usage("registry tags rm REPO:TAG... [--yes]")
	}
	var repo string
	var tags []string
	for _, s := range args {
		rp, tag, err := repoTag(s)
		if err != nil {
			return err
		}
		if tag == "" {
			return failf(2, "Name a tag: REPO:TAG.")
		}
		if repo != "" && rp != repo {
			return failf(2, "Name one repository.")
		}
		repo = rp
		tags = append(tags, tag)
	}
	if err := ask(r.flags, fmt.Sprintf("Delete %d tag(s) from %s: %s", len(tags), repo, strings.Join(tags, ", "))); err != nil {
		return err
	}
	var deleted []string
	skipped := 0
	for i := 0; i < len(tags); i += 200 {
		var out struct {
			Deleted []string
			Skipped []struct{ Tag, Error string }
		}
		if _, err := rcall(r.c, "POST", "/tags/delete", map[string]any{"repo": repo, "tags": tags[i:min(i+200, len(tags))]}, &out); err != nil {
			return err
		}
		for _, d := range out.Deleted {
			deleted = append(deleted, d)
			if !r.json() {
				fmt.Printf("deleted %s:%s\n", repo, d)
			}
		}
		for _, s := range out.Skipped {
			skipped++
			fmt.Fprintf(os.Stderr, "skipped %s:%s: %s\n", repo, s.Tag, s.Error)
		}
	}
	if r.json() {
		printJSON(map[string]any{"deleted": deleted})
	}
	if skipped > 0 {
		return fail{"", 1}
	}
	return nil
}

func (r *reg) immutable() error {
	repo, err := r.repo(0, "immutable REPO [PATTERN... | --clear]")
	if err != nil {
		return err
	}
	pats := r.a[1:]
	if len(pats) == 0 && r.flags["clear"] == "" {
		i, raw, err := r.getRepo(repo)
		if err != nil {
			return err
		}
		switch {
		case r.json():
			printRaw(raw)
		case i.ImmutablePattern == "":
			fmt.Println("No immutable pattern.")
		default:
			fmt.Println(i.ImmutablePattern)
		}
		return nil
	}
	value, line := "", fmt.Sprintf("%s has no immutable tags now", repo)
	if r.flags["clear"] == "" {
		for _, p := range pats {
			if strings.HasPrefix(p, "re:") && len(pats) > 1 {
				return failf(2, "A regular expression can't be combined with other patterns.")
			}
		}
		value = strings.Join(pats, ",")
		line = fmt.Sprintf("immutable tags of %s: %s", repo, value)
	}
	raw, err := rcall(r.c, "PATCH", "/repo", map[string]any{"repo": repo, "immutable": value}, nil)
	if err != nil {
		return err
	}
	done(r.flags, raw, line)
	return nil
}

// ---- tokens and login ----

type tokenRow struct {
	ID, Name, Access, ExpiresAt, LastUsedAt string
	AllRepos, Expired                       bool
	Repos                                   []string
}

func (r *reg) tokenList() ([]tokenRow, []byte, error) {
	var l struct{ Tokens []tokenRow }
	raw, err := rcall(r.c, "GET", "/tokens", nil, &l)
	return l.Tokens, raw, err
}

func (r *reg) tokens() error {
	sub := r.arg(0)
	switch sub {
	case "", "ls":
		ts, raw, err := r.tokenList()
		if err != nil {
			return err
		}
		if r.json() {
			printRaw(raw)
			return nil
		}
		if len(ts) == 0 {
			fmt.Println("No tokens.")
			return nil
		}
		var rows [][]string
		for _, t := range ts {
			repos, exp := "all", "never"
			if !t.AllRepos {
				repos = strings.Join(t.Repos, ",")
			}
			if t.Expired {
				exp = "expired"
			} else if t.ExpiresAt != "" {
				exp = fmtTime(t.ExpiresAt)
			}
			used := "never"
			if t.LastUsedAt != "" {
				used = fmtTime(t.LastUsedAt)
			}
			rows = append(rows, []string{id8(t.ID), t.Name, t.Access, repos, exp, used})
		}
		table([]string{"ID", "NAME", "ACCESS", "REPOS", "EXPIRES", "LAST USED"}, rows)
		return nil
	case "create":
		if len(r.a) != 2 {
			return usage("registry tokens create NAME [--access pull|push|delete] [--repo REPO]... [--expires 30d|90d|365d|never]")
		}
		access := first(r.flags["access"], "pull")
		if !has([]string{"pull", "push", "delete"}, access) {
			return failf(2, "--access is pull, push or delete.")
		}
		exp := first(r.flags["expires"], "90d")
		days, ok := map[string]string{"30d": "30", "90d": "90", "365d": "365", "never": "never"}[exp]
		if !ok {
			return failf(2, "--expires is 30d, 90d, 365d or never.")
		}
		body := map[string]any{"name": r.a[1], "access": access, "expiry": days}
		repos := splitList(r.flags["repo"])
		if len(repos) > 0 {
			body["repos"] = repos
		}
		var out struct{ Token string }
		raw, err := rcall(r.c, "POST", "/tokens", body, &out)
		if err != nil {
			return err
		}
		if r.json() {
			printRaw(raw)
		} else {
			fmt.Println(out.Token)
		}
		scope, when := "all repositories", "never expires"
		if len(repos) > 0 {
			scope = strings.Join(repos, ", ")
		}
		if days != "never" {
			when = "expires in " + days + " days"
		}
		fmt.Fprintf(os.Stderr, "created token %s (%s, %s, %s)\n", r.a[1], access, scope, when)
		return nil
	case "revoke":
		if len(r.a) < 2 {
			return usage("registry tokens revoke ID... [--yes]")
		}
		ts, _, err := r.tokenList()
		if err != nil {
			return err
		}
		ids := make([]string, len(ts))
		for i, t := range ts {
			ids[i] = t.ID
		}
		var pick []tokenRow
		for _, a := range r.a[1:] {
			i, err := pickID(ids, a, "token")
			if err != nil {
				return err
			}
			pick = append(pick, ts[i])
		}
		items := make([]string, len(pick))
		for i, t := range pick {
			items[i] = fmt.Sprintf("%s (%s)", t.Name, id8(t.ID))
		}
		if err := ask(r.flags, "Revoke:", items...); err != nil {
			return err
		}
		for _, t := range pick {
			raw, err := rcall(r.c, "DELETE", "/tokens/"+t.ID, nil, nil)
			if err != nil {
				return err
			}
			done(r.flags, raw, "revoked "+t.Name)
		}
		return nil
	}
	return failf(2, "Unknown subcommand %s. Run 'nimbus help registry tokens'.", sub)
}

func registryLogin(c ctx, flags map[string]string, logout bool) error {
	host, _ := os.Hostname()
	if logout {
		var out struct {
			Revoked  int
			Registry string
		}
		raw, err := rcall(c, "DELETE", "/login?host="+url.QueryEscape(host), nil, &out)
		if err != nil {
			return err
		}
		for _, t := range []string{"docker", "podman"} {
			if p, err := exec.LookPath(t); err == nil {
				_ = exec.Command(p, "logout", out.Registry).Run()
			}
		}
		if flags["json"] != "" {
			printRaw(raw)
			return nil
		}
		if out.Revoked > 0 {
			fmt.Printf("revoked the token CLI on %s\n", host)
		}
		fmt.Printf("logged out of %s\n", out.Registry)
		return nil
	}
	var days any = 90
	switch e := first(flags["expires"], "90d"); e {
	case "30d", "90d", "365d":
		days, _ = strconv.Atoi(strings.TrimSuffix(e, "d"))
	case "never":
		days = nil
	default:
		return failf(2, "--expires is 30d, 90d, 365d or never.")
	}
	noDocker := flags["no-docker"] != ""
	var tools []string
	for _, t := range []string{"docker", "podman"} {
		if _, err := exec.LookPath(t); err == nil {
			tools = append(tools, t)
		}
	}
	if !noDocker && !has(tools, "docker") {
		return failf(1, "docker isn't installed. Use --no-docker to print the token instead.")
	}
	var out struct {
		Token, Name, Access, ExpiresAt, Registry string
	}
	raw, err := rcall(c, "POST", "/login", map[string]any{"host": host, "readOnly": flags["read-only"] != "", "expiresDays": days}, &out)
	if err != nil {
		return err
	}
	if noDocker {
		if flags["json"] != "" {
			printRaw(raw)
		} else {
			fmt.Println(out.Token)
		}
		fmt.Fprintf(os.Stderr, "Use it with: docker login %s -u nimbus\n", out.Registry)
		return nil
	}
	say := func(s string) { // with --json only the JSON goes to stdout
		if flags["json"] != "" {
			fmt.Fprintln(os.Stderr, s)
		} else {
			fmt.Println(s)
		}
	}
	for _, t := range tools {
		cmd := exec.Command(t, "login", out.Registry, "-u", "nimbus", "--password-stdin")
		cmd.Stdin = strings.NewReader(out.Token)
		o, err := cmd.CombinedOutput()
		if err == nil {
			say(fmt.Sprintf("logged in to %s with %s", out.Registry, t))
			continue
		}
		if t == "podman" {
			fmt.Fprintln(os.Stderr, "nimbus: podman login failed.")
			continue
		}
		os.Stderr.Write(o)
		_, _, _ = ncall(c, "DELETE", "/registry/login?host="+url.QueryEscape(host), nil)
		return failf(1, "docker login failed.")
	}
	acc, when := "push+pull", "never expires"
	if out.Access == "pull" {
		acc = "pull only"
	}
	if t, err := time.Parse(time.RFC3339, out.ExpiresAt); err == nil {
		when = "expires " + t.Local().Format("2006-01-02")
	}
	if flags["json"] != "" {
		printRaw(raw)
	}
	say(fmt.Sprintf("token %s: %s, %s", out.Name, acc, when))
	return nil
}

// ---- access and orgs ----

func (r *reg) access() error {
	repo, err := r.repo(0, "access REPO [add EMAIL ROLE | rm EMAIL | team TEAM ROLE|none]")
	if err != nil {
		return err
	}
	switch r.arg(1) {
	case "":
		var out struct {
			Collaborators []struct{ Name, Email, Role string }
			Teams         []struct{ Name, Role string }
			OrgTeams      []struct{ ID, Name string }
		}
		raw, err := rcall(r.c, "GET", "/access?"+rq(repo), nil, &out)
		if err != nil {
			return err
		}
		if r.json() {
			printRaw(raw)
			return nil
		}
		if len(out.Collaborators) == 0 {
			fmt.Println("No collaborators.")
		} else {
			var rows [][]string
			for _, x := range out.Collaborators {
				rows = append(rows, []string{x.Name, x.Email, x.Role})
			}
			table([]string{"NAME", "EMAIL", "ROLE"}, rows)
		}
		if len(out.OrgTeams) > 0 {
			fmt.Println()
			if len(out.Teams) == 0 {
				fmt.Println("No teams.")
			} else {
				var rows [][]string
				for _, x := range out.Teams {
					rows = append(rows, []string{x.Name, x.Role})
				}
				table([]string{"TEAM", "ROLE"}, rows)
			}
		}
		return nil
	case "add":
		if !has([]string{"read", "write", "admin"}, r.a[3]) {
			return failf(2, "ROLE is read, write or admin.")
		}
		raw, err := rcall(r.c, "POST", "/access", map[string]any{"repo": repo, "email": r.a[2], "role": r.a[3]}, nil)
		if err != nil {
			return err
		}
		done(r.flags, raw, fmt.Sprintf("%s is now %s on %s", r.a[2], r.a[3], repo))
	case "rm":
		if len(r.a) != 3 {
			return usage("registry access REPO rm EMAIL [--yes]")
		}
		if err := ask(r.flags, fmt.Sprintf("Remove %s from %s?", r.a[2], repo)); err != nil {
			return err
		}
		raw, err := rcall(r.c, "DELETE", "/access?"+rq(repo)+"&email="+url.QueryEscape(r.a[2]), nil, nil)
		if err != nil {
			return err
		}
		done(r.flags, raw, fmt.Sprintf("removed %s from %s", r.a[2], repo))
	case "team":
		if !has([]string{"read", "write", "admin", "none"}, r.a[3]) {
			return failf(2, "ROLE is read, write, admin or none.")
		}
		var role any = r.a[3]
		line := fmt.Sprintf("%s now has %s on %s", r.a[2], r.a[3], repo)
		if r.a[3] == "none" {
			role, line = nil, fmt.Sprintf("%s no longer has access to %s", r.a[2], repo)
		}
		raw, err := rcall(r.c, "POST", "/access/team", map[string]any{"repo": repo, "team": r.a[2], "role": role}, nil)
		if err != nil {
			return err
		}
		done(r.flags, raw, line)
	default:
		return failf(2, "Unknown subcommand %s. Run 'nimbus help registry access'.", r.a[1])
	}
	return nil
}

func (r *reg) orgs() error {
	switch r.arg(0) {
	case "", "ls":
		var out struct {
			Orgs []struct {
				Name, Role     string
				Members, Repos int
			}
		}
		raw, err := rcall(r.c, "GET", "/orgs", nil, &out)
		if err != nil {
			return err
		}
		if r.json() {
			printRaw(raw)
			return nil
		}
		if len(out.Orgs) == 0 {
			fmt.Println("No orgs.")
			return nil
		}
		var rows [][]string
		for _, o := range out.Orgs {
			rows = append(rows, []string{o.Name, o.Role, strconv.Itoa(o.Members), strconv.Itoa(o.Repos)})
		}
		table([]string{"NAME", "ROLE", "MEMBERS", "REPOS"}, rows)
		return nil
	case "members":
		if len(r.a) < 2 {
			return usage("registry orgs members ORG [add EMAIL ROLE | rm EMAIL]")
		}
		org := r.a[1]
		switch r.arg(2) {
		case "":
			var out struct {
				Members []struct{ Name, Email, Role string }
			}
			raw, err := rcall(r.c, "GET", "/orgs?org="+url.QueryEscape(org), nil, &out)
			if err != nil {
				return err
			}
			if r.json() {
				printRaw(raw)
				return nil
			}
			var rows [][]string
			for _, m := range out.Members {
				rows = append(rows, []string{m.Name, m.Email, m.Role})
			}
			table([]string{"NAME", "EMAIL", "ROLE"}, rows)
		case "add":
			if !has([]string{"owner", "write", "read"}, r.a[4]) {
				return failf(2, "ROLE is owner, write or read.")
			}
			raw, err := rcall(r.c, "POST", "/orgs", map[string]any{"org": org, "email": r.a[3], "role": r.a[4]}, nil)
			if err != nil {
				return err
			}
			done(r.flags, raw, fmt.Sprintf("%s is now %s in %s", r.a[3], r.a[4], org))
		case "rm":
			if len(r.a) != 4 {
				return usage("registry orgs members ORG rm EMAIL [--yes]")
			}
			if err := ask(r.flags, fmt.Sprintf("Remove %s from %s?", r.a[3], org)); err != nil {
				return err
			}
			raw, err := rcall(r.c, "DELETE", "/orgs?org="+url.QueryEscape(org)+"&email="+url.QueryEscape(r.a[3]), nil, nil)
			if err != nil {
				return err
			}
			done(r.flags, raw, fmt.Sprintf("removed %s from %s", r.a[3], org))
		default:
			return failf(2, "Unknown subcommand %s. Run 'nimbus help registry orgs'.", r.a[2])
		}
		return nil
	}
	return failf(2, "Unknown subcommand %s. Run 'nimbus help registry orgs'.", r.a[0])
}

// ---- builds and triggers ----

func took(start, end string) string {
	s, e1 := time.Parse(time.RFC3339, start)
	f, e2 := time.Parse(time.RFC3339, end)
	if e1 != nil || e2 != nil {
		return "-"
	}
	n := int(f.Sub(s).Seconds())
	switch {
	case n < 60:
		return fmt.Sprintf("%ds", n)
	case n < 3600:
		return fmt.Sprintf("%dm %ds", n/60, n%60)
	}
	return fmt.Sprintf("%dh %dm", n/3600, n%3600/60)
}

type buildRow struct {
	ID, Repo, Status, Reason, Trigger, Ref, Commit, Digest, Rule, Who string
	Tags                                                              []string
	CreatedAt, StartedAt, FinishedAt                                  string
}

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$`)

// buildID: a full build id as is, else a start of 8+ characters matched against the latest 100 builds.
func (r *reg) buildID(arg string) (string, error) {
	if uuidRe.MatchString(arg) {
		return arg, nil
	}
	var l struct{ Builds []struct{ ID string } }
	if _, err := rcall(r.c, "GET", "/builds?limit=100", nil, &l); err != nil {
		return "", err
	}
	ids := make([]string, len(l.Builds))
	for i, b := range l.Builds {
		ids[i] = b.ID
	}
	i, err := pickID(ids, arg, "build")
	if err != nil {
		return "", err
	}
	return ids[i], nil
}

func (r *reg) builds() error {
	switch sub := r.arg(0); sub {
	case "info", "logs", "cancel", "rerun":
		if len(r.a) != 2 {
			return usage("registry builds " + sub + " ID")
		}
		id, err := r.buildID(r.a[1])
		if err != nil {
			return err
		}
		switch sub {
		case "info":
			var b buildRow
			raw, err := rcall(r.c, "GET", "/builds/"+url.PathEscape(id), nil, &b)
			if err != nil {
				return err
			}
			if r.json() {
				printRaw(raw)
				return nil
			}
			rows := [][2]string{{"id", b.ID}, {"repo", dash(b.Repo)}, {"status", dash(b.Status)}}
			if b.Reason != "" {
				rows = append(rows, [2]string{"reason", b.Reason})
			}
			rows = append(rows, [2]string{"trigger", dash(b.Trigger)}, [2]string{"ref", dash(b.Ref)}, [2]string{"commit", dash(b.Commit)},
				[2]string{"tags", dash(strings.Join(b.Tags, ","))}, [2]string{"digest", dash(b.Digest)}, [2]string{"rule", dash(b.Rule)},
				[2]string{"by", dash(b.Who)}, [2]string{"created", timeOrS(b.CreatedAt)}, [2]string{"started", timeOrS(b.StartedAt)}, [2]string{"finished", timeOrS(b.FinishedAt)})
			printBlock(blockWidth(rows), "", rows)
		case "logs":
			if r.flags["follow"] != "" {
				status, reason, err := followLoop(r.c.server, r.c.token, id)
				if err != nil {
					return err
				}
				if status == "success" {
					return nil
				}
				if reason != "" {
					fmt.Fprintln(os.Stderr, reason)
				}
				return fail{"", 1}
			}
			_, b, err := ncall(r.c, "GET", "/registry/builds/"+url.PathEscape(id)+"/log", nil)
			if err != nil {
				return err
			}
			fmt.Print(string(b))
			if len(b) > 0 && b[len(b)-1] != '\n' {
				fmt.Println()
			}
		case "cancel":
			raw, err := rcall(r.c, "POST", "/builds/"+url.PathEscape(id)+"/cancel", nil, nil)
			if err != nil {
				return err
			}
			done(r.flags, raw, "cancelled "+id8(id))
		case "rerun":
			var out struct{ ID string }
			raw, err := rcall(r.c, "POST", "/builds/"+url.PathEscape(id)+"/rerun", nil, &out)
			if err != nil {
				return err
			}
			done(r.flags, raw, "started build "+id8(out.ID))
		}
		return nil
	}
	limit := 30
	if v := r.flags["limit"]; v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 {
			return failf(2, "--limit is a number from 1 to 100.")
		}
		limit = min(n, 100)
	}
	q := "/builds?limit=" + strconv.Itoa(limit)
	if len(r.a) > 0 {
		repo, err := repoArg(r.a[0])
		if err != nil {
			return err
		}
		q += "&" + rq(repo)
	}
	var out struct{ Builds []buildRow }
	raw, err := rcall(r.c, "GET", q, nil, &out)
	if err != nil {
		return err
	}
	if r.json() {
		printRaw(raw)
		return nil
	}
	if len(out.Builds) == 0 {
		fmt.Println("No builds.")
		return nil
	}
	var rows [][]string
	for _, b := range out.Builds {
		rows = append(rows, []string{id8(b.ID), b.Repo, b.Status, dash(b.Trigger), dash(b.Ref), dash(strings.Join(b.Tags, ",")), timeOrS(b.CreatedAt), took(b.StartedAt, b.FinishedAt)})
	}
	table([]string{"ID", "REPO", "STATUS", "TRIGGER", "REF", "TAGS", "CREATED", "TOOK"}, rows)
	return nil
}

func timeOrS(s string) string {
	if s == "" {
		return "-"
	}
	return fmtTime(s)
}

type ruleRow struct {
	ID, SourceType, Pattern, Schedule string
	Tags, Platforms                   []string
	Enabled                           bool
}

func (r *reg) triggers() error {
	if r.arg(0) == "run" {
		repo, err := repoArg(r.arg(1))
		if err != nil {
			return err
		}
		body := map[string]any{"repo": repo}
		if rule := r.arg(2); rule != "" {
			var t struct{ Rules []ruleRow }
			if _, err := rcall(r.c, "GET", "/triggers?"+rq(repo), nil, &t); err != nil {
				return err
			}
			ids := make([]string, len(t.Rules))
			for i, x := range t.Rules {
				ids[i] = x.ID
			}
			i, err := pickRule(ids, rule)
			if err != nil {
				return err
			}
			body["rule"] = ids[i]
		}
		if b := r.flags["branch"]; b != "" {
			body["ref"] = map[string]string{"type": "branch", "name": b}
		} else if t := r.flags["tag"]; t != "" {
			body["ref"] = map[string]string{"type": "tag", "name": t}
		}
		var out struct{ ID string }
		raw, err := rcall(r.c, "POST", "/triggers/run", body, &out)
		if err != nil {
			return err
		}
		done(r.flags, raw, "started build "+id8(out.ID))
		return nil
	}
	repo, err := r.repo(0, "triggers REPO")
	if err != nil {
		return err
	}
	var t struct {
		Source *struct{ Kind, URL, WebhookUrl string }
		Rules  []ruleRow
	}
	raw, err := rcall(r.c, "GET", "/triggers?"+rq(repo), nil, &t)
	if err != nil {
		return err
	}
	if r.json() {
		printRaw(raw)
		return nil
	}
	src := "none"
	if t.Source != nil {
		src = strings.TrimSpace(t.Source.Kind + " " + t.Source.URL)
	}
	rows := [][2]string{{"source", src}}
	if t.Source != nil && t.Source.WebhookUrl != "" {
		rows = append(rows, [2]string{"webhook", t.Source.WebhookUrl})
	}
	printBlock(blockWidth(rows), "", rows)
	fmt.Println()
	if len(t.Rules) == 0 {
		fmt.Println("No build rules.")
		return nil
	}
	var out [][]string
	for _, x := range t.Rules {
		out = append(out, []string{id8(x.ID), dash(x.SourceType), dash(x.Pattern), dash(strings.Join(x.Tags, ",")), dash(strings.Join(x.Platforms, ",")), dash(x.Schedule), yesNo(x.Enabled)})
	}
	table([]string{"RULE", "TYPE", "PATTERN", "TAGS", "PLATFORMS", "SCHEDULE", "ENABLED"}, out)
	return nil
}

// pickRule: a rule id or the start of one (any length, as long as it is unique).
func pickRule(ids []string, arg string) (int, error) {
	hit := -1
	for i, id := range ids {
		if id == arg {
			return i, nil
		}
		if arg != "" && strings.HasPrefix(id, arg) {
			if hit >= 0 {
				return 0, failf(2, "%s matches more than one rule.", arg)
			}
			hit = i
		}
	}
	if hit < 0 {
		return 0, failf(1, "No such rule: %s", arg)
	}
	return hit, nil
}

// ---- scans and sbom ----

func scanErr() error { return failf(1, "Scanning isn't turned on on this server.") }

func (r *reg) scan() error {
	if len(r.a) != 1 {
		return failf(2, "scan needs REPO:TAG, or REPO --all.")
	}
	repo, tag, err := repoTag(r.a[0])
	if err != nil {
		return err
	}
	if tag == "" {
		if r.flags["all"] == "" {
			return failf(2, "scan needs REPO:TAG, or REPO --all.")
		}
		var t struct {
			Scan bool
			Tags []struct {
				Name string
				Scan *struct {
					Status                      string
					Critical, High, Medium, Low *int
					ScannedAt                   *string
				}
			}
		}
		raw, err := rcall(r.c, "GET", "/tags?"+rq(repo), nil, &t)
		if err != nil {
			return err
		}
		if !t.Scan {
			return scanErr()
		}
		if r.json() {
			printRaw(raw)
			return nil
		}
		n := func(v *int) string {
			if v == nil {
				return "-"
			}
			return strconv.Itoa(*v)
		}
		var rows [][]string
		for _, x := range t.Tags {
			row := []string{x.Name, "-", "-", "-", "-", "-", "-"}
			if s := x.Scan; s != nil {
				row = []string{x.Name, first(s.Status, "-"), n(s.Critical), n(s.High), n(s.Medium), n(s.Low), timeOr(s.ScannedAt, "-")}
			}
			rows = append(rows, row)
		}
		table([]string{"TAG", "STATUS", "CRITICAL", "HIGH", "MEDIUM", "LOW", "SCANNED"}, rows)
		return nil
	}
	if r.flags["rescan"] != "" {
		raw, err := rcall(r.c, "POST", "/scan", map[string]any{"repo": repo, "tag": tag}, nil)
		if err != nil {
			return err
		}
		done(r.flags, raw, fmt.Sprintf("scan queued for %s:%s", repo, tag))
		return nil
	}
	var s struct {
		Scan, Digest, Status, Error string
		Critical, High, Medium, Low int
		ScannedAt                   *string
		Vulns                       []struct{ ID, Pkg, Installed, Fixed, Severity, Title string }
	}
	raw, err := rcall(r.c, "GET", "/scan?"+rq(repo)+"&tag="+url.QueryEscape(tag), nil, &s)
	if err != nil {
		return err
	}
	if s.Scan == "off" {
		return scanErr()
	}
	if r.json() {
		printRaw(raw)
		return nil
	}
	rows := [][2]string{{"image", fmt.Sprintf("%s:%s (%s)", repo, tag, digest19(s.Digest))}, {"status", first(s.Status, "not scanned")}}
	if s.Status == "done" {
		rows = append(rows, [2]string{"critical", strconv.Itoa(s.Critical)}, [2]string{"high", strconv.Itoa(s.High)},
			[2]string{"medium", strconv.Itoa(s.Medium)}, [2]string{"low", strconv.Itoa(s.Low)}, [2]string{"scanned", timeOr(s.ScannedAt, "-")})
	}
	if s.Error != "" {
		rows = append(rows, [2]string{"error", s.Error})
	}
	printBlock(blockWidth(rows), "", rows)
	if len(s.Vulns) > 0 {
		fmt.Println()
		var out [][]string
		for _, v := range s.Vulns {
			out = append(out, []string{dash(v.ID), dash(v.Severity), dash(v.Pkg), dash(v.Installed), dash(v.Fixed), dash(v.Title)})
		}
		table([]string{"ID", "SEVERITY", "PACKAGE", "INSTALLED", "FIXED", "TITLE"}, out)
	}
	return nil
}

func (r *reg) sbom() error {
	if len(r.a) != 1 {
		return usage("registry sbom REPO:TAG [--format table|csv|spdx-json]")
	}
	repo, tag, err := repoTag(r.a[0])
	if err != nil {
		return err
	}
	if tag == "" {
		return failf(2, "sbom needs REPO:TAG.")
	}
	format := first(r.flags["format"], "table")
	if !has([]string{"table", "csv", "spdx-json"}, format) {
		return failf(2, "--format is table, csv or spdx-json.")
	}
	q := "/sbom?" + rq(repo) + "&tag=" + url.QueryEscape(tag)
	if format != "table" && !r.json() {
		_, b, err := ncall(r.c, "GET", "/registry"+q+"&format="+format, nil)
		if err != nil {
			return err
		}
		fmt.Print(string(b))
		return nil
	}
	var s struct {
		Source   *string
		Packages []struct {
			Name, Version, Type string
			Licenses            []string
		}
	}
	raw, err := rcall(r.c, "GET", q, nil, &s)
	if err != nil {
		return err
	}
	if r.json() {
		printRaw(raw)
		return nil
	}
	if s.Source == nil {
		fmt.Println("No package list for that image.")
		return nil
	}
	var rows [][]string
	for _, p := range s.Packages {
		rows = append(rows, []string{p.Name, dash(p.Version), dash(p.Type), dash(strings.Join(p.Licenses, ","))})
	}
	table([]string{"NAME", "VERSION", "TYPE", "LICENSES"}, rows)
	return nil
}

// ---- trash and cleanup ----

type trashRow struct {
	Kind, ID, Label, Repo, DeletedAt string
	DaysLeft                         int
}

func (r *reg) trashList() ([]trashRow, []byte, error) {
	var out struct{ Trash []trashRow }
	raw, err := rcall(r.c, "GET", "/trash", nil, &out)
	return out.Trash, raw, err
}

func (r *reg) trash() error {
	switch sub := r.arg(0); sub {
	case "", "ls":
		ts, raw, err := r.trashList()
		if err != nil {
			return err
		}
		if r.json() {
			printRaw(raw)
			return nil
		}
		if len(ts) == 0 {
			fmt.Println("The registry trash is empty.")
			return nil
		}
		var rows [][]string
		for _, t := range ts {
			rows = append(rows, []string{id8(t.ID), t.Kind, t.Label, dash(t.Repo), fmtTime(t.DeletedAt), fmt.Sprintf("%dd", t.DaysLeft)})
		}
		table([]string{"ID", "KIND", "NAME", "REPO", "DELETED", "LEFT"}, rows)
	case "restore":
		if len(r.a) != 2 {
			return usage("registry trash restore ID [--as NAME]")
		}
		ts, _, err := r.trashList()
		if err != nil {
			return err
		}
		i, err := pickTrashID(ts, r.a[1])
		if err != nil {
			return err
		}
		body := map[string]any{"id": ts[i].ID}
		if as := r.flags["as"]; as != "" {
			body["as"] = as
		}
		st, b, err := ncall(r.c, "POST", "/registry/trash/restore", body)
		if st == 409 {
			var e struct{ Message string }
			_ = json.Unmarshal(b, &e)
			fmt.Fprintf(os.Stderr, "nimbus: %s\nUse --as NAME to restore it under another name.\n", e.Message)
			return fail{"", 1}
		}
		if err != nil {
			return err
		}
		var out struct{ Kind, Label string }
		_ = json.Unmarshal(b, &out)
		done(r.flags, b, fmt.Sprintf("restored %s %s", out.Kind, out.Label))
	case "rm":
		if len(r.a) < 2 {
			return usage("registry trash rm ID... [--yes]")
		}
		ts, _, err := r.trashList()
		if err != nil {
			return err
		}
		var pick []trashRow
		for _, a := range r.a[1:] {
			i, err := pickTrashID(ts, a)
			if err != nil {
				return err
			}
			pick = append(pick, ts[i])
		}
		if err := ask(r.flags, "Delete for good:", trashLines(pick)...); err != nil {
			return err
		}
		for _, t := range pick {
			raw, err := rcall(r.c, "DELETE", "/trash?id="+url.QueryEscape(t.ID), nil, nil)
			if err != nil {
				return err
			}
			done(r.flags, raw, "deleted "+t.Label)
		}
	case "empty":
		ts, _, err := r.trashList()
		if err != nil {
			return err
		}
		if len(ts) == 0 {
			fmt.Println("The registry trash is empty.")
			return nil
		}
		if err := ask(r.flags, fmt.Sprintf("Delete everything in the registry trash for good (%d items)?", len(ts)), trashLines(ts)...); err != nil {
			return err
		}
		var out struct {
			Purged  int
			Skipped []struct{ Label, Error string }
		}
		raw, err := rcall(r.c, "DELETE", "/trash", nil, &out)
		if err != nil {
			return err
		}
		done(r.flags, raw, fmt.Sprintf("emptied the registry trash (%d items)", out.Purged))
		for _, s := range out.Skipped {
			fmt.Fprintf(os.Stderr, "kept %s: %s\n", s.Label, s.Error)
		}
		if len(out.Skipped) > 0 {
			return fail{"", 1}
		}
	default:
		return failf(2, "Unknown subcommand %s. Run 'nimbus help registry trash'.", sub)
	}
	return nil
}

func trashLines(ts []trashRow) []string {
	out := make([]string, len(ts))
	for i, t := range ts {
		out[i] = fmt.Sprintf("%s %s (%s)", t.Kind, t.Label, t.Repo)
	}
	return out
}

func pickTrashID(ts []trashRow, arg string) (int, error) {
	ids := make([]string, len(ts))
	for i, t := range ts {
		ids[i] = t.ID
	}
	return pickID(ids, arg, "trash item")
}

func (r *reg) cleanup() error {
	repo, err := r.repo(0, "cleanup REPO [set ... | --inherit | --preview | --run]")
	if err != nil {
		return err
	}
	if r.flags["preview"] != "" && r.flags["run"] != "" {
		return failf(2, "Use --preview or --run, not both.")
	}
	if r.arg(1) == "set" {
		policy := map[string]any{}
		for _, k := range [][2]string{{"keep-last", "keepLast"}, {"untagged-days", "untaggedDays"}, {"not-pulled-days", "notPulledDays"}} {
			if v := r.flags[k[0]]; v != "" {
				n, err := strconv.Atoi(v)
				if err != nil {
					return failf(2, "--%s is a number.", k[0])
				}
				policy[k[1]] = n
			}
		}
		if v := r.flags["keep-pattern"]; v != "" {
			policy["keepPattern"] = v
		}
		if v := r.flags["delete-pattern"]; v != "" {
			policy["deletePattern"] = v
		}
		var body any = policy
		line := "updated the cleanup policy of " + repo
		if r.flags["inherit"] != "" {
			body, line = nil, repo+" follows its registry name's cleanup policy"
		} else if len(policy) == 0 {
			return failf(2, "Give at least one of --keep-last, --untagged-days, --not-pulled-days, --keep-pattern, --delete-pattern, or --inherit.")
		}
		raw, err := rcall(r.c, "PUT", "/cleanup", map[string]any{"repo": repo, "policy": body}, nil)
		if err != nil {
			return err
		}
		done(r.flags, raw, line)
		return nil
	}
	if r.flags["preview"] != "" || r.flags["run"] != "" {
		var p struct{ Tags, Untagged []string }
		raw, err := rcall(r.c, "GET", "/cleanup/preview?"+rq(repo), nil, &p)
		if err != nil {
			return err
		}
		if r.flags["preview"] != "" {
			if r.json() {
				printRaw(raw)
				return nil
			}
			if len(p.Tags)+len(p.Untagged) == 0 {
				fmt.Println("Nothing would be cleaned up.")
				return nil
			}
			var rows [][]string
			for _, t := range p.Tags {
				rows = append(rows, []string{"tag", t})
			}
			for _, d := range p.Untagged {
				rows = append(rows, []string{"untagged image", digest19(d)})
			}
			table([]string{"KIND", "NAME"}, rows)
			return nil
		}
		if len(p.Tags)+len(p.Untagged) == 0 {
			fmt.Println("Nothing to clean up.")
			return nil
		}
		items := append([]string{}, p.Tags...)
		for _, d := range p.Untagged {
			items = append(items, digest19(d))
		}
		if err := ask(r.flags, fmt.Sprintf("Move %d tags and %d untagged images of %s to Trash?", len(p.Tags), len(p.Untagged), repo), items...); err != nil {
			return err
		}
		var out struct{ Tags, Untagged int }
		raw, err = rcall(r.c, "POST", "/cleanup", map[string]any{"repo": repo}, &out)
		if err != nil {
			return err
		}
		done(r.flags, raw, fmt.Sprintf("moved %d tags and %d untagged images to Trash", out.Tags, out.Untagged))
		return nil
	}
	var out struct{ Policy, NsPolicy map[string]any }
	raw, err := rcall(r.c, "GET", "/cleanup?"+rq(repo), nil, &out)
	if err != nil {
		return err
	}
	if r.json() {
		printRaw(raw)
		return nil
	}
	text := "none"
	if t := policyText(out.Policy); t != "" {
		text = t + " (this repository)"
	} else if t := policyText(out.NsPolicy); t != "" {
		text = t + " (registry name)"
	}
	printBlock(8, "", [][2]string{{"policy", text}})
	return nil
}

// ---- webhooks ----

type hookRow struct {
	ID, URL, Repo string
	Events        []string
	Enabled       bool
}

func (r *reg) webhooks() error {
	if len(r.a) == 0 {
		return usage("registry webhooks REPO|NAMESPACE [add URL | rm ID | enable ID | disable ID | test ID | log ID]")
	}
	scope := r.a[0]
	key := "namespace"
	if strings.Contains(scope, "/") {
		key = "repo"
	}
	list := func() ([]hookRow, []byte, error) {
		var out struct{ Hooks []hookRow }
		raw, err := rcall(r.c, "GET", "/webhooks?"+key+"="+url.QueryEscape(scope), nil, &out)
		return out.Hooks, raw, err
	}
	hook := func() (*hookRow, error) {
		if len(r.a) != 3 {
			return nil, usage("registry webhooks REPO|NAMESPACE " + r.a[1] + " ID")
		}
		hs, _, err := list()
		if err != nil {
			return nil, err
		}
		ids := make([]string, len(hs))
		for i, h := range hs {
			ids[i] = h.ID
		}
		i, err := pickID(ids, r.a[2], "webhook")
		if err != nil {
			return nil, err
		}
		return &hs[i], nil
	}
	switch sub := r.arg(1); sub {
	case "":
		hs, raw, err := list()
		if err != nil {
			return err
		}
		if r.json() {
			printRaw(raw)
			return nil
		}
		if len(hs) == 0 {
			fmt.Println("No webhooks.")
			return nil
		}
		var rows [][]string
		for _, h := range hs {
			name := h.Repo
			if _, n, ok := strings.Cut(name, "/"); ok {
				name = n
			}
			rows = append(rows, []string{id8(h.ID), dash(name), h.URL, strings.Join(h.Events, ","), yesNo(h.Enabled)})
		}
		table([]string{"ID", "REPO", "URL", "EVENTS", "ENABLED"}, rows)
	case "add":
		if len(r.a) != 3 {
			return usage("registry webhooks REPO|NAMESPACE add URL [--events push,delete,scan,build]")
		}
		events := []string{"push", "delete", "scan", "build"}
		if e := r.flags["events"]; e != "" {
			if events = splitList(e); len(events) == 0 {
				return failf(2, "--events is push, delete, scan or build.")
			}
			for _, x := range events {
				if !has([]string{"push", "delete", "scan", "build"}, x) {
					return failf(2, "--events is push, delete, scan or build.")
				}
			}
		}
		var out struct{ ID, Secret string }
		raw, err := rcall(r.c, "POST", "/webhooks", map[string]any{key: scope, "url": r.a[2], "events": events}, &out)
		if err != nil {
			return err
		}
		if r.json() {
			printRaw(raw)
		} else {
			fmt.Println(out.Secret)
		}
		fmt.Fprintf(os.Stderr, "added webhook %s. The signing secret is shown once.\n", id8(out.ID))
	case "rm", "enable", "disable":
		h, err := hook()
		if err != nil {
			return err
		}
		var raw []byte
		line := sub + "d webhook " + id8(h.ID)
		if sub == "rm" {
			if err := ask(r.flags, fmt.Sprintf("Remove webhook %s (%s)?", id8(h.ID), h.URL)); err != nil {
				return err
			}
			raw, err = rcall(r.c, "DELETE", "/webhooks/"+h.ID, nil, nil)
			line = "removed webhook " + id8(h.ID)
		} else {
			raw, err = rcall(r.c, "PATCH", "/webhooks/"+h.ID, map[string]any{"enabled": sub == "enable"}, nil)
		}
		if err != nil {
			return err
		}
		done(r.flags, raw, line)
	case "test":
		h, err := hook()
		if err != nil {
			return err
		}
		var out struct {
			Ok     bool
			Status int
			Error  string
		}
		raw, err := rcall(r.c, "POST", "/webhooks/"+h.ID+"/test", nil, &out)
		if err != nil {
			return err
		}
		if !out.Ok {
			if r.json() {
				printRaw(raw)
			}
			fmt.Fprintf(os.Stderr, "test failed: %s\n", out.Error)
			return fail{"", 1}
		}
		done(r.flags, raw, fmt.Sprintf("test delivered (HTTP %d)", out.Status))
	case "log":
		h, err := hook()
		if err != nil {
			return err
		}
		var out struct {
			Deliveries []struct {
				At, Event, Error string
				Status           *int
				Attempts         int
				Delivered        bool
			}
		}
		raw, err := rcall(r.c, "GET", "/webhooks/"+h.ID, nil, &out)
		if err != nil {
			return err
		}
		if r.json() {
			printRaw(raw)
			return nil
		}
		if len(out.Deliveries) == 0 {
			fmt.Println("No deliveries.")
			return nil
		}
		var rows [][]string
		for _, d := range out.Deliveries {
			status, res := "-", "ok"
			if d.Status != nil {
				status = strconv.Itoa(*d.Status)
			}
			if !d.Delivered {
				res = first(d.Error, "-")
			}
			rows = append(rows, []string{fmtTime(d.At), d.Event, status, strconv.Itoa(d.Attempts), res})
		}
		table([]string{"AT", "EVENT", "STATUS", "TRIES", "RESULT"}, rows)
	default:
		return failf(2, "Unknown subcommand %s. Run 'nimbus help registry webhooks'.", sub)
	}
	return nil
}
