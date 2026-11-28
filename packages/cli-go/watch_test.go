//go:build !windows

package main

import (
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for i := 0; i < 160; i++ {
		if ok() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// --watch: a local change, a server change (the SSE stream) and SIGTERM.
func TestWatch(t *testing.T) {
	f := newFake(t)
	local := filepath.Join(t.TempDir(), "w")
	writeLocal(t, local, "first.txt", "1")
	flags, pos := args("sync", local, "Sync", "--two-way", "--watch")
	pairs, _, err := selectPairs(flags, pos)
	if err != nil {
		t.Fatal(err)
	}
	c, _ := getCtx(flags)

	old := os.Stdout
	r, w, _ := os.Pipe()
	os.Stdout = w
	logged := make(chan string)
	go func() { b, _ := io.ReadAll(r); logged <- string(b) }()
	done := make(chan error, 1)
	go func() { done <- watchPairs(c, pairs, flags) }()

	waitFor(t, "the first run", func() bool { _, ok := f.get("Sync/first.txt"); return ok })
	writeLocal(t, local, "second.txt", "2") // fsnotify -> run 2 s later
	waitFor(t, "the local change to go up", func() bool { _, ok := f.get("Sync/second.txt"); return ok })
	f.put("Sync/third.txt", "3")
	f.events <- struct{}{} // the server says something changed
	waitFor(t, "the server change to come down", func() bool { _, ok := readLocal(local, "third.txt"); return ok })
	writeLocal(t, local, "newdir/inner.txt", "4") // a new subfolder is watched too
	waitFor(t, "the new folder's file to go up", func() bool { _, ok := f.get("Sync/newdir/inner.txt"); return ok })
	time.Sleep(3 * time.Second) // let the debounce of the folder's own events pass
	writeLocal(t, local, "newdir/later.txt", "5")
	waitFor(t, "a file in the new folder to go up", func() bool { _, ok := f.get("Sync/newdir/later.txt"); return ok })

	syscall.Kill(os.Getpid(), syscall.SIGTERM)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("SIGTERM should end the watch cleanly: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the watch didn't stop")
	}
	w.Close()
	os.Stdout = old
	log := <-logged
	if !strings.Contains(log, "== w ") {
		t.Errorf("each run starts with a header: %q", log)
	}
	stopSync.Store(false)
}
