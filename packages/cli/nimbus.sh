#!/usr/bin/env bash
# Nimbus client in bash (Secrets and files). Needs bash, curl, and jq or python3 (files also: sha256sum or shasum, xargs, tar for registry build). See CONTRACT.md.
# Usage: nimbus.sh run    [--env E] [--project P] [--path /] -- cmd...
#        nimbus.sh export [--env E] [--project P] [--path /] [--format dotenv|json|yaml]
#        nimbus.sh agent  --out FILE [--on-change CMD] [--interval SECONDS] [--format F] [--once]
#        nimbus.sh ssh cert --project P --principal deploy[,root] [--ttl HOURS] [--key FILE.pub] [--out FILE]
#        nimbus.sh dynamic get NAME [--ttl 1h] [--format env|json|url] [--prefix DB_] | dynamic list | dynamic revoke LEASE_ID
#        nimbus.sh kms encrypt|decrypt|sign|verify --key K [--in FILE | --text S | stdin] [--context S] [--signature SIG] [--out FILE]
#        nimbus.sh kms keys
#        nimbus.sh upload PATH... [--to DIR] [--photos] [--album-per-folder] [--takeout] [-j N]
#        nimbus.sh upload - --name NAME [--to DIR]   (stdin)
#        nimbus.sh download REMOTE [LOCAL] [--version REF] | cat REMOTE [--version REF] | ls [REMOTE] | mkdir REMOTE | rm REMOTE | mv SRC DST
#        nimbus.sh find [QUERY] [--type T] [--modified W] [--in WHERE] [--tag NAME] [--snippet] [--json]
#        nimbus.sh du [REMOTE] [-b] [--json] | quota [-b] [--json]
#        nimbus.sh trash [list] [-b] [--json] | trash restore TARGET... | --all | --since D | trash rm TARGET... [--yes] | trash empty [--yes]
#        nimbus.sh versions REMOTE [--json] | versions restore|keep|note|rm REMOTE REF [--off] [TEXT] [--yes] | versions prune REMOTE [--yes]
#        nimbus.sh link REMOTE [--name L] [--password[=PW]] [--expires D] [--no-download] [--request] | link list REMOTE [--json] | link revoke ID|URL | link log ID [--limit N]
#        nimbus.sh transfer PATH... [--remote] [--to EMAIL,..] [--link] [--days N] [--password[=PW]] [--downloads N] [--title T] [--message M]
#        nimbus.sh transfer list [--json] | transfer revoke ID | transfer log ID
#        nimbus.sh sync LOCALDIR REMOTEDIR [--two-way] [--dry-run] [--force] [--device NAME] [--exclude P,..] [--watch] [-j N]   (ignores: .nimbusignore, --exclude)
#        nimbus.sh sync [NAME] [--watch] | sync add LOCALDIR REMOTEDIR [--two-way] [--name N] [--exclude P] [--device D] | sync list | sync remove NAME | sync status
#        nimbus.sh sync service install|uninstall|status   (keep `sync --watch` running: systemd user unit or launchd)
#        nimbus.sh registry build DIR -t NAMESPACE/REPO[:TAG] [-t ..] [-f Dockerfile] [--platform P[,P]] [--build-arg K=V] [--token NMCR..]
#        nimbus.sh update | uninstall [--yes]   (get the latest nimbus.sh from your server, or delete this file and the sync service)
# Env: NIMBUS_TOKEN (or ~/.config/nimbus/config.json from `nimbus login`), NIMBUS_SERVER, NIMBUS_PROJECT, NIMBUS_ENV.
# ./.nimbus.json (from `nimbus init`) gives project, env, path and server when nothing else does.
set -euo pipefail

die() { echo "nimbus: $1" >&2; exit "${2:-1}"; }
cmd=${1:-}
if [ -n "$cmd" ]; then shift; else die "usage: nimbus.sh run|export|agent|ssh|dynamic|kms|upload|download|cat|ls|find|du|quota|trash|versions|link|transfer|mkdir|rm|mv|sync|registry|update|uninstall [options] (see the top of this file)" 2; fi
project=${NIMBUS_PROJECT:-}; env=${NIMBUS_ENV:-}; path=; fmt=
out=; onchange=; interval=30; once=; principal=; ttl=; key=; prefix=DB_; infile=; text=; has_text=; context=; signature=; server_flag=
to=; jobs=4; photos=; albums=; takeout=; dryrun=; force=; yes=
all=; off=; isremote=; linkf=; nodl=; request=; snippet=; asjson=; twoway=; watch=; bytes=; pw=; pw_set=
stdin_name=; lname=; expires=; since=; limit=; devname=; days=; dlimit=; ttitle=; tmsg=; ftype=; fmodified=; ftag=; version=; onconflict=; regtoken=; ffile=; excl=
rtags=(); plats=(); bargs=()
pos=()
opt() { # opt NAME VALUE
  case $1 in
    --project) project=$2 ;; --env) env=$2 ;; --path) path=$2 ;; --format) fmt=$2 ;; --server) server_flag=$2 ;;
    --out) out=$2 ;; --on-change) onchange=$2 ;; --interval) interval=$2 ;;
    --principal) principal=$2 ;; --ttl) ttl=$2 ;; --key) key=$2 ;; --prefix) prefix=$2 ;;
    --to) to=$2 ;; --jobs) jobs=$2 ;;
    --name) lname=$2 ;; --expires) expires=$2 ;; --since) since=$2 ;; --limit) limit=$2 ;; --device) devname=$2 ;;
    --days) days=$2 ;; --downloads) dlimit=$2 ;; --title) ttitle=$2 ;; --message) tmsg=$2 ;;
    --type) ftype=$2 ;; --modified) fmodified=$2 ;; --tag) ftag=$2 ;; --version) version=$2 ;; --on-conflict) onconflict=$2 ;;
    --token) regtoken=$2 ;; --file) ffile=$2 ;; --exclude) excl=${excl:+$excl,}$2 ;; --password) pw=$2; pw_set=1 ;;
    --platform) plats+=("$2") ;; --build-arg) bargs+=("$2") ;;
    --in) infile=$2 ;; --text) text=$2; has_text=1 ;; --context) context=$2 ;; --signature) signature=$2 ;;
    *) die "unknown option $1" 2 ;;
  esac
}
while [ $# -gt 0 ]; do
  case $1 in
    --) shift; break ;;
    --once) once=1 ;;
    --photos) photos=1 ;; --album-per-folder) albums=1 ;; --takeout) takeout=1 ;; --dry-run) dryrun=1 ;; --force) force=1 ;; --yes|-y) yes=1 ;;
    --all) all=1 ;; --off) off=1 ;; --remote) isremote=1 ;; --link) linkf=1 ;; --no-download) nodl=1 ;; --request) request=1 ;;
    --snippet) snippet=1 ;; --json) asjson=1 ;; --two-way) twoway=1 ;; --watch) watch=1 ;; --bytes|-b) bytes=1 ;;
    --password) pw_set=1; pw= ;;
    -t) [ $# -ge 2 ] || die "-t needs a value" 2; rtags+=("$2"); shift ;;
    -f) [ $# -ge 2 ] || die "-f needs a value" 2; ffile=$2; shift ;;
    -j) [ $# -ge 2 ] || die "-j needs a value" 2; jobs=$2; shift ;;
    -j[0-9]*) jobs=${1#-j} ;;
    --*=*) opt "${1%%=*}" "${1#*=}" ;;
    --*) [ $# -ge 2 ] || die "$1 needs a value" 2; opt "$1" "$2"; shift ;;
    *) pos+=("$1") ;;
  esac
  shift
done

cfg=${NIMBUS_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/nimbus}/config.json
# Parse JSON: jq if present, else python3.
json() { # json <filter-name> ; reads stdin
  if command -v jq >/dev/null; then
    case $1 in
      pairs) jq -r 'sort_by(.key)[] | [.key, .value] | @json' ;;
      error) jq -r '.error.message // empty' ;;
      unlock) jq -r '.unlockUrl // empty' ;;
      cfgtoken) jq -r '.token // empty' ;;
      cfgserver) jq -r '.server // empty' ;;
      object) jq -S 'map({(.key): .value}) | add // {}' ;;
      yaml) jq -r 'sort_by(.key)[] | "\(.key): \(.value | tojson)"' ;;
    esac
  else
    local py='import sys,json
d=json.load(sys.stdin); k=sys.argv[1]
if k=="pairs":
    [print(json.dumps([s["key"],s["value"]])) for s in sorted(d,key=lambda s:s["key"])]
elif k=="error": print((d.get("error") or {}).get("message",""))
elif k=="unlock": print(d.get("unlockUrl",""))
elif k=="cfgtoken": print(d.get("token",""))
elif k=="cfgserver": print(d.get("server",""))
elif k=="object": print(json.dumps({s["key"]:s["value"] for s in d},indent=2,sort_keys=True))
elif k=="yaml": [print(s["key"]+": "+json.dumps(s["value"],ensure_ascii=False)) for s in sorted(d,key=lambda s:s["key"])]'
    command -v python3 >/dev/null || die "need jq or python3"
    python3 -c "$py" "$1"
  fi
}
cfgval() { [ -f "$cfg" ] && json "$1" <"$cfg" || true; }

# update: the server is --server, NIMBUS_SERVER or the signed-in one, never a project's .nimbus.json.
self_update() {
  local server me tmp
  server=${server_flag:-${NIMBUS_SERVER:-$(cfgval cfgserver)}}; server=${server%/}
  [ -n "$server" ] || die "No server. Run \`nimbus login --server URL\` or set NIMBUS_SERVER." 2
  me=$(realpath "$0")
  tmp=$(mktemp "$(dirname "$me")/.nimbus-update-XXXXXX" 2>/dev/null) || die "Can't write to $(dirname "$me"). Run it again with sudo." 1
  if ! curl -fsS -o "$tmp" "$server/api/v1/secrets/cli/nimbus.sh"; then rm -f "$tmp"; die "Download failed. Is the command line turned on for this server?" 1; fi
  if ! bash -n "$tmp"; then rm -f "$tmp"; die "The downloaded nimbus.sh is broken; nothing was changed." 1; fi
  chmod 755 "$tmp" && mv -f "$tmp" "$me" || { rm -f "$tmp"; die "Can't replace $me. Run it again with sudo." 1; }
  echo "Updated nimbus.sh ($me)."
}

self_uninstall() {
  local me a
  me=$(realpath "$0")
  if [ -z "$yes" ]; then
    read -r -p "Remove nimbus.sh ($me)? [y/N] " a || a=
    case ${a,,} in y|yes) ;; *) echo "Nothing was removed."; return ;; esac
  fi
  svc_uninstall
  rm -f "$me" || die "Can't remove $me. Run it again with sudo." 1
  echo "Removed $me. A sign-in saved by nimbus login stays until you run nimbus logout or sign it out in Account → Command line."
}

# jget FIELD: a top-level field, raw (strings as-is, others as JSON, missing as nothing).
jget() {
  if command -v jq >/dev/null; then jq -r --arg f "$1" '.[$f] // empty | if type == "string" then . else tojson end'
  else python3 -c 'import sys,json
v=json.load(sys.stdin).get(sys.argv[1])
sys.stdout.write("" if v is None else v if isinstance(v,str) else json.dumps(v))' "$1"; fi
}
# jrows ARRAY F1 F2 ...: one tab-separated line per element of .ARRAY.
jrows() {
  local a=$1; shift
  if command -v jq >/dev/null; then jq -r --arg a "$a" '$ARGS.positional as $f | .[$a][] | [.[$f[]] | tostring] | @tsv' --args "$@"
  else python3 -c 'import sys,json
def s(v):
    v=v if isinstance(v,str) else json.dumps(v)
    return v.replace("\\","\\\\").replace("\t","\\t").replace("\n","\\n").replace("\r","\\r")
d=json.load(sys.stdin)
for x in d[sys.argv[1]]: print("\t".join(s(x.get(f)) for f in sys.argv[2:]))' "$a" "$@"; fi
}
# jbody s:KEY=VALUE n:KEY=NUMBER a:KEY=v1,v2 b:KEY=true|false j:KEY=RAWJSON ...: a JSON object.
jbody() {
  if command -v jq >/dev/null; then
    jq -nc '$ARGS.positional | map(capture("^(?<t>[snabj]):(?<k>[^=]*)=(?<v>.*)$"; "s") | {(.k): (if .t == "n" then (.v | tonumber) elif .t == "a" then (if .v == "" then [] else (.v | split(",")) end) elif .t == "b" then (.v == "true") elif .t == "j" then (.v | fromjson) else .v end)}) | add // {}' --args "$@"
  else python3 -c 'import sys,json
o={}
for a in sys.argv[1:]:
    t,_,kv=a.partition(":"); k,_,v=kv.partition("=")
    o[k]=float(v) if t=="n" else (v.split(",") if v else []) if t=="a" else v=="true" if t=="b" else json.loads(v) if t=="j" else v
print(json.dumps(o))' "$@"; fi
}
uri() { if command -v jq >/dev/null; then jq -rn --arg v "$1" '$v | @uri'; else python3 -c 'import sys,urllib.parse;print(urllib.parse.quote(sys.argv[1],safe=""))' "$1"; fi; }
# Shell- and dotenv-safe: always double-quoted, \ " $ ` and newlines escaped.
q() { local v=$1; v=${v//\\/\\\\}; v=${v//\"/\\\"}; v=${v//\$/\\\$}; v=${v//\`/\\\`}; v=${v//$'\n'/\\n}; printf '"%s"' "$v"; }
# kv LINE: k and v from one ["key","value"] line of `json pairs`. The x keeps the
# value's trailing newlines, which $(...) would strip.
kv() {
  if command -v jq >/dev/null; then k=$(jq -r '.[0]' <<<"$1"); v=$(jq -j '.[1]' <<<"$1"; printf x)
  else k=$(python3 -c 'import sys,json;print(json.loads(sys.stdin.read())[0])' <<<"$1"); v=$(python3 -c 'import sys,json;sys.stdout.write(json.loads(sys.stdin.read())[1])' <<<"$1"; printf x); fi
  v=${v%x}
}

# jgp A.B.C: a scalar at a dotted path, raw (strings as-is, others as JSON, missing as nothing).
jgp() {
  if command -v jq >/dev/null; then jq -r --arg p "$1" 'getpath($p | split(".")) | if . == null then empty elif type == "string" then . else tojson end'
  else python3 -c 'import sys,json
v=json.load(sys.stdin)
for k in sys.argv[1].split("."):
    v=v.get(k) if isinstance(v,dict) else None
sys.stdout.write("" if v is None else v if isinstance(v,str) else json.dumps(v))' "$1"; fi
}
# jr PATH F1 F2 ...: one line per element of the array at PATH (an object gives one line), fields tab-separated, dotted
# fields allowed. Null is \N, an array of scalars is joined with commas, and \ tab newline are escaped as \\ \t \n.
jr() {
  local a=$1; shift
  if command -v jq >/dev/null; then
    jq -r --arg a "$a" '$ARGS.positional as $f
      | def esc: gsub("\\\\"; "\\\\") | gsub("\t"; "\\t") | gsub("\n"; "\\n") | gsub("\r"; "\\r");
      ((getpath($a | split(".") | map(select(. != ""))) // []) | if type == "array" then .[] else . end) as $o
      | [$f[] | . as $k | ($o | getpath($k | split("."))) | if . == null then "\\N" elif type == "string" then esc elif type == "array" then (map(tostring) | join(",") | esc) else (tojson | esc) end] | join("\t")' --args "$@"
  else python3 -c 'import sys,json
def g(o,p):
    for k in p.split("."):
        if k=="": continue
        o=o.get(k) if isinstance(o,dict) else None
    return o
def s(v):
    if v is None: return "\\N"
    v=",".join(str(x) for x in v) if isinstance(v,list) else v if isinstance(v,str) else json.dumps(v)
    return v.replace("\\","\\\\").replace("\t","\\t").replace("\n","\\n").replace("\r","\\r")
a=g(json.load(sys.stdin),sys.argv[1]) or []
for x in (a if isinstance(a,list) else [a]): print("\t".join(s(g(x,f)) for f in sys.argv[2:]))' "$a" "$@"; fi
}
# jmap PATH F1 F2 ...: one line per entry of the object at PATH: the key, then the fields (as jr).
jmap() {
  local a=$1; shift
  if command -v jq >/dev/null; then
    jq -r --arg a "$a" '$ARGS.positional as $f
      | def esc: gsub("\\\\"; "\\\\") | gsub("\t"; "\\t") | gsub("\n"; "\\n") | gsub("\r"; "\\r");
      (getpath($a | split(".") | map(select(. != ""))) // {}) | to_entries[] | .value as $o
      | [(.key | esc), ($f[] | . as $k | ($o | getpath($k | split("."))) | if . == null then "\\N" elif type == "string" then esc else (tojson | esc) end)] | join("\t")' --args "$@"
  else python3 -c 'import sys,json
def s(v):
    if v is None: return "\\N"
    v=v if isinstance(v,str) else json.dumps(v)
    return v.replace("\\","\\\\").replace("\t","\\t").replace("\n","\\n").replace("\r","\\r")
o=json.load(sys.stdin)
for k in sys.argv[1].split("."):
    if k: o=o.get(k) if isinstance(o,dict) else None
for k,v in (o or {}).items(): print("\t".join([s(k)]+[s(v.get(f)) for f in sys.argv[2:]]))' "$a" "$@"; fi
}
# jpretty [PATH]: the JSON at PATH (all of it without one), pretty-printed.
jpretty() {
  if command -v jq >/dev/null; then jq --arg p "${1:-}" 'getpath($p | split(".") | map(select(. != "")))'
  else python3 -c 'import sys,json
v=json.load(sys.stdin)
for k in sys.argv[1].split("."):
    if k: v=v.get(k) if isinstance(v,dict) else None
print(json.dumps(v,indent=2,ensure_ascii=False))' "${1:-}"; fi
}
# jmerge KEY FILE...: the arrays at .KEY of several answers, as one pretty array.
jmerge() {
  local k=$1; shift
  if command -v jq >/dev/null; then jq -s --arg k "$k" '[.[] | .[$k][]]' "$@"
  else python3 -c 'import sys,json
o=[]
for f in sys.argv[2:]: o+=json.load(open(f)).get(sys.argv[1],[])
print(json.dumps(o,indent=2,ensure_ascii=False))' "$k" "$@"; fi
}
jstr() { if command -v jq >/dev/null; then jq -n --arg v "$1" '$v'; else python3 -c 'import sys,json;print(json.dumps(sys.argv[1]))' "$1"; fi; }
# split_tabs LINE: the tab-separated fields (empty ones kept) in the array f.
split_tabs() {
  local s=$1 i=0; f=()
  while :; do
    case $s in *$'\t'*) f[i++]=${s%%$'\t'*}; s=${s#*$'\t'} ;; *) f[i]=$s; break ;; esac
  done
}
unbs() { local v=$1; v=${v//\\\\/\\}; printf '%s' "$v"; } # \\ back to \ (the escaping jr and jmap do)

# Awk helpers, put in front of an awk program: "$AWKLIB"'BEGIN { ... }'. Run them with LC_ALL=C.
IFS= read -r -d '' AWKLIB <<'AWKEOF' || true
function unesc(s,   o, i, c, n) {
  if (index(s, "\\") == 0) return s
  o = ""; n = length(s)
  for (i = 1; i <= n; i++) {
    c = substr(s, i, 1)
    if (c == "\\" && i < n) { i++; c = substr(s, i, 1); if (c == "t") c = "\t"; else if (c == "n") c = "\n"; else if (c == "r") c = "\r" }
    o = o c
  }
  return o
}
function jesc(s,   o, i, c, n) {
  o = ""; n = length(s)
  for (i = 1; i <= n; i++) {
    c = substr(s, i, 1)
    if (c == "\\") c = "\\\\"; else if (c == "\"") c = "\\\""; else if (c == "\t") c = "\\t"; else if (c == "\n") c = "\\n"; else if (c == "\r") c = "\\r"
    o = o c
  }
  return o
}
function hb(n,   i, u, t, d, m) {
  split("B KB MB GB TB", u, " "); n += 0; i = 1
  while (n >= 1024 && i < 5) { n /= 1024; i++ }
  if (i == 1) return sprintf("%d B", n)
  d = (n < 10) ? 1 : 0; m = d ? 10 : 1; t = n * m
  if (t - int(t) == 0.5) return sprintf(d ? "%.1f %s" : "%.0f %s", (int(t) + 1) / m, u[i])
  return sprintf(d ? "%.1f %s" : "%.0f %s", n, u[i])
}
function glob2re(p,   i, c, n, o) {
  o = ""; n = length(p)
  for (i = 1; i <= n; i++) {
    c = substr(p, i, 1)
    if (c == "*") { if (substr(p, i + 1, 1) == "*") { if (substr(p, i + 2, 1) == "/") { o = o "(.*/)?"; i += 2 } else { o = o ".*"; i++ } } else o = o "[^/]*" }
    else if (c == "?") o = o "[^/]"
    else if (index(".+^${}()|[]\\", c)) o = o "\\" c
    else o = o c
  }
  return "^" o "$"
}
function ign_load(f,   l, a) {
  inr = 0
  while ((getline l < f) > 0) { split(l, a, "\t"); inr++; ineg[inr] = a[1] + 0; idir[inr] = a[2] + 0; ianc[inr] = a[3] + 0; ire[inr] = a[4] }
  close(f)
}
function ign_dir(sp, isdir,   i, t, r, bn) {
  r = 0; bn = sp; sub(/^.*\//, "", bn)
  for (i = 1; i <= inr; i++) {
    if (idir[i] && !isdir) continue
    t = ianc[i] ? sp : bn
    if (t ~ ire[i]) r = !ineg[i]
  }
  return r
}
function ign_path(p, isdir,   n, a, i, sp) {
  n = split(p, a, "/"); sp = ""
  for (i = 1; i <= n; i++) {
    sp = (i > 1 ? sp "/" : "") a[i]
    if (i < n) { if (!(sp in icache)) icache[sp] = ign_dir(sp, 1); if (icache[sp]) return 1 }
    else return ign_dir(sp, isdir)
  }
  return 0
}
function decide(hl, ls, hr, rs, hbase, bs, two) {
  ls = ls ""; rs = rs ""; bs = bs ""
  if (!two) return (!hl || (hbase && ls == bs)) ? "NOOP" : "UPLOAD"
  if (!hl && !hr) return hbase ? "FORGET" : "NOOP"
  if (!hr) return (hbase && ls == bs) ? "DELETE_LOCAL" : "UPLOAD"
  if (!hl) return (hbase && bs == rs) ? "DELETE_REMOTE" : "DOWNLOAD"
  if (ls == rs) return (hbase && bs == ls) ? "NOOP" : "ADOPT"
  if (!hbase) return "CONFLICT"
  if (ls == bs) return "DOWNLOAD"
  if (rs == bs) return "UPLOAD"
  return "CONFLICT"
}
function cpath(path, dev,   sl, i, dir, name, dot, stem, ext, who, c, n, k, label, cand) {
  sl = 0
  for (i = length(path); i > 0; i--) if (substr(path, i, 1) == "/") { sl = i; break }
  dir = (sl > 0) ? substr(path, 1, sl - 1) : ""; name = substr(path, sl + 1)
  dot = 0
  for (i = length(name); i > 0; i--) if (substr(name, i, 1) == ".") { dot = i; break }
  if (dot <= 1) { stem = name; ext = "" } else { stem = substr(name, 1, dot - 1); ext = substr(name, dot) }
  who = ""; n = length(dev)
  for (i = 1; i <= n; i++) { c = substr(dev, i, 1); if (c == "/" || c == "\\" || c < " ") c = "_"; who = who c }
  sub(/^ +/, "", who); sub(/ +$/, "", who)
  if (who == "") who = "computer"
  who = substr(who, 1, 40)
  for (k = 1; ; k++) {
    label = (k == 1) ? "conflict, " who : "conflict, " who ", " k
    cand = (dir == "" ? "" : dir "/") stem " (" label ")" ext
    if (!(tolower(cand) in tk)) return cand
  }
}
AWKEOF
human() { LC_ALL=C awk -v n="$1" "$AWKLIB"'BEGIN { print hb(n) }'; }

# ---- sync service: keeps `nimbus sync --watch` running for this user (CONTRACT.md "Service") ----
SVC_LINUX=nimbus-sync.service; SVC_MAC=org.nimbus.sync
svc_os() { case $(uname -s) in Linux) echo linux ;; Darwin) echo mac ;; *) die "The sync service is for Linux and macOS here." 2 ;; esac; }
svc_unit() { printf '%s/.config/systemd/user/%s' "$HOME" "$SVC_LINUX"; }
svc_plist() { printf '%s/Library/LaunchAgents/%s.plist' "$HOME" "$SVC_MAC"; }
sdq() { # sdq VALUE [exec]: one systemd argument, quoted only when it has to be; ExecStart= also expands $, so "exec" doubles it
  local v=$1
  case $v in *$'\n'* | *$'\r'*) die "A path with a line break in it can't go in a service file." 2 ;; esac
  case $v in *[!A-Za-z0-9_./:=@+,-]*) v=${v//\\/\\\\}; v=${v//\"/\\\"}; v=${v//%/%%}; [ -z "${2:-}" ] || v=${v//\$/\$\$}; printf '"%s"' "$v" ;; *) printf '%s' "$v" ;; esac
}
xmle() { local v=$1; v=${v//&/&amp;}; v=${v//</&lt;}; v=${v//>/&gt;}; printf '%s' "$v"; }
pairs_file() { printf '%s/sync/pairs.json' "${cfg%/*}"; }
pairs_count() { local f; f=$(pairs_file); if [ -s "$f" ]; then jr pairs name <"$f" | wc -l | tr -d ' '; else echo 0; fi; }
svc_state() { # running, stopped or not installed
  case $(svc_os) in
    linux)
      [ -f "$(svc_unit)" ] || { echo "not installed"; return; }
      if command -v systemctl >/dev/null && systemctl --user is-active --quiet "$SVC_LINUX" 2>/dev/null; then echo running; else echo stopped; fi ;;
    mac)
      [ -f "$(svc_plist)" ] || { echo "not installed"; return; }
      if launchctl print "gui/$(id -u)/$SVC_MAC" 2>/dev/null | grep -q 'state = running'; then echo running; else echo stopped; fi ;;
  esac
}
svc_install() {
  local me bash_ unit plist d os
  os=$(svc_os) || exit 2
  [ "$(pairs_count)" -gt 0 ] || die "Add a pair first: nimbus sync add LOCALDIR REMOTEDIR" 2
  me=$(realpath "$0"); bash_=${BASH:-$(command -v bash)}
  case $os in
    linux)
      case $bash_$me${NIMBUS_CONFIG_DIR:-} in *$'\n'* | *$'\r'*) die "A path with a line break in it can't go in a service file." 2 ;; esac
      unit=$(svc_unit); (umask 022; mkdir -p "${unit%/*}")
      {
        printf '[Unit]\nDescription=Nimbus sync\nAfter=network-online.target\n\n[Service]\n'
        [ -z "${NIMBUS_CONFIG_DIR:-}" ] || printf 'Environment=%s\n' "$(sdq "NIMBUS_CONFIG_DIR=$NIMBUS_CONFIG_DIR")"
        printf 'ExecStart=%s %s sync --watch\nRestart=on-failure\nRestartSec=30\n\n[Install]\nWantedBy=default.target\n' "$(sdq "$bash_" exec)" "$(sdq "$me" exec)"
      } >"$unit"
      systemctl --user daemon-reload || die "systemctl --user isn't working here."
      systemctl --user enable --now "$SVC_LINUX" || die "Couldn't start $SVC_LINUX."
      echo "installed $SVC_LINUX (running)"
      echo 'To keep it running while you'"'"'re logged out: loginctl enable-linger $USER' >&2 ;;
    mac)
      plist=$(svc_plist); (umask 022; mkdir -p "${plist%/*}" "$HOME/Library/Logs")
      {
        printf '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n'
        printf '  <key>Label</key>\n  <string>%s</string>\n  <key>ProgramArguments</key>\n  <array>\n' "$SVC_MAC"
        for d in "$bash_" "$me" sync --watch; do printf '    <string>%s</string>\n' "$(xmle "$d")"; done
        printf '  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n'
        [ -z "${NIMBUS_CONFIG_DIR:-}" ] || printf '  <key>EnvironmentVariables</key>\n  <dict>\n    <key>NIMBUS_CONFIG_DIR</key>\n    <string>%s</string>\n  </dict>\n' "$(xmle "$NIMBUS_CONFIG_DIR")"
        printf '  <key>StandardOutPath</key>\n  <string>%s/Library/Logs/nimbus-sync.log</string>\n  <key>StandardErrorPath</key>\n  <string>%s/Library/Logs/nimbus-sync.log</string>\n</dict>\n</plist>\n' "$(xmle "$HOME")" "$(xmle "$HOME")"
      } >"$plist"
      launchctl bootout "gui/$(id -u)/$SVC_MAC" 2>/dev/null || true
      launchctl bootstrap "gui/$(id -u)" "$plist" || die "launchctl couldn't load $plist."
      echo "installed $SVC_MAC (running)" ;;
  esac
}
svc_uninstall() { # prints "removed NAME" when there was something to remove
  case $(svc_os) in
    linux)
      [ -f "$(svc_unit)" ] || { [ -z "${1:-}" ] || echo "not installed"; return 0; }
      if command -v systemctl >/dev/null; then systemctl --user disable --now "$SVC_LINUX" >/dev/null 2>&1 || true; fi
      rm -f "$(svc_unit)"
      if command -v systemctl >/dev/null; then systemctl --user daemon-reload >/dev/null 2>&1 || true; fi
      echo "removed $SVC_LINUX" ;;
    mac)
      [ -f "$(svc_plist)" ] || { [ -z "${1:-}" ] || echo "not installed"; return 0; }
      launchctl bootout "gui/$(id -u)/$SVC_MAC" >/dev/null 2>&1 || true
      rm -f "$(svc_plist)"
      echo "removed $SVC_MAC" ;;
  esac
}

