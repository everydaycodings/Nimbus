// nimbus buckets (alias s3): S3 buckets, access keys, settings, metrics and the s3:// data commands.
// Same behaviour and output as the Node and bash clients; see ../cli/CONTRACT.md "Buckets".
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

func init() {
	for _, f := range []string{"quiet", "read-only", "recursive", "delete", "errors", "follow", "clear", "show", "new-url",
		"rescan", "preview", "run", "inherit", "public", "no-docker"} {
		boolFlags[f] = true
	}
}

// ---- helpers shared with the registry commands ----

// ncall is a call to /api/v1 for the Batch 3 commands: the server's own message is the error.
func ncall(c ctx, method, path string, body any) (int, []byte, error) {
	if c.token == "" {
		return 0, nil, failf(4, "Not signed in. Run `nimbus login` or set NIMBUS_TOKEN.")
	}
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, c.server+"/api/v1"+path, rd)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Authorization", "Bearer "+c.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := httpClient.Do(req)
	if err != nil {
		return 0, nil, failf(1, "Cannot reach %s: %v", c.server, err)
	}
	defer res.Body.Close()
	b, _ := io.ReadAll(res.Body)
	if res.StatusCode < 300 {
		return res.StatusCode, b, nil
	}
	var e struct {
		Error   json.RawMessage
		Message string
	}
	_ = json.Unmarshal(b, &e)
	msg, code := e.Message, ""
	if json.Unmarshal(e.Error, &code) != nil { // the nested {error:{code,message}} form
		var o struct{ Code, Message string }
		_ = json.Unmarshal(e.Error, &o)
		msg, code = first(msg, o.Message), o.Code
	}
	msg = first(msg, http.StatusText(res.StatusCode))
	switch {
	case res.StatusCode == 401:
		return 401, b, failf(4, "Unauthorized: %s. Run `nimbus login`.", strings.TrimSuffix(msg, "."))
	case res.StatusCode == 403 && code == "no_scope":
		return 403, b, failf(4, "%s", msg)
	}
	return res.StatusCode, b, failf(1, "%s", msg)
}

// nreq makes the call and decodes the answer into out (when not nil); returns the raw body.
func nreq(c ctx, method, path string, body, out any) ([]byte, error) {
	_, b, err := ncall(c, method, path, body)
	if err == nil && out != nil {
		if err = json.Unmarshal(b, out); err != nil {
			err = failf(1, "bad response: %v", err)
		}
	}
	return b, err
}

// printRaw prints the server's JSON indented by two spaces.
func printRaw(b []byte) {
	var buf bytes.Buffer
	if json.Indent(&buf, bytes.TrimSpace(b), "", "  ") != nil {
		buf.Reset()
		buf.Write(b)
	}
	fmt.Println(buf.String())
}

// done ends a command that changed something: the line, or with --json the server's object (or {"ok": true}).
func done(flags map[string]string, raw []byte, line string) {
	if flags["json"] == "" {
		fmt.Println(line)
		return
	}
	var o map[string]any
	if json.Unmarshal(raw, &o) == nil && len(o) > 0 {
		printRaw(raw)
		return
	}
	printJSON(map[string]bool{"ok": true})
}

func width(s string) int { return utf8.RuneCountInString(s) }

// table prints the header row and the rows: cells padded to the widest, two spaces between, the last unpadded.
func table(head []string, rows [][]string) {
	all := append([][]string{head}, rows...)
	w := make([]int, len(head))
	for _, r := range all {
		for i, c := range r {
			w[i] = max(w[i], width(c))
		}
	}
	for _, r := range all {
		var sb strings.Builder
		for i, c := range r {
			sb.WriteString(c)
			if i < len(r)-1 {
				sb.WriteString(strings.Repeat(" ", w[i]-width(c)+2))
			}
		}
		fmt.Println(sb.String())
	}
}

// printBlock prints LABEL padded to n, then the value, after indent.
func printBlock(n int, indent string, rows [][2]string) {
	for _, r := range rows {
		fmt.Printf("%s%s%s%s\n", indent, r[0], strings.Repeat(" ", max(n-width(r[0]), 1)), r[1])
	}
}

// blockWidth is the longest label plus 2.
func blockWidth(rows [][2]string) int {
	n := 0
	for _, r := range rows {
		n = max(n, width(r[0]))
	}
	return n + 2
}

func fmtTime(s string) string {
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		return "-"
	}
	return t.Local().Format("2006-01-02 15:04")
}

func timeOr(s *string, none string) string {
	if s == nil || *s == "" {
		return none
	}
	return fmtTime(*s)
}

func id8(s string) string { return s[:min(8, len(s))] }

func dash(s string) string { return first(s, "-") }

func plural(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return fmt.Sprintf("%d %s", n, many)
}

// ask lists what will happen on stderr (unless --yes) and then asks `Continue? [y/N] `.
func ask(flags map[string]string, text string, items ...string) error {
	if flags["yes"] == "" {
		fmt.Fprintln(os.Stderr, text)
		for _, it := range items {
			fmt.Fprintln(os.Stderr, "  "+it)
		}
	}
	return confirm(flags, "Continue? [y/N] ")
}

func onOff(s string) (bool, error) {
	switch s {
	case "on":
		return true, nil
	case "off":
		return false, nil
	}
	return false, failf(2, "Say on or off.")
}

func usage(u string) error { return failf(2, "Usage: nimbus %s", u) }

// ---- buckets ----

type bucketRow struct {
	ID      string  `json:"id"`
	NodeID  string  `json:"nodeId"`
	Name    string  `json:"name"`
	Quiet   bool    `json:"quiet"`
	Role    string  `json:"role"`
	Owner   *string `json:"owner"`
	Path    string  `json:"path"`
	Bytes   float64 `json:"bytes"`
	Objects int     `json:"objects"`
	Created string  `json:"createdAt"`
	Gone    bool    `json:"gone"`
}

type bucketDetail struct {
	bucketRow
	AllBytes float64 `json:"allBytes"`
	Config   struct {
		QuotaBytes *float64          `json:"quotaBytes"`
		Cors       []json.RawMessage `json:"cors"`
		Lifecycle  []json.RawMessage `json:"lifecycle"`
		PublicURL  *string           `json:"publicUrl"`
	} `json:"config"`
	Endpoint string `json:"endpoint"`
	Region   string `json:"region"`
}

// bcall is a call under /buckets/{name}; a 404 is an unknown bucket.
func bcall(c ctx, name, method, sub string, body any) ([]byte, error) {
	st, b, err := ncall(c, method, "/buckets/"+url.PathEscape(name)+sub, body)
	if st == 404 {
		return nil, failf(1, "No bucket named %s.", name)
	}
	return b, err
}

func getBucket(c ctx, name string) (*bucketDetail, []byte, error) {
	b, err := bcall(c, name, "GET", "", nil)
	if err != nil {
		return nil, nil, err
	}
	var d bucketDetail
	if err := json.Unmarshal(b, &d); err != nil {
		return nil, nil, failf(1, "bad response: %v", err)
	}
	return &d, b, nil
}

func bucketArg(s string) string { return strings.TrimRight(strings.TrimPrefix(s, "s3://"), "/") }

func writable(b *bucketDetail) error {
	if b.Role == "viewer" {
		return failf(1, "Your role on %s is viewer, so it is read only.", b.Name)
	}
	return nil
}

func ruleText(n int) string {
	if n == 0 {
		return "none"
	}
	return plural(n, "rule", "rules")
}

