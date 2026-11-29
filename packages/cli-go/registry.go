// nimbus registry build: pack a folder as tar.gz, stream it to the server's BuildKit, follow the log.
// A port of registryBuild in packages/cli/src/cli.ts; see ../cli/CONTRACT.md "Registry builds".
package main

import (
	"archive/tar"
	"bufio"
	"compress/gzip"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type buildOpts struct {
	dir, file, token, server string
	tags, platforms, args    []string
}

// buildArgs reads the arguments itself: -t, --platform and --build-arg repeat.
func buildArgs(argv []string) (buildOpts, error) {
	var o buildOpts
	for i := 0; i < len(argv); i++ {
		a := argv[i]
		name, val, hasEq := "", "", false
		if strings.HasPrefix(a, "--") {
			name, val, hasEq = strings.Cut(a[2:], "=")
		} else if a == "-t" || a == "-f" {
			name = a
		}
		next := func() string {
			if hasEq {
				return val
			}
			i++
			if i < len(argv) {
				return argv[i]
			}
			return ""
		}
		switch name {
		case "-t", "tag":
			o.tags = append(o.tags, next())
		case "-f", "file":
			o.file = next()
		case "platform":
			o.platforms = append(o.platforms, strings.Split(next(), ",")...)
		case "build-arg":
			o.args = append(o.args, next())
		case "token":
			o.token = next()
		case "server":
			o.server = next()
		default:
			if strings.HasPrefix(a, "-") || o.dir != "" {
				return o, failf(2, "Unknown option %s\n%s", a, help)
			}
			o.dir = a
		}
	}
	return o, nil
}

var tagRE = regexp.MustCompile(`^([^:]+/[^:]+?)(?::([^:/]+))?$`)

type buildFile struct {
	rel, abs string
	mode     os.FileMode
	size     int64
	mtime    time.Time
}

// buildFiles lists the folder honouring .dockerignore. Symlinks and special files are left out, as in the Node client.
// The -f file is always sent too.
func buildFiles(dir, dockerfile string) ([]buildFile, error) {
	text, _ := os.ReadFile(filepath.Join(dir, ".dockerignore"))
	di := newDockerIgnore(string(text))
	force, _ := cleanRemote(dockerfile)
	var out []buildFile
	var walk func(rel string) error
	walk = func(rel string) error {
		es, err := os.ReadDir(filepath.Join(dir, filepath.FromSlash(rel)))
		if err != nil {
			return err
		}
		for _, e := range es {
			r := rjoin(rel, e.Name())
			skip := di.ignored(r) && r != force
			switch {
			case e.IsDir():
				if !di.hasNeg && skip {
					continue
				}
				if err := walk(r); err != nil {
					return err
				}
			case e.Type().IsRegular() && !skip:
				st, err := e.Info()
				if err != nil {
					continue
				}
				out = append(out, buildFile{r, filepath.Join(dir, filepath.FromSlash(r)), st.Mode().Perm(), st.Size(), st.ModTime()})
			}
		}
		return nil
	}
	return out, walk("")
}

// packTar streams the files as a gzip'd tar. A file that changes while it is read is cut or padded to the size
// promised, so the archive stays valid.
func packTar(files []buildFile, w io.Writer) error {
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)
	for _, f := range files {
		in, err := os.Open(f.abs)
		if err != nil {
			return err
		}
		err = tw.WriteHeader(&tar.Header{Name: f.rel, Mode: int64(f.mode), Size: f.size, ModTime: f.mtime, Typeflag: tar.TypeReg})
		var n int64
		if err == nil {
			n, err = io.Copy(tw, io.LimitReader(in, f.size))
		}
		in.Close()
		if err == nil && n < f.size {
			_, err = tw.Write(make([]byte, f.size-n))
		}
		if err != nil {
			return err
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	return gz.Close()
}

func registryBuild(argv []string) error {
	o, err := buildArgs(argv)
	if err != nil {
		return err
	}
	if o.dir == "" || len(o.tags) == 0 {
		return failf(2, "Usage: nimbus registry build DIR -t NAMESPACE/REPO[:TAG] [-t ...] [-f Dockerfile] [--platform P] [--build-arg K=V]")
	}
	file := first(o.file, "Dockerfile")
	if st, err := os.Stat(filepath.Join(o.dir, filepath.FromSlash(file))); err != nil || st.IsDir() {
		return failf(2, "No %s in %s.", file, o.dir)
	}
	type name struct{ repo, tag string }
	var names []name
	for _, t := range o.tags {
		m := tagRE.FindStringSubmatch(t)
		if m == nil {
			return failf(2, "\"%s\" isn't NAMESPACE/REPO[:TAG].", t)
		}
		names = append(names, name{m[1], first(m[2], "latest")})
	}
	repo := names[0].repo
	for _, n := range names {
		if n.repo != repo {
			return failf(2, "All -t options must name the same repository.")
		}
	}
	var cfg config
	readJSON(filepath.Join(configDir(), "config.json"), &cfg)
	server := strings.TrimRight(first(o.server, os.Getenv("NIMBUS_SERVER"), cfg.Server), "/")
	if server == "" {
		return failf(2, "No server. Set NIMBUS_SERVER or --server URL.")
	}
	token := first(o.token, os.Getenv("NIMBUS_REGISTRY_TOKEN"), os.Getenv("NIMBUS_TOKEN"))
	if token == "" && strings.TrimRight(cfg.Server, "/") == server { // the nimbus login token, only to its own server
		token = cfg.Token
	}
	if token == "" {
		return failf(4, "A registry push token is needed: --token NMCR... or NIMBUS_REGISTRY_TOKEN.")
	}
	files, err := buildFiles(o.dir, file)
	if err != nil {
		return failf(1, "%v", err)
	}
	q := url.Values{"repo": {repo}}
	for _, n := range names {
		q.Add("tag", n.tag)
	}
	for _, p := range o.platforms {
		if p != "" {
			q.Add("platform", p)
		}
	}
	for _, a := range o.args {
		q.Add("arg", a)
	}
	if o.file != "" {
		q.Set("file", o.file)
	}
	fmt.Fprintf(os.Stderr, "Uploading %s to %s…\n", o.dir, server)
	pr, pw := io.Pipe()
	go func() { pw.CloseWithError(packTar(files, pw)) }()
	req, _ := http.NewRequest("POST", server+"/api/v1/registry/builds?"+q.Encode(), pr)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/gzip")
	res, err := dlClient.Do(req) // no overall timeout: the folder can be big
	if err != nil {
		return failf(1, "Cannot reach %s: %v", server, err)
	}
	b, _ := io.ReadAll(res.Body)
	res.Body.Close()
	var made struct {
		ID      string
		Error   json.RawMessage
		Message string
	}
	_ = json.Unmarshal(b, &made)
	if res.StatusCode >= 300 || made.ID == "" {
		code, msg, kind := 1, made.Message, ""
		if json.Unmarshal(made.Error, &kind) != nil { // {error: {code, message}}
			var o struct{ Code, Message string }
			_ = json.Unmarshal(made.Error, &o)
			msg, kind = first(o.Message, msg), o.Code
		}
		if res.StatusCode == 401 || kind == "no_scope" {
			code = 4
		}
		return failf(code, "%d: %s", res.StatusCode, first(msg, http.StatusText(res.StatusCode)))
	}
	fmt.Fprintf(os.Stderr, "Build %s started.\n", made.ID)

	status, reason, err := followLoop(server, token, made.ID)
	if err != nil {
		return err
	}
	if status == "success" {
		var ts []string
		for _, n := range names {
			ts = append(ts, repo+":"+n.tag)
		}
		fmt.Fprintf(os.Stderr, "Built %s.\n", strings.Join(ts, ", "))
		return nil
	}
	msg := "Build " + status
	if reason != "" {
		msg += ": " + reason
	}
	fmt.Fprintln(os.Stderr, msg)
	return fail{"", 1}
}

// followLoop follows the log; after a drop, carries on after the last line. Returns the final status and reason.
func followLoop(server, token, id string) (status, reason string, err error) {
	seq := -1
	for attempt := 0; attempt < 20; attempt++ {
		done, err := followBuild(server, token, id, &seq, &status, &reason)
		if f, ok := err.(fail); ok {
			return "", "", f
		}
		if done {
			return status, reason, nil
		}
		time.Sleep(2 * time.Second)
	}
	return "", "", failf(1, "Lost the connection to the server. Check the build in the web app.")
}

// followBuild reads one connection's worth of events. done: the `end` event came. A fail is final.
func followBuild(server, token, id string, seq *int, status, reason *string) (bool, error) {
	cx, cancel := context.WithCancel(context.Background())
	defer cancel()
	idle := time.AfterFunc(5*time.Minute, cancel)
	defer idle.Stop()
	u := server + "/api/v1/registry/builds/" + url.PathEscape(id) + "/events"
	if *seq >= 0 {
		u += "?from=" + strconv.Itoa(*seq)
	}
	req, _ := http.NewRequestWithContext(cx, "GET", u, nil)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "text/event-stream")
	if *seq >= 0 {
		req.Header.Set("Last-Event-ID", strconv.Itoa(*seq))
	}
	res, err := dlClient.Do(req)
	if err != nil {
		return false, nil
	}
	defer res.Body.Close()
	if res.StatusCode == 401 {
		return false, failf(4, "401: could not follow the build.")
	}
	if res.StatusCode != 200 {
		b, _ := io.ReadAll(io.LimitReader(res.Body, 1<<16))
		var e struct {
			Error   json.RawMessage
			Message string
		}
		_ = json.Unmarshal(b, &e)
		msg, code := e.Message, ""
		if json.Unmarshal(e.Error, &code) != nil {
			var o struct{ Code, Message string }
			_ = json.Unmarshal(e.Error, &o)
			msg, code = first(o.Message, msg), o.Code
		}
		if code == "no_scope" {
			return false, failf(4, "%s", msg)
		}
		if msg != "" {
			return false, failf(1, "%d: %s", res.StatusCode, msg)
		}
		return false, failf(1, "%d: could not follow the build.", res.StatusCode)
	}
	rd := bufio.NewReaderSize(res.Body, 1<<20)
	var ev, data string
	for {
		line, err := rd.ReadString('\n')
		idle.Reset(5 * time.Minute)
		line = strings.TrimRight(line, "\r\n")
		switch {
		case line == "":
			if ev != "" && data != "" {
				var d struct {
					Seq    *int
					Text   string
					Status string
					Reason *string
				}
				if json.Unmarshal([]byte(data), &d) == nil {
					switch ev {
					case "line":
						if d.Seq != nil {
							*seq = *d.Seq
						}
						fmt.Println(d.Text)
					case "status":
						*status, *reason = d.Status, deref(d.Reason)
					}
				}
				if ev == "end" {
					return true, nil
				}
			} else if ev == "end" {
				return true, nil
			}
			ev, data = "", ""
		case strings.HasPrefix(line, "event: "):
			ev = line[7:]
		case strings.HasPrefix(line, "data: "):
			data = line[6:]
		}
		if err != nil {
			return false, nil
		}
	}
}
