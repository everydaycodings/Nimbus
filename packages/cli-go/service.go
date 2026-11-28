// nimbus sync service install|uninstall|status: keeps `nimbus sync --watch` running for this user
// (systemd user unit, launchd agent, or a Windows scheduled task).
package main

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
)

const (
	unitName   = "nimbus-sync.service"
	launchName = "org.nimbus.sync"
	taskName   = "Nimbus sync"
)

var plainRE = regexp.MustCompile(`^[A-Za-z0-9_./+:@=,-]+$`)

// systemdWord quotes a path for ExecStart: as is when plain, else in double quotes with \ " % and $ escaped.
func systemdWord(s string) string {
	if plainRE.MatchString(s) {
		return s
	}
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`, "%", "%%", "$", "$$").Replace(s) + `"`
}

func systemdUnit(exe, cfgDir string) string {
	env := ""
	if cfgDir != "" {
		a := "NIMBUS_CONFIG_DIR=" + cfgDir
		if !plainRE.MatchString(a) {
			a = `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`, "%", "%%").Replace(a) + `"`
		}
		env = "Environment=" + a + "\n"
	}
	return "[Unit]\nDescription=Nimbus sync\nAfter=network-online.target\n\n[Service]\n" + env +
		"ExecStart=" + systemdWord(exe) + " sync --watch\nRestart=on-failure\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n"
}

func xmlText(s string) string {
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}

func launchdPlist(exe, cfgDir, logFile string) string {
	env := ""
	if cfgDir != "" {
		env = "  <key>EnvironmentVariables</key>\n  <dict><key>NIMBUS_CONFIG_DIR</key><string>" + xmlText(cfgDir) + "</string></dict>\n"
	}
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>` + launchName + `</string>
  <key>ProgramArguments</key>
  <array><string>` + xmlText(exe) + `</string><string>sync</string><string>--watch</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
` + env + `  <key>StandardOutPath</key><string>` + xmlText(logFile) + `</string>
  <key>StandardErrorPath</key><string>` + xmlText(logFile) + `</string>
</dict>
</plist>
`
}

func homeDir() string {
	h, _ := os.UserHomeDir()
	return h
}

func unitPath() string {
	return filepath.Join(homeDir(), ".config", "systemd", "user", unitName)
}

func plistPath() string {
	return filepath.Join(homeDir(), "Library", "LaunchAgents", launchName+".plist")
}

func run(name string, args ...string) (string, error) {
	out, err := exec.Command(name, args...).CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func runOK(name string, args ...string) error {
	if out, err := run(name, args...); err != nil {
		return failf(1, "%s %s: %s", name, strings.Join(args, " "), first(out, err.Error()))
	}
	return nil
}

func guiTarget() string { return "gui/" + strconv.Itoa(os.Getuid()) }

func serviceCmd(pos []string) error {
	if len(pos) < 3 {
		return failf(2, "Usage: nimbus sync service install|uninstall|status")
	}
	switch pos[2] {
	case "install":
		return serviceInstall()
	case "uninstall":
		name, err := serviceRemove()
		if err != nil {
			return err
		}
		if name == "" {
			fmt.Println("not installed")
		} else {
			fmt.Printf("removed %s\n", name)
		}
		return nil
	case "status":
		fmt.Println(serviceState())
		return nil
	}
	return failf(2, "Usage: nimbus sync service install|uninstall|status")
}

func serviceInstall() error {
	if len(loadPairs()) == 0 {
		return failf(2, "Add a pair first: nimbus sync add LOCALDIR REMOTEDIR")
	}
	exe, err := selfPath()
	if err != nil {
		return err
	}
	cfg := os.Getenv("NIMBUS_CONFIG_DIR")
	if strings.ContainsAny(exe+cfg, "\r\n") {
		return failf(2, "A path with a line break in it can't go in a service file.")
	}
	switch runtime.GOOS {
	case "windows":
		if err := runOK("schtasks", "/Create", "/TN", taskName, "/SC", "ONLOGON", "/TR", `"`+exe+`" sync --watch`, "/F"); err != nil {
			return err
		}
		if err := runOK("schtasks", "/Run", "/TN", taskName); err != nil {
			return err
		}
		fmt.Printf("installed %s (running)\n", taskName)
	case "darwin":
		plist := plistPath()
		if err := os.MkdirAll(filepath.Dir(plist), 0o755); err != nil {
			return err
		}
		logFile := filepath.Join(homeDir(), "Library", "Logs", "nimbus-sync.log")
		_ = os.MkdirAll(filepath.Dir(logFile), 0o755)
		if err := os.WriteFile(plist, []byte(launchdPlist(exe, cfg, logFile)), 0o644); err != nil {
			return err
		}
		_, _ = run("launchctl", "bootout", guiTarget()+"/"+launchName)
		if err := runOK("launchctl", "bootstrap", guiTarget(), plist); err != nil {
			return err
		}
		fmt.Printf("installed %s (running)\n", launchName)
	default:
		if _, err := exec.LookPath("systemctl"); err != nil {
			return failf(1, "systemctl isn't here. Run `nimbus sync --watch` from your own startup instead.")
		}
		unit := unitPath()
		if err := os.MkdirAll(filepath.Dir(unit), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(unit, []byte(systemdUnit(exe, cfg)), 0o644); err != nil {
			return err
		}
		if err := runOK("systemctl", "--user", "daemon-reload"); err != nil {
			return err
		}
		if err := runOK("systemctl", "--user", "enable", "--now", unitName); err != nil {
			return err
		}
		fmt.Printf("installed %s (running)\n", unitName)
		fmt.Fprintln(os.Stderr, "To keep it running while you're logged out: loginctl enable-linger $USER")
	}
	return nil
}

// serviceRemove stops and removes the service; returns its name, or "" when it wasn't installed.
func serviceRemove() (string, error) {
	switch runtime.GOOS {
	case "windows":
		if _, err := run("schtasks", "/Query", "/TN", taskName); err != nil {
			return "", nil
		}
		_, _ = run("schtasks", "/End", "/TN", taskName)
		return taskName, runOK("schtasks", "/Delete", "/TN", taskName, "/F")
	case "darwin":
		plist := plistPath()
		if _, err := os.Stat(plist); err != nil {
			return "", nil
		}
		_, _ = run("launchctl", "bootout", guiTarget()+"/"+launchName)
		return launchName, os.Remove(plist)
	}
	unit := unitPath()
	if _, err := os.Stat(unit); err != nil {
		return "", nil
	}
	_, _ = run("systemctl", "--user", "disable", "--now", unitName)
	err := os.Remove(unit)
	_, _ = run("systemctl", "--user", "daemon-reload")
	return unitName, err
}

// serviceState: running, stopped or not installed.
func serviceState() string {
	switch runtime.GOOS {
	case "windows":
		out, err := run("schtasks", "/Query", "/TN", taskName, "/FO", "LIST")
		switch {
		case err != nil:
			return "not installed"
		case strings.Contains(out, "Running"):
			return "running"
		}
		return "stopped"
	case "darwin":
		if _, err := os.Stat(plistPath()); err != nil {
			return "not installed"
		}
		if _, err := run("launchctl", "print", guiTarget()+"/"+launchName); err == nil {
			return "running"
		}
		return "stopped"
	}
	if _, err := os.Stat(unitPath()); err != nil {
		return "not installed"
	}
	if out, _ := run("systemctl", "--user", "is-active", unitName); out == "active" {
		return "running"
	}
	return "stopped"
}