var sizeRE = regexp.MustCompile(`(?i)^(\d+(?:\.\d+)?)\s*(b|kb?|mb?|gb?|tb?|pb?)?$`)

func parseSize(s string) (int64, bool) {
	m := sizeRE.FindStringSubmatch(strings.TrimSpace(s))
	if m == nil {
		return 0, false
	}
	n, _ := strconv.ParseFloat(m[1], 64)
	u := strings.ToLower(m[2])
	if len(u) == 2 { // kb, mb ...
		u = u[:1]
	}
	pow := map[string]int{"": 0, "b": 0, "k": 1, "m": 2, "g": 3, "t": 4, "p": 5}[u]
	return int64(math.Floor(n * math.Pow(1024, float64(pow)))), true
}

func bucketsCmd(flags map[string]string, pos []string) error {
	if len(pos) == 1 {
		page, _ := helpPage("buckets")
		fmt.Fprint(os.Stderr, page)
		return fail{"", 2}
	}
	sub, a := pos[1], pos[2:]
	need := func(n int, u string) error {
		if len(a) != n {
			return usage("buckets " + u)
		}
		return nil
	}
	if !has(subcommands["buckets"], sub) {
		return unknownSub(pos[0], sub)
	}
	switch sub {
	case "create":
		if err := need(1, "create NAME [--quiet]"); err != nil {
			return err
		}
	case "mark":
		if len(a) != 1 {
			return usage("buckets mark PATH --name NAME [--quiet]")
		}
		if flags["name"] == "" {
			return failf(2, "--name is needed.")
		}
	case "rename":
		if err := need(2, "rename OLD NEW"); err != nil {
			return err
		}
	case "info", "metrics", "activity":
		u := map[string]string{"info": "info NAME", "metrics": "metrics NAME [--range 24h|7d|30d|1y]", "activity": "activity NAME [--limit N] [--errors] [--follow]"}[sub]
		if err := need(1, u); err != nil {
			return err
		}
	case "quiet", "public", "quota":
		u := map[string]string{"quiet": "quiet NAME on|off", "public": "public NAME on|off [--new-url]", "quota": "quota NAME SIZE|off"}[sub]
		if err := need(2, u); err != nil {
			return err
		}
	case "cors", "lifecycle":
		n := 2
		if flags["clear"] != "" || flags["show"] != "" {
			n = 1
		}
		if err := need(n, sub+" NAME FILE.json|-|--clear|--show"); err != nil {
			return err
		}
	case "cp", "sync":
		if err := need(2, map[string]string{"cp": "cp SRC DST [--recursive]", "sync": "sync SRC DST [--delete] [--dry-run] [--exclude PAT]..."}[sub]); err != nil {
			return err
		}
	case "presign":
		if err := need(1, "presign s3://BUCKET/KEY [--expires 1h]"); err != nil {
			return err
		}
	}
	// What each sub says before it talks to the server.
	switch sub {
	case "quiet", "public":
		if _, err := onOff(a[1]); err != nil {
			return err
		}
	case "quota":
		if a[1] != "off" {
			if _, ok := parseSize(a[1]); !ok {
				return failf(2, "SIZE is like 500MB, 10GB or off.")
			}
		}
	case "metrics":
		if r := first(flags["range"], "7d"); !has([]string{"24h", "7d", "30d", "1y"}, r) {
			return failf(2, "--range is 24h, 7d, 30d or 1y.")
		}
	case "activity":
		if _, err := limitFlag(flags); err != nil {
			return err
		}
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	switch sub {
	case "ls":
		if len(a) == 0 || strings.TrimPrefix(a[0], "s3://") == "" {
			return bucketList(c, flags)
		}
		return objectLs(c, flags, a[0])
	case "create":
		return bucketCreate(c, flags, a[0])
	case "mark":
		return bucketMark(c, flags, a[0])
	case "rm", "unmark":
		data := sub == "rm" && len(a) > 0 && (strings.HasPrefix(a[0], "s3://") || strings.Contains(a[0], "/"))
		if len(a) != 1 && data {
			return usage("buckets rm s3://BUCKET/KEY [--recursive] [--yes]")
		}
		if len(a) != 1 {
			return usage("buckets " + sub + " NAME [--yes]")
		}
		if data {
			return objectRm(c, flags, a[0])
		}
		return bucketRm(c, flags, a[0])
	case "rename":
		raw, err := bcall(c, a[0], "PATCH", "", map[string]any{"name": a[1]})
		if err != nil {
			return err
		}
		done(flags, raw, fmt.Sprintf("renamed bucket %s -> %s", a[0], a[1]))
		fmt.Fprintf(os.Stderr, "Apps that use %s must switch to %s.\n", a[0], a[1])
		return nil
	case "quiet":
		on, _ := onOff(a[1])
		raw, err := bcall(c, bucketArg(a[0]), "PATCH", "", map[string]any{"quiet": on})
		if err != nil {
			return err
		}
		line := a[0] + " is not quiet"
		if on {
			line = a[0] + " is quiet"
		}
		done(flags, raw, line)
		return nil
	case "info":
		return bucketInfo(c, flags, bucketArg(a[0]))
	case "quota":
		return bucketQuota(c, flags, bucketArg(a[0]), a[1])
	case "cors", "lifecycle":
		return bucketRules(c, flags, sub, bucketArg(a[0]), a[1:])
	case "public":
		on, _ := onOff(a[1])
		name := bucketArg(a[0])
		raw, err := bcall(c, name, "PATCH", "/settings", map[string]any{"public": map[string]any{"on": on, "regenerate": flags["new-url"] != ""}})
		if err != nil {
			return err
		}
		var r struct{ URL string }
		_ = json.Unmarshal(raw, &r)
		line := "public off for " + name
		if on {
			line = r.URL
		}
		done(flags, raw, line)
		return nil
	case "metrics":
		return bucketMetrics(c, flags, bucketArg(a[0]))
	case "activity":
		return bucketActivity(c, flags, bucketArg(a[0]))
	case "keys":
		return keysCmd(c, flags, pos[0], a)
	case "cp":
		return bucketCp(c, flags, a[0], a[1])
	case "sync":
		return bucketSync(c, flags, a[0], a[1])
	case "presign":
		return bucketPresign(c, flags, a[0])
	}
	return nil
}

func bucketList(c ctx, flags map[string]string) error {
	var r struct{ Buckets []bucketRow }
	raw, err := nreq(c, "GET", "/buckets", nil, &r)
	if err != nil {
		return err
	}
	if flags["json"] != "" {
		printRaw(raw)
		return nil
	}
	if len(r.Buckets) == 0 {
		fmt.Println("No buckets.")
		return nil
	}
	var rows [][]string
	for _, b := range r.Buckets {
		role := b.Role
		if b.Gone {
			role = "hidden"
		}
		rows = append(rows, []string{b.Name, sizeStr(flags, int64(b.Bytes)), strconv.Itoa(b.Objects), role, dash(deref(b.Owner)), fmtTime(b.Created)})
	}
	table([]string{"NAME", "SIZE", "OBJECTS", "ROLE", "OWNER", "CREATED"}, rows)
	return nil
}

func bucketCreate(c ctx, flags map[string]string, name string) error {
	raw, err := nreq(c, "POST", "/buckets", map[string]any{"name": name, "quiet": flags["quiet"] != ""}, nil)
	if err != nil {
		return err
	}
	done(flags, raw, "created bucket "+name)
	return nil
}

func bucketMark(c ctx, flags map[string]string, path string) error {
	p, err := cleanRemote(path)
	if err != nil {
		return err
	}
	n, err := resolveRemote(c, p)
	if err != nil {
		return err
	}
	if n == nil || (p != "" && n.ID == nil) {
		return failf(1, "/%s isn't in My files.", p)
	}
	if n.Kind == "file" || idOf(n) == "" {
		return failf(1, "/%s isn't a folder.", p)
	}
	raw, err := nreq(c, "POST", "/buckets", map[string]any{"name": flags["name"], "nodeId": idOf(n), "quiet": flags["quiet"] != ""}, nil)
	if err != nil {
		return err
	}
	done(flags, raw, fmt.Sprintf("marked /%s as bucket %s", p, flags["name"]))
	return nil
}

func bucketRm(c ctx, flags map[string]string, name string) error {
	if err := ask(flags, fmt.Sprintf("Stop using %s as an S3 bucket? Its files stay in My files.", name)); err != nil {
		return err
	}
	raw, err := bcall(c, name, "DELETE", "", nil)
	if err != nil {
		return err
	}
	done(flags, raw, "removed bucket "+name)
	return nil
}

func sizeObjects(flags map[string]string, bytes float64, n int) string {
	return fmt.Sprintf("%s, %s", sizeStr(flags, int64(bytes)), plural(n, "object", "objects"))
}

func bucketInfo(c ctx, flags map[string]string, name string) error {
	b, raw, err := getBucket(c, name)
	if err != nil {
		return err
	}
	if flags["json"] != "" {
		printRaw(raw)
		return nil
	}
	size := sizeObjects(flags, b.Bytes, b.Objects)
	if b.AllBytes > b.Bytes {
		size += fmt.Sprintf(" (%s with old versions)", sizeStr(flags, int64(b.AllBytes)))
	}
	quota, public := "none", "off"
	if q := b.Config.QuotaBytes; q != nil {
		quota = sizeStr(flags, int64(*q))
	}
	if u := deref(b.Config.PublicURL); u != "" {
		public = u
	}
	rows := [][2]string{{"bucket", b.Name}, {"folder", b.Path}, {"role", b.Role}}
	if b.Owner != nil {
		rows = append(rows, [2]string{"owner", *b.Owner})
	}
	quiet := "off"
	if b.Quiet {
		quiet = "on"
	}
	rows = append(rows, [2]string{"size", size}, [2]string{"quiet", quiet}, [2]string{"quota", quota}, [2]string{"public", public},
		[2]string{"cors", ruleText(len(b.Config.Cors))}, [2]string{"lifecycle", ruleText(len(b.Config.Lifecycle))},
		[2]string{"created", fmtTime(b.Created)}, [2]string{"endpoint", b.Endpoint}, [2]string{"region", b.Region})
	printBlock(blockWidth(rows), "", rows)
	return nil
}

func bucketQuota(c ctx, flags map[string]string, name, size string) error {
	var q any
	line := "quota for " + name + ": off"
	if size != "off" {
		n, _ := parseSize(size)
		q = n
		line = fmt.Sprintf("quota for %s: %s", name, sizeStr(flags, n))
	}
	raw, err := bcall(c, name, "PATCH", "/settings", map[string]any{"quotaBytes": q})
	if err != nil {
		return err
	}
	done(flags, raw, line)
	return nil
}

// cors and lifecycle: FILE, "-" (stdin), --clear or --show.
func bucketRules(c ctx, flags map[string]string, kind, name string, a []string) error {
	var rules []json.RawMessage
	switch {
	case flags["show"] != "":
		b, _, err := getBucket(c, name)
		if err != nil {
			return err
		}
		rules = b.Config.Cors
		if kind == "lifecycle" {
			rules = b.Config.Lifecycle
		}
		if rules == nil {
			rules = []json.RawMessage{}
		}
		out, _ := json.MarshalIndent(rules, "", "  ")
		fmt.Println(string(out))
		return nil
	case flags["clear"] != "":
		rules = []json.RawMessage{}
	default:
		var data []byte
		var err error
		if a[0] == "-" {
			data, err = io.ReadAll(os.Stdin)
		} else {
			data, err = os.ReadFile(a[0])
		}
		if err != nil || json.Unmarshal(data, &rules) != nil || rules == nil {
			return failf(1, "%s isn't valid JSON.", a[0])
		}
	}
	raw, err := bcall(c, name, "PATCH", "/settings", map[string]any{kind: rules})
	if err != nil {
		return err
	}
	line := fmt.Sprintf("cleared %s for %s", kind, name)
	if flags["clear"] == "" {
		line = fmt.Sprintf("set %s of %s for %s", plural(len(rules), "rule", "rules"), kind, name)
	}
	done(flags, raw, line)
	return nil
}

type topRow struct {
	Label    string
	Requests int
	Bytes    float64
}

type counters struct {
	Reads, Writes, Lists, Deletes, E4xx, E5xx int
	BytesIn, BytesOut                         float64
	Requests                                  int
}

func bucketMetrics(c ctx, flags map[string]string, name string) error {
	rng := first(flags["range"], "7d")
	raw, err := bcall(c, name, "GET", "/metrics?range="+rng, nil)
	if err != nil {
		return err
	}
	if flags["json"] != "" {
		printRaw(raw)
		return nil
	}
	var m struct {
		Totals  counters
		Storage []struct {
			Bytes   float64
			Objects int
		}
		TopKeys, TopIps, TopAgents []topRow
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return failf(1, "bad response: %v", err)
	}
	t := m.Totals
	storage := "-"
	if n := len(m.Storage); n > 0 {
		storage = sizeObjects(flags, m.Storage[n-1].Bytes, m.Storage[n-1].Objects)
	}
	rows := [][2]string{{"bucket", name}, {"range", rng},
		{"requests", fmt.Sprintf("%d (%d reads, %d writes, %d lists, %d deletes)", t.Requests, t.Reads, t.Writes, t.Lists, t.Deletes)},
		{"traffic", fmt.Sprintf("in %s, out %s", sizeStr(flags, int64(t.BytesIn)), sizeStr(flags, int64(t.BytesOut)))},
		{"errors", fmt.Sprintf("4xx %d, 5xx %d", t.E4xx, t.E5xx)}, {"storage", storage}}
	printBlock(blockWidth(rows), "", rows)
	for _, top := range []struct {
		title   string
		rows    []topRow
		traffic bool
	}{{"top keys (30 days)", m.TopKeys, true}, {"top addresses (30 days)", m.TopIps, false}, {"top clients (30 days)", m.TopAgents, false}} {
		if len(top.rows) == 0 {
			continue
		}
		fmt.Printf("\n%s\n", top.title)
		head := []string{"NAME", "REQUESTS"}
		if top.traffic {
			head = append(head, "TRAFFIC")
		}
		var out [][]string
		for _, r := range top.rows {
			row := []string{r.Label, strconv.Itoa(r.Requests)}
			if top.traffic {
				row = append(row, sizeStr(flags, int64(r.Bytes)))
			}
			out = append(out, row)
		}
		table(head, out)
	}
	return nil
}

type activityRow struct {
	ID        any      `json:"id"`
	At        string   `json:"at"`
	Op        string   `json:"op"`
	ObjectKey *string  `json:"objectKey"`
	KeyName   *string  `json:"keyName"`
	Status    *float64 `json:"status"`
	Bytes     *float64 `json:"bytes"`
	IP        *string  `json:"ip"`
}

func (r activityRow) cells(flags map[string]string) []string {
	status, bytes := "-", "-"
	if r.Status != nil {
		status = strconv.Itoa(int(*r.Status))
	}
	if r.Bytes != nil {
		bytes = sizeStr(flags, int64(*r.Bytes))
	}
	return []string{fmtTime(r.At), r.Op, status, bytes, dash(deref(r.KeyName)), dash(deref(r.IP)), dash(deref(r.ObjectKey))}
}

var activityHead = []string{"TIME", "OP", "STATUS", "BYTES", "KEY", "IP", "OBJECT"}

func limitFlag(flags map[string]string) (int, error) {
	if flags["limit"] == "" {
		return 20, nil
	}
	n, err := strconv.Atoi(flags["limit"])
	if err != nil || n < 1 || n > 200 {
		return 0, failf(2, "--limit is 1 to 200.")
	}
	return n, nil
}

func bucketActivity(c ctx, flags map[string]string, name string) error {
	n, _ := limitFlag(flags)
	q := "/activity?limit=" + strconv.Itoa(n)
	if flags["errors"] != "" {
		q += "&errorsOnly=1"
	}
	var r struct{ Rows []activityRow }
	raw, err := bcall(c, name, "GET", q, nil)
	if err == nil {
		err = json.Unmarshal(raw, &r)
	}
	if err != nil {
		return err
	}
	if flags["json"] != "" && flags["follow"] == "" {
		printRaw(raw)
		return nil
	}
	if flags["follow"] == "" {
		if len(r.Rows) == 0 {
			fmt.Println("No activity.")
			return nil
		}
		var rows [][]string
		for _, x := range r.Rows {
			rows = append(rows, x.cells(flags))
		}
		table(activityHead, rows)
		return nil
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, os.Interrupt)
	go func() { <-sig; os.Exit(0) }()
	seen := map[string]bool{}
	since := ""
	show := func(rows []activityRow) { // newest first in, oldest first out
		for i := len(rows) - 1; i >= 0; i-- {
			x := rows[i]
			if k := fmt.Sprint(x.ID); !seen[k] {
				seen[k] = true
				fmt.Println(strings.Join(x.cells(flags), "  "))
			}
			since = x.At
		}
	}
	show(r.Rows)
	for {
		time.Sleep(2 * time.Second)
		p := "/activity?limit=50"
		if since != "" {
			p += "&since=" + url.QueryEscape(since)
		}
		if flags["errors"] != "" {
			p += "&errorsOnly=1"
		}
		var more struct{ Rows []activityRow }
		if raw, err := bcall(c, name, "GET", p, nil); err == nil && json.Unmarshal(raw, &more) == nil {
			show(more.Rows)
		}
	}
}

// ---- keys ----

type keyRow struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	AccessKeyID    string   `json:"accessKeyId"`
	Perms          []string `json:"perms"`
	Prefix         *string  `json:"prefix"`
	AllowedIps     []string `json:"allowedIps"`
	AllBuckets     bool     `json:"allBuckets"`
	Buckets        []string `json:"buckets"`
	ExpiresAt      *string  `json:"expiresAt"`
	Expired        bool     `json:"expired"`
	CreatedAt      string   `json:"createdAt"`
	RotatedAt      *string  `json:"rotatedAt"`
	OldSecretUntil *string  `json:"oldSecretUntil"`
	Disabled       bool     `json:"disabled"`
	LastUsedAt     *string  `json:"lastUsedAt"`
	LastIP         *string  `json:"lastIp"`
}

