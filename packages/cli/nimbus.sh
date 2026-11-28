#!/usr/bin/env bash
# Nimbus Secrets client in bash. Needs bash, curl, and jq or python3. See CONTRACT.md.
# Usage: nimbus.sh run    [--env E] [--project P] [--path /] -- cmd...
#        nimbus.sh export [--env E] [--project P] [--path /] [--format dotenv|json|yaml]
#        nimbus.sh agent  --out FILE [--on-change CMD] [--interval SECONDS] [--format F] [--once]
#        nimbus.sh ssh cert --project P --principal deploy[,root] [--ttl HOURS] [--key FILE.pub] [--out FILE]
#        nimbus.sh dynamic get NAME [--ttl 1h] [--format env|json|url] [--prefix DB_] | dynamic list | dynamic revoke LEASE_ID
#        nimbus.sh kms encrypt|decrypt|sign|verify --key K [--in FILE | --text S | stdin] [--context S] [--signature SIG] [--out FILE]
#        nimbus.sh kms keys
#        nimbus.sh upload PATH... [--to DIR] [--photos] [--album-per-folder] [--takeout] [-j N]
#        nimbus.sh download REMOTE [LOCAL] | ls [REMOTE] | mkdir REMOTE | rm REMOTE | mv SRC DST | sync LOCALDIR REMOTEDIR [--dry-run] [--force]
#        nimbus.sh update | uninstall [--yes]   (get the latest nimbus.sh from your server, or delete this file)
# Env: NIMBUS_TOKEN (or ~/.config/nimbus/config.json from `nimbus login`), NIMBUS_SERVER, NIMBUS_PROJECT, NIMBUS_ENV.
# ./.nimbus.json (from `nimbus init`) gives project, env, path and server when nothing else does.
set -euo pipefail

die() { echo "nimbus: $1" >&2; exit "${2:-1}"; }
cmd=${1:-}
if [ -n "$cmd" ]; then shift; else die "usage: nimbus.sh run|export|agent|ssh|dynamic|kms|upload|download|ls|mkdir|rm|mv|sync|update|uninstall [options] (see the top of this file)" 2; fi
project=${NIMBUS_PROJECT:-}; env=${NIMBUS_ENV:-}; path=; fmt=
out=; onchange=; interval=30; once=; principal=; ttl=; key=; prefix=DB_; infile=; text=; has_text=; context=; signature=; server_flag=
to=; jobs=4; photos=; albums=; takeout=; dryrun=; force=; yes=
pos=()
opt() { # opt NAME VALUE
  case $1 in
    --project) project=$2 ;; --env) env=$2 ;; --path) path=$2 ;; --format) fmt=$2 ;; --server) server_flag=$2 ;;
    --out) out=$2 ;; --on-change) onchange=$2 ;; --interval) interval=$2 ;;
    --principal) principal=$2 ;; --ttl) ttl=$2 ;; --key) key=$2 ;; --prefix) prefix=$2 ;;
    --to) to=$2 ;; --jobs) jobs=$2 ;;
    --in) infile=$2 ;; --text) text=$2; has_text=1 ;; --context) context=$2 ;; --signature) signature=$2 ;;
    *) die "unknown option $1" 2 ;;
  esac
}
while [ $# -gt 0 ]; do
  case $1 in
    --) shift; break ;;
    --once) once=1 ;;
    --photos) photos=1 ;; --album-per-folder) albums=1 ;; --takeout) takeout=1 ;; --dry-run) dryrun=1 ;; --force) force=1 ;; --yes|-y) yes=1 ;;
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
  rm -f "$me" || die "Can't remove $me. Run it again with sudo." 1
  echo "Removed $me. A sign-in saved by nimbus login stays until you run nimbus logout or sign it out in Account → Command line."
}