# Before the token check and .nimbus.json: neither needs a sign-in, and update must not follow a project's server.
case $cmd in update) self_update; exit ;; uninstall) self_uninstall; exit ;; esac

# .nimbus.json fills what flags and the environment left out.
if [ -f .nimbus.json ]; then
  nj() { jget "$1" <.nimbus.json; }
  [ -n "$project" ] || project=$(nj project)
  [ -n "$env" ] || env=$(nj env)
  [ -n "$path" ] || path=$(nj path)
  [ -n "$server_flag" ] || [ -n "${NIMBUS_SERVER:-}" ] || server_flag=$(nj server)
fi
path=${path:-/}

server=${server_flag:-${NIMBUS_SERVER:-$(cfgval cfgserver)}}
server=${server%/}
# The saved sign-in only goes to the server it came from, never to one a cloned
# repo's .nimbus.json (or a stray --server) points at.
saved=$(cfgval cfgserver)
token=${NIMBUS_TOKEN:-}
if [ -z "$token" ] && [ "${saved%/}" = "$server" ]; then token=$(cfgval cfgtoken); fi
# These need no sign-in: the rules test, a registry build (its own token), the saved pairs and the service.
notoken=
case $cmd in __rules | registry) notoken=1 ;; sync) case ${pos[0]:-} in add | list | remove | status | service) notoken=1 ;; esac ;; esac
[ -n "$token" ] || [ -n "$notoken" ] || die "no token: set NIMBUS_TOKEN or run 'nimbus login'" 4
[ -n "$server" ] || [ -n "$notoken" ] || die "no server: set NIMBUS_SERVER" 2

body=$(mktemp); hdrs=$(mktemp); reqf=$(mktemp); wd=$(mktemp -d)
bgpids=; lockf=; stopping=
cleanup() { [ -z "$bgpids" ] || kill $bgpids 2>/dev/null || true; [ ! -f "$wd/sse.pid" ] || kill "$(cat "$wd/sse.pid")" 2>/dev/null || true; [ -z "$lockf" ] || rm -f "$lockf"; rm -rf "$body" "$hdrs" "$reqf" "$wd"; }
trap cleanup EXIT
case $jobs in '' | *[!0-9]* | 0) jobs=4 ;; esac
# authf: the Authorization header in a 0600 file of the run's folder (curl -H @file), so the token never shows in ps
authf() { [ -s "$wd/auth" ] || (umask 077; printf 'Authorization: Bearer %s\n' "$token" >"$wd/auth"); }
code=
# get_secrets [ETAG]: GET /secrets into $body (headers in $hdrs); sets $code (000: unreachable).
get_secrets() {
  local args=(--get --data-urlencode "path=$path" --data-urlencode "expand=true")
  [ -n "$project" ] && args+=(--data-urlencode "project=$project")
  [ -n "$env" ] && args+=(--data-urlencode "env=$env")
  [ -n "${1:-}" ] && args+=(-H "If-None-Match: $1")
  authf; code=$(curl -sS -o "$body" -D "$hdrs" -w '%{http_code}' -H "@$wd/auth" "${args[@]}" "${server%/}/api/v1/secrets/secrets") || code=000
}
fail_on() { # fail_on CODE: exits with the CLI's code for an error answer
  case $1 in
    000) die "cannot reach $server" ;;
    423) die "Secrets are locked. Unlock in the web app: $(json unlock <"$body")" 3 ;;
    401) msg=$(json error <"$body"); die "Unauthorized: ${msg%.}. Run \`nimbus login\`." 4 ;;
    403) msg=$(json error <"$body"); case $msg in *"didn't grant Secrets"*) die "$msg" 4 ;; esac; die "403: $msg" ;;
    *) die "$1: $(json error <"$body")" ;;
  esac
}
# api METHOD PATH [JSON]: a call under /api/v1/secrets into $body; any non-2xx exits.
api() {
  authf; local args=(-X "$1" -H "@$wd/auth" -H "Accept: application/json")
  if [ $# -ge 3 ]; then printf '%s' "$3" >"$reqf"; args+=(-H "Content-Type: application/json" --data-binary "@$reqf"); fi
  code=$(curl -sS -o "$body" -w '%{http_code}' "${args[@]}" "${server%/}/api/v1/secrets$2") || code=000
  case $code in 2??) ;; *) fail_on "$code" ;; esac
}
pq() { [ -n "$project" ] && printf '%s=%s' "$1" "$(uri "$project")" || true; }

# Values are JSON strings: decoded one pair at a time, then quoted with q.
dotenv() {
  json pairs <"$body" | while IFS= read -r line; do kv "$line"; printf '%s=%s\n' "$k" "$(q "$v")"; done
}
render() {
  case ${fmt:-dotenv} in
    json) json object <"$body" ;;
    yaml) json yaml <"$body" ;;
    dotenv) dotenv ;;
    *) die "format must be dotenv, json or yaml" 2 ;;
  esac
}

# Polls with If-None-Match; on a change writes $out atomically (0600) and runs --on-change.
agent() {
  [ -n "$out" ] || die "--out FILE is required" 2
  local etag='' tmp
  mkdir -p "$(dirname "$out")"
  while :; do
    get_secrets "$etag"
    case $code in
      200)
        etag=$(sed -n 's/^[Ee][Tt][Aa][Gg]: *//p' "$hdrs" | tr -d '\r' | head -n 1)
        # mktemp: a fresh 0600 file, never a planted symlink.
        tmp=$(mktemp "$out.XXXXXX")
        render >"$tmp"
        if [ -f "$out" ] && cmp -s "$tmp" "$out"; then rm -f "$tmp"
        else
          mv -f "$tmp" "$out"
          echo "nimbus: wrote $out" >&2
          if [ -n "$onchange" ]; then NIMBUS_OUT=$out sh -c "$onchange" || true; fi
        fi ;;
      304) ;;
      401) fail_on 401 ;;
      # Locked or unreachable: retried, unless --once never got a first copy.
      *) if [ -n "$once" ] && [ -z "$etag" ]; then fail_on "$code"; fi
         echo "nimbus: $code, retrying in ${interval}s" >&2 ;;
    esac
    [ -z "$once" ] || return 0
    sleep "$interval"
  done
}

ssh_cert() {
  [ "${pos[0]:-}" = cert ] || die "usage: nimbus.sh ssh cert --project P --principal deploy[,root] [--ttl H] [--key FILE.pub] [--out FILE]" 2
  [ -n "$principal" ] || die "Pass --principal user[,user] (the accounts it may log in as)." 2
  [ -n "$project" ] || die "Pass --project." 2
  local args=("s:project=$project" "a:principals=${principal// /}" "n:ttl=${ttl:-1}") keyfile certfile pk
  [ -z "$key" ] || args+=("s:publicKey=$(cat "$key")")
  api POST /ssh/cert "$(jbody "${args[@]}")"
  if [ -n "$key" ]; then keyfile=${key%.pub}; else keyfile=${out:-$HOME/.ssh/nimbus_cert}; fi
  certfile=$keyfile-cert.pub
  mkdir -p "$(dirname "$keyfile")"
  pk=$(jget privateKey <"$body")
  if [ -n "$pk" ]; then tmp=$(mktemp "$keyfile.XXXXXX"); printf '%s\n' "$pk" >"$tmp"; mv -f "$tmp" "$keyfile"; fi
  printf '%s\n' "$(jget certificate <"$body")" >"$certfile"
  chmod 644 "$certfile"
  echo "Certificate valid until $(jget expiresAt <"$body"): $certfile"
  echo "ssh -i $keyfile -o CertificateFile=$certfile ${principal%%,*}@HOST"
}

dynamic() {
  local sub=${pos[0]:-} name=${pos[1]:-} args f v
  case $sub in
    list)
      api GET "/dynamic?$(pq project)"
      jrows connections name engine defaultTtl maxTtl <"$body" | while IFS=$'\t' read -r n e d m; do printf '%s\t%s\tdefault %ss\tmax %ss\n' "$n" "$e" "$d" "$m"; done ;;
    revoke)
      [ -n "$name" ] || die "usage: nimbus.sh dynamic revoke LEASE_ID" 2
      api DELETE "/dynamic?lease=$(uri "$name")&$(pq project)"
      echo "Revoked." >&2 ;;
    get)
      [ -n "$name" ] || die "usage: nimbus.sh dynamic get NAME [--ttl 1h] [--format env|json|url]" 2
      args=("s:connection=$name")
      [ -z "$project" ] || args+=("s:project=$project")
      [ -z "$ttl" ] || args+=("s:ttl=$ttl")
      api POST /dynamic "$(jbody "${args[@]}")"
      case ${fmt:-env} in
        url) jget url <"$body"; echo ;;
        json) if command -v jq >/dev/null; then jq '{leaseId, engine, host, port, database, username, password, url, expiresAt}' <"$body"
              else python3 -c 'import sys,json
d=json.load(sys.stdin); print(json.dumps({k:d.get(k) for k in "leaseId engine host port database username password url expiresAt".split()},indent=2))' <"$body"; fi ;;
        env)
          for f in HOST:host PORT:port NAME:database USER:username PASSWORD:password URL:url LEASE_ID:leaseId EXPIRES_AT:expiresAt; do
            v=$(jget "${f#*:}" <"$body")
            [ -z "$v" ] || printf '%s%s=%s\n' "$prefix" "${f%%:*}" "$(q "$v")"
          done ;;
        *) die "format must be env, json or url" 2 ;;
      esac
      echo "nimbus: lease $(jget leaseId <"$body") ends $(jget expiresAt <"$body")" >&2 ;;
    *) die "usage: nimbus.sh dynamic get NAME | list | revoke LEASE_ID" 2 ;;
  esac
}

kms() {
  local op=${pos[0]:-} b64 rest ct args
  if [ "$op" = keys ]; then
    api GET "/kms/keys?$(pq project)"
    jrows keys name kind latest state <"$body" | while IFS=$'\t' read -r n k l s; do printf '%s\t%s\tv%s\t%s\n' "$n" "$k" "$l" "$s"; done
    return
  fi
  case $op in encrypt|decrypt|sign|verify) ;; *) die "usage: nimbus.sh kms encrypt|decrypt|sign|verify --key K | kms keys" 2 ;; esac
  [ -n "$key" ] || die "Pass --key." 2
  input() { if [ -n "$has_text" ]; then printf '%s' "$text"; elif [ -n "$infile" ]; then cat "$infile"; else cat; fi; }
  args=("s:key=$key")
  [ -z "$project" ] || args+=("s:project=$project")
  [ -z "$context" ] || args+=("s:context=$context")
  [ "$op" != verify ] || args+=("s:signature=$(printf '%s' "$signature" | tr -d '[:space:]')")
  rest=$(jbody "${args[@]}")
  # Data and ciphertext can be up to 1 MB, too big for an argument: spliced in with printf.
  # Both are base64 or nkms:v1:… text, so they need no JSON escaping.
  if [ "$op" = decrypt ]; then
    ct=$(input | tr -d '[:space:]')
    case $ct in *[!A-Za-z0-9:_=+/-]*) die "That isn't a ciphertext from nimbus kms encrypt." 2 ;; esac
    api POST /kms/decrypt "$(printf '{"ciphertext":"%s",%s' "$ct" "${rest#\{}")"
    if [ -n "$out" ]; then (umask 077; jget data <"$body" | base64 -d >"$out"); else jget data <"$body" | base64 -d; fi
    return
  fi
  b64=$(input | base64 | tr -d '\n')
  api POST "/kms/$op" "$(printf '{"data":"%s",%s' "$b64" "${rest#\{}")"
  case $op in
    encrypt) jget ciphertext <"$body"; echo ;;
    sign) jget signature <"$body"; echo ;;
    verify) if [ "$(jget valid <"$body")" = true ]; then echo valid; else echo invalid; exit 1; fi ;;
  esac
}

