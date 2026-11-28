#!/usr/bin/env bash
# The SyncRulesTest.kt table (and the ignore, size and duration rules) run through `nimbus.sh __rules`.
# Usage: bash packages/cli/test/sh-sync-rules.sh
set -u
here=$(cd "$(dirname "$0")" && pwd)
nb=$here/../nimbus.sh
fail=0; n=0
r() { bash "$nb" __rules "$@"; }
eq() { # eq NAME EXPECTED ACTUAL
  n=$((n + 1))
  if [ "$2" != "$3" ]; then fail=$((fail + 1)); printf 'FAIL %s\n  want: %s\n  got:  %s\n' "$1" "$2" "$3"; fi
}
d() { eq "decide $1 $2 $3 ($4)" "$5" "$(r decide "$1" "$2" "$3" "$4")"; }
# decide(local, remote, base): "-" is null
d a a a true NOOP; d - - - true NOOP
d b a a true UPLOAD; d a b a true DOWNLOAD; d a - - true UPLOAD; d - a - true DOWNLOAD
d b c a true CONFLICT; d b c - true CONFLICT; d b b a true ADOPT; d b b - true ADOPT
d - a a true DELETE_REMOTE; d a - a true DELETE_LOCAL; d - - a true FORGET
d - b a true DOWNLOAD; d b - a true UPLOAD
d a - - false UPLOAD; d b a a false UPLOAD; d a - a false NOOP; d - a a false NOOP; d - - a false NOOP
# conflictPath
c() { eq "conflict $1 / $2" "$3" "$(r conflict "$@" | head -n 1)"; }
eq "conflict docx" "docs/report (conflict, Pixel 8).docx" "$(r conflict docs/report.docx "Pixel 8")"
eq "conflict no ext" "notes (conflict, Pixel 8)" "$(r conflict notes "Pixel 8")"
eq "conflict dotfile" ".env (conflict, Pixel 8)" "$(r conflict .env "Pixel 8")"
eq "conflict tar.gz" "a.tar (conflict, Pixel 8).gz" "$(r conflict a.tar.gz "Pixel 8")"
eq "conflict slash device" "a (conflict, a_b).txt" "$(r conflict a.txt "a/b")"
eq "conflict blank device" "a (conflict, computer).txt" "$(r conflict a.txt " ")"
eq "conflict empty device" "a (conflict, computer).txt" "$(r conflict a.txt "")"
eq "conflict long device" "a (conflict, $(printf 'x%.0s' $(seq 40))).txt" "$(r conflict a.txt "$(printf 'y%.0s' $(seq 50) | tr y x)")"
eq "conflict taken" "a (conflict, p, 2).txt" "$(r conflict a.txt p "a (conflict, p).txt")"
eq "conflict taken 3" "a (conflict, p, 3).txt" "$(r conflict a.txt p "a (conflict, p).txt" "a (conflict, p, 2).txt")"
eq "conflict taken case" "A (conflict, p, 2).txt" "$(r conflict A.txt p "a (conflict, p).txt")"
# plan: every path in order, conflicts named, never onto an existing file
T=$'\t'
eq "plan order" "added${T}DOWNLOAD
both${T}CONFLICT${T}both (conflict, Pixel)
gone-local${T}DELETE_REMOTE
gone-remote${T}DELETE_LOCAL
new${T}UPLOAD" "$(printf 'L\tsame\t1\nL\tnew\t1\nL\tboth\tL\nL\tgone-remote\t1\nR\tsame\t1\nR\tboth\tR\nR\tadded\t1\nR\tgone-local\t1\nB\tsame\t1\nB\tboth\t0\nB\tgone-remote\t1\nB\tgone-local\t1\n' | r plan Pixel true)"
eq "plan free name" "a.txt${T}CONFLICT${T}a (conflict, P, 2).txt" "$(printf 'L\ta.txt\tL\nR\ta.txt\tR\nR\ta (conflict, P).txt\tx\nB\ta.txt\t0\n' | r plan P true | grep '^a.txt')"
eq "plan broken" "a${T}DOWNLOAD" "$(printf 'L\ta\tcut\nR\ta\tR\nB\ta\tR\nX\ta\n' | r plan P true)"
# massDelete
md() { # md N KIND TRACKED
  local k=$2; local i; for ((i = 0; i < $1; i++)); do echo "$k"; done
}
eq "mass 10/12" false "$(md 10 DELETE_REMOTE | r massdelete 12)"
eq "mass 11/12" true "$(md 11 DELETE_REMOTE | r massdelete 12)"
eq "mass 60/120" false "$(md 60 DELETE_LOCAL | r massdelete 120)"
eq "mass 61/120" true "$(md 61 DELETE_LOCAL | r massdelete 120)"
eq "mass mixed" false "$( { md 5 DELETE_LOCAL; md 5 DELETE_REMOTE; } | r massdelete 10)"
# folder deletes collapse to the top
col() { printf "$1" | r collapse | tr '\n' ';'; }
eq "collapse tree" "a${T}TRASH;a/b${T}COVERED;a/b/f${T}COVERED;a/f${T}COVERED;" "$(col 'a\tDELETE_REMOTE\tfolder\na/b\tDELETE_REMOTE\tfolder\na/b/f\tDELETE_REMOTE\tfile\na/f\tDELETE_REMOTE\tfile\n')"
eq "collapse kept" "a${T}DOWNLOAD;a/n${T}DOWNLOAD;a/old${T}TRASH;" "$(col 'a\tDELETE_REMOTE\tfolder\na/n\tDOWNLOAD\tfile\na/old\tDELETE_REMOTE\tfile\n')"
eq "collapse local" "d${T}REMOVE;d/x${T}COVERED;" "$(col 'd\tDELETE_LOCAL\tfolder\nd/x\tDELETE_LOCAL\tfile\n')"
eq "collapse local kept" "d${T}UPLOAD;d/x${T}UPLOAD;" "$(col 'd\tDELETE_LOCAL\tfolder\nd/x\tUPLOAD\tfile\n')"
eq "collapse forget below" "d${T}TRASH;d/x${T}FORGET;" "$(col 'd\tDELETE_REMOTE\tfolder\nd/x\tFORGET\tfile\n')"
eq "collapse nested kept parent" "a${T}DOWNLOAD;a/b${T}TRASH;a/b/f${T}COVERED;a/n${T}DOWNLOAD;" "$(col 'a\tDELETE_REMOTE\tfolder\na/b\tDELETE_REMOTE\tfolder\na/b/f\tDELETE_REMOTE\tfile\na/n\tDOWNLOAD\tfile\n')"
# ignores
ig() { eq "ignore [$1] $2 $3" "$4" "$(printf '%b' "$1" | r ignore "$2" "$3")"; }
ig '' .DS_Store file ignored; ig '' a/Thumbs.db file ignored; ig '' desktop.ini file ignored; ig '' x.nimbus-part file ignored
ig '' '~$doc.docx' file ignored; ig '' '.~lock.a.odt#' file ignored; ig '' a/b.swp file ignored; ig '' .nimbus-sync-trash/x file ignored
ig '' a.txt file kept; ig '' .nimbus-sync-trash file kept
ig '*.log\n' a/b/c.log file ignored; ig '*.log\n' a.txt file kept
ig 'build/\n' build folder ignored; ig 'build/\n' build file kept; ig 'build/\n' build/x.o file ignored; ig 'build/\n' src/build/x.o file ignored
ig '/root.txt\n' root.txt file ignored; ig '/root.txt\n' sub/root.txt file kept
ig 'docs/*.md\n' docs/a.md file ignored; ig 'docs/*.md\n' docs/x/a.md file kept; ig 'docs/*.md\n' other/docs/a.md file kept
ig 'a/**/z\n' a/z file ignored; ig 'a/**/z\n' a/b/c/z file ignored; ig 'a/**/z\n' b/z file kept
ig 'a/**\n' a/b/c file ignored
ig 'f?.txt\n' f1.txt file ignored; ig 'f?.txt\n' f12.txt file kept; ig 'f?.txt\n' d/f1.txt file ignored
ig '*.log\n!keep.log\n' keep.log file kept; ig '*.log\n!keep.log\n' x.log file ignored; ig '*.log\n!keep.log\n' a/keep.log file kept
ig '!Thumbs.db\n' Thumbs.db file kept
ig '# *.log\n\n   \n' a.log file kept
ig '  *.tmp  \n' a.tmp file ignored
ig 'Temp\n' temp file kept; ig 'Temp\n' Temp file ignored
ig 'a[bc].txt\n' ab.txt file kept
ig 'node_modules/\n!node_modules/keep\n' node_modules/keep file ignored
# dockerignore (patterns relative to the folder, last match wins, Dockerfile always sent)
dg() { eq "dockerignore [$1] $2" "$3" "$(printf '%b' "$1" | r dockerignore "$2")"; }
dg '*.md\n' a.md ignored; dg '*.md\n' d/a.md kept; dg '**/*.md\n' d/a.md ignored; dg '**/*.md\n' a.md ignored
dg 'node_modules\n' node_modules/x/y.js ignored; dg '*\n!src\n!src/**\n' src/a.go kept
dg '*\n' Dockerfile kept; dg '*\n' .dockerignore kept; dg '# x\n\n' a kept; dg 'a/\n' a/b ignored
# sizes (base 1024, one decimal under 10, ties round up like toFixed)
sz() { eq "size $1" "$2" "$(r size "$1")"; }
sz 0 "0 B"; sz 512 "512 B"; sz 1023 "1023 B"; sz 1024 "1.0 KB"; sz 1280 "1.3 KB"; sz 1536 "1.5 KB"; sz 10240 "10 KB"; sz 10752 "11 KB"
sz 1048576 "1.0 MB"; sz 12582912 "12 MB"; sz 10205000 "9.7 MB"; sz 1073741824 "1.0 GB"; sz 6442450944 "6.0 GB"; sz 10630044057 "9.9 GB"; sz 1099511627776 "1.0 TB"; sz 1048575 "1024 KB"
# durations
du() { eq "duration $1" "$2" "$(r duration expires "$1" 2>&1)"; }
du 90m 5400; du 12h 43200; du 7d 604800; du 5 18000; du 0 0
du 1w "nimbus: --expires is like 90m, 12h or 7d."; du "" "nimbus: --expires is like 90m, 12h or 7d."; du h "nimbus: --expires is like 90m, 12h or 7d."
eq "duration name" "nimbus: --since is like 90m, 12h or 7d." "$(r duration since x 2>&1)"
# a failing tree fetch ends the run: never an empty remote (two-way would trash everything tracked, one-way re-upload all)
if command -v python3 >/dev/null && command -v curl >/dev/null; then
  tmp=$(mktemp -d); mkdir "$tmp/local"; echo hi >"$tmp/local/a.txt"
  python3 - "$tmp" <<'PY' &
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if "/tree" in self.path: code, body = 500, b'{"error":"boom"}'
        elif self.path.split("?")[0].endswith("/whoami"): code, body = 200, b'{"email":"a@b.c"}'
        else: code, body = 200, b'{"id":"f1","kind":"folder","name":"x","size":0}'
        self.send_response(code); self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
srv = http.server.HTTPServer(("127.0.0.1", 0), H)
open(sys.argv[1] + "/port", "w").write(str(srv.server_port))
srv.serve_forever()
PY
  mp=$!
  for _ in $(seq 50); do [ -s "$tmp/port" ] && break; sleep 0.1; done
  for mode in "--two-way" ""; do
    out=$(NIMBUS_SERVER=http://127.0.0.1:$(cat "$tmp/port") NIMBUS_TOKEN=t NIMBUS_CONFIG_DIR=$tmp/cfg bash "$nb" sync "$tmp/local" x $mode --dry-run 2>&1); rc=$?
    eq "tree 500 stops the run ($mode)" "1 no" "$rc $(case $out in *would*) echo would ;; *) echo no ;; esac)"
  done
  kill $mp 2>/dev/null; rm -rf "$tmp"
fi
echo "$n checks, $fail failed"
[ "$fail" = 0 ]