# Before the token check and .nimbus.json: neither needs a sign-in, and update must not follow a project's server.
case $cmd in update) self_update; exit ;; uninstall) self_uninstall; exit ;; esac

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
# jbody s:KEY=VALUE n:KEY=NUMBER a:KEY=v1,v2 ...: a JSON object.
jbody() {
  if command -v jq >/dev/null; then
    jq -nc '$ARGS.positional | map(capture("^(?<t>[sna]):(?<k>[^=]*)=(?<v>.*)$"; "s") | {(.k): (if .t == "n" then (.v | tonumber) elif .t == "a" then (.v | split(",")) else .v end)}) | add // {}' --args "$@"
  else python3 -c 'import sys,json
o={}
for a in sys.argv[1:]:
    t,_,kv=a.partition(":"); k,_,v=kv.partition("=")
    o[k]=float(v) if t=="n" else v.split(",") if t=="a" else v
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
[ -n "$token" ] || die "no token: set NIMBUS_TOKEN or run 'nimbus login'" 4
[ -n "$server" ] || die "no server: set NIMBUS_SERVER" 2

body=$(mktemp); hdrs=$(mktemp); reqf=$(mktemp); wd=$(mktemp -d); trap 'rm -rf "$body" "$hdrs" "$reqf" "$wd"' EXIT
case $jobs in '' | *[!0-9]* | 0) jobs=4 ;; esac
code=
# get_secrets [ETAG]: GET /secrets into $body (headers in $hdrs); sets $code (000: unreachable).
get_secrets() {
  local args=(--get --data-urlencode "path=$path" --data-urlencode "expand=true")
  [ -n "$project" ] && args+=(--data-urlencode "project=$project")
  [ -n "$env" ] && args+=(--data-urlencode "env=$env")
  [ -n "${1:-}" ] && args+=(-H "If-None-Match: $1")
  code=$(curl -sS -o "$body" -D "$hdrs" -w '%{http_code}' -H "Authorization: Bearer $token" "${args[@]}" "${server%/}/api/v1/secrets/secrets") || code=000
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
  local args=(-X "$1" -H "Authorization: Bearer $token" -H "Accept: application/json")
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
  args=(-X "$1" -H "Authorization: Bearer $token" -H "Accept: application/json")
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
upload_all() {
  local mf=$1 skip=$2 photos=$3 conflict=$4 c tk tus pf=0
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
    fcall POST /uploads/plan "$(awk -F'\t' '{ print $2 "\t" $3 }' "$c" | plan_body "$pf")"
    [ -z "$(jget error <"$body")" ] || die "$(jget error <"$body")"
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
    md="filename $(b64 "${remote##*/}"),token $(b64 "$tk"),path $(b64 "$remote"),onConflict $(b64 "$NIMBUS_CONFLICT")"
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
  state=${cfg%/*}/uploads/$(printf '%s\n%s\n%s' "$server" "$remote" "$sha" | hashline)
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
  if fapi POST /uploads/finish "$fb"; then rm -f "$state"; printf 'uploaded %s (%s)\n' "$remote" "$size"
  else printf 'failed %s: %s\n' "$remote" "$(errmsg)"; fi
}
summary() {
  printf '%s uploaded, %s skipped, %s failed\n' "$nup" "$nskip" "$nfail"
  [ "$nfail" = 0 ] || exit 1
}

files_upload() {
  [ ${#pos[@]} -gt 0 ] || die "Usage: nimbus upload <paths...> [--to DIR] [--photos] [--album-per-folder] [--takeout] [-j N]" 2
  [ -z "$photos" ] || [ -z "$to" ] || die "Use --photos or --to, not both." 2
  collect "$(cleanremote "$to")" "$photos" "$takeout" "$albums" "" "${pos[@]}" 3>&1 >"$wd/manifest"
  nup=0; nskip=0; nfail=0
  [ ! -s "$wd/manifest" ] || upload_all "$wd/manifest" 1 "$photos" rename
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
  if [ "$rkind" = file ]; then
    dest=$rname
    if [ -n "${pos[1]:-}" ]; then dest=${pos[1]}; [ ! -d "$dest" ] || dest=$dest/$rname; fi
    fetch_to "$rid" "$dest" "$rsize" || die "couldn't download $dest"
    echo "downloaded $dest ($rsize)"; return
  fi
  base=${pos[1]:-${rname:-files}}
  mkdir -p "$base"
  tree_tsv "$rid" >"$wd/tree"
  while IFS=$'\t' read -r id path kind size sha vid; do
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

files_sync() {
  [ -n "${pos[0]:-}" ] && [ ${#pos[@]} -ge 2 ] || die "Usage: nimbus sync <local dir> <remote dir> [--dry-run]" 2
  local remote root abs c ids full
  remote=$(cleanremote "${pos[1]}")
  [ -n "$remote" ] || [ -n "$force" ] || die "That would mirror into the whole of My files and trash everything else there. Name a folder, or add --force." 2
  [ -d "${pos[0]}" ] || die "Not a folder: ${pos[0]}" 2
  abs=$(cd "${pos[0]}" && pwd); root=${abs##*/}/
  collect "" "" "" "" 1 "${pos[0]}" 3>&1 >"$wd/m0"
  awk -F'\t' -v OFS='\t' -v root="$root" '{ $2 = substr($2, length(root) + 1); print }' "$wd/m0" >"$wd/manifest"
  hash_manifest "$wd/manifest" "$wd/h"
  awk -F'\t' '$4 == "-" { bad = 1 } END { exit bad }' "$wd/h" || die "Couldn't read some local files."
  : >"$wd/R"
  if resolve "$remote"; then
    [ "$rkind" = folder ] || die "/$remote is a file."
    tree_tsv "$rid" >"$wd/R"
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
  ls) files_ls ;;
  mkdir) files_mkdir ;;
  rm) files_rm ;;
  mv) files_mv ;;
  sync) files_sync ;;
  __send) send_one "${pos[0]}" ;;
  *) die "unknown command $cmd (run, export, agent, ssh, dynamic, kms, upload, download, ls, mkdir, rm, mv, sync, update, uninstall)" 2 ;;
esac