# ---- files: upload, download, ls, mkdir, rm, mv, sync (CONTRACT.md "File commands") ----------
# Same flags and output as the Node and Go clients. Needs curl, sha256sum (or shasum), xargs and jq or python3.
# Not here: the live progress line (one result line per file is printed instead); a Live/XMP companion
# is matched on the same-case file name.
if command -v sha256sum >/dev/null; then SHA=sha256sum; else SHA="shasum -a 256"; fi
hashline() { $SHA | cut -d' ' -f1; }
b64() { printf '%s' "$1" | base64 | tr -d '\n'; }
cleanremote() { # cleanremote PATH: slashes trimmed, "." dropped, ".." refused
  local out= s IFS=/
  set -f
  for s in $1; do
    case $s in "" | .) ;; ..) die "Remote paths can't contain \"..\": $1" 2 ;; *) out=${out:+$out/}$s ;; esac
  done
  set +f
  printf '%s' "$out"
}
errmsg() { # the message in the last error answer
  local m; m=$(jget message <"$body" 2>/dev/null) || true
  [ -n "$m" ] || m=$(json error <"$body" 2>/dev/null) || true
  printf '%s' "${m:-HTTP $code}"
}
# fapi METHOD PATH [JSON]: a call under /api/v1 into $body (status in $code). 0 on 2xx; else 1 after retrying 429/5xx.
fapi() {
  local i=1 args
  authf; args=(-X "$1" -H "@$wd/auth" -H "Accept: application/json")
  if [ $# -ge 3 ]; then printf '%s' "$3" >"$reqf"; args+=(-H "Content-Type: application/json" --data-binary "@$reqf"); fi
  while :; do
    code=$(curl -sS -o "$body" -w '%{http_code}' "${args[@]}" "$server/api/v1$2") || code=000
    case $code in
      2??) return 0 ;;
      000 | 429 | 5??) if [ $i -lt 4 ]; then if [ "$code" = 429 ]; then sleep $((15 * i)); else sleep $i; fi; i=$((i + 1)); continue; fi ;;
    esac
    return 1
  done
}
fcall() { # fapi, but exits on an error answer
  fapi "$@" && return 0
  case $code in
    000) die "Cannot reach $server" ;;
    401) die "Unauthorized: $(errmsg | sed 's/\.$//'). Run \`nimbus login\`." 4 ;;
    *) die "$code: $(errmsg)" ;;
  esac
}
# resolve PATH: sets rid, rkind, rname, rsize; 1 when there is no such item.
resolve() {
  fapi GET "/path?p=$(uri "$1")" || { [ "$code" = 404 ] && return 1; fcall GET "/path?p=$(uri "$1")"; }
  rid=$(jget id <"$body"); rkind=$(jget kind <"$body"); rname=$(jget name <"$body"); rsize=$(jget size <"$body")
}
mustresolve() { resolve "$1" || die "Not found: /$1"; }
tree_tsv() { # FOLDER_ID: id, path, kind, size, sha256, versionId ("-" when none) of everything below
  fcall GET "/tree${1:+?folder=$1}"
  [ "$(jget truncated <"$body")" != true ] || die "That folder is too big to handle in one go."
  jrows entries id path kind size sha256 versionId <"$body" | awk -F'\t' -v OFS='\t' '{ for (i = 5; i <= 6; i++) if ($i == "null" || $i == "") $i = "-"; print }'
}

