#!/usr/bin/env bash
# Runs the file commands through the Node, Go and bash clients against one server and diffs the results.
#   NIMBUS_SERVER=http://localhost:3000 NIMBUS_TOKEN=nmu_... scripts/cli-parity.sh [path/to/nimbus-go-binary]
# The token comes from `nimbus login` (it needs the files scope). Everything lands in /parity-<stamp>
# in My files and is moved to the trash at the end (set KEEP=1 to leave it); the photo uploads also leave
# files in Camera/2019/01 (or 2018/12 west of UTC), which you can look at and trash yourself.
# Each client uploads its own bytes (a 4-letter tag inside every file), so none is skipped as "already uploaded".
set -euo pipefail
cd "$(dirname "$0")/.."
: "${NIMBUS_SERVER:?set NIMBUS_SERVER}" "${NIMBUS_TOKEN:?set NIMBUS_TOKEN}"
export NIMBUS_SERVER NIMBUS_TOKEN
NODE_CLI=(node packages/cli/src/cli.ts)
[ -f packages/cli/dist/cli.js ] && NODE_CLI=(node packages/cli/dist/cli.js)
GO_BIN=${1:-packages/cli-go/dist/nimbus-linux-amd64}
[ -x "$GO_BIN" ] || { echo "Go binary not found ($GO_BIN): build it with 'make -C packages/cli-go' or pass its path." >&2; exit 2; }
declare -A CLI=([node]="${NODE_CLI[*]}" [go]="$GO_BIN" [bash]="bash packages/cli/nimbus.sh")
declare -A TAG=([node]=node [go]=goxx [bash]=bash)
stamp=parity-$(date +%s)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fails=0

nim() { local c=$1; shift; ${CLI[$c]} "$@"; }
# tree REMOTE: every file and folder below it as "kind size path", listed with the Node client.
tree() {
  local dir=$1 prefix=${2:-} k s n
  ${CLI[node]} ls "$dir" | while IFS=$'\t' read -r k s n; do
    if [ "$k" = d ]; then echo "d - $prefix${n%/}"; tree "$dir/${n%/}" "$prefix${n%/}/"; else echo "f $s $prefix$n"; fi
  done
}
mkfixture() { # DIR TAG (the run's stamp goes into the tag, so no earlier run's bytes are "already uploaded")
  set -- "$1" "$2 $stamp"
  mkdir -p "$1/sub dir/deep" "$1/empty-dir"
  printf 'alpha %s\n' "$2" >"$1/a.txt"
  printf 'bravo %s\n' "$2" >"$1/sub dir/b.txt"
  printf 'charlie %s\n' "$2" >"$1/sub dir/deep/c.txt"
  printf '%s' "$2" >"$1/small.bin"
  head -c 9500000 /dev/zero | tr '\0' x >"$1/big.bin"
  printf '%s' "$2" >>"$1/big.bin"
}
check() { # LABEL FILE_A FILE_B
  if diff -u "$2" "$3" >"$work/d"; then echo "ok    $1"; else echo "FAIL  $1"; cat "$work/d"; fails=$((fails + 1)); fi
}
# Tags differ per client, so listings are compared with the tag turned into X.
norm() { sed -e "s/node/X/g; s/goxx/X/g; s/bash/X/g; s#$stamp#S#g" | sort; }

