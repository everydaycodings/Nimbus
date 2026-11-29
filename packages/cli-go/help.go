// nimbus help: pages come from help/*.txt, generated from packages/cli/help by scripts/gen-cli-help.mjs
// (never edit them here). See ../cli/CONTRACT.md "Batch 3" > help.
package main

import (
	"embed"
	"fmt"
	"regexp"
	"strings"
)

//go:embed help/*.txt
var helpFS embed.FS

func helpPage(name string) (string, bool) {
	b, err := helpFS.ReadFile("help/" + name + ".txt")
	return string(b), err == nil
}

func helpIndex() string {
	s, _ := helpPage("index")
	return s
}

// help is the command list, for usage errors.
var help = strings.TrimRight(helpIndex(), "\n")

// Subcommands, in the order of the help pages (the order breaks "did you mean" ties).
var subcommands = map[string][]string{
	"buckets": {"ls", "create", "mark", "rm", "unmark", "rename", "info", "quiet", "quota", "cors", "lifecycle", "public",
		"metrics", "activity", "keys", "cp", "sync", "presign"},
	"registry": {"login", "logout", "claim", "ls", "create", "info", "rm", "rename", "archive", "unarchive", "visibility",
		"description", "readme", "block-critical", "tags", "immutable", "tokens", "access", "orgs", "build", "builds",
		"triggers", "scan", "sbom", "trash", "cleanup", "webhooks"},
}

var indexLineRE = regexp.MustCompile(`(?m)^  ([a-z0-9-]+) `)

// commandNames are the commands of index.txt in list order, with the s3 alias after buckets.
func commandNames() []string {
	var out []string
	for _, m := range indexLineRE.FindAllStringSubmatch(helpIndex(), -1) {
		out = append(out, m[1])
		if m[1] == "buckets" {
			out = append(out, "s3")
		}
	}
	return out
}

func levenshtein(a, b string) int {
	x, y := []rune(a), []rune(b)
	prev := make([]int, len(y)+1)
	for j := range prev {
		prev[j] = j
	}
	for i := 1; i <= len(x); i++ {
		cur := make([]int, len(y)+1)
		cur[0] = i
		for j := 1; j <= len(y); j++ {
			cost := 1
			if x[i-1] == y[j-1] {
				cost = 0
			}
			cur[j] = min(prev[j]+1, cur[j-1]+1, prev[j-1]+cost)
		}
		prev = cur
	}
	return prev[len(y)]
}

// closest is the entry with the smallest distance of 2 or less; the first in list order wins a tie.
func closest(word string, list []string) string {
	best, bd := "", 3
	for _, c := range list {
		if d := levenshtein(word, c); d < bd {
			best, bd = c, d
		}
	}
	return best
}

func unknownWord(who, word string, list []string, more string) error {
	msg := fmt.Sprintf("%s'%s' is not a command.", who, word)
	if h := closest(word, list); h != "" {
		msg += fmt.Sprintf(" Did you mean '%s'?", h)
	}
	return failf(2, "%s\n%s", msg, more)
}

func unknownCommand(word string) error {
	return unknownWord("", word, commandNames(), "Run 'nimbus help' for the list.")
}

// unknownSub is for `nimbus s3 cpp`; exit() prints a message that starts with "nimbus " as it is.
func unknownSub(cmd, word string) error {
	return unknownWord("nimbus "+cmd+": ", word, subcommands[canon(cmd)], fmt.Sprintf("Run 'nimbus help %s'.", cmd))
}

func canon(cmd string) string {
	if cmd == "s3" {
		return "buckets"
	}
	return cmd
}

// helpCmd prints the most specific page: CMD-SUB, else CMD.
func helpCmd(pos []string) error {
	if len(pos) == 0 {
		fmt.Print(helpIndex())
		return nil
	}
	cmd := canon(pos[0])
	known := false
	for _, n := range commandNames() {
		known = known || n == pos[0]
	}
	if !known && pos[0] != "version" {
		return unknownCommand(pos[0])
	}
	if len(pos) > 1 {
		if subs := subcommands[cmd]; subs != nil && !has(subs, pos[1]) {
			return unknownSub(pos[0], pos[1])
		}
		if s, ok := helpPage(cmd + "-" + pos[1]); ok {
			fmt.Print(s)
			return nil
		}
	}
	if s, ok := helpPage(cmd); ok {
		fmt.Print(s)
		return nil
	}
	fmt.Print(helpIndex())
	return nil
}

// wantsHelp: -h or --help among args, before any "--".
func wantsHelp(a []string) bool {
	for _, x := range a {
		if x == "--" {
			return false
		}
		if x == "-h" || x == "--help" {
			return true
		}
	}
	return false
}