# ---- pure rules ----
findsidecar() { # DIR NAME: the Takeout sidecar's file name, if any
  local dir=$1 name=$2 stem=$2 ext= b k pre=supplemental-metadata bases
  case $name in ?*.*) stem=${name%.*}; ext=.${name##*.} ;; esac
  bases=("$name")
  [[ $stem == *-edited ]] && bases+=("${stem%-edited}$ext")
  [[ $stem =~ ^(.*)\(([0-9]+)\)$ ]] && bases+=("${BASH_REMATCH[1]}$ext(${BASH_REMATCH[2]})")
  for b in "${bases[@]}"; do
    [ -f "$dir/$b.json" ] && { printf '%s' "$b.json"; return; }
    for ((k = ${#pre}; k > 0; k--)); do
      [ -f "$dir/$b.${pre:0:k}.json" ] && { printf '%s' "$b.${pre:0:k}.json"; return; }
    done
  done
  return 0
}
# takeout_meta FILE: "epoch<TAB>{meta json}" (epoch 0 when there is no date), or nothing.
takeout_meta() {
  if command -v jq >/dev/null; then
    jq -r 'def num: (tonumber? // 0);
      ((.photoTakenTime.timestamp // 0) | num) as $t
      | ([.geoData, .geoDataExif] | map(select(. != null and ((.latitude | num) != 0 or (.longitude | num) != 0) and ((.latitude | num) | fabs) <= 90 and ((.longitude | num) | fabs) <= 180)) | first) as $g
      | ((.description // "") | if type == "string" then gsub("^\\s+|\\s+$"; "") else "" end) as $d
      | ({}
        | (if $t > 0 then .takenAt = ($t | floor | strftime("%Y-%m-%dT%H:%M:%S.000Z")) else . end)
        | (if $g then .lat = ($g.latitude | num) | .lng = ($g.longitude | num) else . end)
        | (if $d != "" then .description = $d else . end)) as $m
      | if $m == {} then empty else "\(if $t > 0 then $t | floor else 0 end)\t\($m | tojson)" end' "$1" 2>/dev/null || true
  else
    python3 -c 'import sys,json,math,datetime
try: j=json.load(open(sys.argv[1]))
except Exception: sys.exit(0)
if not isinstance(j,dict): sys.exit(0)
def num(x):
    try: return float(x)
    except Exception: return 0.0
t=num((j.get("photoTakenTime") or {}).get("timestamp"))
m={}
if t>0: m["takenAt"]=datetime.datetime.fromtimestamp(math.floor(t),datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
for g in (j.get("geoData"),j.get("geoDataExif")):
    if isinstance(g,dict):
        la,lo=num(g.get("latitude")),num(g.get("longitude"))
        if (la or lo) and abs(la)<=90 and abs(lo)<=180: m["lat"]=la; m["lng"]=lo; break
d=j.get("description")
if isinstance(d,str) and d.strip(): m["description"]=d.strip()
if m: print("%d\t%s"%(math.floor(t) if t>0 else 0,json.dumps(m,separators=(",",":"))))' "$1" 2>/dev/null || true
  fi
}
companion() { # DIR NAME: the photo a live .MOV/.MP4 or an .xmp sidecar belongs to, if any
  local dir=$1 name=$2 lower base e
  lower=$(printf '%s' "$name" | tr '[:upper:]' '[:lower:]')
  case $lower in
    *.mov | *.mp4) base=${name%.*} ;;
    *.xmp) base=${name%.*}; [ -f "$dir/$base" ] && { printf '%s' "$base"; return; } ;;
    *) return 0 ;;
  esac
  for e in jpg JPG jpeg JPEG heic HEIC heif HEIF png PNG dng DNG cr2 CR2 cr3 CR3 nef NEF arw ARW webp WEBP avif AVIF gif GIF tif TIF tiff TIFF; do
    [ -f "$dir/$base.$e" ] && { printf '%s' "$base.$e"; return; }
  done
  return 0
}
mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1"; }
month() { date -d "@$1" +Camera/%Y/%m 2>/dev/null || date -r "$1" +Camera/%Y/%m; }

# collect TO PHOTOS TAKEOUT ALBUMS STRICT PATH...: the manifest on stdout, one line per file:
# local, remote, size, sha ("-" = not yet), album ("-"), meta json ("-"), separated by tabs.
# "skipped" lines go to fd 3. Symlinks inside a folder are skipped, never followed (no loops), and so are names with
# a tab or a newline (the manifest is tab-separated). STRICT (sync): a folder it can't read stops everything, so a
# file it couldn't see isn't trashed on the server.
collect() {
  local to=$1 photos=$2 takeout=$3 albums=$4 strict=$5 a abs base f; shift 5
  for a in "$@"; do
    if [ -d "$a" ]; then
      abs=$(cd "$a" && pwd); base=${abs##*/}
      # LC_ALL=C: GNU find quotes the path 'like this' ("find: '/a/b': Permission denied"); BSD find doesn't.
      if ! LC_ALL=C find "$abs" -type f -print0 >"$wd/found" 2>"$wd/finderr" && [ -n "$strict" ]; then
        die "Can't read $(sed -n "1{s/^find: //;s/: [^:]*\$//;s/^'\(.*\)'\$/\1/;p;}" "$wd/finderr"). Nothing was changed."
      fi
      find "$abs" -type l -print0 2>/dev/null | LC_ALL=C sort -z | while IFS= read -r -d '' f; do printf 'skipped symlink %s\n' "$f" >&3; done || true
      LC_ALL=C sort -z "$wd/found" | while IFS= read -r -d '' f; do
        case $f in *$'\t'* | *$'\n'*) printf 'skipped %s: names with a tab or a newline are not supported\n' "$f" >&3; continue ;; esac
        collect_one "$f" "$base/${f#"$abs"/}"
      done
    elif [ -f "$a" ]; then
      abs=$(cd "$(dirname "$a")" && pwd)/${a##*/}
      collect_one "$abs" "${a##*/}"
    else die "No such file or folder: $a" 2; fi
  done
}
collect_one() { # FILE REL (uses collect's to, photos, takeout, albums)
  local f=$1 rel=$2 name=${1##*/} dir=${1%/*} sc own=- ots=0 remote master mts=0 mm e line album=-
  if [ -n "$takeout" ]; then
    case $name in *.[jJ][sS][oO][nN]) return 0 ;; esac
    sc=$(findsidecar "$dir" "$name")
    if [ -n "$sc" ]; then line=$(takeout_meta "$dir/$sc"); [ -z "$line" ] || { ots=${line%%$'\t'*}; own=${line#*$'\t'}; }; fi
  fi
  remote=${to:+$to/}$rel
  if [ -n "$photos" ]; then
    master=$(companion "$dir" "$name"); master=${master:-$name}
    mts=$ots
    if [ "$master" != "$name" ] && [ -n "$takeout" ]; then
      sc=$(findsidecar "$dir" "$master"); mts=0
      [ -z "$sc" ] || { line=$(takeout_meta "$dir/$sc"); [ -z "$line" ] || mts=${line%%$'\t'*}; }
    fi
    [ "$mts" -gt 0 ] || mts=$(mtime "$dir/$master")
    remote=$(month "$mts")/$name
  fi
  [ -z "$albums" ] || album=${dir##*/}
  printf '%s\t%s\t%s\t-\t%s\t%s\n' "$f" "$remote" "$(wc -c <"$f" | tr -d ' ')" "$album" "$own"
}

# ---- upload engine ----
jmatches() {
  if command -v jq >/dev/null; then jq -r '.matches[] | if . == null then 0 else 1 end'
  else python3 -c 'import sys,json
for m in json.load(sys.stdin)["matches"]: print(0 if m is None else 1)'; fi
}
plan_body() { # PHOTOS(1|0); stdin: remote<TAB>size lines
  if command -v jq >/dev/null; then
    jq -Rn --argjson photos "$1" '{parentId: null, entries: [inputs | split("\t") | {path: .[0], size: (.[1] | tonumber)}]} + (if $photos == 1 then {purpose: "camera"} else {} end)'
  else python3 -c 'import sys,json
o={"parentId":None,"entries":[{"path":p,"size":int(s)} for p,s in (l.rstrip("\n").split("\t") for l in sys.stdin)]}
if sys.argv[1]=="1": o["purpose"]="camera"
print(json.dumps(o))' "$1"; fi
}
hash_manifest() { # IN OUT: fills the sha column (4) where it is "-"
  awk -F'\t' '$4 == "-" { print $1 }' "$1" | tr '\n' '\0' | xargs -0 -n 32 -P "$jobs" $SHA 2>/dev/null >"$wd/sums" || true
  awk -F'\t' -v OFS='\t' -v sums="$wd/sums" 'BEGIN { while ((getline l < sums) > 0) h[substr(l, 67)] = substr(l, 1, 64) }
    $4 == "-" && ($1 in h) { $4 = h[$1] } { print }' "$1" >"$2"
}
# upload_all MANIFEST SKIP(1|0) PHOTOS(1|"") CONFLICT: prints a line per file; counts end up in nup, nskip, nfail.
plan_soft=; rootok=
upload_all() {
  local mf=$1 skip=$2 photos=$3 conflict=$4 c tk tus pb pf=0
  [ -z "$photos" ] || pf=1
  : >"$wd/out"; : >"$wd/keep"; : >"$wd/todo"
  hash_manifest "$mf" "$wd/h"
  awk -F'\t' '$4 == "-" { print "failed " $2 ": couldn'"'"'t read the file" }' "$wd/h" | tee -a "$wd/out"
  awk -F'\t' '$4 != "-"' "$wd/h" >"$wd/hh"
  if [ "$skip" = 1 ]; then
    rm -f "$wd"/e.*; split -l 200 "$wd/hh" "$wd/e."
    for c in "$wd"/e.*; do
      [ -e "$c" ] || continue
      fcall POST /uploads/exists "$(printf '{"items":[%s]}' "$(awk -F'\t' '{ printf "%s{\"sha256\":\"%s\"}", (NR > 1 ? "," : ""), $4 }' "$c")")"
      paste -d'\t' <(jmatches <"$body") "$c" | awk -F'\t' -v OFS='\t' -v keep="$wd/keep" '
        $1 == 1 { print "skipped " $3 " (already uploaded)"; next }
        { $1 = ""; sub(/^\t/, ""); print >> keep }' | tee -a "$wd/out"
    done
  else cp "$wd/hh" "$wd/keep"; fi
  rm -f "$wd"/p.*; split -l 5000 "$wd/keep" "$wd/p."
  for c in "$wd"/p.*; do
    [ -e "$c" ] || continue
    pb=$(awk -F'\t' '{ print $2 "\t" $3 }' "$c" | plan_body "$pf")
    if [ -n "$plan_soft" ]; then # sync: a refused plan fails its files and the run goes on
      if ! fapi POST /uploads/plan "$pb" || [ -n "$(jget error <"$body")" ]; then
        M=$(errmsg) awk -F'\t' '{ print "failed " $2 ": " ENVIRON["M"] }' "$c" | tee -a "$wd/out"; continue
      fi
    else
      fcall POST /uploads/plan "$pb"
      [ -z "$(jget error <"$body")" ] || die "$(jget error <"$body")"
    fi
    tk=$(jget token <"$body")
    jrows rejected path reason <"$body" >"$wd/rej"
    awk -F'\t' -v tk="$tk" -v rej="$wd/rej" -v todo="$wd/todo" 'BEGIN { while ((getline l < rej) > 0) { split(l, a, "\t"); r[a[1]] = a[2] } }
      $2 in r { print "failed " $2 ": " r[$2]; next }
      { print $0 "\t" tk >> todo }' "$c" | tee -a "$wd/out"
  done
  if [ -s "$wd/todo" ]; then
    tus=$(curl -sS "$server/api/v1/instance" | jget tusUrl)
    [ -n "$tus" ] || die "Cannot reach $server"
    export NIMBUS_TUS=$tus NIMBUS_CONFLICT=$conflict NIMBUS_TOKEN=$token NIMBUS_SERVER=$server
    tr '\n' '\0' <"$wd/todo" | xargs -0 -n 1 -P "$jobs" bash "$0" __send | tee -a "$wd/out"
  fi
  nup=$(grep -c '^uploaded ' "$wd/out" || true); nskip=$(grep -c '^skipped ' "$wd/out" || true); nfail=$(grep -c '^failed ' "$wd/out" || true)
}
# __send LINE (a manifest line with the plan token): one file with tus; runs as an xargs child.
tusH=(-H 'Tus-Resumable: 1.0.0')
tus_try() { # fills url and off; the reason is left in terr
  local h c md loc len
  if [ -n "$url" ]; then
    h=$(mktemp); c=$(curl -sS -I -o /dev/null -D "$h" -w '%{http_code}' "${tusH[@]}" "$url") || c=000
    case $c in
      2??) off=$(tr -d '\r' <"$h" | awk 'tolower($1) == "upload-offset:" { print $2 }'); rm -f "$h" ;;
      404 | 410) rm -f "$h" "$state"; url= ;;
      *) rm -f "$h"; terr=$c; return 1 ;;
    esac
  fi
  if [ -z "$url" ]; then
    md="filename $(b64 "${remote##*/}"),token $(b64 "$tk"),path $(b64 "$remote")"
    [ -z "$NIMBUS_CONFLICT" ] || md="$md,onConflict $(b64 "$NIMBUS_CONFLICT")"
    h=$(mktemp); c=$(curl -sS -X POST -o /dev/null -D "$h" -w '%{http_code}' "${tusH[@]}" -H "Upload-Length: $size" -H "Upload-Metadata: $md" "$NIMBUS_TUS") || c=000
    if [ "$c" != 201 ]; then rm -f "$h"; terr="The server refused the upload ($c)."; return 1; fi
    loc=$(tr -d '\r' <"$h" | awk 'tolower($1) == "location:" { print $2 }'); rm -f "$h"
    case $loc in
      http*) url=$loc ;;
      /*) url=$(printf '%s' "$NIMBUS_TUS" | sed -E 's#^(https?://[^/]+).*#\1#')$loc ;;
      *) url=${NIMBUS_TUS%/}/$loc ;;
    esac
    off=0; mkdir -p "${state%/*}"; printf '%s\n' "$url" >"$state"
  fi
  while [ "$off" -lt "$size" ]; do
    len=$((size - off)); [ "$len" -le 8388608 ] || len=8388608
    # tail | head can end in SIGPIPE; only curl's own status counts.
    c=$(set +o pipefail; tail -c +$((off + 1)) "$local_file" | head -c "$len" | curl -sS -X PATCH -o /dev/null -w '%{http_code}' "${tusH[@]}" -H 'Content-Type: application/offset+octet-stream' -H "Upload-Offset: $off" -H 'Expect:' --data-binary @- "$url") || c=000
    [ "$c" = 204 ] || { terr=$c; return 1; }
    off=$((off + len))
  done
}
send_one() {
  local local_file remote size sha album meta tk url= off=0 state terr i fb
  local args
  IFS=$'\t' read -r local_file remote size sha album meta tk <<<"$1"
  state=${cfg%/*}/uploads/$(printf '%s\n%s\n%s%s' "$server" "$remote" "$sha" "${NIMBUS_VERB:+$tk}" | hashline)
  [ ! -f "$state" ] || url=$(cat "$state")
  for i in 1 2 3 4 5; do
    tus_try && break
    if [ "$i" = 5 ]; then printf 'failed %s: %s\n' "$remote" "$terr"; return 0; fi
    sleep "$i"
  done
  args=("s:uploadUrl=$url" "s:sha256=$sha")
  [ "$album" = - ] || args+=("s:album=$album")
  fb=$(jbody "${args[@]}")
  [ "$meta" = - ] || fb="${fb%\}},\"meta\":$meta}"
  if fapi POST /uploads/finish "$fb"; then rm -f "$state"; printf '%s %s (%s)\n' "${NIMBUS_VERB:-uploaded}" "$remote" "$size"
  else printf 'failed %s: %s\n' "$remote" "$(errmsg)"; fi
}
summary() {
  printf '%s uploaded, %s skipped, %s failed\n' "$nup" "$nskip" "$nfail"
  [ "$nfail" = 0 ] || exit 1
}

files_upload() {
  [ ${#pos[@]} -gt 0 ] || die "Usage: nimbus upload <paths...> [--to DIR] [--photos] [--album-per-folder] [--takeout] [-j N]" 2
  case ${onconflict:-rename} in rename | version) ;; *) die "--on-conflict is rename or version." 2 ;; esac
  if [ "${pos[0]}" = - ]; then # stdin: kept in a temporary file, uploaded like a file called NAME
    [ ${#pos[@]} -eq 1 ] || die "- must be the only path." 2
    [ -n "$lname" ] || die "upload - needs --name NAME." 2
    [ -z "$photos$takeout$albums" ] || die "--photos, --takeout and --album-per-folder don't work with stdin." 2
    case $lname in *$'\n'* | *$'\t'*) die "--name can't have a tab or a newline." 2 ;; esac
    stdin_name=$(cleanremote "$lname"); [ -n "$stdin_name" ] || die "upload - needs --name NAME." 2
    mkdir "$wd/stdin"; cat >"$wd/stdin/file"; pos=("$wd/stdin/file")
  fi
  [ -z "$photos" ] || [ -z "$to" ] || die "Use --photos or --to, not both." 2
  collect "$(cleanremote "$to")" "$photos" "$takeout" "$albums" "" "${pos[@]}" 3>&1 >"$wd/manifest"
  if [ -n "$stdin_name" ]; then # the file's remote name is NAME (it may have folders in it)
    awk -F'\t' -v OFS='\t' -v r="${to:+$(cleanremote "$to")/}$stdin_name" '{ $2 = r; print }' "$wd/manifest" >"$wd/m1"; mv "$wd/m1" "$wd/manifest"
  fi
  nup=0; nskip=0; nfail=0
  [ ! -s "$wd/manifest" ] || upload_all "$wd/manifest" 1 "$photos" "${onconflict:-rename}"
  summary
}

# fetch_to ID DEST SIZE [VERSION]: the original bytes (?download=1: a RAW's own file, not its preview), resumable with
# Range. A part file left from another version would splice two versions, so the result is checked against the served
# version's SHA-256 and started over on a mismatch.
fetch_to() {
  local id=$1 dest=$2 size=$3 vid=${4:-} part=$2.nimbus-part have u s i rc
  [ "$vid" != - ] || vid=
  mkdir -p "$(dirname "$dest")"
  if [ "$size" = 0 ]; then : >"$dest"; return 0; fi
  for i in 1 2 3 4; do
    have=0; [ ! -f "$part" ] || have=$(wc -c <"$part" | tr -d ' ')
    if [ "$have" -gt "$size" ]; then rm -f "$part"; have=0; fi
    fcall GET "/items/$id/preview?download=1${vid:+&v=$vid}"; u=$(jget url <"$body"); s=$(jget sha256 <"$body")
    if [ "$have" -lt "$size" ]; then
      rc=0; curl -fsSL ${have:+-C -} -o "$part" "$u" 2>/dev/null || rc=$?
      # The server ignored the range: start over.
      if [ "$rc" = 33 ]; then rm -f "$part"; curl -fsSL -o "$part" "$u" 2>/dev/null || rc=$?; fi
    fi
    if [ -f "$part" ] && [ "$(wc -c <"$part" | tr -d ' ')" = "$size" ]; then
      if [ -z "$s" ] || [ "$(hashline <"$part")" = "$s" ]; then mv -f "$part" "$dest"; return 0; fi
      rm -f "$part"
    fi
    sleep "$i"
  done
  return 1
}
files_download() {
  [ -n "${pos[0]:-}" ] || die "Usage: nimbus download <remote> [local]" 2
  local remote dest base id path kind size sha n failed=0
  remote=$(cleanremote "${pos[0]}"); mustresolve "$remote"
  if [ -n "$version" ]; then
    [ "$rkind" = file ] || die "Versions are for files." 2
    ver_load "$remote"; ver_pick "$version"; rsize=$psize
  fi
  if [ "$rkind" = file ]; then
    dest=$rname
    if [ -n "${pos[1]:-}" ]; then dest=${pos[1]}; [ ! -d "$dest" ] || dest=$dest/$rname; fi
    fetch_to "$rid" "$dest" "$rsize" "${pvid:-}" || die "couldn't download $dest"
    echo "downloaded $dest ($rsize)"; return
  fi
  base=${pos[1]:-${rname:-files}}
  mkdir -p "$base"
  tree_tsv "$rid" >"$wd/tree"
  while IFS=$'\t' read -r id path kind size sha vid; do
    if unsafe_path "$path"; then failed=$((failed + 1)); echo "failed $path: unsafe path from the server"; continue; fi
    dest=$base/$path
    if [ "$kind" = folder ]; then mkdir -p "$dest"; continue; fi
    if [ -f "$dest" ] && [ "$(wc -c <"$dest" | tr -d ' ')" = "$size" ]; then echo "skipped $dest"; continue; fi
    if fetch_to "$id" "$dest" "$size" "$vid"; then echo "downloaded $dest ($size)"; else failed=$((failed + 1)); echo "failed $dest: couldn't download"; fi
  done <"$wd/tree"
  [ "$failed" = 0 ] || exit 1
}

files_ls() {
  local remote cursor= base=/files
  remote=$(cleanremote "${pos[0]:-}"); mustresolve "$remote"
  if [ "$rkind" = file ]; then printf 'f\t%s\t%s\n' "$rsize" "$rname"; return; fi
  [ -z "$rid" ] || base=/folders/$rid
  : >"$wd/ls"
  while :; do
    fcall GET "$base?limit=1000${cursor:+&cursor=$(uri "$cursor")}"
    jrows items kind name size shortcut <"$body" >>"$wd/ls"
    cursor=$(jget nextCursor <"$body"); [ -n "$cursor" ] || break
  done
  LC_ALL=C sort -s -t$'\t' -k1,1r -k2,2 "$wd/ls" | while IFS=$'\t' read -r kind name size shortcut; do
    case $shortcut in true | True) continue ;; esac
    if [ "$kind" = folder ]; then printf 'd\t-\t%s/\n' "$name"; else printf 'f\t%s\t%s\n' "$size" "$name"; fi
  done
}

files_mkdir() {
  local p; p=$(cleanremote "${pos[0]:-}")
  [ -n "$p" ] || die "Usage: nimbus mkdir <remote>" 2
  fcall POST /uploads/folders "$(printf '{"parentId":null,"paths":[%s]}' "$(jbody "s:p=$p" | sed 's/^{"p": *//; s/}$//')")"
  [ -z "$(jget error <"$body")" ] || die "$(jget error <"$body")"
  echo "created /$p"
}

files_rm() {
  local p; p=$(cleanremote "${pos[0]:-}")
  [ -n "$p" ] || die "Usage: nimbus rm <remote>   (moves it to the trash)" 2
  mustresolve "$p"
  fcall POST /items/trash "{\"ids\":[\"$rid\"]}"
  echo "trashed /$p"
}

files_mv() {
  [ -n "${pos[0]:-}" ] && [ ${#pos[@]} -ge 2 ] || die "Usage: nimbus mv <src> <dst>" 2
  local src dst nid nname target pid pkind from pj=null
  src=$(cleanremote "${pos[0]}"); dst=$(cleanremote "${pos[1]}")
  [ -n "$src" ] || die "Usage: nimbus mv <src> <dst>" 2
  mustresolve "$src"; nid=$rid; nname=$rname
  up() { case $1 in */*) printf '%s' "${1%/*}" ;; esac; }
  # An existing folder takes the item in; otherwise dst names the new parent folder and name.
  if resolve "$dst" && [ "$rkind" = folder ]; then target=$dst/$nname; pid=$rid; pkind=folder
  else target=$dst; mustresolve "$(up "$dst")"; pid=$rid; pkind=$rkind; fi
  [ "$pkind" = folder ] || die "/$(up "$dst") is a file."
  if [ "${target##*/}" != "$nname" ]; then fcall PATCH "/items/$nid" "$(jbody "s:name=${target##*/}")"; fi
  mustresolve "$(up "$src")"; from=$rid
  if [ "$from" != "$pid" ]; then
    [ -z "$pid" ] || pj=\"$pid\"
    fcall POST /items/move "{\"ids\":[\"$nid\"],\"parentId\":$pj}"
  fi
  echo "moved /$src -> /$target"
}

# sync_one LOCALDIR REMOTEDIR EXCLUDES: the one-way mirror.
sync_one() {
  local remote root abs c ids full
  remote=$(cleanremote "$2")
  [ -n "$remote" ] || [ -n "$force" ] || [ -n "$rootok" ] || die "That would mirror into the whole of My files and trash everything else there. Name a folder, or add --force." 2
  [ -d "$1" ] || die "Not a folder: $1" 2
  abs=$(cd "$1" && pwd); root=${abs##*/}/
  ign_rules "$wd/rules" "$abs" "$3"
  collect "" "" "" "" 1 "$1" 3>&1 >"$wd/m0"
  awk -F'\t' -v OFS='\t' -v root="$root" '{ $2 = substr($2, length(root) + 1); print }' "$wd/m0" | ign_apply "$wd/rules" 2 0 >"$wd/manifest"
  hash_manifest "$wd/manifest" "$wd/h"
  awk -F'\t' '$4 == "-" { bad = 1 } END { exit bad }' "$wd/h" || die "Couldn't read some local files."
  : >"$wd/R"
  if resolve "$remote"; then
    [ "$rkind" = folder ] || die "/$remote is a file."
    tree_tsv "$rid" >"$wd/T" # a failed fetch exits here, never an empty remote
    ign_apply "$wd/rules" 2 3 <"$wd/T" >"$wd/R"
  fi
  awk -F'\t' -v OFS='\t' '{ print $2, $4, $3 }' "$wd/h" >"$wd/L"
  # U<TAB>rel: upload; T<TAB>id<TAB>path: trash (only the top of a removed tree).
  awk -F'\t' -v L="$wd/L" -v R="$wd/R" '
    BEGIN {
      while ((getline l < L) > 0) { split(l, a, "\t"); n++; ord[n] = a[1]; ls[a[1]] = a[2]; lz[a[1]] = a[3]; files[a[1]] = 1
        m = split(a[1], pp, "/"); acc = ""; for (i = 1; i < m; i++) { acc = (i > 1 ? acc "/" : "") pp[i]; dirs[acc] = 1 } }
      while ((getline l < R) > 0) { split(l, a, "\t"); rid[a[2]] = a[1]; rk[a[2]] = a[3]; rz[a[2]] = a[4]; rs[a[2]] = a[5]; paths[++k] = a[2] }
      for (i = 1; i <= n; i++) { r = ord[i]
        same = (r in rk) && rk[r] == "file" && ((rs[r] != "-" && rs[r] == ls[r]) || (rs[r] == "-" && rz[r] + 0 == lz[r] + 0))
        if (!same) print "U\t" r }
      for (i = 1; i <= k; i++) { p = paths[i]
        if ((rk[p] == "file" && !(p in files)) || (rk[p] != "file" && !(p in dirs))) gone[p] = 1 }
      for (p in gone) { top = 1; m = split(p, q, "/"); acc = ""
        for (i = 1; i < m; i++) { acc = (i > 1 ? acc "/" : "") q[i]; if (acc in gone) top = 0 }
        if (top) print "T\t" rid[p] "\t" p }
    }' >"$wd/diff"
  full() { printf '%s' "${remote:+$remote/}$1"; }
  if [ -n "$dryrun" ]; then
    LC_ALL=C sort "$wd/diff" | awk -F'\t' '$1 == "T" { print "T\t" $3 }' | while IFS=$'\t' read -r _ p; do echo "would trash /$(full "$p")"; done
    awk -F'\t' '$1 == "U" { print $2 }' "$wd/diff" | while IFS= read -r p; do echo "would upload /$(full "$p")"; done
    echo "dry run: $(grep -c '^U' "$wd/diff" || true) to upload, $(grep -c '^T' "$wd/diff" || true) to trash"
    return
  fi
  local ntrash=0
  LC_ALL=C sort -t$'\t' -k3,3 "$wd/diff" | awk -F'\t' '$1 == "T"' >"$wd/trash"
  rm -f "$wd"/t.*; split -l 1000 "$wd/trash" "$wd/t."
  for c in "$wd"/t.*; do
    [ -e "$c" ] || continue
    ids=$(awk -F'\t' '{ printf "%s\"%s\"", (NR > 1 ? "," : ""), $2 }' "$c")
    fcall POST /items/trash "{\"ids\":[$ids]}"
    awk -F'\t' '{ print $3 }' "$c" | while IFS= read -r p; do echo "trashed /$(full "$p")"; done
  done
  ntrash=$(wc -l <"$wd/trash" | tr -d ' ')
  # The files to send, with their full remote path.
  awk -F'\t' -v OFS='\t' -v remote="$remote" -v diff="$wd/diff" 'BEGIN { while ((getline l < diff) > 0) { split(l, a, "\t"); if (a[1] == "U") up[a[2]] = 1 } }
    $2 in up { $2 = (remote != "" ? remote "/" : "") $2; print }' "$wd/h" >"$wd/todo2"
  nup=0; nskip=0; nfail=0
  [ ! -s "$wd/todo2" ] || upload_all "$wd/todo2" 0 "" version
  echo "$nup uploaded, $ntrash trashed, $nfail failed"
  [ "$nfail" = 0 ] || exit 1
}

# ---- batch 2026-11: more file commands (CONTRACT.md "More file commands") ----
pvid=; pnum=; psize=; pkeep=; pcur=; vp=
isoz() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%S.000Z 2>/dev/null || date -u -r "$1" +%Y-%m-%dT%H:%M:%S.000Z; }
say() { printf '%s\n' "$1"; printf '%s\n' "$1" >>"$wd/runout"; } # a result line of a sync run (counted at the end)
dur_secs() { # dur_secs FLAG VALUE: 90m, 12h, 7d (a bare number is hours), in seconds
  local n u
  [[ $2 =~ ^([0-9]+)([mhd]?)$ ]] || die "$1 is like 90m, 12h or 7d." 2
  n=${BASH_REMATCH[1]}; u=${BASH_REMATCH[2]}
  case $u in m) echo $((n * 60)) ;; d) echo $((n * 86400)) ;; *) echo $((n * 3600)) ;; esac
}
confirm() { # confirm "Delete 3 item(s) for good? [y/N] ": asks on a terminal, else needs --yes
  local a=
  [ -n "$yes" ] && return 0
  [ -t 0 ] || die "Add --yes to do this without a prompt." 2
  printf '%s' "$1" >&2; read -r a || a=
  case $a in y | Y | yes | YES | Yes) ;; *) echo "Nothing was changed." >&2; exit 1 ;; esac
}
mkpass() { # --password alone makes one up: 12 random bytes as 16 base64url characters
  [ -n "$pw" ] && return 0
  pw=$(head -c 12 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')
  echo "Password: $pw  (send it another way)" >&2
}
ids_json() { awk -F'\t' '{ printf "%s\"%s\"", (NR > 1 ? "," : ""), $1 }'; } # first column as the inside of a JSON array
need_args() { [ ${#pos[@]} -ge "$1" ] && [ ${#pos[@]} -le "$2" ] || die "$3" 2; }

# ---- link ----
files_link() {
  case ${pos[0]:-} in list) link_list; return ;; revoke) link_revoke; return ;; log) link_log; return ;; esac
  need_args 1 1 "Usage: nimbus link REMOTE [--name L] [--password[=PW]] [--expires D] [--no-download] [--request]"
  local p lid secs= args=() tok
  p=$(cleanremote "${pos[0]}"); [ -n "$p" ] || die "Name a file or folder to link." 2
  [ -z "$expires" ] || secs=$(dur_secs --expires "$expires")
  mustresolve "$p"
  [ -z "$pw_set" ] || mkpass
  [ -z "$lname" ] || args+=("s:name=$lname")
  [ -z "$pw_set" ] || args+=("s:password=$pw")
  [ -z "$request" ] || args+=("b:request=true")
  fcall POST "/items/$rid/links" "$(jbody ${args[@]+"${args[@]}"})"
  lid=$(jget id <"$body")
  if [ -n "$expires" ] || [ -n "$nodl" ]; then
    args=()
    [ -z "$expires" ] || args+=("s:expiresAt=$(isoz $(($(date +%s) + secs)))")
    [ -z "$nodl" ] || args+=("b:allowDownload=false")
    if ! fapi PATCH "/links/$lid" "$(jbody "${args[@]}")"; then
      p=$(errmsg); fapi DELETE "/links/$lid" || true
      die "$p"
    fi
  fi
  fcall GET "/items/$rid/shares"
  tok=$(jr links id token <"$body" | awk -F'\t' -v id="$lid" '$1 == id { print $2 }')
  [ -n "$tok" ] || die "The link was made, but the server doesn't list it."
  echo "$server/s/$tok"
}
link_list() {
  need_args 2 2 "Usage: nimbus link list REMOTE [--json]"
  local p; p=$(cleanremote "${pos[1]}"); mustresolve "$p"
  fcall GET "/items/$rid/shares"
  if [ -n "$asjson" ]; then jpretty links <"$body"; return; fi
  jr links id token viewCount downloadCount expiresAt allowView allowDownload allowUpload hasPassword name <"$body" | S=$server LC_ALL=C awk -F'\t' "$AWKLIB"'
    { f = ""
      if ($6 == "true") f = f ",view"; if ($7 == "true") f = f ",download"; if ($8 == "true") f = f ",upload"; if ($9 == "true") f = f ",password"
      f = (f == "") ? "-" : substr(f, 2)
      print $1 "\t" ENVIRON["S"] "/s/" $2 "\t" ($3 == "\\N" ? 0 : $3) "\t" ($4 == "\\N" ? 0 : $4) "\t" ($5 == "\\N" ? "never" : $5) "\t" f "\t" ($10 == "\\N" ? "" : unesc($10)) }'
}
link_revoke() {
  need_args 2 2 "Usage: nimbus link revoke ID|URL"
  local a=${pos[1]} tok= lid= cursor= id
  case $a in
    *"/s/"*) tok=${a##*/s/}; tok=${tok%%[/?#]*} ;;
    *) if [[ $a =~ ^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$ ]]; then lid=$a; else tok=$a; fi ;;
  esac
  if [ -z "$lid" ]; then # a link's address: walk what I share and look for it
    : >"$wd/ids"
    while :; do
      fcall GET "/shared?by=me&limit=1000${cursor:+&cursor=$(uri "$cursor")}"
      jr items id hasLink <"$body" | awk -F'\t' '$2 == "true" { print $1 }' >>"$wd/ids"
      cursor=$(jget nextCursor <"$body"); [ -n "$cursor" ] || break
    done
    while IFS= read -r id; do
      fcall GET "/items/$id/shares"
      lid=$(jr links id token <"$body" | awk -F'\t' -v t="$tok" '$2 == t { print $1 }' | head -n 1) || true
      [ -z "$lid" ] || break
    done <"$wd/ids"
    [ -n "$lid" ] || die "No link of yours has that address."
  fi
  fcall DELETE "/links/$(uri "$lid")"
  echo "revoked $lid"
}
link_log() {
  need_args 2 2 "Usage: nimbus link log ID [--limit N]"
  local n=${limit:-20}
  case $n in '' | *[!0-9]* | 0) die "--limit is a number from 1 to 500." 2 ;; esac
  [ "$n" -le 500 ] || n=500
  fcall GET "/links/$(uri "${pos[1]}")/events?limit=$n"
  jr events at kind ip detail <"$body" | LC_ALL=C awk -F'\t' "$AWKLIB"'{ print $1 "\t" $2 "\t" ($3 == "\\N" ? "-" : $3) "\t" ($4 == "\\N" ? "" : unesc($4)) }'
}

# ---- find ----
files_find() {
  need_args 0 99999 "Usage: nimbus find [QUERY] [--type T] [--modified W] [--in WHERE] [--tag NAME] [--snippet] [--json]"
  local q="${pos[*]:-}" qs=limit=1000 w tid= cursor= n=0 list= f
  if [ -n "$ftype" ]; then case " folder image video doc pdf audio code archive other " in *" $ftype "*) ;; *) die "--type is one of: folder, image, video, doc, pdf, audio, code, archive, other." 2 ;; esac; fi
  if [ -n "$fmodified" ]; then case " today week month year " in *" $fmodified "*) ;; *) die "--modified is one of: today, week, month, year." 2 ;; esac; fi
  if [ -n "$infile" ]; then
    for w in ${infile//,/ }; do case $w in name | text | speech | picture | comments) ;; *) die "--in is a comma list of: name, text, speech, picture, comments." 2 ;; esac; done
  fi
  [ -n "$q" ] || [ -n "$ftype" ] || [ -n "$fmodified" ] || [ -n "$ftag" ] || die "Give a search word or a filter (--type, --modified, --tag)." 2
  if [ -n "$ftag" ]; then
    fcall GET /tags
    tid=$(jr tags id name <"$body" | T=$ftag LC_ALL=C awk -F'\t' "$AWKLIB"'BEGIN { t = tolower(ENVIRON["T"]) } tolower(unesc($2)) == t { print $1 }' | head -n 1) || true
    [ -n "$tid" ] || die "No tag named $ftag."
  fi
  [ -z "$q" ] || qs="$qs&q=$(uri "$q")"
  [ -z "$ftype" ] || qs="$qs&type=$ftype"
  [ -z "$fmodified" ] || qs="$qs&modified=$fmodified"
  [ -z "$infile" ] || qs="$qs&found=$(uri "$infile")"
  [ -z "$tid" ] || qs="$qs&tag=$(uri "$tid")"
  while :; do
    fcall GET "/search?$qs${cursor:+&cursor=$(uri "$cursor")}"
    n=$((n + 1)); f=$wd/pg.$(printf %05d $n); cp "$body" "$f"; list="$list $f"
    if [ -z "$asjson" ]; then
      jr items kind size path owner name snippet <"$body" | SNIP=$snippet LC_ALL=C awk -F'\t' "$AWKLIB"'
        { p = ($3 != "\\N") ? unesc($3) : "shared:" unesc($4) "/" unesc($5)
          if ($1 == "folder") print "d\t-\t" p "/"; else print "f\t" $2 "\t" p
          if (ENVIRON["SNIP"] != "" && $6 != "\\N") { s = unesc($6); gsub(/[\001\002]/, "", s); gsub(/\n/, " ", s); print "\t" s } }'
    fi
    cursor=$(jget nextCursor <"$body"); [ -n "$cursor" ] || break
  done
  # shellcheck disable=SC2086
  [ -z "$asjson" ] || jmerge items $list
}

