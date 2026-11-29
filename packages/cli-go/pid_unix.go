//go:build !windows

package main

import (
	"os"
	"syscall"
)

func pidAlive(pid int) bool {
	p, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	err = p.Signal(syscall.Signal(0))
	return err == nil || err == syscall.EPERM
}

// isConsole: /dev/null is a character device too, but no one can answer a prompt there.
func isConsole(st os.FileInfo) bool {
	n, err := os.Stat(os.DevNull)
	return err != nil || !os.SameFile(st, n)
}
