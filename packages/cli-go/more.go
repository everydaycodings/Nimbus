// More file commands: link, find, trash, versions, du, quota, cat, transfer. Same output as the Node and
// bash clients; see ../cli/CONTRACT.md "More file commands".
package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

func init() {
	for _, f := range []string{"bytes", "json", "all", "snippet", "no-download", "request", "remote", "link", "off", "two-way", "watch"} {
		boolFlags[f] = true
	}
}

// ---- helpers ----

func printJSON(v any) {
	b, _ := json.MarshalIndent(v, "", "  ")
	fmt.Println(string(b))
}

func stdinTTY() bool {
	st, err := os.Stdin.Stat()
	return err == nil && st.Mode()&os.ModeCharDevice != 0 && isConsole(st)
}

// confirm asks on stderr before something that deletes for good. Without a terminal it needs --yes.
func confirm(flags map[string]string, prompt string) error {
	if flags["yes"] != "" {
		return nil
	}
	if !stdinTTY() {
		return failf(2, "Add --yes to do this without a prompt.")
	}
	fmt.Fprint(os.Stderr, prompt)
	a, _ := bufio.NewReader(os.Stdin).ReadString('\n')
	if a = strings.ToLower(strings.TrimSpace(a)); a != "y" && a != "yes" {
		return failf(1, "Nothing was changed.")
	}
	return nil
}

// `--password` alone makes one up (12 random bytes, 16 base64url characters); `--password=PW` is used as is.
func passwordFlag(flags map[string]string) (pw string, made bool) {
	pw = flags["password"]
	if pw == "true" {
		buf := make([]byte, 12)
		_, _ = rand.Read(buf)
		return base64.RawURLEncoding.EncodeToString(buf), true
	}
	return pw, false
}

func announcePassword(pw string, made bool) {
	if made {
		fmt.Fprintf(os.Stderr, "Password: %s  (send it another way)\n", pw)
	}
}

// fetchPages reads every page of a list route (limit=1000, following nextCursor).
func fetchPages(c ctx, path string) ([]json.RawMessage, error) {
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	var out []json.RawMessage
	cursor := ""
	for {
		p := path + sep + "limit=1000"
		if cursor != "" {
			p += "&cursor=" + url.QueryEscape(cursor)
		}
		var r struct {
			Items      []json.RawMessage
			NextCursor *string
		}
		if _, err := fcall(c, "GET", p, nil, &r); err != nil {
			return nil, err
		}
		out = append(out, r.Items...)
		if r.NextCursor == nil || *r.NextCursor == "" {
			return out, nil
		}
		cursor = *r.NextCursor
	}
}

type apiItem struct {
	ID          string  `json:"id"`
	Kind        string  `json:"kind"`
	Name        string  `json:"name"`
	Size        float64 `json:"size"`
	TrashedAt   *string `json:"trashedAt"`
	TrashedFrom string  `json:"trashedFrom"`
	Path        string  `json:"path"`
	Snippet     *string `json:"snippet"`
	Owner       string  `json:"owner"`
	HasLink     bool    `json:"hasLink"`
}

func decodeItems(raw []json.RawMessage) []apiItem {
	out := make([]apiItem, 0, len(raw))
	for _, r := range raw {
		var it apiItem
		_ = json.Unmarshal(r, &it)
		out = append(out, it)
	}
	return out
}

// ---- find ----

var findTypes = []string{"folder", "image", "video", "doc", "pdf", "audio", "code", "archive", "other"}
var findMods = []string{"today", "week", "month", "year"}
var findIn = []string{"name", "text", "speech", "picture", "comments"}