func (k keyRow) status() string {
	switch {
	case k.Disabled:
		return "disabled"
	case k.Expired:
		return "expired"
	}
	return "active"
}

func (k keyRow) buckets() string {
	if k.AllBuckets {
		return "all"
	}
	return strings.Join(k.Buckets, ",")
}

func listKeys(c ctx) ([]keyRow, []byte, error) {
	var r struct{ Keys []keyRow }
	raw, err := nreq(c, "GET", "/s3-keys", nil, &r)
	return r.Keys, raw, err
}

// pickKey finds a key by id, an id start of 4+ characters, access key id or name.
func pickKey(c ctx, arg string) (*keyRow, error) {
	keys, _, err := listKeys(c)
	if err != nil {
		return nil, err
	}
	var hit []keyRow
	for _, k := range keys {
		if k.ID == arg {
			return &k, nil
		}
		if (len(arg) >= 4 && strings.HasPrefix(k.ID, arg)) || k.AccessKeyID == arg || k.Name == arg {
			hit = append(hit, k)
		}
	}
	switch len(hit) {
	case 0:
		return nil, failf(1, "No key matches %s.", arg)
	case 1:
		return &hit[0], nil
	}
	return nil, failf(1, "%s matches more than one key. Use the full id.", arg)
}

var permWords = []string{"list", "read", "write", "delete"}
var dateRE = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