# ---- trash ----
# trash_load: every page of GET /trash into $wd/trash.tsv: id, kind, size, trashedAt, path (trashedFrom, else the name).
trash_load() {
  local cursor= n=0 f; list=
  : >"$wd/trash.raw"
  while :; do
    fcall GET "/trash?limit=1000${cursor:+&cursor=$(uri "$cursor")}"
    n=$((n + 1)); f=$wd/tp.$(printf %05d $n); cp "$body" "$f"; list="$list $f"
    jr items id kind size trashedAt trashedFrom name <"$body" >>"$wd/trash.raw"
    cursor=$(jget nextCursor <"$body"); [ -n "$cursor" ] || break
  done
  LC_ALL=C awk -F'\t' -v OFS='\t' "$AWKLIB"'{ print $1, $2, $3, $4, unesc($5 == "\\N" ? $6 : $5) }' "$wd/trash.raw" >"$wd/trash.tsv"
}
# trash_pick TARGET...: the rows of trash.tsv they name, in the list's order, into $wd/sel. A miss exits 1, a path in the
# trash more than once exits 2 (nothing has been changed yet).
trash_pick() {
  local t p
  : >"$wd/targets"
  for t in "$@"; do
    if [[ $t =~ ^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$ ]]; then printf 'id\t%s\t%s\n' "$t" "$t" >>"$wd/targets"
    else p=$(cleanremote "$t"); [ -n "$p" ] || die "Name what to take out of the trash." 2; printf 'path\t%s\t%s\n' "$p" "$t" >>"$wd/targets"; fi
  done
  TR=$wd/trash.tsv TG=$wd/targets LC_ALL=C awk -F'\t' "$AWKLIB"'
    BEGIN {
      while ((getline l < ENVIRON["TR"]) > 0) { split(l, a, "\t"); n++; id[n] = a[1]; at[n] = a[4]; pth[n] = a[5]; row[n] = l }
      while ((getline l < ENVIRON["TG"]) > 0) {
        split(l, a, "\t"); c = 0; m = 0
        for (i = 1; i <= n; i++) if ((a[1] == "id") ? (id[i] == a[2]) : (tolower(pth[i]) == tolower(a[2]))) { c++; m = i }
        if (c == 0) { print "nimbus: Not in the trash: " a[3] > "/dev/stderr"; exit 1 }
        if (c > 1) {
          print a[3] " is in the trash " c " times:" > "/dev/stderr"
          for (i = 1; i <= n; i++) if (tolower(pth[i]) == tolower(a[2])) print id[i] "\t" at[i] > "/dev/stderr"
          exit 2
        }
        pick[m] = 1
      }
      for (i = 1; i <= n; i++) if (i in pick) print row[i]
    }' </dev/null >"$wd/sel" || exit $?
}
files_trash() {
  local sub=${pos[0]:-list} t secs c
  case $sub in
    list) trash_list ;;
    restore)
      [ ${#pos[@]} -ge 2 ] || [ -n "$all" ] || [ -n "$since" ] || die "Usage: nimbus trash restore TARGET... | --all | --since D" 2
      trash_load
      if [ -n "$all" ]; then cp "$wd/trash.tsv" "$wd/sel"
      elif [ -n "$since" ]; then
        secs=$(dur_secs --since "$since")
        c=$(isoz $(($(date +%s) - secs)))
        C=$c awk -F'\t' '$4 >= ENVIRON["C"]' "$wd/trash.tsv" >"$wd/sel"
      else trash_pick "${pos[@]:1}"; fi
      trash_apply POST /items/restore restored ;;
    rm)
      [ ${#pos[@]} -ge 2 ] || die "Usage: nimbus trash rm TARGET... [--yes]" 2
      trash_load; trash_pick "${pos[@]:1}"
      confirm "Delete $(wc -l <"$wd/sel" | tr -d ' ') item(s) for good? [y/N] "
      trash_apply POST /items/delete deleted ;;
    empty)
      need_args 1 1 "Usage: nimbus trash empty [--yes]"
      trash_load
      c=$(wc -l <"$wd/trash.tsv" | tr -d ' ')
      if [ "$c" = 0 ]; then echo "The trash is empty."; return; fi
      confirm "Delete everything in the trash ($c items) for good? [y/N] "
      fcall POST /trash/empty '{}'
      echo "emptied the trash ($c items)" ;;
    *) die "Usage: nimbus trash [list] | restore TARGET... | rm TARGET... | empty" 2 ;;
  esac
}
trash_list() {
  need_args 0 1 "Usage: nimbus trash list [-b] [--json]"
  trash_load
  # shellcheck disable=SC2086
  if [ -n "$asjson" ]; then jmerge items $list; return; fi
  RAW=$bytes LC_ALL=C awk -F'\t' "$AWKLIB"'{ d = ($2 == "folder"); print $1 "\t" (d ? "d" : "f") "\t" (d ? "-" : (ENVIRON["RAW"] != "" ? $3 : hb($3))) "\t" $4 "\t" $5 (d ? "/" : "") }' "$wd/trash.tsv"
}
# trash_apply METHOD PATH VERB: sends $wd/sel's ids in chunks of 1000, then prints "VERB /PATH" for each
trash_apply() {
  local c
  [ -s "$wd/sel" ] || return 0
  rm -f "$wd"/ta.*; split -l 1000 "$wd/sel" "$wd/ta."
  for c in "$wd"/ta.*; do
    fapi "$1" "$2" "{\"ids\":[$(ids_json <"$c")]}" || die "$(errmsg)"
    awk -F'\t' -v v="$3" '{ print v " /" $5 }' "$c"
  done
}

# ---- versions ----
# ver_load REMOTE: resolves the file (rid, vp) and fills $wd/ver.tsv: id, number, size, createdAt, uploadedBy, keep, current, note
ver_load() {
  vp=$(cleanremote "$1"); [ -n "$vp" ] || die "Name a file." 2
  mustresolve "$vp"
  [ "$rkind" = file ] || die "Versions are for files." 2
  fcall GET "/items/$rid/versions"
  jr versions id number size createdAt uploadedBy keep current note <"$body" >"$wd/ver.tsv"
}
# ver_pick REF (3, v3 or a version id): pvid, pnum, psize, pkeep, pcur
ver_pick() {
  local row
  row=$(R=$1 LC_ALL=C awk -F'\t' 'BEGIN { r = ENVIRON["R"]; num = (r ~ /^[vV]?[0-9]+$/); sub(/^[vV]/, "", r) }
    (num && $2 + 0 == r + 0) || (!num && $1 == r) { print $1 "\t" $2 "\t" $3 "\t" $6 "\t" $7; exit }' "$wd/ver.tsv")
  [ -n "$row" ] || die "/$vp has no version $1."
  IFS=$'\t' read -r pvid pnum psize pkeep pcur <<<"$row"
}
files_versions() {
  local sub=${pos[0]:-} rem
  case $sub in
    restore | keep | note | rm | prune) ;;
    *) need_args 1 1 "Usage: nimbus versions REMOTE [--json] | restore|keep|note|rm REMOTE REF | prune REMOTE"
       ver_load "${pos[0]}"
       if [ -n "$asjson" ]; then jpretty versions <"$body"; return; fi
       LC_ALL=C awk -F'\t' "$AWKLIB"'{ fl = ($7 == "true") ? (($6 == "true") ? "current,keep" : "current") : (($6 == "true") ? "keep" : "-")
         print "v" $2 "\t" $1 "\t" $3 "\t" $4 "\t" ($5 == "\\N" ? "-" : unesc($5)) "\t" fl "\t" ($8 == "\\N" ? "" : unesc($8)) }' "$wd/ver.tsv"
       return ;;
  esac
  rem=${pos[1]:-}
  case $sub in
    prune)
      need_args 2 2 "Usage: nimbus versions prune REMOTE [--yes]"
      ver_load "$rem"
      confirm "Delete every older version of /$vp except kept ones? [y/N] "
      fcall DELETE "/items/$rid/versions"
      echo "deleted $(jget count <"$body") older versions" ;;
    note)
      need_args 4 4 "Usage: nimbus versions note REMOTE REF \"TEXT\""
      ver_load "$rem"; ver_pick "${pos[2]}"
      fcall PATCH "/versions/$pvid" "$(jbody "s:note=${pos[3]}")"
      echo "noted v$pnum" ;;
    *)
      need_args 3 3 "Usage: nimbus versions $sub REMOTE REF"
      ver_load "$rem"; ver_pick "${pos[2]}"
      case $sub in
        restore) fcall POST "/versions/$pvid/current" '{}'; echo "restored /$vp to v$pnum" ;;
        keep) if [ -n "$off" ]; then fcall PATCH "/versions/$pvid" '{"keep":false}'; echo "unkept v$pnum"; else fcall PATCH "/versions/$pvid" '{"keep":true}'; echo "kept v$pnum"; fi ;;
        rm) confirm "Delete v$pnum of /$vp for good? [y/N] "; fcall DELETE "/versions/$pvid"; echo "deleted v$pnum" ;;
      esac ;;
  esac
}

# ---- du, quota, cat ----
files_du() {
  need_args 0 1 "Usage: nimbus du [REMOTE] [-b] [--json]"
  local p; p=$(cleanremote "${pos[0]:-}"); mustresolve "$p"
  [ "$rkind" = folder ] || die "du works on folders." 2
  fcall GET "/storage${rid:+?folder=$rid}"
  if [ -n "$asjson" ]; then jpretty <"$body"; return; fi
  jr folder.items size name kind <"$body" | LC_ALL=C awk -F'\t' "$AWKLIB"'{ print $1 "\t" unesc($2) ($3 == "folder" ? "/" : "") }' | LC_ALL=C sort -t "$(printf '\t')" -k1,1nr -k2,2 >"$wd/du"
  jgp folder.bytes <"$body" | awk '{ print $1 "\ttotal" }' >>"$wd/du"
  RAW=$bytes LC_ALL=C awk -F'\t' "$AWKLIB"'{ print (ENVIRON["RAW"] != "" ? $1 : hb($1)) "\t" $2 }' "$wd/du"
}
files_quota() {
  need_args 0 0 "Usage: nimbus quota [-b] [--json]"
  fcall GET /storage
  if [ -n "$asjson" ]; then jpretty usage <"$body"; return; fi
  jr usage used quota images videos docs other vault extra transfers registry registryQuota <"$body" | RAW=$bytes LC_ALL=C awk -F'\t' "$AWKLIB"'
    function s(v) { return (ENVIRON["RAW"] != "") ? v : hb(v) }
    { q = ($2 == "\\N") ? 0 : $2
      if (q > 0) print "used " s($1) " of " s(q) " (" int($1 * 100 / q) "%)"; else print "used " s($1) " (no limit)"
      print "images\t" s($3); print "videos\t" s($4); print "docs\t" s($5); print "other\t" s($6); print "vault\t" s($7)
      print "versions and trash\t" s($8); print "transfers\t" s($9)
      if ($11 != "\\N" || $10 + 0 > 0) print "registry\t" s($10) ($11 != "\\N" ? " of " s($11) : "") }'
}
files_cat() {
  need_args 1 1 "Usage: nimbus cat REMOTE [--version REF]"
  local p u v=; p=$(cleanremote "${pos[0]}"); mustresolve "$p"
  [ "$rkind" = file ] || die "cat works on files." 2
  if [ -n "$version" ]; then ver_load "$p"; ver_pick "$version"; v=$pvid; fi
  fcall GET "/items/$rid/preview?download=1${v:+&v=$v}"
  u=$(jget url <"$body")
  curl -fsSL "$u" || die "couldn't read /$p"
}

# ---- transfer ----
files_transfer() {
  case ${pos[0]:-} in
    list)
      need_args 1 1 "Usage: nimbus transfer list [--json]"
      fcall GET /transfers
      if [ -n "$asjson" ]; then jpretty transfers <"$body"; return; fi
      jr transfers id status fileCount bytes downloads expiresAt title <"$body" | LC_ALL=C awk -F'\t' "$AWKLIB"'{ print $1 "\t" $2 "\t" $3 "\t" $4 "\t" $5 "\t" $6 "\t" ($7 == "\\N" ? "" : unesc($7)) }'
      return ;;
    revoke) need_args 2 2 "Usage: nimbus transfer revoke ID"; fcall POST "/transfers/$(uri "${pos[1]}")/revoke" '{}'; echo "revoked ${pos[1]}"; return ;;
    log)
      need_args 2 2 "Usage: nimbus transfer log ID"
      fcall GET "/transfers/$(uri "${pos[1]}")"
      jr events at who kind ip detail <"$body" | LC_ALL=C awk -F'\t' "$AWKLIB"'{ print $1 "\t" unesc($2) "\t" $3 "\t" ($4 == "\\N" ? "-" : $4) "\t" ($5 == "\\N" ? "" : unesc($5)) }'
      return ;;
  esac
  need_args 1 99999 "Usage: nimbus transfer PATH... [--remote] [--to EMAIL] [--link] [--days N] [--password[=PW]] [--downloads N] [--title T] [--message M]"
  [ -n "$to" ] || [ -n "$linkf" ] || die "Give --to EMAIL and/or --link." 2
  local mx dd a p ids= tid args=() lf rp sz sh al mt tk failed=0 lt
  case $dlimit in '' | [0-9]*) ;; *) die "--downloads is a number." 2 ;; esac
  case $days in '' | [0-9]*) ;; *) die "--days is a number." 2 ;; esac
  fcall GET /transfers
  [ "$(jgp options.enabled <"$body")" = true ] || die "Transfers are off on this server."
  [ -z "$to" ] || [ "$(jgp options.email <"$body")" = true ] || die "This server can't send email; use --link."
  mx=$(jgp options.maxDays <"$body"); mx=${mx:-7}
  if [ -n "$days" ]; then dd=$days; [ "$dd" -le "$mx" ] || die "This server keeps transfers up to $mx days." 2
  else dd=$mx; [ "$dd" -le 7 ] || dd=7; fi
  [ -z "$pw_set" ] || mkpass
  : >"$wd/manifest"
  if [ -n "$isremote" ]; then
    for a in "${pos[@]}"; do
      p=$(cleanremote "$a"); [ -n "$p" ] || die "Name a file or folder in My files." 2
      mustresolve "$p"; ids=${ids:+$ids,}$rid
    done
  else collect "" "" "" "" "" "${pos[@]}" 3>&1 >"$wd/manifest"; fi
  args=("a:nodeIds=$ids" "j:days=$dd")
  [ -z "$ttitle" ] || args+=("s:title=$ttitle")
  [ -z "$tmsg" ] || args+=("s:message=$tmsg")
  [ -z "$pw_set" ] || args+=("s:password=$pw")
  [ -z "$dlimit" ] || args+=("j:downloadLimit=$dlimit")
  [ -z "$to" ] || args+=("a:emails=$to")
  [ -z "$linkf" ] || args+=("b:link=true")
  fcall POST /transfers "$(jbody "${args[@]}")"
  tid=$(jget id <"$body")
  if [ -s "$wd/manifest" ]; then
    hash_manifest "$wd/manifest" "$wd/h"
    awk -F'\t' '$4 == "-" { print "failed " $2 ": couldn'"'"'t read the file" }' "$wd/h" >"$wd/out"
    [ ! -s "$wd/out" ] || failed=1
    : >"$wd/todo"
    while IFS=$'\t' read -r lf rp sz sh al mt && [ "$failed" = 0 ]; do
      fapi POST "/transfers/$tid/files" "$(jbody "s:name=${rp##*/}" "j:size=$sz")" || { echo "failed $rp: $(errmsg)" >>"$wd/out"; failed=1; break; }
      tk=$(jget token <"$body")
      printf '%s\t%s\t%s\t%s\t-\t-\t%s\n' "$lf" "$rp" "$sz" "$sh" "$tk" >>"$wd/todo"
    done <"$wd/h"
    if [ "$failed" = 0 ]; then
      tus=$(curl -sS "$server/api/v1/instance" | jget tusUrl)
      [ -n "$tus" ] || die "Cannot reach $server"
      export NIMBUS_TUS=$tus NIMBUS_CONFLICT= NIMBUS_TOKEN=$token NIMBUS_SERVER=$server NIMBUS_VERB=added
      while IFS= read -r a; do
        send_one "$a" >>"$wd/out"
        ! grep -q '^failed ' "$wd/out" || break
      done <"$wd/todo"
    fi
    cat "$wd/out"
    if grep -q '^failed ' "$wd/out"; then fapi POST "/transfers/$tid/revoke" '{}' || true; exit 1; fi
  fi
  fcall POST "/transfers/$tid/finalise" '{}'
  lt=$(jgp transfer.linkToken <"$body")
  [ -z "$lt" ] || echo "$server/t/$lt"
  [ -z "$to" ] || echo "Emailed ${to//,/, }." >&2
}

# ---- sync: ignores (CONTRACT.md "Ignoring") ----
BUILTIN_IGN=$'.DS_Store\nThumbs.db\ndesktop.ini\n*.nimbus-part\n~$*\n.~lock.*#\n*.swp\n.nimbus-sync-trash/'
IFS= read -r -d '' RULES_AWK <<'AWKEOF' || true
{ l = $0; sub(/\r$/, "", l); sub(/^[ \t]+/, "", l); sub(/[ \t]+$/, "", l)
  if (l == "" || substr(l, 1, 1) == "#") next
  neg = 0; if (substr(l, 1, 1) == "!") { neg = 1; l = substr(l, 2) }
  dir = 0; if (l ~ /\/$/) { dir = 1; sub(/\/+$/, "", l) }
  anc = 0; if (l ~ /^\//) { anc = 1; sub(/^\/+/, "", l) }
  if (index(l, "/") > 0) anc = 1
  if (l == "") next
  print neg "\t" dir "\t" anc "\t" glob2re(l) }
AWKEOF
ign_rules() { # ign_rules OUT LOCALDIR EXCLUDES: the rule table, built-ins first, then .nimbusignore, then the excludes
  {
    printf '%s\n' "$BUILTIN_IGN"
    if [ -f "$2/.nimbusignore" ]; then cat "$2/.nimbusignore"; echo; fi
    printf '%s\n' "$3" | tr ',' '\n'
  } | LC_ALL=C awk "$AWKLIB$RULES_AWK" >"$1"
}
ign_apply() { # ign_apply RULES PC KC: stdin without the ignored lines; the path is column PC, the kind (file|folder|d) column KC (0: a file)
  RULES=$1 PC=$2 KC=$3 LC_ALL=C awk -F'\t' "$AWKLIB"'BEGIN { ign_load(ENVIRON["RULES"]); pc = ENVIRON["PC"] + 0; kc = ENVIRON["KC"] + 0 }
    { k = kc ? $kc : "file"; if (!ign_path($pc, k == "folder" || k == "d")) print }'
}
# A path from the server that could leave the folder it is written into.
unsafe_path() { # P: 0 (true) when unsafe
  local s IFS=/
  case $1 in '' | /* | *\\* | [A-Za-z]:*) return 0 ;; esac
  [[ $1 =~ [[:cntrl:]] ]] && return 0
  set -f
  for s in $1; do case $s in '' | . | ..) set +f; return 0 ;; esac; done
  set +f
  case $1 in */) return 0 ;; esac
  return 1
}

