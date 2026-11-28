// sync commands: add / list / remove / status, running pairs, and --watch.
package main

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/fsnotify/fsnotify"
)

const syncUsage = "Usage: nimbus sync LOCALDIR REMOTEDIR [--two-way] [--dry-run] [--force] [--exclude P] [--watch]\n" +
	"       nimbus sync [NAME] [--watch] | add LOCALDIR REMOTEDIR [--two-way] [--name N] [--exclude P] [--device D]\n" +
	"       nimbus sync list | remove NAME | status | service install|uninstall|status"

func syncCmd(flags map[string]string, pos []string) error {
	if len(pos) > 1 {
		switch pos[1] {
		case "add":
			return syncAdd(flags, pos)
		case "list":
			return syncList(false)
		case "status":
			return syncList(true)
		case "remove":
			return syncRemove(pos)
		case "service":
			return serviceCmd(pos)
		}
	}
	pairs, header, err := selectPairs(flags, pos)
	if err != nil {
		return err
	}
	c, err := getCtx(flags)
	if err != nil {
		return err
	}
	if flags["watch"] != "" {
		return watchPairs(c, pairs, flags)
	}
	return runPairs(c, pairs, flags, header)
}

func absLocal(dir string) string {
	a, err := filepath.Abs(dir)
	if err != nil {
		return dir
	}
	return a
}

// selectPairs: no arguments = every saved pair; one = a saved pair's name; two = a folder and where it goes.
func selectPairs(flags map[string]string, pos []string) ([]pairSpec, bool, error) {
	saved := loadPairs()
	switch {
	case len(pos) == 1:
		if len(saved) == 0 {
			return nil, false, failf(2, "No saved pairs.\n%s", syncUsage)
		}
		return saved, true, nil
	case len(pos) == 2:
		for _, p := range saved {
			if p.Name == pos[1] {
				return []pairSpec{p}, true, nil
			}
		}
		return nil, false, failf(2, "No pair called %s.\n%s", pos[1], syncUsage)
	case len(pos) > 3:
		return nil, false, failf(2, "%s", syncUsage)
	}
	p, err := newPair(flags, pos[1], pos[2])
	if err != nil {
		return nil, false, err
	}
	return []pairSpec{p}, false, nil
}

func newPair(flags map[string]string, local, remote string) (pairSpec, error) {
	r, err := cleanRemote(remote)
	if err != nil {
		return pairSpec{}, err
	}
	l := absLocal(local)
	return pairSpec{
		Name: first(flags["name"], filepath.Base(l)), Local: l, Remote: r, TwoWay: flags["two-way"] != "",
		Exclude: splitList(flags["exclude"]), Device: flags["device"],
	}, nil
}

func syncAdd(flags map[string]string, pos []string) error {
	if len(pos) != 4 {
		return failf(2, "Usage: nimbus sync add LOCALDIR REMOTEDIR [--two-way] [--name N] [--exclude P] [--device D]")
	}
	p, err := newPair(flags, pos[2], pos[3])
	if err != nil {
		return err
	}
	if st, err := os.Stat(p.Local); err != nil || !st.IsDir() {
		return failf(2, "Not a folder: %s", pos[2])
	}
	if p.Remote == "" {
		if flags["force"] == "" {
			if p.TwoWay {
				return failf(2, "That would sync the whole of My files. Name a folder, or add --force.")
			}
			return failf(2, "That would mirror into the whole of My files and trash everything else there. Name a folder, or add --force.")
		}
		p.Root = true
	}
	saved := loadPairs()
	for _, q := range saved {
		if q.Name == p.Name {
			return failf(2, "A pair called %s exists.", p.Name)
		}
	}
	if err := savePairs(append(saved, p)); err != nil {
		return err
	}
	if p.TwoWay {
		fmt.Printf("added %s: %s <-> /%s (two-way)\n", p.Name, p.Local, p.Remote)
	} else {
		fmt.Printf("added %s: %s -> /%s (one-way)\n", p.Name, p.Local, p.Remote)
	}
	return nil
}