func keysCmd(c ctx, flags map[string]string, typed string, a []string) error {
	if len(a) == 0 {
		page, _ := helpPage("buckets-keys")
		fmt.Fprint(os.Stderr, page)
		return fail{"", 2}
	}
	sub, rest := a[0], a[1:]
	idArg := func() (*keyRow, error) {
		if len(rest) != 1 {
			return nil, usage("buckets keys " + first(map[string]string{"revoke": "revoke ID [--yes]"}[sub], sub+" ID"))
		}
		return pickKey(c, rest[0])
	}
	switch sub {
	case "ls":
		keys, raw, err := listKeys(c)
		if err != nil {
			return err
		}
		if flags["json"] != "" {
			printRaw(raw)
			return nil
		}
		if len(keys) == 0 {
			fmt.Println("No access keys.")
			return nil
		}
		var rows [][]string
		for _, k := range keys {
			exp := "never"
			if k.ExpiresAt != nil {
				if t, err := time.Parse(time.RFC3339, *k.ExpiresAt); err == nil {
					exp = t.Local().Format("2006-01-02")
				}
			}
			rows = append(rows, []string{id8(k.ID), k.Name, k.AccessKeyID, strings.Join(k.Perms, ","), k.buckets(), exp, timeOr(k.LastUsedAt, "never"), k.status()})
		}
		table([]string{"ID", "NAME", "ACCESS KEY", "PERMS", "BUCKETS", "EXPIRES", "LAST USED", "STATUS"}, rows)
		return nil
	case "create":
		if len(rest) != 0 {
			return usage("buckets keys create [--bucket NAME]... [--all] [--read-only | --perms list,read,write,delete] [--prefix P] [--ip CIDR]... [--expires 30d|12h|YYYY-MM-DD|never] [--name N] [--env | --aws-profile NAME] [--save-to-secret PROJECT/ENV]")
		}
		return keyCreate(c, flags)
	case "rotate":
		return keyRotate(c, flags, rest)
	case "disable", "enable":
		k, err := idArg()
		if err != nil {
			return err
		}
		raw, err := nreq(c, "PATCH", "/s3-keys/"+k.ID, map[string]any{"disabled": sub == "disable"}, nil)
		if err != nil {
			return err
		}
		done(flags, raw, fmt.Sprintf("%sd key %s (%s)", sub, k.Name, id8(k.ID)))
		return nil
	case "revoke":
		k, err := idArg()
		if err != nil {
			return err
		}
		if err := ask(flags, fmt.Sprintf("Revoke key %s (%s)? Anything using it stops working.", k.Name, id8(k.ID))); err != nil {
			return err
		}
		raw, err := nreq(c, "DELETE", "/s3-keys/"+k.ID, nil, nil)
		if err != nil {
			return err
		}
		done(flags, raw, fmt.Sprintf("revoked key %s (%s)", k.Name, id8(k.ID)))
		return nil
	case "info":
		k, err := idArg()
		if err != nil {
			return err
		}
		return keyInfo(c, flags, k)
	}
	list := []string{"ls", "create", "rotate", "disable", "enable", "revoke", "info"}
	return unknownWord("nimbus "+typed+" keys: ", sub, list, "Run 'nimbus help "+typed+" keys'.")
}