# ---- sync: the rules (a port of SyncRules.kt) ----
IFS= read -r -d '' PLAN_AWK <<'AWKEOF' || true
function rd(f, st, kd,   l, a) { while ((getline l < f) > 0) { split(l, a, "\t"); st[a[1]] = a[3]; kd[a[1]] = a[2] } close(f) }
BEGIN {
  FS = "\t"; two = ENVIRON["NB_TWO"] + 0; dev = ENVIRON["NB_DEV"]
  rd(ENVIRON["NB_L"], ls, lk); rd(ENVIRON["NB_R"], rs, rk); rd(ENVIRON["NB_B"], bs, bk)
  while ((getline l < ENVIRON["NB_BRK"]) > 0) brk[l] = 1
  for (p in lk) tk[tolower(p)] = 1
  for (p in rk) tk[tolower(p)] = 1
  while ((getline p < ENVIRON["NB_SORTED"]) > 0) {
    hl = (p in lk); hr = (p in rk); hbs = (p in bk)
    if (hl && hr && lk[p] != rk[p]) { print p "\tCLASH\t-\t" lk[p] "\t" rk[p] "\t" (hbs ? bk[p] : "-"); continue }
    if (two && (p in brk) && hr) kind = "DOWNLOAD"; else kind = decide(hl, ls[p], hr, rs[p], hbs, bs[p], two)
    if (kind == "NOOP") continue
    cp = "-"; if (kind == "CONFLICT") { cp = cpath(p, dev); tk[tolower(cp)] = 1 }
    print p "\t" kind "\t" cp "\t" (hl ? lk[p] : "-") "\t" (hr ? rk[p] : "-") "\t" (hbs ? bk[p] : "-")
  }
}
AWKEOF
IFS= read -r -d '' COLLAPSE_AWK <<'AWKEOF' || true
function depth(p,   t) { return split(p, t, "/") }
function block(p, x) { while (match(p, /\/[^\/]*$/)) { p = substr(p, 1, RSTART - 1); B[x, p] = 1 } }
function covered(p, x) { while (match(p, /\/[^\/]*$/)) { p = substr(p, 1, RSTART - 1); if ((x, p) in eff) return 1 } return 0 }
BEGIN {
  FS = "\t"; n = 0; maxd = 0
  while ((getline l < ENVIRON["NB_IN"]) > 0) {
    split(l, a, "\t"); n++; P[n] = a[1]; K[n] = a[2]; C[n] = a[3]; LK[n] = a[4]; RK[n] = a[5]; BK[n] = a[6]
    fld[n] = (LK[n] == "folder" || (LK[n] == "-" && (RK[n] == "folder" || (RK[n] == "-" && BK[n] == "folder"))))
    d = depth(P[n]); bucket[d] = bucket[d] " " n; if (d > maxd) maxd = d
  }
  for (i = 1; i <= n; i++) {
    if (K[i] != "DELETE_REMOTE" && K[i] != "FORGET") block(P[i], "R")
    if (K[i] != "DELETE_LOCAL" && K[i] != "FORGET") block(P[i], "L")
  }
  for (dd = maxd; dd >= 1; dd--) {
    m = split(bucket[dd], ids, " ")
    for (j = 1; j <= m; j++) {
      i = ids[j]
      if (!fld[i]) continue
      if (K[i] == "DELETE_REMOTE" && ("R", P[i]) in B) { K[i] = "DOWNLOAD"; block(P[i], "R"); block(P[i], "L") }
      else if (K[i] == "DELETE_LOCAL" && ("L", P[i]) in B) { K[i] = "UPLOAD"; block(P[i], "R"); block(P[i], "L") }
    }
  }
  for (i = 1; i <= n; i++) if (fld[i]) { if (K[i] == "DELETE_REMOTE") eff["R", P[i]] = 1; else if (K[i] == "DELETE_LOCAL") eff["L", P[i]] = 1 }
  for (i = 1; i <= n; i++) {
    k = K[i]
    if (k == "DELETE_REMOTE") k = covered(P[i], "R") ? "COVERED" : "TRASH"
    else if (k == "DELETE_LOCAL") k = covered(P[i], "L") ? "COVERED" : "REMOVE"
    print P[i] "\t" k "\t" C[i] "\t" LK[i] "\t" RK[i] "\t" BK[i]
  }
}
AWKEOF
IFS= read -r -d '' ENRICH_AWK <<'AWKEOF' || true
BEGIN {
  FS = "\t"; OFS = "\t"
  while ((getline l < ENVIRON["NB_L"]) > 0) { split(l, a, "\t"); ls[a[1]] = a[3]; lz[a[1]] = a[4]; lm[a[1]] = a[5] }
  while ((getline l < ENVIRON["NB_R"]) > 0) { split(l, a, "\t"); ri[a[1]] = a[4]; rz[a[1]] = a[5]; rv[a[1]] = a[6] }
  while ((getline l < ENVIRON["NB_IN"]) > 0) {
    split(l, a, "\t"); p = a[1]
    kd = (a[4] != "-") ? a[4] : ((a[5] != "-") ? a[5] : a[6])
    print a[2], p, kd, a[3], (p in ls ? ls[p] : "-"), (p in lz ? lz[p] : "-"), (p in lm ? lm[p] : "-"), (p in ri ? ri[p] : "-"), (p in rz ? rz[p] : "-"), (p in rv ? rv[p] : "-")
  }
}
AWKEOF
# sr_plan L R B BROKEN DEVICE TWOWAY(1|0): path, KIND, conflict path, kinds on L, R and B. Files hold path, kind, stamp, ...
sr_plan() {
  cut -f1 "$1" "$2" "$3" | LC_ALL=C sort -u >"$wd/sorted"
  NB_L=$1 NB_R=$2 NB_B=$3 NB_BRK=$4 NB_DEV=$5 NB_TWO=$6 NB_SORTED=$wd/sorted LC_ALL=C awk "$AWKLIB$PLAN_AWK" </dev/null
}
sr_collapse() { NB_IN=$1 LC_ALL=C awk "$AWKLIB$COLLAPSE_AWK" </dev/null; }
sr_enrich() { NB_IN=$1 NB_L=$2 NB_R=$3 LC_ALL=C awk "$ENRICH_AWK" </dev/null; }

rules_cmd() { # the hidden "nimbus.sh __rules ..." the SyncRulesTest table runs through (see test/sh-sync-rules.sh)
  local sub=${pos[0]:-} f n
  case $sub in
    decide) # LOCAL REMOTE BASE TWOWAY; "-" is missing
      NB_L=${pos[1]} NB_R=${pos[2]} NB_B=${pos[3]} NB_T=${pos[4]} LC_ALL=C awk "$AWKLIB"'BEGIN { print decide(ENVIRON["NB_L"] != "-", ENVIRON["NB_L"], ENVIRON["NB_R"] != "-", ENVIRON["NB_R"], ENVIRON["NB_B"] != "-", ENVIRON["NB_B"], ENVIRON["NB_T"] == "true") }' </dev/null ;;
    conflict) # PATH DEVICE [TAKEN...]
      : >"$wd/taken"
      if [ ${#pos[@]} -gt 3 ]; then for f in "${pos[@]:3}"; do printf '%s\n' "$f" >>"$wd/taken"; done; fi
      NB_P=${pos[1]} NB_D=${pos[2]} TK=$wd/taken LC_ALL=C awk "$AWKLIB"'BEGIN { while ((getline l < ENVIRON["TK"]) > 0) tk[tolower(l)] = 1; print cpath(ENVIRON["NB_P"], ENVIRON["NB_D"]) }' </dev/null ;;
    plan) # DEVICE TWOWAY(true|false); stdin: L|R|B|X, TAB, path, TAB, stamp [, TAB, kind]. Prints path, KIND [, conflict path].
      : >"$wd/L"; : >"$wd/R"; : >"$wd/B"; : >"$wd/brk"
      LC_ALL=C awk -F'\t' -v d="$wd" '{ k = ($4 == "" ? "file" : $4); if ($1 == "X") print $2 >> (d "/brk"); else print $2 "\t" k "\t" $3 >> (d "/" $1) }'
      n=0; [ "${pos[2]}" != true ] || n=1
      sr_plan "$wd/L" "$wd/R" "$wd/B" "$wd/brk" "${pos[1]}" "$n" | awk -F'\t' '{ print $1 "\t" $2 ($3 != "-" ? "\t" $3 : "") }' ;;
    collapse) # stdin: path, TAB, KIND, TAB, file|folder (the item's own kind)
      LC_ALL=C awk -F'\t' '{ print $1 "\t" $2 "\t-\t" ($2 == "DELETE_REMOTE" ? "-" : $3) "\t" ($2 == "DELETE_LOCAL" ? "-" : $3) "\t" $3 }' >"$wd/c1"
      sr_collapse "$wd/c1" | awk -F'\t' '{ print $1 "\t" $2 }' ;;
    massdelete) # TRACKED; stdin: one kind per line
      n=$((${pos[1]} / 2)); [ "$n" -ge 10 ] || n=10
      awk -v lim="$n" '$1 == "DELETE_LOCAL" || $1 == "REMOVE" { l++ } $1 == "DELETE_REMOTE" || $1 == "TRASH" { r++ } END { print (l > lim || r > lim) ? "true" : "false" }' ;;
    ignore) # PATH KIND; stdin: a .nimbusignore
      mkdir "$wd/ign"; cat >"$wd/ign/.nimbusignore"
      ign_rules "$wd/rules" "$wd/ign" ""
      if [ -n "$(printf '%s\t%s\n' "${pos[1]}" "${pos[2]}" | ign_apply "$wd/rules" 1 2)" ]; then echo kept; else echo ignored; fi ;;
    dockerignore) # PATH; stdin: a .dockerignore
      mkdir "$wd/ign"; cat >"$wd/ign/.dockerignore"
      if [ -n "$(printf '%s\n' "${pos[1]}" | dockerignore_filter "$wd/ign" Dockerfile)" ]; then echo kept; else echo ignored; fi ;;
    size) human "${pos[1]}" ;;
    duration) dur_secs "--${pos[1]}" "${pos[2]}" ;;
    *) die "usage: nimbus.sh __rules decide|conflict|plan|collapse|massdelete|ignore|dockerignore|size|duration" 2 ;;
  esac
}
dockerignore_filter() { # DIR KEEPFILE: stdin relative paths minus what DIR/.dockerignore takes out (the last matching line wins)
  DI=$1/.dockerignore KEEP=$2 LC_ALL=C awk "$AWKLIB"'
    BEGIN { while ((getline l < ENVIRON["DI"]) > 0) {
        sub(/\r$/, "", l); sub(/^[ \t]+/, "", l); sub(/[ \t]+$/, "", l)
        if (l == "" || substr(l, 1, 1) == "#") continue
        neg = 0; if (substr(l, 1, 1) == "!") { neg = 1; l = substr(l, 2) }
        sub(/^\/+/, "", l); sub(/\/+$/, "", l); n++; dn[n] = neg; dre[n] = glob2re(l) }
      keep = ENVIRON["KEEP"] }
    { out = 0; m = split($0, a, "/"); sp = ""
      for (i = 1; i <= m; i++) { sp = (i > 1 ? sp "/" : "") a[i]; for (j = 1; j <= n; j++) if (sp ~ dre[j]) out = !dn[j] }
      if (out && $0 != "Dockerfile" && $0 != ".dockerignore" && $0 != keep) next
      print }'
}