// statesOf: the saved state files that belong to a pair (matched by folder and remote, so no sign-in is needed).
func statesOf(p pairSpec) []string {
	var out []string
	es, _ := os.ReadDir(syncDir())
	for _, e := range es {
		if !strings.HasSuffix(e.Name(), ".json") || e.Name() == "pairs.json" {
			continue
		}
		var s syncState
		f := filepath.Join(syncDir(), e.Name())
		readJSON(f, &s)
		if s.Local == p.Local && s.Remote == p.Remote {
			out = append(out, f)
		}
	}
	return out
}

func lastOf(p pairSpec) string {
	best := stLast{}
	for _, f := range statesOf(p) {
		var s syncState
		readJSON(f, &s)
		if s.Last.At > best.At {
			best = s.Last
		}
	}
	switch {
	case best.At == "":
		return "never"
	case best.Failed > 0:
		return fmt.Sprintf("%s %d failed", best.At, best.Failed)
	}
	return best.At + " ok"
}

func syncList(status bool) error {
	for _, p := range loadPairs() {
		mode := "one-way"
		if p.TwoWay {
			mode = "two-way"
		}
		fmt.Printf("%s\t%s\t%s\t/%s\t%s\n", p.Name, mode, p.Local, p.Remote, lastOf(p))
	}
	if status {
		fmt.Printf("service: %s\n", serviceState())
	}
	return nil
}

func syncRemove(pos []string) error {
	if len(pos) != 3 {
		return failf(2, "Usage: nimbus sync remove NAME")
	}
	saved := loadPairs()
	for i, p := range saved {
		if p.Name != pos[2] {
			continue
		}
		for _, f := range statesOf(p) {
			os.Remove(f)
			os.Remove(strings.TrimSuffix(f, ".json") + ".lock")
		}
		if err := savePairs(append(saved[:i:i], saved[i+1:]...)); err != nil {
			return err
		}
		fmt.Printf("removed %s\n", p.Name)
		return nil
	}
	return failf(2, "No pair called %s.", pos[2])
}

// ---- running ----

// runPair runs one pair once, and notes the result for `sync list`.
func runPair(c ctx, p pairSpec, flags map[string]string) error {
	o := optsOf(flags)
	if p.TwoWay {
		_, err := syncTwoWay(c, p, o)
		return err
	}
	failed, err := syncOneWay(c, p, flags)
	if failed >= 0 && !o.dryRun && savedPair(p) {
		if id, email, e := pairStateID(c, p); e == nil {
			st := loadState(id, c.server, email, p.Local, p.Remote)
			st.finish(failed)
		}
	}
	return err
}

// savedPair: only saved pairs keep a last-run note; an ad-hoc one-way sync writes nothing.
func savedPair(p pairSpec) bool {
	for _, q := range loadPairs() {
		if q.Name == p.Name && q.Local == p.Local && q.Remote == p.Remote {
			return true
		}
	}
	return false
}

func runPairs(c ctx, pairs []pairSpec, flags map[string]string, header bool) error {
	var firstErr error
	for _, p := range pairs {
		if header {
			fmt.Printf("== %s\n", p.Name)
		}
		err := runPair(c, p, flags)
		if err == nil {
			continue
		}
		if f, ok := err.(fail); ok && f.code == 4 {
			return err
		}
		if len(pairs) == 1 {
			return err
		}
		fmt.Fprintf(os.Stderr, "nimbus: %v\n", err)
		if firstErr == nil {
			firstErr = fail{"", 1}
		}
	}
	return firstErr
}

// ---- watch ----