func keyInfo(c ctx, flags map[string]string, k *keyRow) error {
	var r struct {
		Key    keyRow
		Points []counters
		Rows   []activityRow
	}
	raw, err := nreq(c, "GET", "/s3-keys/"+k.ID, nil, &r)
	if err != nil {
		return err
	}
	if flags["json"] != "" {
		printRaw(raw)
		return nil
	}
	k = &r.Key
	total := 0
	for _, p := range r.Points {
		total += p.Reads + p.Writes + p.Lists + p.Deletes
	}
	used := "never"
	if k.LastUsedAt != nil {
		used = fmtTime(*k.LastUsedAt)
		if ip := deref(k.LastIP); ip != "" {
			used += " from " + ip
		}
	}
	addr := "any"
	if len(k.AllowedIps) > 0 {
		addr = strings.Join(k.AllowedIps, ",")
	}
	rows := [][2]string{{"id", k.ID}, {"name", k.Name}, {"access key", k.AccessKeyID}, {"perms", strings.Join(k.Perms, ",")},
		{"buckets", dash(k.buckets())}, {"prefix", dash(deref(k.Prefix))}, {"addresses", addr}, {"status", k.status()},
		{"expires", timeOr(k.ExpiresAt, "never")}, {"created", fmtTime(k.CreatedAt)}, {"rotated", timeOr(k.RotatedAt, "never")}}
	if k.OldSecretUntil != nil {
		rows = append(rows, [2]string{"old secret", "works until " + fmtTime(*k.OldSecretUntil)})
	}
	rows = append(rows, [2]string{"last used", used}, [2]string{"requests", fmt.Sprintf("%d in the last 7 days", total)})
	printBlock(13, "", rows)
	if len(r.Rows) > 0 {
		fmt.Println()
		var out [][]string
		for _, x := range r.Rows {
			out = append(out, x.cells(flags))
		}
		table(activityHead, out)
	}
	return nil
}

// secretTarget checks --save-to-secret before anything is made.
func secretTarget(flags map[string]string) (proj, env string, err error) {
	t := flags["save-to-secret"]
	if t == "" {
		return "", "", nil
	}
	proj, env, ok := strings.Cut(t, "/")
	if !ok || proj == "" || env == "" || strings.Contains(env, "/") {
		return "", "", failf(2, "--save-to-secret is PROJECT/ENV.")
	}
	return proj, env, nil
}

func keyCreate(c ctx, flags map[string]string) error {
	buckets := splitList(flags["bucket"])
	if len(buckets) == 0 && flags["all"] == "" {
		return failf(2, "Pick --bucket NAME (repeat it) or --all.")
	}
	perms := permWords
	switch {
	case flags["read-only"] != "" && flags["perms"] != "":
		return failf(2, "Use --read-only or --perms, not both.")
	case flags["read-only"] != "":
		perms = []string{"list", "read"}
	case flags["perms"] != "":
		perms = splitList(flags["perms"])
		for _, p := range perms {
			if !has(permWords, p) {
				return failf(2, "--perms is list, read, write and delete, comma-separated.")
			}
		}
	}
	if flags["env"] != "" && flags["aws-profile"] != "" {
		return failf(2, "Use --env or --aws-profile, not both.")
	}
	expiry := "never"
	if e := first(flags["expires"], "never"); e != "never" {
		if dateRE.MatchString(e) {
			expiry = e
		} else if m := durRE.FindStringSubmatch(e); m != nil && m[2] != "" {
			d, _ := parseDuration("expires", e)
			expiry = time.Now().Add(d).Format("2006-01-02")
		} else {
			return failf(2, "--expires is like 30d, 12h, 2027-01-31 or never.")
		}
	}
	if _, _, err := secretTarget(flags); err != nil {
		return err
	}
	name := first(flags["name"], "nimbus cli")
	body := map[string]any{"name": name, "perms": perms, "allBuckets": flags["all"] != "", "expiry": expiry}
	if flags["all"] == "" {
		body["buckets"] = buckets
	}
	if p := flags["prefix"]; p != "" {
		body["prefix"] = p
	}
	if ips := splitList(flags["ip"]); len(ips) > 0 {
		body["allowedIps"] = ips
	}
	raw, err := nreq(c, "POST", "/s3-keys", body, nil)
	if err != nil {
		return err
	}
	return keyResult(c, flags, "created", name, raw)
}

func keyRotate(c ctx, flags map[string]string, rest []string) error {
	if len(rest) != 1 {
		return usage("buckets keys rotate ID [--grace 0|1h|24h|7d] [--yes]")
	}
	grace := first(flags["grace"], "24h")
	secs, ok := map[string]int{"0": 0, "1h": 3600, "24h": 86400, "7d": 604800}[grace]
	if !ok {
		return failf(2, "--grace is 0, 1h, 24h or 7d.")
	}
	if flags["env"] != "" && flags["aws-profile"] != "" {
		return failf(2, "Use --env or --aws-profile, not both.")
	}
	if _, _, err := secretTarget(flags); err != nil {
		return err
	}
	k, err := pickKey(c, rest[0])
	if err != nil {
		return err
	}
	when := "in " + grace
	if secs == 0 {
		when = "now"
	}
	if err := ask(flags, fmt.Sprintf("Rotate key %s (%s)? The old secret stops working %s.", k.Name, id8(k.ID), when)); err != nil {
		return err
	}
	raw, err := nreq(c, "POST", "/s3-keys/"+k.ID+"/rotate", map[string]any{"graceSeconds": secs}, nil)
	if err != nil {
		return err
	}
	return keyResult(c, flags, "rotated", k.Name, raw)
}

// keyResult prints a new or rotated key (the secret is shown once) and saves it in Secrets when asked.
func keyResult(c ctx, flags map[string]string, verb, name string, raw []byte) error {
	var k struct{ ID, AccessKeyId, Secret, Endpoint, Region string }
	_ = json.Unmarshal(raw, &k)
	region := first(k.Region, "us-east-1")
	saved, saveErr := "", error(nil)
	if t := flags["save-to-secret"]; t != "" {
		saved, saveErr = saveKey(c, t, k.AccessKeyId, k.Secret, k.Endpoint)
	}
	env, profile := flags["env"] != "", flags["aws-profile"]
	hide := saved != "" && !env && profile == ""
	switch {
	case flags["json"] != "":
		printRaw(raw)
	case env:
		fmt.Printf("AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\nAWS_ENDPOINT_URL=%s\nAWS_REGION=%s\n", k.AccessKeyId, k.Secret, k.Endpoint, region)
	case profile != "":
		fmt.Printf("[%s]\naws_access_key_id = %s\naws_secret_access_key = %s\nregion = %s\nendpoint_url = %s\n", profile, k.AccessKeyId, k.Secret, region, k.Endpoint)
	default:
		fmt.Printf("%s key %s (%s)\n", verb, name, id8(k.ID))
		rows := [][2]string{{"access key id", k.AccessKeyId}, {"secret access key", k.Secret}, {"endpoint", k.Endpoint}, {"region", region}}
		if hide {
			rows = append(rows[:1], rows[2:]...)
		}
		printBlock(19, "", rows)
	}
	if !hide {
		fmt.Fprintln(os.Stderr, "The secret is shown once. Keep it now.")
	}
	if saveErr != nil {
		return failf(1, "%v", saveErr)
	}
	if saved != "" {
		if flags["json"] != "" {
			fmt.Fprintln(os.Stderr, saved)
		} else {
			fmt.Println(saved)
		}
	}
	return nil
}