# ---- sync: local and remote scans, the state file ----
STATGNU=
statrows() { # NUL-separated paths on stdin: kind, size, mtime, path
  if [ -z "$STATGNU" ]; then if stat -c %Y / >/dev/null 2>&1; then STATGNU=1; else STATGNU=0; fi; fi
  if [ "$STATGNU" = 1 ]; then xargs -0 -n 500 stat -c $'%F\t%s\t%Y\t%n' 2>/dev/null || true
  else xargs -0 -n 500 stat -f $'%HT\t%z\t%m\t%N' 2>/dev/null || true; fi
}
# scan_local ABS: $wd/L0 = path, kind, size, mtime (ms) of what is below ABS and not ignored; $wd/brk = the paths of
# interrupted downloads (NAME.nimbus-part beside NAME). Nothing is printed for names it leaves out.
scan_local() {
  local abs=$1 f
  if ! LC_ALL=C find "$abs" -mindepth 1 \( -type f -o -type d \) ! -path $'*\n*' ! -path $'*\t*' -print0 >"$wd/found" 2>"$wd/finderr"; then
    die "Can't read $(sed -n "1{s/^find: //;s/: [^:]*\$//;s/^'\(.*\)'\$/\1/;p;}" "$wd/finderr"). Nothing was changed."
  fi
  : >"$wd/L0r"
  if [ -s "$wd/found" ]; then
    statrows <"$wd/found" | AB=$abs LC_ALL=C awk -F'\t' -v OFS='\t' '{ p = substr($4, length(ENVIRON["AB"]) + 2); if (p ~ /[\001-\037]/) next
      print p, (tolower($1) ~ /directory/) ? "folder" : "file", $2, sprintf("%.0f", $3 * 1000) }' >"$wd/L0r"
  fi
  awk -F'\t' '$2 == "file" && $1 ~ /\.nimbus-part$/ { p = $1; sub(/\.nimbus-part$/, "", p); print p "\tfile" }' "$wd/L0r" | ign_apply "$wd/rules" 1 2 | cut -f1 >"$wd/brk"
  ign_apply "$wd/rules" 1 2 <"$wd/L0r" >"$wd/L0"
}
# hash_local ABS: $wd/L0 and the state in $wd/B -> $wd/L: path, kind, stamp (SHA-256, or / for a folder), size, mtime.
# A file's hash is reused when its size and mtime are those in the state (and it isn't fresh, so a quick second edit shows).
hash_local() {
  local abs=$1
  NOW=$(date +%s) LC_ALL=C awk -F'\t' -v OFS='\t' -v bf="$wd/B" 'BEGIN { while ((getline l < bf) > 0) { split(l, a, "\t"); if (a[2] == "file") { cs[a[1]] = a[3]; cz[a[1]] = a[4]; cm[a[1]] = a[5] } } now = ENVIRON["NOW"] + 0 }
    { if ($2 == "folder") print $1, "folder", "/", 0, $4
      else if (($1 in cs) && cz[$1] == $3 && cm[$1] == $4 && $4 / 1000 + 2 < now) print $1, "file", cs[$1], $3, $4
      else print $1, "file", "-", $3, $4 }' "$wd/L0" >"$wd/L1"
  AB=$abs awk -F'\t' '$3 == "-" { print ENVIRON["AB"] "/" $1 }' "$wd/L1" >"$wd/tohash"
  : >"$wd/sums"
  if [ -s "$wd/tohash" ]; then tr '\n' '\0' <"$wd/tohash" | { xargs -0 -n 32 -P "$jobs" $SHA 2>/dev/null || true; } >"$wd/sums"; fi
  : >"$wd/bad"
  AB=$abs BADF=$wd/bad SUMS=$wd/sums LC_ALL=C awk -F'\t' -v OFS='\t' "$AWKLIB"'
    BEGIN { ab = ENVIRON["AB"] "/"
      while ((getline l < ENVIRON["SUMS"]) > 0) {
        if (substr(l, 1, 1) == "\\") { h = substr(l, 2, 64); q = unesc(substr(l, 69)) } else { h = substr(l, 1, 64); q = substr(l, 67) }
        hs[q] = h } }
    $3 == "-" { k = ab $1; if (k in hs) $3 = hs[k]; else print k >> ENVIRON["BADF"] }
    { print }' "$wd/L1" >"$wd/L" 2>/dev/null || true
  [ ! -s "$wd/bad" ] || die "Can't read $(head -n 1 "$wd/bad"). Nothing was changed."
}
# remote_tree REMOTE: $wd/R = path, kind, stamp (SHA-256, v:VERSIONID when the server has no hash yet, / for a folder),
# id, size, versionId, for what is below it and not ignored. 1 when the folder isn't there. Unsafe paths go to $wd/Rbad.
remote_tree() {
  : >"$wd/R"; : >"$wd/Rbad"
  resolve "$1" || return 1
  [ "$rkind" = folder ] || die "/$1 is a file."
  tree_tsv "$rid" >"$wd/T" # a failed fetch exits here, never an empty remote
  RB=$wd/Rbad LC_ALL=C awk -F'\t' -v OFS='\t' "$AWKLIB"'
    { p = unesc($2); n = split(p, a, "/"); bad = (p == "" || p ~ /^\// || p ~ /\\/ || p ~ /^[A-Za-z]:/ || p ~ /[\001-\037]/)
      for (i = 1; i <= n; i++) if (a[i] == "" || a[i] == "." || a[i] == "..") bad = 1
      if (bad) { print p >> ENVIRON["RB"]; next }
      st = ($3 == "folder") ? "/" : (($5 != "-") ? $5 : "v:" $6)
      print p, $3, st, $1, $4, $6 }' "$wd/T" >"$wd/R0"
  ign_apply "$wd/rules" 1 2 <"$wd/R0" >"$wd/R"
}

# State (CONTRACT.md "Two-way"): {version, server, email, local, remote, base: {path: {kind, sha, size, mtime(ms)}}, last: {at, failed}}.
# $wd/B holds base as path, kind, sha, size, mtime; changes made during a run are appended to a journal first (so a crash
# loses nothing) and folded into the file by st_save.
stfile=; jrn=; stserver=; stemail=; stlocal=; stremote=; lastat=; lastfail=
state_id() { printf '%s\n%s\n%s\n%s' "$server" "$3" "$1" "$2" | hashline; } # ABSLOCAL REMOTE EMAIL
st_apply() { # the journal into $wd/B
  [ -s "$jrn" ] || return 0
  JF=$jrn LC_ALL=C awk -F'\t' -v OFS='\t' 'BEGIN { jf = ENVIRON["JF"] }
    { k[$1] = $0 }
    END { while ((getline l < jf) > 0) { split(l, a, "\t")
        if (a[1] == "S") k[a[2]] = a[2] "\t" a[3] "\t" a[4] "\t" a[5] "\t" a[6]
        else if (a[1] == "D") delete k[a[2]]
        else if (a[1] == "P") { pre = a[2] "/"; for (p in k) if (p == a[2] || index(p, pre) == 1) delete k[p] } }
      for (p in k) print k[p] }' "$wd/B" >"$wd/B2" 2>/dev/null || return 0
  mv "$wd/B2" "$wd/B"
}
st_load() {
  : >"$wd/B"; lastat=; lastfail=
  if [ -s "$stfile" ]; then
    if jmap base kind sha size mtime <"$stfile" 2>/dev/null | LC_ALL=C awk -F'\t' -v OFS='\t' "$AWKLIB"'{ $1 = unesc($1); print }' >"$wd/B.new"; then mv "$wd/B.new" "$wd/B"
    else echo "nimbus: The sync state couldn't be read; starting from scratch (nothing will be deleted)." >&2; fi
    lastat=$(jgp last.at <"$stfile" 2>/dev/null) || lastat=
    lastfail=$(jgp last.failed <"$stfile" 2>/dev/null) || lastfail=
  fi
  st_apply
}
st_save() { # fold the journal in and write the file (atomic, 0600)
  local tmp
  st_apply
  tmp=$(umask 077; mktemp "$stfile.XXXXXX")
  LC_ALL=C sort -t "$(printf '\t')" -k1,1 "$wd/B" | SV=$stserver EM=$stemail LO=$stlocal RE=$stremote LAT=$lastat LF=$lastfail LC_ALL=C awk -F'\t' "$AWKLIB"'
    BEGIN { printf "{\n  \"version\": 1,\n  \"server\": \"%s\",\n  \"email\": \"%s\",\n  \"local\": \"%s\",\n  \"remote\": \"%s\",\n  \"base\": {", jesc(ENVIRON["SV"]), jesc(ENVIRON["EM"]), jesc(ENVIRON["LO"]), jesc(ENVIRON["RE"]) }
    { printf "%s\n    \"%s\": {\"kind\": \"%s\", \"sha\": \"%s\", \"size\": %.0f, \"mtime\": %.0f}", (NR > 1 ? "," : ""), jesc($1), $2, jesc($3), $4, $5 }
    END { printf "\n  }%s\n}\n", (ENVIRON["LAT"] != "" ? ",\n  \"last\": {\"at\": \"" ENVIRON["LAT"] "\", \"failed\": " ENVIRON["LF"] + 0 "}" : "") }' >"$tmp"
  mv -f "$tmp" "$stfile"
  : >"$jrn"
}
st_set() { printf 'S\t%s\t%s\t%s\t%s\t%s\n' "$1" "$2" "$3" "$4" "$5" >>"$jrn"; } # PATH KIND SHA SIZE MTIME(ms)
st_pre() { printf 'P\t%s\n' "$1" >>"$jrn"; } # PATH and everything below it
# st_open ABSLOCAL REMOTE: sets the state's names and files (needs the sign-in for the account's email)
st_open() {
  local email stdir
  api GET /whoami; email=$(jget email <"$body")
  stdir=${cfg%/*}/sync; [ -n "$dryrun" ] || (umask 077; mkdir -p "$stdir")
  stserver=$server; stemail=$email; stlocal=$1; stremote=$2
  stfile=$stdir/$(state_id "$1" "$2" "$email").json; jrn=${stfile%.json}.journal
  stlock=${stfile%.json}.lock
}
stlock=
lock_take() { # LOCKFILE: the pid goes in; a live pid there means this folder is already syncing
  # A dead lock is taken over under a mutex folder (mkdir is atomic), so two processes never both win.
  # ponytail: a mutex folder left by a killed process is cleared after 10 s.
  local pid i dead m=$1.take
  for i in $(seq 1 30); do
    if (set -C; printf '%s\n' "$$" >"$1") 2>/dev/null; then lockf=$1; return 0; fi
    if mkdir "$m" 2>/dev/null; then
      pid=$(cat "$1" 2>/dev/null || true); dead=
      case $pid in
        '' | 0) [ $(($(date +%s) - $(mtime "$1" 2>/dev/null || echo 0))) -lt 5 ] || dead=1 ;; # younger: still being written
        *) if [ "$pid" != "$$" ] && kill -0 "$pid" 2>/dev/null; then rmdir "$m"; die "This folder is already syncing (pid $pid)." 1; fi; dead=1 ;;
      esac
      if [ -n "$dead" ]; then
        rm -f "$1"
        if (set -C; printf '%s\n' "$$" >"$1") 2>/dev/null; then lockf=$1; rmdir "$m"; return 0; fi
      fi
      rmdir "$m"
    elif [ $(($(date +%s) - $(mtime "$m" 2>/dev/null || echo 0))) -ge 10 ]; then rmdir "$m" 2>/dev/null || true
    fi
    sleep 1
  done
  die "Can't lock $1."
}
unsafe_link=
safe_under() { # ABS REL: no folder on the way to REL is a symlink (a download must not land outside the synced folder)
  local d=$1 s l= r=${2%/*} IFS=/
  [ "$r" != "$2" ] || return 0
  set -f
  for s in $r; do d=$d/$s; l=${l:+$l/}$s; if [ -L "$d" ]; then set +f; unsafe_link=$l; return 1; fi; done
  set +f
}
synctrash_dir() {
  if [ -n "${XDG_DATA_HOME:-}" ]; then printf '%s/nimbus/sync-trash' "$XDG_DATA_HOME"
  elif [ "$(uname -s)" = Darwin ]; then printf '%s/Library/Application Support/nimbus/sync-trash' "$HOME"
  else printf '%s/.local/share/nimbus/sync-trash' "$HOME"; fi
}
# get_one LINE: id, dest, size, version id, relative path. One sync download; run by xargs (see __get).
get_one() {
  local id dest size gvid rel msg
  IFS=$'\t' read -r id dest size gvid rel <<<"$1"
  [ "$gvid" != - ] || gvid=
  if ! safe_under "$NIMBUS_ABS" "$rel"; then printf 'failed %s: unsafe path: %s is a link\n' "$rel" "$unsafe_link"; return 0; fi
  if msg=$(fetch_to "$id" "$dest" "$size" "$gvid" 2>&1); then
    printf 'S\t%s\tfile\t%s\t%s\t%s\n' "$rel" "$(hashline <"$dest")" "$(wc -c <"$dest" | tr -d ' ')" "$(($(mtime "$dest") * 1000))" >>"$NIMBUS_JRN"
    printf 'downloaded %s (%s)\n' "$rel" "$size"
  else
    msg=${msg#nimbus: }; msg=${msg%%$'\n'*}
    printf 'failed %s: %s\n' "$rel" "${msg:-could not download}"
  fi
}
# up_post: upload_all's lines on stdin; prints them with paths relative to the pair and notes finished uploads in the journal.
up_post() { # needs $wd/upmap: full remote path, relative path, sha, size, mtime
  UM=$wd/upmap JRN=$jrn LC_ALL=C awk -F'\t' '
    BEGIN { while ((getline l < ENVIRON["UM"]) > 0) { split(l, a, "\t"); rel[a[1]] = a[2]; sha[a[1]] = a[3]; sz[a[1]] = a[4]; mt[a[1]] = a[5] }; jf = ENVIRON["JRN"] }
    { line = $0
      if (substr(line, 1, 9) == "uploaded ") {
        rest = substr(line, 10)
        if (match(rest, / \([0-9]+\)$/)) { full = substr(rest, 1, RSTART - 1)
          if (full in rel) { print "uploaded " rel[full] substr(rest, RSTART); print "S\t" rel[full] "\tfile\t" sha[full] "\t" sz[full] "\t" mt[full] >> jf; close(jf); fflush(); next } }
      } else if (substr(line, 1, 7) == "failed ") {
        rest = substr(line, 8); off = 0
        while ((i = index(substr(rest, off + 1), ": ")) > 0) { pos = off + i; cand = substr(rest, 1, pos - 1)
          if (cand in rel) { print "failed " rel[cand] ": " substr(rest, pos + 2); fflush(); next }
          off = pos }
      }
      print line; fflush() }'
}

# ---- sync --two-way ----
would_lines() { # $wd/p1 p2 p3 in execution order
  cat "$wd/p1" "$wd/p2" "$wd/p3" | awk -F'\t' '
    { d = $2 ($3 == "folder" ? "/" : "") }
    $1 == "UPLOAD" { print ($3 == "folder") ? "would create " d " (server)" : "would upload " d; next }
    $1 == "DOWNLOAD" { print ($3 == "folder") ? "would create " d " (here)" : "would download " d; next }
    $1 == "CONFLICT" { print "would conflict " d " -> " $4; next }
    $1 == "TRASH" { print "would trash " d; next }
    $1 == "REMOVE" { print "would remove " d }'
}
# sync_two LOCALDIR REMOTEDIR PAIRNAME EXCLUDES DEVICE
sync_two() {
  local remote abs pname=$3 dev=$5 tracked limit nT nR a p kd cp lsha lsize lmt ri rsz rv c stamp strash dest f
  remote=$(cleanremote "$2")
  [ -n "$remote" ] || [ -n "$force" ] || [ -n "$rootok" ] || die "That would sync the whole of My files. Name a folder, or add --force." 2
  [ -d "$1" ] || die "Not a folder: $1" 2
  abs=$(cd "$1" && pwd)
  [ -n "$dev" ] || dev=$(hostname 2>/dev/null || uname -n)
  st_open "$abs" "$remote"
  [ -n "$dryrun" ] || { (umask 077; : >>"$jrn"); lock_take "$stlock"; }
  : >"$wd/runout"
  ign_rules "$wd/rules" "$abs" "$4"
  st_load
  scan_local "$abs"; hash_local "$abs"
  if ! remote_tree "$remote"; then
    : >"$wd/R"
    if [ -z "$dryrun" ]; then
      fcall POST /uploads/folders "{\"parentId\":null,\"paths\":[$(jstr "$remote")]}"
      [ -z "$(jget error <"$body")" ] || die "$(jget error <"$body")"
    fi
  fi
  if [ -s "$wd/Rbad" ]; then awk '{ print "failed " $0 ": unsafe path from the server" }' "$wd/Rbad" | tee -a "$wd/runout"; fi
  # Nothing below a file/folder clash is touched: its paths leave the plan's L, R and base (the files on disk stay as they are).
  awk -F'\t' -v R="$wd/R" 'BEGIN { while ((getline l < R) > 0) { split(l, a, "\t"); rk[a[1]] = a[2] } } ($1 in rk) && rk[$1] != $2 { print $1 }' "$wd/L" >"$wd/clash"
  for f in L R B; do
    awk -F'\t' -v C="$wd/clash" 'BEGIN { while ((getline l < C) > 0) c[l "/"] = 1 }
      { p = $1; while (match(p, /\/[^\/]*$/)) { p = substr(p, 1, RSTART - 1); if ((p "/") in c) next } print }' "$wd/$f" >"$wd/$f.p"
  done
  sr_plan "$wd/L.p" "$wd/R.p" "$wd/B.p" "$wd/brk" "$dev" 1 >"$wd/plan1"
  sr_collapse "$wd/plan1" >"$wd/plan2"
  sr_enrich "$wd/plan2" "$wd/L.p" "$wd/R.p" >"$wd/acts"
  awk -F'\t' '$1 == "CLASH" { print "failed " $2 ": a file on one side and a folder on the other" }' "$wd/acts" | tee -a "$wd/runout"
  # ACT, path, kind, conflict path, local sha, size, mtime, remote id, size, version id
  awk -F'\t' '$3 == "folder" && ($1 == "UPLOAD" || $1 == "DOWNLOAD") { t = $2; print gsub("/", "/", t) "\t" $0 }' "$wd/acts" | LC_ALL=C sort -s -t "$(printf '\t')" -k1,1n | cut -f2- >"$wd/p1"
  awk -F'\t' '$3 != "folder" && ($1 == "UPLOAD" || $1 == "DOWNLOAD" || $1 == "CONFLICT")' "$wd/acts" >"$wd/p2"
  awk -F'\t' '$1 == "TRASH" || $1 == "REMOVE" { t = $2; print gsub("/", "/", t) "\t" $0 }' "$wd/acts" | LC_ALL=C sort -s -t "$(printf '\t')" -k1,1nr | cut -f2- >"$wd/p3"
  tracked=$(wc -l <"$wd/B" | tr -d ' ')
  nT=$(grep -c '^TRASH' "$wd/acts" || true); nR=$(grep -c '^REMOVE' "$wd/acts" || true)
  limit=$((tracked / 2)); [ "$limit" -ge 10 ] || limit=10
  if [ -n "$dryrun" ]; then
    would_lines
    awk -F'\t' '$1 == "UPLOAD" && $3 == "file" { u++ } $1 == "DOWNLOAD" && $3 == "file" { d++ } $1 == "TRASH" { t++ } $1 == "REMOVE" { r++ } $1 == "CONFLICT" { c++ }
      END { print "dry run: " u + 0 " to upload, " d + 0 " to download, " t + 0 " to trash, " r + 0 " to remove, " c + 0 " conflicts" }' "$wd/acts"
    [ "$(grep -c '^failed ' "$wd/runout" || true)" = 0 ] || exit 1
    return 0
  fi
  if [ -z "$force" ] && { [ "$nT" -gt "$limit" ] || [ "$nR" -gt "$limit" ]; }; then
    would_lines
    echo "nimbus: This run would trash $nT on the server and remove $nR here (of $tracked tracked). Check both folders, then run again with --force." >&2
    exit 1
  fi
  # Nothing to ask the server: both sides already agree, or the path is gone from both.
  awk -F'\t' '$1 == "ADOPT" { print "S\t" $2 "\t" $3 "\t" $5 "\t" $6 "\t" $7 } $1 == "FORGET" { print "D\t" $2 }' "$wd/acts" >>"$jrn"
  # 1. folders, shallowest first
  while IFS=$'\t' read -r a p kd cp lsha lsize lmt ri rsz rv; do
    [ -z "$stopping" ] || break
    if [ "$a" = UPLOAD ]; then
      if fapi POST /uploads/folders "{\"parentId\":null,\"paths\":[$(jstr "${remote:+$remote/}$p")]}" && [ -z "$(jget error <"$body")" ]; then
        say "created $p/ (server)"; st_set "$p" folder / 0 "$lmt"
      else say "failed $p/: $(errmsg)"; fi
    elif ! safe_under "$abs" "$p"; then say "failed $p/: unsafe path: $unsafe_link is a link"
    elif mkdir -p "$abs/$p"; then
      say "created $p/ (here)"; st_set "$p" folder / 0 "$lmt"
    else say "failed $p/: couldn't create the folder"; fi
  done <"$wd/p1"
  # 2. files: uploads and downloads in parallel
  if [ -z "$stopping" ]; then
    # runs of the same action, in the plan's order: uploads and downloads in parallel inside a run
    rm -f "$wd"/g.*
    awk -F'\t' -v d="$wd" '$1 != last { if (f != "") close(f); n++; last = $1; f = d "/g." sprintf("%06d", n) } { print > f }' "$wd/p2"
    for g in "$wd"/g.*; do
      [ -e "$g" ] || continue
      [ -z "$stopping" ] || break
      case $(head -c 3 "$g") in
        UPL)
          AB=$abs RP=${remote:+$remote/} awk -F'\t' '{ print ENVIRON["AB"] "/" $2 "\t" ENVIRON["RP"] $2 "\t" $6 "\t" $5 "\t-\t-" }' "$g" >"$wd/mf"
          RP=${remote:+$remote/} awk -F'\t' '{ print ENVIRON["RP"] $2 "\t" $2 "\t" $5 "\t" $6 "\t" $7 }' "$g" >"$wd/upmap"
          upload_all "$wd/mf" 0 "" version | up_post | tee -a "$wd/runout" ;;
        DOW)
          AB=$abs awk -F'\t' '{ print $8 "\t" ENVIRON["AB"] "/" $2 "\t" $9 "\t" $10 "\t" $2 }' "$g" >"$wd/dl"
          export NIMBUS_JRN=$jrn NIMBUS_ABS=$abs NIMBUS_TOKEN=$token NIMBUS_SERVER=$server
          tr '\n' '\0' <"$wd/dl" | xargs -0 -n 1 -P "$jobs" bash "$0" __get | tee -a "$wd/runout" ;;
        CON)
          # conflicts: mine goes up beside the server's, then the server's comes down over the name
          while IFS=$'\t' read -r a p kd cp lsha lsize lmt ri rsz rv; do
            [ -z "$stopping" ] || break
            [ "$rv" != - ] || rv=
            if ! safe_under "$abs" "$p"; then say "failed $p: unsafe path: $unsafe_link is a link"; continue; fi
            if [ -e "$abs/$cp" ]; then say "failed $p: $cp already exists"; continue; fi
            if ! mv "$abs/$p" "$abs/$cp"; then say "failed $p: couldn't rename it"; continue; fi
            printf '%s\t%s\t%s\t%s\t-\t-\n' "$abs/$cp" "${remote:+$remote/}$cp" "$lsize" "$lsha" >"$wd/cmf"
            upload_all "$wd/cmf" 0 "" rename >"$wd/cout" 2>&1 || true
            if ! grep -q '^uploaded ' "$wd/cout"; then say "failed $p: $(sed -n 's/^failed .*: //p' "$wd/cout" | head -n 1)"; continue; fi
            if c=$(fetch_to "$ri" "$abs/$p" "$rsz" "$rv" 2>&1); then
              st_set "$cp" file "$lsha" "$lsize" "$lmt"
              st_set "$p" file "$(hashline <"$abs/$p")" "$(wc -c <"$abs/$p" | tr -d ' ')" "$(($(mtime "$abs/$p") * 1000))"
              say "conflict $p -> $cp"
            else say "failed $p: ${c#nimbus: }"; fi
          done <"$g" ;;
      esac
    done
  fi
  # 3. deletes, deepest first (only the top of a removed tree is touched)
  awk -F'\t' '$1 == "TRASH"' "$wd/p3" >"$wd/tr"
  if [ -s "$wd/tr" ] && [ -z "$stopping" ]; then
    rm -f "$wd"/tc.*; split -l 1000 "$wd/tr" "$wd/tc."
    for c in "$wd"/tc.*; do
      [ -z "$stopping" ] || break
      if fapi POST /items/trash "{\"ids\":[$(awk -F'\t' '{ printf "%s\"%s\"", (NR > 1 ? "," : ""), $8 }' "$c")]}"; then
        awk -F'\t' '{ print "trashed " $2 ($3 == "folder" ? "/" : "") }' "$c" | tee -a "$wd/runout"
        awk -F'\t' '{ print "P\t" $2 }' "$c" >>"$jrn"
      else M=$(errmsg) awk -F'\t' '{ print "failed " $2 ($3 == "folder" ? "/" : "") ": " ENVIRON["M"] }' "$c" | tee -a "$wd/runout"; fi
    done
  fi
  strash=$(synctrash_dir); stamp=$(date +%Y%m%d-%H%M%S)
  while IFS=$'\t' read -r a p kd cp lsha lsize lmt ri rsz rv; do
    [ "$a" = REMOVE ] || continue
    [ -z "$stopping" ] || break
    dest=$strash/${pname//\//_}/$stamp/$p
    if safe_under "$abs" "$p" && mkdir -p "${dest%/*}" && mv "$abs/$p" "$dest"; then
      say "removed $p$([ "$kd" = folder ] && echo /) (to sync trash)"; st_pre "$p"
    else say "failed $p: couldn't move it to the sync trash"; fi
  done <"$wd/p3"
  c=$(grep -c '^failed ' "$wd/runout" || true)
  lastat=$(isoz "$(date +%s)"); lastfail=$c
  st_save
  echo "$(grep -c '^uploaded ' "$wd/runout" || true) uploaded, $(grep -c '^downloaded ' "$wd/runout" || true) downloaded, $(grep -c '^trashed ' "$wd/runout" || true) trashed, $(grep -c '^removed ' "$wd/runout" || true) removed, $(grep -c '^conflict ' "$wd/runout" || true) conflicts, $c failed"
  [ "$c" = 0 ] || exit 1
}

# ---- saved pairs, running them, --watch ----
pn=(); pl=(); pr=(); pt=(); px=(); pd=()
pairs_load() { # pn pl pr pt px pd: name, local, remote, two-way (true|false), excludes (comma list), device
  local line f i=0 file
  pn=(); pl=(); pr=(); pt=(); px=(); pd=()
  file=$(pairs_file)
  [ -s "$file" ] || return 0
  jr pairs name local remote twoWay exclude device <"$file" >"$wd/pairs.tsv"
  while IFS= read -r line; do
    split_tabs "$line"
    pn[i]=$(unbs "${f[0]}"); pl[i]=$(unbs "${f[1]}"); pr[i]=$(unbs "${f[2]}"); pt[i]=${f[3]}; px[i]=$(unbs "${f[4]}"); pd[i]=$(unbs "${f[5]:-}")
    [ "${pr[i]}" != '\N' ] || pr[i]=
    [ "${px[i]}" != '\N' ] || px[i]=
    [ "${pd[i]}" != '\N' ] || pd[i]=
    i=$((i + 1))
  done <"$wd/pairs.tsv"
}
pairs_save() {
  local i f tmp
  f=$(pairs_file); (umask 077; mkdir -p "${f%/*}"); tmp=$(umask 077; mktemp "$f.XXXXXX")
  for ((i = 0; i < ${#pn[@]}; i++)); do printf '%s\t%s\t%s\t%s\t%s\t%s\n' "${pn[i]}" "${pl[i]}" "${pr[i]}" "${pt[i]}" "${px[i]}" "${pd[i]}"; done | LC_ALL=C awk -F'\t' "$AWKLIB"'
    BEGIN { print "{\n  \"pairs\": [" }
    { n = split($5, ex, ","); xs = ""; if ($5 != "") for (i = 1; i <= n; i++) xs = xs (i > 1 ? ", " : "") "\"" jesc(ex[i]) "\""
      printf "%s    {\"name\": \"%s\", \"local\": \"%s\", \"remote\": \"%s\", \"twoWay\": %s, \"exclude\": [%s]%s}", (NR > 1 ? ",\n" : ""), jesc($1), jesc($2), jesc($3), $4, xs, ($6 != "" ? ", \"device\": \"" jesc($6) "\"" : "") ($3 == "" ? ", \"root\": true" : "") }
    END { print "\n  ]\n}" }' >"$tmp"
  mv -f "$tmp" "$f"
}
pair_index() { # NAME: i in pidx, or exit 2
  local i
  for ((i = 0; i < ${#pn[@]}; i++)); do if [ "${pn[i]}" = "$1" ]; then pidx=$i; return 0; fi; done
  die "No pair called $1." 2
}
pidx=0
sync_add() {
  need_args 3 3 "Usage: nimbus sync add LOCALDIR REMOTEDIR [--two-way] [--name N] [--exclude P] [--device D]"
  local abs r nm i
  [ -d "${pos[1]}" ] || die "Not a folder: ${pos[1]}" 2
  abs=$(cd "${pos[1]}" && pwd); r=$(cleanremote "${pos[2]}")
  if [ -z "$r" ] && [ -z "$force" ]; then
    if [ -n "$twoway" ]; then die "That would sync the whole of My files. Name a folder, or add --force." 2
    else die "That would mirror into the whole of My files and trash everything else there. Name a folder, or add --force." 2; fi
  fi
  nm=${lname:-${abs##*/}}
  case $nm in '' | */* | *$'\t'* | *$'\n'*) die "A pair needs a name without a slash (--name N)." 2 ;; esac
  pairs_load
  for ((i = 0; i < ${#pn[@]}; i++)); do [ "${pn[i]}" != "$nm" ] || die "A pair called $nm exists." 2; done
  i=${#pn[@]}; pn[i]=$nm; pl[i]=$abs; pr[i]=$r; px[i]=$excl; pd[i]=$devname
  if [ -n "$twoway" ]; then pt[i]=true; else pt[i]=false; fi
  pairs_save
  if [ -n "$twoway" ]; then echo "added $nm: $abs <-> /$r (two-way)"; else echo "added $nm: $abs -> /$r (one-way)"; fi
}
# pair_last I: "never", "ISO ok" or "ISO N failed", from the state file whose local and remote are the pair's
pair_last() {
  local f at fl lo re
  for f in "${cfg%/*}"/sync/*.json; do
    [ -f "$f" ] && [ "${f##*/}" != pairs.json ] || continue
    lo=$(jgp local <"$f" 2>/dev/null) || continue; re=$(jgp remote <"$f" 2>/dev/null) || continue
    if [ "$lo" = "${pl[$1]}" ] && [ "$re" = "$(cleanremote "${pr[$1]}")" ]; then
      at=$(jgp last.at <"$f" 2>/dev/null) || at=; fl=$(jgp last.failed <"$f" 2>/dev/null) || fl=
      if [ -z "$at" ]; then break; fi
      if [ "${fl:-0}" = 0 ]; then echo "$at ok"; else echo "$at $fl failed"; fi
      return
    fi
  done
  echo never
}
sync_list() {
  local i m
  pairs_load
  for ((i = 0; i < ${#pn[@]}; i++)); do
    if [ "${pt[i]}" = true ]; then m=two-way; else m=one-way; fi
    printf '%s\t%s\t%s\t/%s\t%s\n' "${pn[i]}" "$m" "${pl[i]}" "$(cleanremote "${pr[i]}")" "$(pair_last "$i")"
  done
}
sync_remove() {
  need_args 2 2 "Usage: nimbus sync remove NAME"
  local i f lo re
  pairs_load; pair_index "${pos[1]}"
  for f in "${cfg%/*}"/sync/*.json; do
    [ -f "$f" ] && [ "${f##*/}" != pairs.json ] || continue
    lo=$(jgp local <"$f" 2>/dev/null) || continue; re=$(jgp remote <"$f" 2>/dev/null) || continue
    if [ "$lo" = "${pl[pidx]}" ] && [ "$re" = "$(cleanremote "${pr[pidx]}")" ]; then rm -f "$f" "${f%.json}.journal" "${f%.json}.lock"; fi
  done
  local n2=() l2=() r2=() t2=() x2=() d2=()
  for ((i = 0; i < ${#pn[@]}; i++)); do
    [ "$i" != "$pidx" ] || continue
    n2+=("${pn[i]}"); l2+=("${pl[i]}"); r2+=("${pr[i]}"); t2+=("${pt[i]}"); x2+=("${px[i]}"); d2+=("${pd[i]}")
  done
  pn=(); pl=(); pr=(); pt=(); px=(); pd=()
  for ((i = 0; i < ${#n2[@]}; i++)); do pn[i]=${n2[i]}; pl[i]=${l2[i]}; pr[i]=${r2[i]}; pt[i]=${t2[i]}; px[i]=${x2[i]}; pd[i]=${d2[i]}; done
  pairs_save
  echo "removed ${pos[1]}"
}
sync_service() {
  need_args 2 2 "Usage: nimbus sync service install|uninstall|status"
  case ${pos[1]} in
    install) svc_install ;;
    uninstall) svc_uninstall verbose ;;
    status) svc_state ;;
    *) die "Usage: nimbus sync service install|uninstall|status" 2 ;;
  esac
}

# The runs: tn tl tr_ tt tx td ts hold the pairs to run (name, local, remote, two-way, excludes, device, saved).
tn=(); tl=(); tr_=(); tt=(); tx=(); td=(); ts=()
run_pair() { # I: one run in its own shell (own temp folder, TERM finishes the current action)
  local i=$1
  wd=$(mktemp -d); lockf=; stopping=; plan_soft=1; rootok=; [ "${ts[i]}" != 1 ] || rootok=1 # a saved pair on the whole of My files was confirmed when it was added
  trap 'rm -rf "$wd"; [ -z "$lockf" ] || rm -f "$lockf"' EXIT
  trap 'stopping=1' TERM
  if [ "${tt[i]}" = true ]; then sync_two "${tl[i]}" "${tr_[i]}" "${tn[i]}" "${tx[i]}" "${td[i]}"
  else sync_one "${tl[i]}" "${tr_[i]}" "${tx[i]}"; fi
}
record_last() { # I RC: a saved one-way pair's last run goes into its state file (its base stays as it was)
  (
    set +e
    wd=$(mktemp -d); trap 'rm -rf "$wd"' EXIT
    abs=$(cd "${tl[$1]}" 2>/dev/null && pwd) || exit 0
    st_open "$abs" "$(cleanremote "${tr_[$1]}")" || exit 0
    st_load; lastat=$(isoz "$(date +%s)"); if [ "$2" = 0 ]; then lastfail=0; else lastfail=1; fi
    (umask 077; mkdir -p "${stfile%/*}"; : >>"$jrn"); st_save
  ) >/dev/null 2>&1 || true
}
run_targets() { # prints "== NAME" first when HEADER is 1; exits with the first failing run's code
  local i rc first=0 header=$1
  for ((i = 0; i < ${#tn[@]}; i++)); do
    [ "$header" != 1 ] || echo "== ${tn[i]}"
    set +e; ( run_pair "$i" ); rc=$?; set -e
    if [ "${ts[i]}" = 1 ] && [ "${tt[i]}" != true ] && [ -z "$dryrun" ]; then record_last "$i" "$rc"; fi
    if [ "$rc" != 0 ] && [ "$first" = 0 ]; then first=$rc; fi
  done
  [ "$first" = 0 ] || exit "$first"
}
sync_cmd() {
  case ${pos[0]:-} in
    add) sync_add; return ;; list) sync_list; return ;; remove) sync_remove; return ;; status) sync_list; echo "service: $(svc_state)"; return ;; service) sync_service; return ;;
  esac
  local i header=0 n
  tn=(); tl=(); tr_=(); tt=(); tx=(); td=(); ts=()
  [ ${#pos[@]} -le 2 ] || die "Usage: nimbus sync LOCALDIR REMOTEDIR [--two-way] [--dry-run] [--force] | sync NAME | sync" 2
  if [ ${#pos[@]} -eq 2 ]; then
    n=${pos[0]%/}; n=${n##*/}
    tn[0]=${n:-folder}; tl[0]=${pos[0]}; tr_[0]=${pos[1]}; tx[0]=$excl; td[0]=$devname; ts[0]=0
    if [ -n "$twoway" ]; then tt[0]=true; else tt[0]=false; fi
  else
    pairs_load
    if [ ${#pos[@]} -eq 1 ]; then
      pair_index "${pos[0]}"; header=1
      tn[0]=${pn[pidx]}; tl[0]=${pl[pidx]}; tr_[0]=${pr[pidx]}; tt[0]=${pt[pidx]}; tx[0]=${px[pidx]:+${px[pidx]},}$excl; td[0]=${pd[pidx]:-$devname}; ts[0]=1
    else
      [ ${#pn[@]} -gt 0 ] || die "Usage: nimbus sync LOCALDIR REMOTEDIR [--two-way] [--dry-run] [--force]   (or save pairs: nimbus sync add LOCALDIR REMOTEDIR)" 2
      header=1
      for ((i = 0; i < ${#pn[@]}; i++)); do
        tn[i]=${pn[i]}; tl[i]=${pl[i]}; tr_[i]=${pr[i]}; tt[i]=${pt[i]}; tx[i]=${px[i]:+${px[i]},}$excl; td[i]=${pd[i]:-$devname}; ts[i]=1
      done
    fi
  fi
  if [ -n "$watch" ]; then sync_watch; return; fi
  run_targets "$header"
}

# ---- --watch ----
poll_sig() { LC_ALL=C find "$1" -mindepth 1 \( -type f -o -type d \) -print0 2>/dev/null | statrows | LC_ALL=C sort | cksum; }
watch_local() { # I: a background watcher writes the changed paths to $wd/ev.I (polling when there is no inotifywait or fswatch)
  local i=$1 abs
  abs=$(cd "${tl[i]}" 2>/dev/null && pwd) || { echo "nimbus: Not a folder: ${tl[i]}" >&2; return 0; }
  wabs[i]=$abs
  ign_rules "$wd/wr.$i" "$abs" "${tx[i]}"
  : >"$wd/ev.$i"
  if command -v inotifywait >/dev/null; then
    inotifywait -m -r -q -e modify,create,delete,move,close_write --format '%w%f' "$abs" >>"$wd/ev.$i" 2>/dev/null &
    wp[i]=$!; bgpids="$bgpids $!"
  elif command -v fswatch >/dev/null; then
    fswatch -r "$abs" >>"$wd/ev.$i" 2>/dev/null &
    wp[i]=$!; bgpids="$bgpids $!"
  else psig[i]=$(poll_sig "$abs"); pnext[i]=0; fi
}
watch_sse() { # the server's change events: every "event: files" line lands in $wd/sse; 1, 2, 4 ... 60 s between connects
  authf
  (
    delay=1
    while :; do
      curl -sSN -y 90 -Y 1 -D "$wd/sse.hdr" -H "@$wd/auth" -H 'Accept: text/event-stream' "$server/api/v1/files/events" >>"$wd/sse" 2>/dev/null &
      echo $! >"$wd/sse.pid"; wait $! || true
      hc=$(awk 'NR == 1 { print $2 }' "$wd/sse.hdr" 2>/dev/null || true)
      case $hc in 401) echo 401 >"$wd/sse.401"; exit 0 ;; 2??) delay=1 ;; esac
      sleep "$delay"; delay=$((delay * 2)); [ "$delay" -le 60 ] || delay=60
    done
  ) &
  bgpids="$bgpids $!"
}
watch_run() { # "all" or the indexes: each run is announced with the time; changes made during it (its own too) start one more run
  local i list=$1 rc
  if [ "$list" = all ]; then list=; for ((i = 0; i < ${#tn[@]}; i++)); do list="$list $i"; done; fi
  for i in $list; do
    echo "== ${tn[i]} $(date +%H:%M:%S)"
    set +e; ( run_pair "$i" ); rc=$?; set -e
    if [ "${ts[i]}" = 1 ] && [ "${tt[i]}" != true ] && [ -z "$dryrun" ]; then record_last "$i" "$rc"; fi
  done
}
sync_watch() {
  local n=${#tn[@]} i now sz hit c seen=0 last_change=0 last_full any sig run
  local dirty=() eo=() wp=() wabs=() psig=() pnext=()
  stop=
  trap 'stop=1' TERM INT
  : >"$wd/sse"
  for ((i = 0; i < n; i++)); do dirty[i]=0; eo[i]=0; wp[i]=; watch_local "$i"; done
  watch_sse
  watch_run all
  last_full=$(date +%s)
  while [ -z "$stop" ]; do
    sleep 1 & wait $! || true
    [ -z "$stop" ] || break
    now=$(date +%s)
    for ((i = 0; i < n; i++)); do
      [ -n "${wabs[i]:-}" ] || continue
      if [ -n "${wp[i]:-}" ]; then
        sz=$(wc -c <"$wd/ev.$i" | tr -d ' ')
        if [ "$sz" -gt "${eo[i]}" ]; then
          hit=$(tail -c +$((eo[i] + 1)) "$wd/ev.$i" | AB=${wabs[i]} RULES=$wd/wr.$i LC_ALL=C awk "$AWKLIB"'
            BEGIN { ign_load(ENVIRON["RULES"]); ab = ENVIRON["AB"] "/" }
            { p = $0; if (index(p, ab) != 1) next; p = substr(p, length(ab) + 1); sub(/\/$/, "", p); if (p != "" && !ign_path(p, 0)) f = 1 }
            END { print f + 0 }')
          eo[i]=$sz
          # append-mode writers: once read, the file is emptied (unless more came in meanwhile), so it stays small
          if [ "$(wc -c <"$wd/ev.$i" | tr -d ' ')" = "$sz" ]; then : >"$wd/ev.$i"; eo[i]=0; fi
          if [ "$hit" = 1 ]; then dirty[i]=1; last_change=$now; fi
        fi
      elif [ "$now" -ge "${pnext[i]:-0}" ]; then
        pnext[i]=$((now + 5)); sig=$(poll_sig "${wabs[i]}")
        if [ "$sig" != "${psig[i]}" ]; then psig[i]=$sig; dirty[i]=1; last_change=$now; fi
      fi
    done
    sz=$(wc -c <"$wd/sse" 2>/dev/null | tr -d ' '); sz=${sz:-0}
    if [ "$sz" -gt "$seen" ]; then
      c=$(tail -c +$((seen + 1)) "$wd/sse" | grep -c '^event: files' || true); c=${c:-0}
      seen=$sz
      if [ "$(wc -c <"$wd/sse" | tr -d ' ')" = "$sz" ]; then : >"$wd/sse"; seen=0; fi
      if [ "$c" -gt 0 ]; then for ((i = 0; i < n; i++)); do dirty[i]=1; done; last_change=$now; fi
    fi
    if [ -s "$wd/sse.401" ]; then die "Unauthorized. Run \`nimbus login\`." 4; fi
    any=0; for ((i = 0; i < n; i++)); do [ "${dirty[i]}" = 0 ] || any=1; done
    if [ "$any" = 1 ] && [ $((now - last_change)) -ge 2 ]; then
      run=; for ((i = 0; i < n; i++)); do if [ "${dirty[i]}" = 1 ]; then run="$run $i"; dirty[i]=0; fi; done
      watch_run "$run"
    elif [ $((now - last_full)) -ge 600 ]; then
      watch_run all; last_full=$(date +%s)
      for ((i = 0; i < n; i++)); do dirty[i]=0; done
    fi
  done
  exit 0
}

# ---- registry build (CONTRACT.md "Registry builds") ----
# sse_decode: Server-Sent Events on stdin -> one line per event: Lseq text, Sstatus reason, or E.
sse_decode() {
  awk '{ sub(/\r$/, "") }
    /^event: / { t = substr($0, 8) }
    /^data: / { d = substr($0, 7) }
    $0 == "" { if (t != "") print t "\t" d; t = ""; d = "" ; fflush() }' |
  if command -v jq >/dev/null; then
    jq -R -r --unbuffered 'split("\t") as $p | $p[0] as $t | (($p[1:] | join("\t")) | try fromjson catch {}) as $d
      | if $t == "line" then "L\($d.seq) \(($d.text // "") | gsub("[\r\n]"; " "))" elif $t == "status" then "S\($d.status) \($d.reason // "")" elif $t == "end" then "E" else empty end'
  else
    python3 -u -c 'import sys,json
for l in sys.stdin:
    t,_,d=l.rstrip("\n").partition("\t")
    try: d=json.loads(d)
    except Exception: d={}
    if t=="line": print("L%s %s"%(d.get("seq"),str(d.get("text","")).replace("\r"," ").replace("\n"," ")),flush=True)
    elif t=="status": print("S%s %s"%(d.get("status"),d.get("reason") or ""),flush=True)
    elif t=="end": print("E",flush=True)'
  fi
}
registry_cmd() {
  [ "${pos[0]:-}" = build ] || die "Usage: nimbus registry build DIR -t NAMESPACE/REPO[:TAG] [-t ...] [-f Dockerfile] [--platform P] [--build-arg K=V]" 2
  local dir=${pos[1]:-} tok=${regtoken:-${NIMBUS_REGISTRY_TOKEN:-}} file=${ffile:-Dockerfile} t repo= r tg tags=() q a p seq=-1 status= reason= ended= attempt id msg hc topts=() tags_out=
  [ -n "$ftag" ] && rtags+=("$ftag")
  [ ${#pos[@]} -le 2 ] && [ -n "$dir" ] && [ ${#rtags[@]} -gt 0 ] || die "Usage: nimbus registry build DIR -t NAMESPACE/REPO[:TAG] [-t ...]" 2
  [ -f "$dir/$file" ] || die "No $file in $dir." 2
  for t in "${rtags[@]}"; do
    [[ $t =~ ^([^:/]+/[^:/]+)(:([^:/]+))?$ ]] || die "\"$t\" isn't NAMESPACE/REPO[:TAG]." 2
    r=${BASH_REMATCH[1]}; tg=${BASH_REMATCH[3]:-latest}
    [ -z "$repo" ] || [ "$repo" = "$r" ] || die "All -t options must name the same repository." 2
    repo=$r; tags+=("$tg")
  done
  [ -n "$tok" ] || die "A registry push token is needed: --token NMCR... or NIMBUS_REGISTRY_TOKEN." 4
  [ -n "$server" ] || die "No server. Set NIMBUS_SERVER or --server URL." 2
  q="repo=$(uri "$repo")"
  for tg in "${tags[@]}"; do q="$q&tag=$(uri "$tg")"; tags_out="${tags_out:+$tags_out, }$repo:$tg"; done
  if [ ${#plats[@]} -gt 0 ]; then for a in "${plats[@]}"; do for p in ${a//,/ }; do q="$q&platform=$(uri "$p")"; done; done; fi
  if [ ${#bargs[@]} -gt 0 ]; then for a in "${bargs[@]}"; do q="$q&arg=$(uri "$a")"; done; fi
  [ -z "$ffile" ] || q="$q&file=$(uri "$ffile")"
  (umask 077; printf 'Authorization: Bearer %s\n' "$tok" >"$wd/auth.reg")
  # Everything not ignored, plus Dockerfile, .dockerignore and the -f file (always sent), as a tar.gz streamed to the server.
  ( cd "$dir" && LC_ALL=C find . -type f ! -path $'*\n*' -print 2>/dev/null ) | sed 's|^\./||' | dockerignore_filter "$dir" "$file" | awk '{ print (substr($0, 1, 1) == "-" ? "./" : "") $0 }' | LC_ALL=C sort >"$wd/tarlist"
  if tar --version 2>/dev/null | grep -qi 'gnu tar'; then topts=(--owner=0 --group=0 --numeric-owner); else topts=(--uid 0 --gid 0 --numeric-owner); fi
  echo "Uploading $dir to $server…" >&2
  code=$(set +o pipefail; tar -czf - "${topts[@]}" -C "$dir" -T "$wd/tarlist" 2>"$wd/tarerr" | curl -sS -o "$body" -w '%{http_code}' -X POST -T - -H "@$wd/auth.reg" -H 'Content-Type: application/gzip' -H 'Expect:' "$server/api/v1/registry/builds?$q") || code=000
  case $code in
    000) die "Cannot reach $server" ;;
    2??) ;;
    *) msg=$(errmsg); if [ "$code" = 401 ]; then die "401: $msg" 4; fi; die "$code: $msg" ;;
  esac
  [ ! -s "$wd/tarerr" ] || cat "$wd/tarerr" >&2
  id=$(jget id <"$body")
  [ -n "$id" ] || die "$code: $(errmsg)"
  echo "Build $id started." >&2
  for ((attempt = 0; attempt <= 20; attempt++)); do
    [ "$attempt" = 0 ] || sleep 2
    : >"$wd/evh"
    while IFS= read -r line; do
      case ${line:0:1} in
        L) a=${line:1}; seq=${a%% *}; printf '%s\n' "${a#* }" ;;
        S) a=${line:1}; status=${a%% *}; reason=${a#* }; [ "$reason" != "$a" ] || reason= ;;
        E) ended=1; break ;;
      esac
    done < <(if [ "$seq" -ge 0 ]; then curl -sSN -D "$wd/evh" -H "@$wd/auth.reg" -H "Last-Event-ID: $seq" "$server/api/v1/registry/builds/$id/events?from=$seq" 2>/dev/null; else curl -sSN -D "$wd/evh" -H "@$wd/auth.reg" "$server/api/v1/registry/builds/$id/events" 2>/dev/null; fi | sse_decode)
    if [ -n "$ended" ]; then
      if [ "$status" = success ]; then echo "Built $tags_out." >&2; return 0; fi
      echo "Build $status${reason:+: $reason}" >&2; exit 1
    fi
    hc=$(awk 'NR == 1 { print $2 }' "$wd/evh" 2>/dev/null || true)
    case $hc in 401) die "401: could not follow the build." 4 ;; [45]??) die "$hc: could not follow the build." ;; esac
  done
  die "Lost the connection to the server. Check the build in the web app."
}

case $cmd in
  export)
    get_secrets
    [ "$code" = 200 ] || fail_on "$code"
    render ;;
  run)
    [ $# -gt 0 ] || die "usage: nimbus.sh run ... -- cmd" 2
    get_secrets
    [ "$code" = 200 ] || fail_on "$code"
    # exec replaces this shell, so signals and the exit code pass straight through.
    # Values are exported as data (no eval), trailing newlines and all.
    while IFS= read -r line; do kv "$line"; export "$k=$v"; done < <(json pairs <"$body")
    exec "$@" ;;
  agent) agent ;;
  ssh) ssh_cert ;;
  dynamic) dynamic ;;
  kms) kms ;;
  upload) files_upload ;;
  download) files_download ;;
  cat) files_cat ;;
  find) files_find ;;
  du) files_du ;;
  quota) files_quota ;;
  trash) files_trash ;;
  versions) files_versions ;;
  link) files_link ;;
  transfer) files_transfer ;;
  registry) registry_cmd ;;
  __rules) rules_cmd ;;
  __get) get_one "${pos[0]}" ;;
  ls) files_ls ;;
  mkdir) files_mkdir ;;
  rm) files_rm ;;
  mv) files_mv ;;
  sync) sync_cmd ;;
  __send) send_one "${pos[0]}" ;;
  *) die "unknown command $cmd (run, export, agent, ssh, dynamic, kms, upload, download, cat, ls, find, du, quota, trash, versions, link, transfer, mkdir, rm, mv, sync, registry, update, uninstall)" 2 ;;
esac