// watchPairs runs every pair once, then again 2 s after a change (local files through fsnotify, server changes
// through the events stream) and every 10 minutes, until Ctrl-C or SIGTERM.
func watchPairs(c ctx, pairs []pairSpec, flags map[string]string) error {
	wctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sigs := make(chan os.Signal, 2)
	signal.Notify(sigs, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigs)
	quit := make(chan struct{})
	go func() {
		<-sigs
		stopSync.Store(true)
		close(quit)
		cancel()
	}()
	events := make(chan int, 256) // pair index, or -1 for all
	ping := func(i int) {
		select {
		case events <- i:
		default:
		}
	}
	fatal := make(chan error, 1)
	if w, err := fsnotify.NewWatcher(); err == nil {
		defer w.Close()
		igs := make([]*ignorer, len(pairs))
		for i, p := range pairs {
			igs[i] = pairIgnorer(p)
			addWatches(w, p.Local, "", igs[i])
		}
		go func() {
			for {
				select {
				case ev, ok := <-w.Events:
					if !ok {
						return
					}
					for i, p := range pairs {
						rel, err := filepath.Rel(p.Local, ev.Name)
						if err != nil || rel == "." || strings.HasPrefix(rel, "..") {
							continue
						}
						rel = filepath.ToSlash(rel)
						st, serr := os.Lstat(ev.Name)
						isDir := serr == nil && st.IsDir()
						if igs[i].ignored(rel, isDir) {
							continue
						}
						if isDir && ev.Has(fsnotify.Create) {
							addWatches(w, ev.Name, rel, igs[i])
						}
						ping(i)
					}
				case _, ok := <-w.Errors:
					if !ok {
						return
					}
				}
			}
		}()
	} else {
		fmt.Fprintf(os.Stderr, "nimbus: can't watch folders (%v); syncing every 10 minutes and on server changes.\n", err)
	}
	go sseLoop(wctx, c, func() { ping(-1) }, fatal)

	dirty := map[int]bool{}
	for i := range pairs {
		dirty[i] = true
	}
	deb := time.NewTimer(0) // the first run starts at once
	tick := time.NewTicker(10 * time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-quit:
			return nil
		case err := <-fatal:
			return err
		case i := <-events:
			if i < 0 {
				for k := range pairs {
					dirty[k] = true
				}
			} else {
				dirty[i] = true
			}
			deb.Reset(2 * time.Second)
		case <-tick.C:
			for k := range pairs {
				dirty[k] = true
			}
			deb.Reset(0)
		case <-deb.C:
			for i, p := range pairs {
				if !dirty[i] || stopSync.Load() {
					continue
				}
				delete(dirty, i)
				fmt.Printf("== %s %s\n", p.Name, time.Now().Format("15:04:05"))
				if err := runPair(c, p, flags); err != nil {
					if f, ok := err.(fail); ok && f.code == 4 {
						return err
					}
					if f, ok := err.(fail); !ok || f.msg != "" {
						fmt.Fprintf(os.Stderr, "nimbus: %v\n", err)
					}
				}
			}
		}
	}
}

// addWatches watches a folder and the folders under it that aren't ignored.
func addWatches(w *fsnotify.Watcher, abs, rel string, ig *ignorer) {
	if rel != "" && ig.ignored(rel, true) {
		return
	}
	_ = w.Add(abs) // out of watches: the 10-minute run still catches it
	es, _ := os.ReadDir(abs)
	for _, e := range es {
		if e.IsDir() {
			addWatches(w, filepath.Join(abs, e.Name()), rjoin(rel, e.Name()), ig)
		}
	}
}

// sseLoop listens to GET /api/v1/files/events and calls ping on every `files` event. It reconnects after
// 1, 2, 4 … 60 s; a 401 ends the watch with exit 4.
func sseLoop(cx context.Context, c ctx, ping func(), fatal chan<- error) {
	wait := time.Second
	for cx.Err() == nil {
		connected, err := sseOnce(cx, c, ping)
		if f, ok := err.(fail); ok && f.code == 4 {
			fatal <- err
			return
		}
		if connected {
			wait = time.Second
		}
		select {
		case <-cx.Done():
			return
		case <-time.After(wait):
		}
		wait = min(wait*2, time.Minute)
	}
}

func sseOnce(parent context.Context, c ctx, ping func()) (bool, error) {
	cx, cancel := context.WithCancel(parent)
	defer cancel()
	idle := time.AfterFunc(90*time.Second, cancel) // the server pings every 25 s
	defer idle.Stop()
	req, _ := http.NewRequestWithContext(cx, "GET", c.server+"/api/v1/files/events", nil)
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Authorization", "Bearer "+c.token)
	res, err := dlClient.Do(req)
	if err != nil {
		return false, err
	}
	defer res.Body.Close()
	if res.StatusCode == 401 {
		return false, failf(4, "Unauthorized. Run `nimbus login`.")
	}
	if res.StatusCode != 200 {
		return false, fmt.Errorf("%d", res.StatusCode)
	}
	rd := bufio.NewReader(res.Body)
	for {
		line, err := rd.ReadString('\n')
		idle.Reset(90 * time.Second)
		if strings.TrimRight(line, "\r\n") == "event: files" {
			ping()
		}
		if err != nil {
			return true, err
		}
	}
}