func saveKey(c ctx, target, id, secret, endpoint string) (string, error) {
	proj, env, _ := strings.Cut(target, "/")
	st, _, _, err := call(c, "POST", "/secrets", map[string]any{"project": proj, "env": env, "path": "/",
		"set": map[string]string{"S3_ACCESS_KEY_ID": id, "S3_SECRET_ACCESS_KEY": secret, "S3_ENDPOINT": endpoint}}, true, nil)
	if err != nil {
		return "", err
	}
	if st == 202 {
		return "waiting for approval in " + target, nil
	}
	return "saved to " + target + " as S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY and S3_ENDPOINT", nil
}

// ---- data: s3://BUCKET/KEY ----

// splitRemote reads s3://BUCKET/KEY (or BUCKET/KEY). slash: the key ended in "/".
func splitRemote(arg string) (bucket, key string, slash bool, err error) {
	bucket, key, _ = strings.Cut(strings.TrimPrefix(arg, "s3://"), "/")
	key = strings.TrimLeft(key, "/")
	if slash = strings.HasSuffix(key, "/"); slash {
		key = strings.TrimSuffix(key, "/")
	}
	if bucket == "" {
		return "", "", false, failf(2, "Name a bucket: s3://BUCKET/KEY.")
	}
	for _, p := range strings.Split(key, "/") {
		if key != "" && (p == "" || p == "..") {
			return "", "", false, failf(2, "%s has an empty part or \"..\".", arg)
		}
	}
	return
}

type objItem struct {
	Key    string  `json:"key"`
	Folder bool    `json:"folder"`
	Size   float64 `json:"size"`
	NodeID string  `json:"nodeId"`
}

// listObjects reads every page of one level.
func listObjects(c ctx, bucket, prefix string) ([]objItem, error) {
	var out []objItem
	cursor := ""
	for {
		q := "/objects?prefix=" + url.QueryEscape(prefix)
		if cursor != "" {
			q += "&cursor=" + url.QueryEscape(cursor)
		}
		var r struct {
			Items []objItem
			Next  *string
		}
		raw, err := bcall(c, bucket, "GET", q, nil)
		if err == nil {
			err = json.Unmarshal(raw, &r)
		}
		if err != nil {
			return nil, err
		}
		out = append(out, r.Items...)
		if r.Next == nil || *r.Next == "" {
			return out, nil
		}
		cursor = *r.Next
	}
}

func dirPrefix(key string) string {
	if i := strings.LastIndex(key, "/"); i >= 0 {
		return key[:i+1]
	}
	return ""
}

// lookup finds a file or a folder by key; nil when it isn't there.
func lookup(c ctx, bucket, key string) (*objItem, error) {
	items, err := listObjects(c, bucket, dirPrefix(key))
	for _, it := range items {
		if it.Key == key || it.Key == key+"/" {
			return &it, nil
		}
	}
	return nil, err
}

// folderID is the files-API id of the folder for a prefix; "" when there is none.
func folderID(c ctx, b *bucketDetail, key string) (string, error) {
	if key == "" {
		return b.NodeID, nil
	}
	cur := ""
	id := ""
	for _, p := range strings.Split(key, "/") {
		items, err := listObjects(c, b.Name, cur)
		if err != nil {
			return "", err
		}
		id = ""
		for _, it := range items {
			if it.Folder && it.Key == cur+p+"/" {
				id = it.NodeID
			}
		}
		if id == "" {
			return "", nil
		}
		cur += p + "/"
	}
	return id, nil
}

type tree struct {
	Entries   []treeEntry
	Truncated bool
}

func folderTree(c ctx, id string) (*tree, error) {
	var t tree
	if _, err := nreq(c, "GET", "/tree?folder="+url.QueryEscape(id), nil, &t); err != nil {
		return nil, err
	}
	if t.Truncated {
		return nil, failf(1, "That folder is too big to handle in one go. Use parts of it.")
	}
	return &t, nil
}

func objectLs(c ctx, flags map[string]string, arg string) error {
	bucket, key, _, err := splitRemote(arg)
	if err != nil {
		return err
	}
	prefix := key
	if prefix != "" {
		prefix += "/"
	}
	if flags["recursive"] == "" {
		items, err := listObjects(c, bucket, prefix)
		if err != nil {
			return err
		}
		sort.SliceStable(items, func(i, j int) bool {
			if items[i].Folder != items[j].Folder {
				return items[i].Folder
			}
			return items[i].Key < items[j].Key
		})
		for _, it := range items {
			name := strings.TrimPrefix(it.Key, prefix)
			if it.Folder {
				fmt.Printf("d\t-\t%s\n", name)
			} else {
				fmt.Printf("f\t%d\t%s\n", int64(it.Size), name)
			}
		}
		return nil
	}
	var files []objItem
	var walk func(p string) error
	walk = func(p string) error {
		items, err := listObjects(c, bucket, p)
		if err != nil {
			return err
		}
		for _, it := range items {
			if it.Folder {
				if err := walk(it.Key); err != nil {
					return err
				}
			} else {
				files = append(files, it)
			}
		}
		return nil
	}
	if err := walk(prefix); err != nil {
		return err
	}
	sort.Slice(files, func(i, j int) bool { return files[i].Key < files[j].Key })
	for _, it := range files {
		fmt.Printf("f\t%d\t%s\n", int64(it.Size), it.Key)
	}
	return nil
}

// srcIsRemote tells which side of cp and sync is s3://: an explicit s3:// wins, else a path that exists locally.
func srcIsRemote(src, dst string) (bool, error) {
	s, d := strings.HasPrefix(src, "s3://"), strings.HasPrefix(dst, "s3://")
	if s && d {
		return false, failf(2, "Copy between buckets isn't supported.")
	}
	if s || d {
		return s, nil
	}
	_, es := os.Stat(src)
	_, ed := os.Stat(dst)
	if es == nil && ed == nil {
		return false, failf(2, "One side must be s3://BUCKET/KEY.")
	}
	return es != nil, nil
}

func bucketCp(c ctx, flags map[string]string, src, dst string) error {
	remote, err := srcIsRemote(src, dst)
	if err != nil {
		return err
	}
	if remote {
		return cpDown(c, flags, src, dst)
	}
	return cpUp(c, flags, src, dst)
}

// bucketJob puts a job under the bucket's folder, printed as s3://BUCKET/KEY.
func bucketJob(b *bucketDetail, j *job) {
	j.parent = b.NodeID
	j.label = "s3://" + b.Name + "/" + j.remote
}