for c in node go bash; do
  t=${TAG[$c]}
  mkfixture "$work/$c/fix" "$t"
  echo "== $c: upload, download, mv, rm"
  nim "$c" upload "$work/$c/fix" --to "$stamp/$t/up" -j 3 >"$work/$c.up"
  nim "$c" upload "$work/$c/fix" --to "$stamp/$t/up" >"$work/$c.up2"
  grep -q '^0 uploaded, 5 skipped' "$work/$c.up2" || { echo "FAIL  $c: the second upload should skip all 5 files"; fails=$((fails + 1)); }
  nim "$c" mkdir "$stamp/$t/moved/here" >/dev/null
  nim "$c" mv "$stamp/$t/up/fix/a.txt" "$stamp/$t/moved/here" >/dev/null
  nim "$c" mv "$stamp/$t/moved/here/a.txt" "$stamp/$t/moved/renamed.txt" >/dev/null
  nim "$c" rm "$stamp/$t/up/fix/small.bin" >/dev/null
  nim "$c" download "$stamp/$t/up/fix" "$work/$c/dl" >/dev/null
  (cd "$work/$c/dl" && find . -type f | sort) >"$work/$c.dl"
  echo "== $c: sync"
  nim "$c" sync "$work/$c/fix" "$stamp/$t/sync" >/dev/null
  printf 'changed %s\n' "$t $stamp" >"$work/$c/fix/a.txt"
  rm "$work/$c/fix/sub dir/b.txt"
  printf 'new\n' >"$work/$c/fix/n.txt"
  nim "$c" sync "$work/$c/fix" "$stamp/$t/sync" --dry-run >"$work/$c.dry"
  nim "$c" sync "$work/$c/fix" "$stamp/$t/sync" >"$work/$c.sync"
  nim "$c" sync "$work/$c/fix" "$stamp/$t/sync" >"$work/$c.sync2"
  grep -q '^0 uploaded, 0 trashed' "$work/$c.sync2" || { echo "FAIL  $c: a repeat sync should do nothing"; fails=$((fails + 1)); }
  echo "== $c: photos"
  mkdir -p "$work/$c/pics/album $t"
  printf 'photo %s\n' "$t $stamp" >"$work/$c/pics/album $t/p-$t.jpg"
  printf 'live %s\n' "$t $stamp" >"$work/$c/pics/album $t/p-$t.MOV"
  printf '{"photoTakenTime":{"timestamp":"1546300800"},"geoData":{"latitude":15.5,"longitude":73.8}}' >"$work/$c/pics/album $t/p-$t.jpg.json"
  nim "$c" upload "$work/$c/pics" --photos --takeout --album-per-folder >"$work/$c.photos"
  tree "$stamp/$t" >"$work/$c.tree"

  echo "== $c: find, cat, versions, du, stdin, link, trash, transfer"
  b=$stamp/$t/b2
  printf 'findme %s\n' "$t $stamp" >"$work/$c/findme-$t.txt"
  nim "$c" upload "$work/$c/findme-$t.txt" --to "$b" >/dev/null
  printf 'two %s\n' "$t $stamp" | nim "$c" upload - --name "findme-$t.txt" --to "$b" --on-conflict version >/dev/null
  { nim "$c" find "findme-$t" --type doc | grep "/$t/" || true
    nim "$c" cat "$b/findme-$t.txt"
    nim "$c" versions "$b/findme-$t.txt" | cut -f1,3,6
    nim "$c" du "$b"
    nim "$c" du "$b" -b
    printf 'piped %s\n' "$t $stamp" | nim "$c" upload - --name piped.txt --to "$b"
    nim "$c" versions restore "$b/findme-$t.txt" 1
    nim "$c" cat "$b/findme-$t.txt"
    nim "$c" quota | cut -f1 | sed 's/^used .*/used/'
  } >"$work/$c.b2" 2>&1
  url=$(nim "$c" link "$b/piped.txt" --expires 1h)
  { nim "$c" link list "$b/piped.txt" | cut -f3,4,6,7
    nim "$c" link revoke "$url"
    nim "$c" link list "$b/piped.txt" | wc -l
  } | sed 's/\t[0-9a-f-]\{36\}$//; s/^revoked .*/revoked/' >"$work/$c.link" 2>&1
  { nim "$c" rm "$b/piped.txt"
    nim "$c" trash | cut -f2,3,5 | grep "$b/" || true
    nim "$c" trash restore "$b/piped.txt"
    nim "$c" ls "$b"
  } >"$work/$c.trash" 2>&1
  { nim "$c" transfer "$work/$c/findme-$t.txt" --link --days 1 | sed 's#/t/[A-Za-z0-9_-]*#/t/T#'
    id=$(nim "$c" transfer list | head -1 | cut -f1); nim "$c" transfer revoke "$id" | sed 's/ .*//'
  } >"$work/$c.transfer" 2>&1 || true

  echo "== $c: two-way sync"
  two=$work/$c/two; mkdir -p "$two/sub" "$two/empty"
  printf 'a %s\n' "$t $stamp" >"$two/a.txt"; printf 'c %s\n' "$t $stamp" >"$two/sub/c.txt"; printf 'x' >"$two/skip.swp"
  printf '*.log\n' >"$two/.nimbusignore"; printf 'log' >"$two/x.log"
  export NIMBUS_CONFIG_DIR=$work/$c/cfg XDG_DATA_HOME=$work/$c/data
  { nim "$c" sync "$two" "$b/two" --two-way --device box --dry-run
    nim "$c" sync "$two" "$b/two" --two-way --device box
    nim "$c" sync "$two" "$b/two" --two-way --device box
    printf 'local %s\n' "$t $stamp" >"$two/a.txt"
    printf 'remote %s\n' "$t $stamp" | nim node upload - --name a.txt --to "$b/two" --on-conflict version >/dev/null
    rm "$two/sub/c.txt"
    nim "$c" sync "$two" "$b/two" --two-way --device box || true
    find "$two" -type f | sed "s#$two/##" | sort
  } >"$work/$c.two" 2>&1
  unset NIMBUS_CONFIG_DIR XDG_DATA_HOME
  tree "$b/two" >"$work/$c.twotree"
done

for c in go bash; do
  check "remote trees (node vs $c)" <(norm <"$work/node.tree") <(norm <"$work/$c.tree")
  check "downloaded files (node vs $c)" <(norm <"$work/node.dl") <(norm <"$work/$c.dl")
  check "sync dry-run output (node vs $c)" <(norm <"$work/node.dry") <(norm <"$work/$c.dry")
  check "sync output (node vs $c)" <(norm <"$work/node.sync") <(norm <"$work/$c.sync")
  check "photos output (node vs $c)" <(norm <"$work/node.photos") <(norm <"$work/$c.photos")
  for k in b2 link trash transfer two twotree; do
    check "$k (node vs $c)" <(norm <"$work/node.$k") <(norm <"$work/$c.$k")
  done
done
echo "-- Camera: three photos with live videos, dated 2019-01-01, each in an album named after its folder, at 15.5 / 73.8:"
tree Camera | grep -E "p-(node|goxx|bash)" || true

[ -n "${KEEP:-}" ] || ${CLI[node]} rm "$stamp" >/dev/null
if [ "$fails" = 0 ]; then echo PASS; else echo "$fails check(s) failed"; exit 1; fi
