// nimbus update and nimbus uninstall: replace or remove this binary. Same behaviour as packages/cli (see CONTRACT.md).
package main

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

// The server to update from: --server, NIMBUS_SERVER or the signed-in one. Never a project's .nimbus.json,
// so a cloned repo can't point the replacement binary at another server.
func homeServer(flags map[string]string) (string, error) {
	var cfg config
	readJSON(filepath.Join(configDir(), "config.json"), &cfg)
	s := strings.TrimRight(first(flags["server"], os.Getenv("NIMBUS_SERVER"), cfg.Server), "/")
	if s == "" {
		return "", failf(2, "No server. Run `nimbus login --server URL` or set NIMBUS_SERVER.")
	}
	return s, nil
}

func selfPath() (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", err
	}
	if p, err := filepath.EvalSymlinks(exe); err == nil {
		exe = p
	}
	return exe, nil
}

func updateCmd(flags map[string]string) error {
	server, err := homeServer(flags)
	if err != nil {
		return err
	}
	exe, err := selfPath()
	if err != nil {
		return err
	}
	name := "nimbus-" + runtime.GOOS + "-" + runtime.GOARCH
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	res, err := httpClient.Get(server + "/cli/download/" + name)
	if err != nil {
		return failf(1, "Couldn't reach %s: %v", server, err)
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return failf(1, "Download failed (HTTP %d). Is the command line turned on for this server?", res.StatusCode)
	}
	tmp, err := os.CreateTemp(filepath.Dir(exe), ".nimbus-update-*")
	if err != nil {
		return failf(1, "Can't write to %s. Run it again with sudo, or install again.", filepath.Dir(exe))
	}
	defer os.Remove(tmp.Name())
	_, err = io.Copy(tmp, res.Body)
	tmp.Close()
	if err != nil {
		return failf(1, "Download failed: %v", err)
	}
	if err := os.Chmod(tmp.Name(), 0o755); err != nil {
		return err
	}
	// The new binary must run before it replaces this one.
	out, err := exec.Command(tmp.Name(), "version").Output()
	if err != nil {
		return failf(1, "The downloaded nimbus doesn't run here; nothing was changed.")
	}
	if runtime.GOOS == "windows" { // a running .exe can be renamed, not overwritten
		_ = os.Remove(exe + ".old")
		if err := os.Rename(exe, exe+".old"); err != nil {
			return err
		}
	}
	if err := os.Rename(tmp.Name(), exe); err != nil {
		return failf(1, "Can't replace %s. Run it again with sudo, or install again.", exe)
	}
	if v := strings.TrimSpace(string(out)); v != version {
		fmt.Printf("Updated nimbus %s → %s (%s).\n", version, v, exe)
	} else {
		fmt.Printf("nimbus %s is already the latest (%s).\n", v, exe)
	}
	return nil
}

func uninstallCmd(flags map[string]string) error {
	exe, err := selfPath()
	if err != nil {
		return err
	}
	if flags["yes"] == "" {
		fmt.Printf("Sign out and remove nimbus (%s) and its settings (%s)? [y/N] ", exe, configDir())
		a, _ := bufio.NewReader(os.Stdin).ReadString('\n')
		if a = strings.ToLower(strings.TrimSpace(a)); a != "y" && a != "yes" {
			fmt.Println("Nothing was removed.")
			return nil
		}
	}
	if name, err := serviceRemove(); err != nil {
		fmt.Fprintf(os.Stderr, "nimbus: couldn't remove the sync service: %v\n", err)
	} else if name != "" {
		fmt.Printf("removed %s\n", name)
	}
	if err := logout(); err != nil {
		return err
	}
	if err := os.RemoveAll(configDir()); err != nil {
		return err
	}
	if runtime.GOOS == "windows" { // a running .exe can't delete itself
		fmt.Printf("Removed %s. Delete %s to finish.\n", configDir(), exe)
		return nil
	}
	if err := os.Remove(exe); err != nil {
		return failf(1, "Can't remove %s: %v. Run it again with sudo.", exe, err)
	}
	fmt.Printf("Removed %s and %s.\n", exe, configDir())
	return nil
}