func cpUp(c ctx, flags map[string]string, src, dst string) error {
	bucket, key, slash, err := splitRemote(dst)
	if err != nil {
		return err
	}
	st, err := os.Stat(src)
	if err != nil || !(st.IsDir() || st.Mode().IsRegular()) {
		return failf(2, "No such file or folder: %s", src)
	}
	if st.IsDir() && flags["recursive"] == "" {
		return failf(2, "%s is a folder. Add --recursive.", src)
	}
	b, _, err := getBucket(c, bucket)
	if err != nil {
		return err
	}
	if err := writable(b); err != nil {
		return err
	}
	var jobs []*job
	if st.IsDir() {
		if jobs, err = collectJobs([]string{src}, "", false, false, false, false, nil); err != nil {
			return err
		}
		abs, _ := filepath.Abs(src)
		for _, j := range jobs {
			j.remote = rjoin(key, strings.TrimPrefix(j.remote, filepath.Base(abs)+"/"))
		}
	} else {
		k := key
		if key == "" || slash {
			k = rjoin(key, filepath.Base(src))
		}
		jobs = []*job{{local: src, remote: k, size: st.Size()}}
	}
	for _, j := range jobs {
		bucketJob(b, j)
	}
	var n counts
	if len(jobs) > 0 { // skip off: the account-wide "already have it" check would leave the key missing
		if n, err = uploadAll(c, jobs, jobsOf(flags), false, false, "version"); err != nil {
			return err
		}
	}
	fmt.Printf("%d uploaded, %d skipped, %d failed\n", n.uploaded, n.skipped, n.failed)
	if n.failed > 0 {
		return fail{"", 1}
	}
	return nil
}

func isFolderArg(p string) bool {
	st, err := os.Stat(p)
	return (err == nil && st.IsDir()) || strings.HasSuffix(p, "/") || strings.HasSuffix(p, string(os.PathSeparator))
}

func cpDown(c ctx, flags map[string]string, src, local string) error {
	bucket, key, slash, err := splitRemote(src)
	if err != nil {
		return err
	}
	b, _, err := getBucket(c, bucket)
	if err != nil {
		return err
	}
	folder, id := key == "", b.NodeID
	if key != "" {
		it, err := lookup(c, bucket, key)
		if err != nil {
			return err
		}
		if it == nil || (slash && !it.Folder) {
			return failf(1, "s3://%s/%s isn't there.", bucket, key)
		}
		folder, id = it.Folder, it.NodeID
		if !folder {
			dest := local
			if isFolderArg(local) {
				dest = filepath.Join(local, filepath.Base(key))
			}
			if err := fetchTo(c, id, dest, int64(it.Size), nil); err != nil {
				fmt.Printf("failed %s: %v\n", dest, err)
				fmt.Println("0 downloaded, 0 skipped, 1 failed")
				return fail{"", 1}
			}
			fmt.Printf("downloaded %s (%d)\n", dest, int64(it.Size))
			fmt.Println("1 downloaded, 0 skipped, 0 failed")
			return nil
		}
	}
	if folder && flags["recursive"] == "" {
		return failf(2, "s3://%s is a folder. Add --recursive.", strings.TrimSuffix(bucket+"/"+key, "/"))
	}
	t, err := folderTree(c, id)
	if err != nil {
		return err
	}
	var n counts // n.uploaded counts what came down
	for _, e := range t.Entries {
		if e.Kind == "folder" {
			continue
		}
		dest := filepath.Join(local, filepath.FromSlash(e.Path))
		if !validRel(e.Path) {
			n.failed++
			fmt.Printf("failed %s: unsafe path from the server\n", e.Path)
			continue
		}
		if _, err := safeLocal(local, e.Path); err != nil {
			n.failed++
			fmt.Printf("failed %s: %v\n", dest, err)
			continue
		}
		if st, err := os.Stat(dest); err == nil && st.Size() == int64(e.Size) {
			n.skipped++
			fmt.Printf("skipped %s\n", dest)
			continue
		}
		if err := fetchTo(c, e.ID, dest, int64(e.Size), e.VersionID); err != nil {
			n.failed++
			fmt.Printf("failed %s: %v\n", dest, err)
		} else {
			n.uploaded++
			fmt.Printf("downloaded %s (%d)\n", dest, int64(e.Size))
		}
	}
	fmt.Printf("%d downloaded, %d skipped, %d failed\n", n.uploaded, n.skipped, n.failed)
	if n.failed > 0 {
		return fail{"", 1}
	}
	return nil
}

func objectRm(c ctx, flags map[string]string, arg string) error {
	bucket, key, _, err := splitRemote(arg)
	if err != nil {
		return err
	}
	b, _, err := getBucket(c, bucket)
	if err != nil {
		return err
	}
	if err := writable(b); err != nil {
		return err
	}
	trash := func(ids ...string) error {
		_, err := nreq(c, "POST", "/items/trash", map[string]any{"ids": ids}, nil)
		return err
	}
	where := "s3://" + bucket
	if key == "" { // the top level of the bucket, each entry on its own
		if flags["recursive"] == "" {
			return failf(2, "%s is a folder. Add --recursive.", where)
		}
		items, err := listObjects(c, bucket, "")
		if err != nil || len(items) == 0 {
			return err
		}
		names := make([]string, len(items))
		for i, it := range items {
			names[i] = it.Key
		}
		if err := ask(flags, fmt.Sprintf("Move %d item(s) under %s/ to the Trash?", len(items), where), names[:min(10, len(names))]...); err != nil {
			return err
		}
		for _, it := range items {
			if err := trash(it.NodeID); err != nil {
				return err
			}
			fmt.Printf("trashed %s/%s\n", where, it.Key)
		}
		return nil
	}
	it, err := lookup(c, bucket, key)
	if err != nil {
		return err
	}
	if it == nil {
		return failf(1, "%s/%s isn't there.", where, key)
	}
	if !it.Folder {
		if err := trash(it.NodeID); err != nil {
			return err
		}
		fmt.Printf("trashed %s/%s\n", where, key)
		return nil
	}
	if flags["recursive"] == "" {
		return failf(2, "%s/%s is a folder. Add --recursive.", where, key)
	}
	t, err := folderTree(c, it.NodeID)
	if err != nil {
		return err
	}
	var names []string
	for _, e := range t.Entries {
		if e.Kind == "file" {
			names = append(names, e.Path)
		}
	}
	if err := ask(flags, fmt.Sprintf("Move %d item(s) under %s/%s/ to the Trash?", len(names), where, key), names[:min(10, len(names))]...); err != nil {
		return err
	}
	if err := trash(it.NodeID); err != nil {
		return err
	}
	fmt.Printf("trashed %s/%s/\n", where, key)
	return nil
}

func bucketPresign(c ctx, flags map[string]string, arg string) error {
	bucket, key, slash, err := splitRemote(arg)
	if err != nil {
		return err
	}
	if key == "" || slash {
		return usage("buckets presign s3://BUCKET/KEY [--expires 1h]")
	}
	d, err := parseDuration("expires", first(flags["expires"], "1h"))
	if err != nil || d < time.Second || d > 7*24*time.Hour {
		return failf(2, "--expires is like 90m, 12h or 7d, up to 7d.")
	}
	raw, err := bcall(c, bucket, "POST", "/presign", map[string]any{"key": key, "seconds": int(d.Seconds())})
	if err != nil {
		return err
	}
	var r struct{ URL string }
	_ = json.Unmarshal(raw, &r)
	if flags["json"] != "" {
		printRaw(raw)
	} else {
		fmt.Println(r.URL)
	}
	return nil
}

// ---- sync ----