func has(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func findCmd(flags map[string]string, pos []string) error {
	q := strings.Join(pos[1:], " ")
	typ, mod, in, tag := flags["type"], flags["modified"], flags["in"], flags["tag"]
	if q == "" && typ == "" && mod == "" && tag == "" {
		return failf(2, "Give a search word or a filter (--type, --modified, --tag).")
	}
	if typ != "" && !has(findTypes, typ) {
		return failf(2, "--type is one of: %s.", strings.Join(findTypes, ", "))
	}
	if mod != "" && !has(findMods, mod) {
		return failf(2, "--modified is one of: %s.", strings.Join(findMods, ", "))
	}
	if in != "" {
		for _, s := range strings.Split(in, ",") {
			if !has(findIn, s) {
				return failf(2, "--in is a comma list of: %s.", strings.Join(findIn, ", "))
			}
		}
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	v := url.Values{}
	if q != "" {
		v.Set("q", q)
	}
	for k, x := range map[string]string{"type": typ, "modified": mod, "found": in} {
		if x != "" {
			v.Set(k, x)
		}
	}
	if tag != "" {
		var r struct{ Tags []struct{ ID, Name string } }
		if _, err := fcall(c, "GET", "/tags", nil, &r); err != nil {
			return err
		}
		id := ""
		for _, t := range r.Tags {
			if strings.EqualFold(t.Name, tag) {
				id = t.ID
				break
			}
		}
		if id == "" {
			return failf(1, "No tag named %s.", tag)
		}
		v.Set("tag", id)
	}
	raw, err := fetchPages(c, "/search?"+v.Encode())
	if err != nil {
		return err
	}
	if flags["json"] != "" {
		if raw == nil {
			raw = []json.RawMessage{}
		}
		printJSON(raw)
		return nil
	}
	for _, h := range decodeItems(raw) {
		p := h.Path
		if p == "" {
			p = "shared:" + h.Owner + "/" + h.Name
		}
		if h.Kind == "folder" {
			fmt.Printf("d\t-\t%s/\n", p)
		} else {
			fmt.Printf("f\t%d\t%s\n", int64(h.Size), p)
		}
		if flags["snippet"] != "" && h.Snippet != nil && *h.Snippet != "" {
			s := strings.NewReplacer("\u0001", "", "\u0002", "", "\n", " ").Replace(*h.Snippet)
			fmt.Printf("\t%s\n", s)
		}
	}
	return nil
}

// ---- trash ----

func trashList(c ctx) ([]apiItem, []json.RawMessage, error) {
	raw, err := fetchPages(c, "/trash")
	if err != nil {
		return nil, nil, err
	}
	return decodeItems(raw), raw, nil
}

func trashPath(it apiItem) string {
	p, _ := cleanRemote(first(it.TrashedFrom, it.Name))
	return p
}

func trashCmd(flags map[string]string, pos []string) error {
	sub := "list"
	if len(pos) > 1 {
		sub = pos[1]
	}
	if sub != "list" && sub != "restore" && sub != "rm" && sub != "empty" {
		return failf(2, "Usage: nimbus trash [list] | restore TARGET... | rm TARGET... | empty")
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	items, raw, err := trashList(c)
	if err != nil {
		return err
	}
	switch sub {
	case "list":
		if flags["json"] != "" {
			if raw == nil {
				raw = []json.RawMessage{}
			}
			printJSON(raw)
			return nil
		}
		for _, it := range items {
			k, size, p := "f", sizeStr(flags, int64(it.Size)), trashPath(it)
			if it.Kind == "folder" {
				k, size, p = "d", "-", p+"/"
			}
			fmt.Printf("%s\t%s\t%s\t%s\t%s\n", it.ID, k, size, first(deref(it.TrashedAt)), p)
		}
		return nil
	case "empty":
		if len(items) == 0 {
			fmt.Println("The trash is empty.")
			return nil
		}
		if err := confirm(flags, fmt.Sprintf("Delete everything in the trash (%d items) for good? [y/N] ", len(items))); err != nil {
			return err
		}
		if _, err := fcall(c, "POST", "/trash/empty", nil, nil); err != nil {
			return err
		}
		fmt.Printf("emptied the trash (%d items)\n", len(items))
		return nil
	}
	picked, err := pickTrash(flags, pos[2:], items)
	if err != nil {
		return err
	}
	if len(picked) == 0 {
		return nil
	}
	if sub == "rm" {
		if err := confirm(flags, fmt.Sprintf("Delete %d item(s) for good? [y/N] ", len(picked))); err != nil {
			return err
		}
	}
	route, word := "/items/restore", "restored"
	if sub == "rm" {
		route, word = "/items/delete", "deleted"
	}
	for i := 0; i < len(picked); i += 1000 {
		chunk := picked[i:min(i+1000, len(picked))]
		ids := make([]string, len(chunk))
		for k, it := range chunk {
			ids[k] = it.ID
		}
		if _, err := fcall(c, "POST", route, map[string]any{"ids": ids}, nil); err != nil {
			return err
		}
		for _, it := range chunk {
			fmt.Printf("%s /%s\n", word, trashPath(it))
		}
	}
	return nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// pickTrash resolves every target (an id, or a path compared to trashedFrom) before anything changes, and
// returns the chosen items in the trash list's order.
func pickTrash(flags map[string]string, targets []string, items []apiItem) ([]apiItem, error) {
	chosen := map[string]bool{}
	if len(targets) == 0 && flags["all"] == "" && flags["since"] == "" {
		return nil, failf(2, "Name what to use: TARGET..., --all or --since D.")
	}
	if flags["all"] != "" {
		for _, it := range items {
			chosen[it.ID] = true
		}
	}
	if s := flags["since"]; s != "" {
		d, err := parseDuration("since", s)
		if err != nil {
			return nil, err
		}
		cut := time.Now().Add(-d)
		for _, it := range items {
			if t, err := time.Parse(time.RFC3339Nano, deref(it.TrashedAt)); err == nil && !t.Before(cut) {
				chosen[it.ID] = true
			}
		}
	}
	for _, t := range targets {
		var hits []apiItem
		for _, it := range items {
			if it.ID == t {
				hits = []apiItem{it}
				break
			}
		}
		if hits == nil {
			want, err := cleanRemote(t)
			if err != nil {
				return nil, err
			}
			for _, it := range items {
				if want != "" && strings.EqualFold(trashPath(it), want) {
					hits = append(hits, it)
				}
			}
			if len(hits) > 1 {
				fmt.Fprintf(os.Stderr, "%s is in the trash %d times:\n", want, len(hits))
				for _, it := range hits {
					fmt.Fprintf(os.Stderr, "%s\t%s\n", it.ID, deref(it.TrashedAt))
				}
				return nil, fail{"", 2}
			}
		}
		if len(hits) == 0 {
			return nil, failf(1, "Not in the trash: %s", t)
		}
		chosen[hits[0].ID] = true
	}
	var out []apiItem
	for _, it := range items {
		if chosen[it.ID] {
			out = append(out, it)
		}
	}
	return out, nil
}

// ---- versions ----

type fileVersion struct {
	ID         string  `json:"id"`
	Number     int     `json:"number"`
	Size       float64 `json:"size"`
	CreatedAt  string  `json:"createdAt"`
	UploadedBy *string `json:"uploadedBy"`
	Note       *string `json:"note"`
	Keep       bool    `json:"keep"`
	Current    bool    `json:"current"`
}

var versionNumRE = regexp.MustCompile(`^[vV]?(\d+)$`)

func findVersion(vs []fileVersion, ref string) *fileVersion {
	n := -1
	if m := versionNumRE.FindStringSubmatch(ref); m != nil {
		n, _ = strconv.Atoi(m[1])
	}
	for i := range vs {
		if (n >= 0 && vs[i].Number == n) || vs[i].ID == ref {
			return &vs[i]
		}
	}
	return nil
}

func fileNode(c ctx, arg, msg string) (*rnode, string, error) {
	p, err := cleanRemote(arg)
	if err != nil {
		return nil, "", err
	}
	n, err := mustResolve(c, p)
	if err != nil {
		return nil, "", err
	}
	if n.Kind != "file" {
		return nil, "", failf(2, "%s", msg)
	}
	return n, p, nil
}

func versionsOf(c ctx, n *rnode) ([]fileVersion, error) {
	var r struct{ Versions []fileVersion }
	if _, err := fcall(c, "GET", "/items/"+idOf(n)+"/versions", nil, &r); err != nil {
		return nil, err
	}
	return r.Versions, nil
}

// versionFor resolves --version REF on a file: the version, or exit 1 when there is none.
func versionFor(c ctx, n *rnode, remote, ref string) (*fileVersion, error) {
	vs, err := versionsOf(c, n)
	if err != nil {
		return nil, err
	}
	v := findVersion(vs, ref)
	if v == nil {
		return nil, failf(1, "/%s has no version %s.", remote, ref)
	}
	return v, nil
}

func versionsCmd(flags map[string]string, pos []string) error {
	const usage = "nimbus versions REMOTE | restore REMOTE REF | keep REMOTE REF [--off] | note REMOTE REF \"TEXT\" | rm REMOTE REF | prune REMOTE"
	if len(pos) < 2 {
		return failf(2, "Usage: %s", usage)
	}
	sub, rest := "", pos[1:]
	switch pos[1] {
	case "restore", "keep", "note", "rm", "prune":
		sub, rest = pos[1], pos[2:]
	}
	need := map[string]int{"": 1, "prune": 1, "restore": 2, "keep": 2, "rm": 2, "note": 3}[sub]
	if len(rest) < need {
		return failf(2, "Usage: %s", usage)
	}
	if sub == "" && len(rest) > 1 {
		return failf(2, "Usage: %s", usage)
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	n, remote, err := fileNode(c, rest[0], "Versions are for files.")
	if err != nil {
		return err
	}
	if sub == "prune" {
		if err := confirm(flags, fmt.Sprintf("Delete every older version of /%s except kept ones? [y/N] ", remote)); err != nil {
			return err
		}
		var r struct{ Count int }
		if _, err := fcall(c, "DELETE", "/items/"+idOf(n)+"/versions", nil, &r); err != nil {
			return err
		}
		fmt.Printf("deleted %d older versions\n", r.Count)
		return nil
	}
	vs, err := versionsOf(c, n)
	if err != nil {
		return err
	}
	if sub == "" {
		if flags["json"] != "" {
			if vs == nil {
				vs = []fileVersion{}
			}
			printJSON(vs)
			return nil
		}
		for _, v := range vs {
			fl := []string{}
			if v.Current {
				fl = append(fl, "current")
			}
			if v.Keep {
				fl = append(fl, "keep")
			}
			f := "-"
			if len(fl) > 0 {
				f = strings.Join(fl, ",")
			}
			fmt.Printf("v%d\t%s\t%d\t%s\t%s\t%s\t%s\n", v.Number, v.ID, int64(v.Size), v.CreatedAt, first(deref(v.UploadedBy), "-"), f, deref(v.Note))
		}
		return nil
	}
	v := findVersion(vs, rest[1])
	if v == nil {
		return failf(1, "/%s has no version %s.", remote, rest[1])
	}
	vp := "/versions/" + v.ID
	switch sub {
	case "restore":
		if _, err := fcall(c, "POST", vp+"/current", nil, nil); err != nil {
			return err
		}
		fmt.Printf("restored /%s to v%d\n", remote, v.Number)
	case "keep":
		if _, err := fcall(c, "PATCH", vp, map[string]any{"keep": flags["off"] == ""}, nil); err != nil {
			return err
		}
		fmt.Printf("%skept v%d\n", map[bool]string{true: "un", false: ""}[flags["off"] != ""], v.Number)
	case "note":
		if _, err := fcall(c, "PATCH", vp, map[string]any{"note": rest[2]}, nil); err != nil {
			return err
		}
		fmt.Printf("noted v%d\n", v.Number)
	case "rm":
		if err := confirm(flags, fmt.Sprintf("Delete v%d of /%s for good? [y/N] ", v.Number, remote)); err != nil {
			return err
		}
		if _, err := fcall(c, "DELETE", vp, nil, nil); err != nil {
			return err
		}
		fmt.Printf("deleted v%d\n", v.Number)
	}
	return nil
}

// ---- cat ----

func catCmd(flags map[string]string, pos []string) error {
	if len(pos) < 2 {
		return failf(2, "Usage: nimbus cat REMOTE [--version REF]")
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	n, remote, err := fileNode(c, pos[1], "cat works on files.")
	if err != nil {
		return err
	}
	size := int64(n.Size)
	var vid *string
	if ref := flags["version"]; ref != "" {
		v, err := versionFor(c, n, remote, ref)
		if err != nil {
			return err
		}
		size, vid = int64(v.Size), &v.ID
	}
	if size == 0 {
		return nil
	}
	q := "/items/" + idOf(n) + "/preview?download=1"
	if vid != nil {
		q += "&v=" + url.QueryEscape(*vid)
	}
	var p struct{ Url string }
	if _, err := fcall(c, "GET", q, nil, &p); err != nil {
		return err
	}
	dctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	idle := time.AfterFunc(dlIdle, cancel)
	defer idle.Stop()
	req, _ := http.NewRequestWithContext(dctx, "GET", p.Url, nil)
	res, err := dlClient.Do(req)
	if err != nil {
		return failf(1, "%v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return failf(1, "%d: couldn't download /%s", res.StatusCode, remote)
	}
	if _, err := io.Copy(os.Stdout, idleReader{res.Body, idle}); err != nil {
		return failf(1, "%v", err)
	}
	return nil
}

// ---- du, quota ----

func duCmd(flags map[string]string, pos []string) error {
	arg := ""
	if len(pos) > 1 {
		arg = pos[1]
	}
	remote, err := cleanRemote(arg)
	if err != nil {
		return err
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	node, err := mustResolve(c, remote)
	if err != nil {
		return err
	}
	if node.Kind != "folder" {
		return failf(2, "du works on folders.")
	}
	path := "/storage"
	if id := idOf(node); id != "" {
		path += "?folder=" + id
	}
	var raw json.RawMessage
	if _, err := fcall(c, "GET", path, nil, &raw); err != nil {
		return err
	}
	var r struct {
		Folder struct {
			Bytes float64
			Items []struct {
				Name, Kind string
				Size       float64
			}
		}
	}
	_ = json.Unmarshal(raw, &r)
	if flags["json"] != "" {
		var j struct{ Folder json.RawMessage }
		_ = json.Unmarshal(raw, &j)
		printJSON(j.Folder)
		return nil
	}
	items := r.Folder.Items
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].Size != items[j].Size {
			return items[i].Size > items[j].Size
		}
		return items[i].Name < items[j].Name
	})
	for _, it := range items {
		name := it.Name
		if it.Kind == "folder" {
			name += "/"
		}
		fmt.Printf("%s\t%s\n", sizeStr(flags, int64(it.Size)), name)
	}
	fmt.Printf("%s\ttotal\n", sizeStr(flags, int64(r.Folder.Bytes)))
	return nil
}

func quotaCmd(flags map[string]string) error {
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	var raw json.RawMessage
	if _, err := fcall(c, "GET", "/storage", nil, &raw); err != nil {
		return err
	}
	var r struct {
		Usage struct {
			Used, Images, Videos, Docs, Other, Vault, Extra, Transfers, Registry float64
			Quota, RegistryQuota                                                 *float64
		}
	}
	_ = json.Unmarshal(raw, &r)
	if flags["json"] != "" {
		var j struct{ Usage json.RawMessage }
		_ = json.Unmarshal(raw, &j)
		printJSON(j.Usage)
		return nil
	}
	u := r.Usage
	sz := func(n float64) string { return sizeStr(flags, int64(n)) }
	if u.Quota != nil && *u.Quota > 0 {
		fmt.Printf("used %s of %s (%d%%)\n", sz(u.Used), sz(*u.Quota), int64(u.Used)*100/int64(*u.Quota))
	} else {
		fmt.Printf("used %s (no limit)\n", sz(u.Used))
	}
	for _, row := range []struct {
		name string
		n    float64
	}{{"images", u.Images}, {"videos", u.Videos}, {"docs", u.Docs}, {"other", u.Other}, {"vault", u.Vault}, {"versions and trash", u.Extra}, {"transfers", u.Transfers}} {
		fmt.Printf("%s\t%s\n", row.name, sz(row.n))
	}
	if u.RegistryQuota != nil || u.Registry > 0 {
		s := sz(u.Registry)
		if u.RegistryQuota != nil {
			s += " of " + sz(*u.RegistryQuota)
		}
		fmt.Printf("registry\t%s\n", s)
	}
	return nil
}

// ---- link ----

type linkInfo struct {
	ID            string  `json:"id"`
	Token         string  `json:"token"`
	Name          string  `json:"name"`
	ExpiresAt     *string `json:"expiresAt"`
	HasPassword   bool    `json:"hasPassword"`
	AllowView     bool    `json:"allowView"`
	AllowDownload bool    `json:"allowDownload"`
	AllowUpload   bool    `json:"allowUpload"`
	ViewCount     int     `json:"viewCount"`
	DownloadCount int     `json:"downloadCount"`
}

func linksOf(c ctx, id string) ([]linkInfo, error) {
	var r struct{ Links []linkInfo }
	if _, err := fcall(c, "GET", "/items/"+id+"/shares", nil, &r); err != nil {
		return nil, err
	}
	return r.Links, nil
}

var uuidRE = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func linkCmd(flags map[string]string, pos []string) error {
	if len(pos) < 2 {
		return failf(2, "Usage: nimbus link REMOTE [--name L] [--password[=PW]] [--expires D] [--no-download] [--request] | list REMOTE | revoke ID|URL | log ID [--limit N]")
	}
	sub := pos[1]
	switch sub {
	case "list", "revoke", "log":
		if len(pos) < 3 {
			return failf(2, "Usage: nimbus link %s %s", sub, map[string]string{"list": "REMOTE", "revoke": "ID|URL", "log": "ID [--limit N]"}[sub])
		}
	default:
		if len(pos) > 2 {
			return failf(2, "Quote the name, and use --password=VALUE for your own password.")
		}
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	switch sub {
	case "list":
		remote, err := cleanRemote(pos[2])
		if err != nil {
			return err
		}
		n, err := mustResolve(c, remote)
		if err != nil {
			return err
		}
		if idOf(n) == "" {
			return failf(2, "link works on a file or folder, not all of My files.")
		}
		links, err := linksOf(c, idOf(n))
		if err != nil {
			return err
		}
		if flags["json"] != "" {
			if links == nil {
				links = []linkInfo{}
			}
			printJSON(links)
			return nil
		}
		for _, l := range links {
			var fl []string
			for _, f := range []struct {
				on   bool
				name string
			}{{l.AllowView, "view"}, {l.AllowDownload, "download"}, {l.AllowUpload, "upload"}, {l.HasPassword, "password"}} {
				if f.on {
					fl = append(fl, f.name)
				}
			}
			fs := "-"
			if len(fl) > 0 {
				fs = strings.Join(fl, ",")
			}
			fmt.Printf("%s\t%s/s/%s\t%d\t%d\t%s\t%s\t%s\n", l.ID, c.server, l.Token, l.ViewCount, l.DownloadCount, first(deref(l.ExpiresAt), "never"), fs, l.Name)
		}
		return nil
	case "revoke":
		id, err := linkID(c, pos[2])
		if err != nil {
			return err
		}
		if _, err := fcall(c, "DELETE", "/links/"+url.PathEscape(id), nil, nil); err != nil {
			return err
		}
		fmt.Printf("revoked %s\n", id)
		return nil
	case "log":
		limit := 20
		if s := flags["limit"]; s != "" {
			l, err := strconv.Atoi(s)
			if err != nil || l < 1 || l > 500 {
				return failf(2, "--limit is a number from 1 to 500.")
			}
			limit = l
		}
		var r struct {
			Events []struct {
				Kind, At   string
				IP, Detail *string
			}
		}
		if _, err := fcall(c, "GET", fmt.Sprintf("/links/%s/events?limit=%d", url.PathEscape(pos[2]), limit), nil, &r); err != nil {
			return err
		}
		for _, e := range r.Events {
			fmt.Printf("%s\t%s\t%s\t%s\n", e.At, e.Kind, first(deref(e.IP), "-"), deref(e.Detail))
		}
		return nil
	}
	remote, err := cleanRemote(pos[1])
	if err != nil {
		return err
	}
	n, err := mustResolve(c, remote)
	if err != nil {
		return err
	}
	if idOf(n) == "" {
		return failf(2, "link works on a file or folder, not all of My files.")
	}
	var exp time.Duration
	if s := flags["expires"]; s != "" {
		if exp, err = parseDuration("expires", s); err != nil {
			return err
		}
	}
	pw, made := passwordFlag(flags)
	body := map[string]any{}
	if v := flags["name"]; v != "" {
		body["name"] = v
	}
	if pw != "" {
		body["password"] = pw
	}
	if flags["request"] != "" {
		body["request"] = true
	}
	var made1 struct{ ID string }
	if _, err := fcall(c, "POST", "/items/"+idOf(n)+"/links", body, &made1); err != nil {
		return err
	}
	if flags["expires"] != "" || flags["no-download"] != "" {
		patch := map[string]any{}
		if flags["expires"] != "" {
			patch["expiresAt"] = time.Now().Add(exp).UTC().Format("2006-01-02T15:04:05.000Z")
		}
		if flags["no-download"] != "" {
			patch["allowDownload"] = false
		}
		if _, err := fcall(c, "PATCH", "/links/"+made1.ID, patch, nil); err != nil {
			_, _ = fcall(c, "DELETE", "/links/"+made1.ID, nil, nil) // never leave a link without the limits asked for
			return err
		}
	}
	links, err := linksOf(c, idOf(n))
	if err != nil {
		return err
	}
	for _, l := range links {
		if l.ID == made1.ID {
			fmt.Printf("%s/s/%s\n", c.server, l.Token)
			announcePassword(pw, made)
			return nil
		}
	}
	return failf(1, "The link was made but the server didn't list it.")
}

// linkID: an id as is; a URL or token is found by walking what I shared.
func linkID(c ctx, arg string) (string, error) {
	tok := arg
	if i := strings.LastIndex(arg, "/s/"); i >= 0 {
		tok = arg[i+3:]
		if j := strings.IndexAny(tok, "?#/"); j >= 0 {
			tok = tok[:j]
		}
	} else if uuidRE.MatchString(arg) {
		return arg, nil
	}
	raw, err := fetchPages(c, "/shared?by=me")
	if err != nil {
		return "", err
	}
	for _, it := range decodeItems(raw) {
		if !it.HasLink {
			continue
		}
		links, err := linksOf(c, it.ID)
		if err != nil {
			return "", err
		}
		for _, l := range links {
			if l.Token == tok {
				return l.ID, nil
			}
		}
	}
	return "", failf(1, "No link of yours has that address.")
}

// ---- transfer ----

type transferInfo struct {
	ID        string  `json:"id"`
	Title     *string `json:"title"`
	Status    string  `json:"status"`
	ExpiresAt string  `json:"expiresAt"`
	Downloads int     `json:"downloads"`
	FileCount int     `json:"fileCount"`
	Bytes     float64 `json:"bytes"`
	LinkToken *string `json:"linkToken"`
}

func transferCmd(flags map[string]string, pos []string) error {
	const usage = "nimbus transfer PATH... [--remote] [--to EMAIL[,EMAIL]] [--link] [--days N] [--password[=PW]] [--downloads N] [--title T] [--message M] | list | revoke ID | log ID"
	if len(pos) < 2 {
		return failf(2, "Usage: %s", usage)
	}
	if sub := pos[1]; sub == "list" || sub == "revoke" || sub == "log" {
		return transferSub(flags, pos)
	}
	emails := splitList(flags["to"])
	if len(emails) == 0 && flags["link"] == "" {
		return failf(2, "Give --to EMAIL and/or --link.")
	}
	days := 0
	if s := flags["days"]; s != "" {
		d, err := strconv.Atoi(s)
		if err != nil || d < 1 {
			return failf(2, "--days is a number of days.")
		}
		days = d
	}
	downloads := 0
	if s := flags["downloads"]; s != "" {
		d, err := strconv.Atoi(s)
		if err != nil || d < 1 {
			return failf(2, "--downloads is a number.")
		}
		downloads = d
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	var list struct {
		Options struct {
			Enabled bool
			MaxDays int
			Email   bool
		}
	}
	if _, err := fcall(c, "GET", "/transfers", nil, &list); err != nil {
		return err
	}
	if !list.Options.Enabled {
		return failf(1, "Transfers are off on this server.")
	}
	if len(emails) > 0 && !list.Options.Email {
		return failf(1, "This server can't send email; use --link.")
	}
	if days == 0 {
		days = min(7, list.Options.MaxDays)
	} else if days > list.Options.MaxDays {
		return failf(2, "This server keeps transfers up to %d days.", list.Options.MaxDays)
	}
	ids := []string{}
	var jobs []*job
	if flags["remote"] != "" {
		for _, a := range pos[1:] {
			p, err := cleanRemote(a)
			if err != nil {
				return err
			}
			n, err := mustResolve(c, p)
			if err != nil {
				return err
			}
			if idOf(n) == "" {
				return failf(2, "Name a file or folder, not all of My files.")
			}
			ids = append(ids, idOf(n))
		}
	} else {
		if jobs, err = collectJobs(pos[1:], "", false, false, false, false, nil); err != nil {
			return err
		}
		if len(jobs) == 0 {
			return failf(2, "There is nothing to send.")
		}
		var herr error
		var mu sync.Mutex
		forEach(jobs, jobsOf(flags), func(j *job) {
			sha, err := sha256File(j.local)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				herr = err
			}
			j.sha = sha
		})
		if herr != nil {
			return failf(1, "%v", herr)
		}
	}
	pw, made := passwordFlag(flags)
	body := map[string]any{"nodeIds": ids, "days": days, "emails": emails, "link": flags["link"] != ""}
	for k, v := range map[string]string{"title": flags["title"], "message": flags["message"], "password": pw} {
		if v != "" {
			body[k] = v
		}
	}
	if downloads > 0 {
		body["downloadLimit"] = downloads
	}
	var made1 struct{ ID string }
	if _, err := fcall(c, "POST", "/transfers", body, &made1); err != nil {
		return err
	}
	abort := func(err error) error {
		_, _ = fcall(c, "POST", "/transfers/"+made1.ID+"/revoke", nil, nil)
		return err
	}
	if len(jobs) > 0 {
		if err := transferUpload(c, made1.ID, jobs, jobsOf(flags)); err != nil {
			return abort(err)
		}
	}
	var fin struct{ Transfer transferInfo }
	if _, err := fcall(c, "POST", "/transfers/"+made1.ID+"/finalise", nil, &fin); err != nil {
		return err
	}
	if t := fin.Transfer.LinkToken; t != nil && *t != "" {
		fmt.Printf("%s/t/%s\n", c.server, *t)
	}
	if len(emails) > 0 {
		fmt.Fprintf(os.Stderr, "Emailed %s.\n", strings.Join(emails, ", "))
	}
	announcePassword(pw, made)
	return nil
}

func splitList(s string) []string {
	out := []string{} // never nil: JSON wants [] where a list is expected, not null
	for _, x := range strings.Split(s, ",") {
		if x = strings.TrimSpace(x); x != "" {
			out = append(out, x)
		}
	}
	return out
}

// transferUpload sends the local files into the draft, n at a time, printing `added PATH (SIZE)` in order.
// The first failure stops the rest and is returned.
func transferUpload(c ctx, id string, jobs []*job, n int) error {
	var inst struct{ TusUrl string }
	if res, err := httpClient.Get(c.server + "/api/v1/instance"); err == nil {
		_ = json.NewDecoder(res.Body).Decode(&inst)
		res.Body.Close()
	}
	if inst.TusUrl == "" {
		return failf(1, "Cannot reach %s", c.server)
	}
	var mu sync.Mutex
	lines := make([]string, len(jobs))
	next := 0
	var firstErr error
	flush := func() {
		for next < len(jobs) && lines[next] != "" {
			fmt.Println(lines[next])
			next++
		}
	}
	idx := map[*job]int{}
	for i, j := range jobs {
		idx[j] = i
	}
	forEach(jobs, n, func(j *job) {
		mu.Lock()
		stop := firstErr != nil
		mu.Unlock()
		if stop {
			return
		}
		var tok struct{ Token string }
		_, err := fcall(c, "POST", "/transfers/"+id+"/files", map[string]any{"name": j.remote[strings.LastIndex(j.remote, "/")+1:], "size": j.size}, &tok)
		if err == nil {
			j.token, j.noResume = tok.Token, true
			err = sendOne(c, inst.TusUrl, j, "", func(int64) {})
		}
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			lines[idx[j]] = fmt.Sprintf("failed %s: %v", j.remote, err)
		} else {
			lines[idx[j]] = fmt.Sprintf("added %s (%d)", j.remote, j.size)
		}
		flush()
	})
	if firstErr != nil {
		return failf(1, "Nothing was sent.")
	}
	return nil
}

func transferSub(flags map[string]string, pos []string) error {
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	switch pos[1] {
	case "list":
		var r struct{ Transfers []transferInfo }
		if _, err := fcall(c, "GET", "/transfers", nil, &r); err != nil {
			return err
		}
		if flags["json"] != "" {
			if r.Transfers == nil {
				r.Transfers = []transferInfo{}
			}
			printJSON(r.Transfers)
			return nil
		}
		for _, t := range r.Transfers {
			fmt.Printf("%s\t%s\t%d\t%d\t%d\t%s\t%s\n", t.ID, t.Status, t.FileCount, int64(t.Bytes), t.Downloads, t.ExpiresAt, deref(t.Title))
		}
		return nil
	}
	if len(pos) < 3 {
		return failf(2, "Usage: nimbus transfer %s ID", pos[1])
	}
	id := url.PathEscape(pos[2])
	if pos[1] == "revoke" {
		if _, err := fcall(c, "POST", "/transfers/"+id+"/revoke", nil, nil); err != nil {
			return err
		}
		fmt.Printf("revoked %s\n", pos[2])
		return nil
	}
	var r struct {
		Events []struct {
			At, Who, Kind string
			IP, Detail    *string
		}
	}
	if _, err := fcall(c, "GET", "/transfers/"+id, nil, &r); err != nil {
		return err
	}
	for _, e := range r.Events {
		fmt.Printf("%s\t%s\t%s\t%s\t%s\n", e.At, e.Who, e.Kind, first(deref(e.IP), "-"), deref(e.Detail))
	}
	return nil
}