func bucketSync(c ctx, flags map[string]string, src, dst string) error {
	remote, err := srcIsRemote(src, dst)
	if err != nil {
		return err
	}
	local, rem := src, dst
	if remote {
		local, rem = dst, src
	}
	bucket, key, _, err := splitRemote(rem)
	if err != nil {
		return err
	}
	b, _, err := getBucket(c, bucket)
	if err != nil {
		return err
	}
	ig := pairIgnorer(pairSpec{Local: local, Exclude: splitList(flags["exclude"])})
	if remote {
		return syncDown(c, flags, b, key, local, ig)
	}
	if err := writable(b); err != nil {
		return err
	}
	return syncUp(c, flags, b, key, local, ig)
}

func s3Name(b *bucketDetail, key string) string { return "s3://" + b.Name + "/" + key }

func syncUp(c ctx, flags map[string]string, b *bucketDetail, prefix, local string, ig *ignorer) error {
	if st, err := os.Stat(local); err != nil || !st.IsDir() {
		return failf(2, "Not a folder: %s", local)
	}
	rootName := filepath.Base(absLocal(local)) + "/"
	skip := func(rel string, isDir bool) bool { return ig.ignored(strings.TrimPrefix(rel, rootName), isDir) }
	jobs, err := collectJobs([]string{local}, "", false, false, false, true, skip)
	if err != nil {
		return err
	}
	unreadable, mu := "", sync.Mutex{}
	forEach(jobs, jobsOf(flags), func(j *job) {
		j.remote = strings.TrimPrefix(j.remote, rootName)
		sha, err := sha256File(j.local)
		if err != nil {
			mu.Lock()
			unreadable = j.local
			mu.Unlock()
			return
		}
		j.sha = sha
	})
	if unreadable != "" {
		return failf(1, "Can't read %s. Nothing was changed.", unreadable)
	}
	var entries []treeEntry
	if id, err := folderID(c, b, prefix); err != nil {
		return err
	} else if id != "" {
		t, err := folderTree(c, id)
		if err != nil {
			return err
		}
		for _, e := range t.Entries {
			if !ig.ignored(e.Path, e.Kind != "file") {
				entries = append(entries, e)
			}
		}
	}
	files := make([]localFile, len(jobs))
	for i, j := range jobs {
		files[i] = localFile{j.remote, j.sha, j.size}
	}
	upload, trash := syncDiff(files, entries)
	if flags["delete"] == "" {
		trash = nil
	}
	name := func(t treeEntry) string { return s3Name(b, rjoin(prefix, t.Path)) }
	if flags["dry-run"] != "" {
		for _, t := range trash {
			fmt.Printf("would trash %s\n", name(t))
		}
		for _, p := range upload {
			fmt.Printf("would upload %s\n", s3Name(b, rjoin(prefix, p)))
		}
		fmt.Printf("dry run: %d to upload, %d to trash\n", len(upload), len(trash))
		return nil
	}
	if len(trash) > 0 {
		names := make([]string, len(trash))
		for i, t := range trash {
			names[i] = name(t)
		}
		if err := ask(flags, fmt.Sprintf("Move %d item(s) under %s/ to the Trash?", len(trash), strings.TrimSuffix(s3Name(b, prefix), "/")), names...); err != nil {
			return err
		}
	}
	for i := 0; i < len(trash); i += 1000 {
		chunk := trash[i:min(i+1000, len(trash))]
		ids := make([]string, len(chunk))
		for k, t := range chunk {
			ids[k] = t.ID
		}
		if _, err := nreq(c, "POST", "/items/trash", map[string]any{"ids": ids}, nil); err != nil {
			return err
		}
		for _, t := range chunk {
			fmt.Printf("trashed %s\n", name(t))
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
			cp.remote = rjoin(prefix, j.remote)
			bucketJob(b, &cp)
			todo = append(todo, &cp)
		}
	}
	var n counts
	if len(todo) > 0 {
		if n, err = uploadAll(c, todo, jobsOf(flags), false, false, "version"); err != nil {
			return err
		}
	}
	fmt.Printf("%d uploaded, %d trashed, %d failed\n", n.uploaded, len(trash), n.failed)
	if n.failed > 0 {
		return fail{"", 1}
	}
	return nil
}

func syncDown(c ctx, flags map[string]string, b *bucketDetail, prefix, local string, ig *ignorer) error {
	id, err := folderID(c, b, prefix)
	if err != nil {
		return err
	}
	if id == "" {
		return failf(1, "%s isn't there.", s3Name(b, prefix))
	}
	t, err := folderTree(c, id)
	if err != nil {
		return err
	}
	have := map[string]*lfile{}
	if st, serr := os.Stat(local); serr == nil && st.IsDir() {
		have, _, err = scanLocal(local, ig)
		if err != nil {
			return err
		}
	}
	srcFiles, srcDirs := map[string]bool{}, map[string]bool{}
	var get []treeEntry
	for _, e := range t.Entries {
		if e.Kind != "file" || ig.ignored(e.Path, false) {
			continue
		}
		srcFiles[e.Path] = true
		for p := upOf(e.Path); p != ""; p = upOf(p) {
			srcDirs[p] = true
		}
		l := have[e.Path]
		differs := l == nil || l.folder || l.size != int64(e.Size)
		if !differs && e.Sha256 != nil {
			if sum, err := sha256File(filepath.Join(local, filepath.FromSlash(e.Path))); err != nil || sum != *e.Sha256 {
				differs = true
			}
		}
		if differs {
			get = append(get, e)
		}
	}
	var gone []string
	if flags["delete"] != "" {
		for p, l := range have {
			if (l.folder && !srcDirs[p]) || (!l.folder && !srcFiles[p]) {
				gone = append(gone, p)
			}
		}
		sort.Strings(gone)
		var top []string
		for _, p := range gone {
			if len(top) == 0 || !strings.HasPrefix(p, top[len(top)-1]+"/") {
				top = append(top, p)
			}
		}
		gone = top
	}
	path := func(rel string) string { return filepath.Join(local, filepath.FromSlash(rel)) }
	if flags["dry-run"] != "" {
		for _, p := range gone {
			fmt.Printf("would delete %s\n", path(p))
		}
		for _, e := range get {
			fmt.Printf("would download %s\n", path(e.Path))
		}
		fmt.Printf("dry run: %d to download, %d to delete\n", len(get), len(gone))
		return nil
	}
	if len(gone) > 0 {
		names := make([]string, len(gone))
		for i, p := range gone {
			names[i] = path(p)
		}
		if err := ask(flags, fmt.Sprintf("Delete %d item(s) in %s for good?", len(gone), local), names...); err != nil {
			return err
		}
	}
	failed, deleted := 0, 0
	for _, p := range gone {
		dest, err := safeLocal(local, p)
		if err == nil {
			err = os.RemoveAll(dest)
		}
		if err != nil {
			failed++
			fmt.Printf("failed %s: %v\n", path(p), err)
			continue
		}
		deleted++
		fmt.Printf("deleted %s\n", path(p))
	}
	got := 0
	for _, e := range get {
		dest, err := safeLocal(local, e.Path)
		if err == nil {
			err = fetchTo(c, e.ID, dest, int64(e.Size), e.VersionID)
		}
		if err != nil {
			failed++
			fmt.Printf("failed %s: %v\n", path(e.Path), err)
			continue
		}
		got++
		fmt.Printf("downloaded %s (%d)\n", path(e.Path), int64(e.Size))
	}
	fmt.Printf("%d downloaded, %d deleted, %d failed\n", got, deleted, failed)
	if failed > 0 {
		return fail{"", 1}
	}
	return nil
}
