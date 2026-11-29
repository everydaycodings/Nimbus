#!/usr/bin/env bash
# Runs the file commands through the Node, Go and bash clients against one server and diffs the results.
#   NIMBUS_SERVER=http://localhost:3000 NIMBUS_TOKEN=nmu_... scripts/cli-parity.sh [path/to/nimbus-go-binary]
# The token comes from `nimbus login` (it needs the files scope). Everything lands in /parity-<stamp>
# in My files and is moved to the trash at the end (set KEEP=1 to leave it); the photo uploads also leave
# files in Camera/2019/01 (or 2018/12 west of UTC), which you can look at and trash yourself.
# ONLY_B3=1 runs just the batch 3 cases (buckets, registry, whoami, help); NIMBUS_TOKEN_NOSCOPE adds the scope errors.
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
trap '[ -n "${KEEPW:-}" ] && echo "kept $work" || rm -rf "$work"' EXIT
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
  [ -z "${ONLY_B3:-}" ] || break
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

# ---- Batch 3: whoami, help, buckets, registry (CONTRACT.md "Batch 3") ----
# Each client works on its own bucket and repository (cli3p-TAG-STAMP); outputs are masked (ids, secrets, times, URLs) and compared.
# NIMBUS_TOKEN_NOSCOPE (optional): a sign-in without buckets/registry, for the scope errors.
regns=$(${CLI[node]} whoami --json | sed -n 's/.*"namespace": "\(.*\)".*/\1/p')
mask() {
  sed -E -e "s/node|goxx|bash/X/g; s#$stamp#S#g" \
    -e 's/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/UUID/g' \
    -e 's/"[0-9]{4}-[0-9]{2}-[0-9]{2}T[^"]*"/"TIME"/g; s/[0-9]{4}-[0-9]{2}-[0-9]{2}( [0-9]{2}:[0-9]{2})?/TIME/g' \
    -e 's/NMS3[A-Z0-9]{16}/NMS3KEY/g; s/(secret access key  |AWS_SECRET_ACCESS_KEY=|aws_secret_access_key = )[^ ]+$/\1SECRET/' \
    -e 's/"(secret|token|accessKeyId)": "[^"]*"/"\1": "V"/g; s/^(nm[a-z]*_|NMCR|whsec_)[A-Za-z0-9_-]+$/TOKEN/' \
    -e 's#https?://[^ ]*\?X-Amz-[^ ]*#PRESIGNED#; s/^([0-9a-f]{8})( |$)/ID8\2/; s/  [0-9a-f]{8}  /  ID8  /g; s/\(([0-9a-f]{8})\)/(ID8)/g' \
    -e 's/(webhook|build|revoke|key [^ ]*) [0-9a-f]{8}/\1 ID8/g'
}
run3() { # CLIENT ARGS...: one block per command: the command, stdout, stderr, exit code
  local c=$1 rc=0; shift
  echo "\$ $*"; nim "$c" "$@" 2>"$work/err" </dev/null || rc=$?
  echo "-- stderr"; cat "$work/err"; echo "-- exit $rc"
}
run3s() { # like run3, stdout sorted (parallel uploads finish in any order)
  local c=$1 rc=0; shift
  echo "\$ $*"; nim "$c" "$@" >"$work/out" 2>"$work/err" </dev/null || rc=$?
  LC_ALL=C sort "$work/out"; echo "-- stderr"; cat "$work/err"; echo "-- exit $rc"
}
for c in node go bash; do
  t=${TAG[$c]}; bk=cli3p-$t-$stamp; bk=${bk//parity-/}; rp=$regns/cli3p-$t-${stamp#parity-}
  d=$work/$t/b3; mkdir -p "$d/up/sub dir" "$d/down"
  printf 'one %s\n' "$t $stamp" >"$d/up/a.txt"; printf 'two %s\n' "$t $stamp" >"$d/up/sub dir/b c.txt"; printf 'uni %s\n' "$t $stamp" >"$d/up/ünï \$x'q.txt"
  printf '[{"origins":["*"],"methods":["GET"],"headers":[],"expose":["ETag"],"maxAgeSeconds":60}]' >"$d/cors.json"
  printf '[{"id":"r1","prefix":"logs/","expireDays":30,"noncurrentDays":null}]' >"$d/lc.json"
  printf '{bad' >"$d/bad.json"
  echo "== $c: batch 3"
  export NIMBUS_CONFIG_DIR=$work/$c/cfg3
  { set +e # a failing grep or command is part of the output, not the end of the run
    run3 "$c" whoami | sed -E 's/^(storage|buckets|registry) .*/\1 N/; s/^  (storage|buckets|registry) .*/  \1 N/'
    run3 "$c" help; run3 "$c" help s3; run3 "$c" help s3 cp; run3 "$c" registry tags -h; run3 "$c" lss; run3 "$c" s3 cpp; run3 "$c" registry tgs
    run3 "$c" help nosuch; run3 "$c" s3; run3 "$c" registry; run3 "$c" s3 keys zz
    run3 "$c" s3 create "$bk"; run3 "$c" s3 create "$bk"
    run3 "$c" s3 ls | grep -E "^(NAME|$bk |-- )"
    run3 "$c" s3 info "$bk"; run3 "$c" s3 info "$bk" --json; run3 "$c" s3 info nosuch-$stamp
    run3 "$c" s3 quiet "$bk" on; run3 "$c" s3 quiet "$bk" off; run3 "$c" s3 quota "$bk" 5MB; run3 "$c" s3 quota "$bk" 1.5gb --json; run3 "$c" s3 quota "$bk" off
    run3 "$c" s3 cors "$bk" "$d/cors.json"; run3 "$c" s3 cors "$bk" --show; run3 "$c" s3 cors "$bk" "$d/bad.json"; run3 "$c" s3 cors "$bk" --clear
    run3 "$c" s3 lifecycle "$bk" "$d/lc.json"; run3 "$c" s3 lifecycle "$bk" --show; run3 "$c" s3 info "$bk"; run3 "$c" s3 lifecycle "$bk" --clear --json
    run3 "$c" s3 metrics "$bk"; run3 "$c" s3 metrics "$bk" --range 30d --json | grep -c '"range": "30d"'; run3 "$c" s3 activity "$bk"
    run3 "$c" s3 cp "$d/up/a.txt" "s3://$bk/"; run3 "$c" s3 cp "$d/up" "s3://$bk/tree"; run3s "$c" s3 cp "$d/up" "s3://$bk/tree" --recursive
    run3 "$c" s3 ls "s3://$bk"; run3 "$c" s3 ls "s3://$bk/tree/"; run3 "$c" s3 ls "$bk" --recursive; run3 "$c" s3 ls "s3://$bk/nothing"
    run3 "$c" s3 cp "s3://$bk/tree/ünï \$x'q.txt" "$d/down/"; run3 "$c" s3 cp "s3://$bk/tree" "$d/down/t"; run3s "$c" s3 cp "s3://$bk/tree" "$d/down/t" --recursive
    run3 "$c" s3 cp "s3://$bk/missing.txt" "$d/down/"
    (cd "$d/down" && find . -type f | LC_ALL=C sort && cat "t/sub dir/b c.txt")
    printf 'changed %s\n' "$t $stamp" >"$d/up/a.txt"; rm "$d/up/sub dir/b c.txt"; printf 'new\n' >"$d/up/n.txt"
    run3 "$c" s3 sync "$d/up" "s3://$bk/tree" --dry-run; run3 "$c" s3 sync "$d/up" "s3://$bk/tree" --delete --dry-run
    run3 "$c" s3 sync "$d/up" "s3://$bk/tree" --delete; run3s "$c" s3 sync "$d/up" "s3://$bk/tree" --delete --yes; run3 "$c" s3 sync "$d/up" "s3://$bk/tree" --delete --yes
    printf 'stray\n' >"$d/down/t/stray.txt"
    run3 "$c" s3 sync "s3://$bk/tree" "$d/down/t" --delete --dry-run; run3s "$c" s3 sync "s3://$bk/tree" "$d/down/t" --delete --yes --exclude 'n.*'
    (cd "$d/down/t" && find . -type f | LC_ALL=C sort)
    run3 "$c" s3 presign "s3://$bk/a.txt" --expires 2h | sed -E 's#^http.*#URL#'
    run3 "$c" s3 rm "s3://$bk/a.txt"; run3 "$c" s3 rm "s3://$bk/tree"; run3 "$c" s3 rm "s3://$bk/tree" --recursive; run3 "$c" s3 rm "s3://$bk/tree" --recursive --yes
    run3 "$c" s3 ls "s3://$bk" --recursive
    run3 "$c" s3 keys create --bucket "$bk" --read-only --name "cli3p $t" --env | sed -E 's/^(AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY)=.*/\1=V/'
    run3 "$c" s3 keys create --bucket "$bk" --name "cli3p2 $t" --aws-profile p3 | sed -E 's/^(aws_access_key_id|aws_secret_access_key) = .*/\1 = V/'
    run3 "$c" s3 keys create --bucket "$bk" --name "cli3p3 $t" --expires 2027-01-31 | sed -E 's/^(access key id|secret access key) .*/\1 V/'
    run3 "$c" s3 keys ls | grep -E "^(ID|-- )|cli3p.? $t"
    run3 "$c" s3 keys info "cli3p $t"; run3 "$c" s3 keys disable "cli3p $t"; run3 "$c" s3 keys enable "cli3p $t"
    run3 "$c" s3 keys rotate "cli3p $t"; run3 "$c" s3 keys rotate "cli3p $t" --grace 0 --yes | sed -E 's/^(access key id|secret access key) .*/\1 V/'
    run3 "$c" s3 keys revoke "cli3p $t"; run3 "$c" s3 keys revoke "cli3p $t" --yes; run3 "$c" s3 keys revoke "cli3p2 $t" --yes; run3 "$c" s3 keys revoke "cli3p3 $t" --yes
    run3 "$c" s3 keys info "cli3p $t"
    run3 "$c" s3 public "$bk" on; run3 "$c" s3 public "$bk" off
    nim "$c" mkdir "$stamp-b3/$t/m" >/dev/null; run3 "$c" s3 mark "$stamp-b3/$t/m" --name "$bk-m"; run3 "$c" s3 mark "$stamp-b3/$t/nope" --name "$bk-n"
    run3 "$c" s3 mark "$stamp-b3/$t/m" --name "$bk-m"; run3 "$c" s3 info "$bk-m" | grep -E '^(folder|-- )'; run3 "$c" s3 unmark "$bk-m" --yes
    run3 "$c" s3 rename "$bk" "$bk-r"; run3 "$c" s3 rm "$bk-r"; run3 "$c" s3 rm "$bk-r" --yes; run3 "$c" s3 info "$bk-r"
    run3 "$c" registry ls | grep -E "^(REPO|-- )|$rp"
    run3 "$c" registry create "$rp" --description "from $t"; run3 "$c" registry info "$rp"; run3 "$c" registry info "$rp" --json | grep -E '"(fullName|description)"'
    run3 "$c" registry visibility "$rp" public; run3 "$c" registry visibility "$rp" private; run3 "$c" registry description "$rp" "it's \$5 \"x\""
    printf '# readme %s\n' "$t" >"$d/readme.md"; run3 "$c" registry readme "$rp" "$d/readme.md"; run3 "$c" registry readme "$rp"; run3 "$c" registry readme "$rp" --clear
    run3 "$c" registry immutable "$rp" 'v*' 'release-*'; run3 "$c" registry immutable "$rp"; run3 "$c" registry immutable "$rp" --clear
    run3 "$c" registry tags "$rp"; run3 "$c" registry access "$rp"; run3 "$c" registry orgs
    run3 "$c" registry tokens create "cli3p-$t" --access push --repo "$rp" --expires 30d; run3 "$c" registry tokens | grep -E "^(ID|-- )|cli3p-$t"
    tid=$(nim "$c" registry tokens --json | tr -d '\n ' | grep -o "\"id\":\"[^\"]*\",\"name\":\"cli3p-$t\"" | cut -d'"' -f4)
    run3 "$c" registry tokens revoke "$tid"; run3 "$c" registry tokens revoke "${tid:0:8}" --yes
    run3 "$c" registry webhooks "$rp" add https://example.com/hook --events push; run3 "$c" registry webhooks "$rp"
    hid=$(nim "$c" registry webhooks "$rp" --json | grep -o '"id": "[^"]*"' | head -1 | cut -d'"' -f4)
    run3 "$c" registry webhooks "$rp" disable "$hid"; run3 "$c" registry webhooks "$rp" rm "$hid"; run3 "$c" registry webhooks "$rp" rm "$hid" --yes
    run3 "$c" registry cleanup "$rp"; run3 "$c" registry cleanup "$rp" set --keep-last 3; run3 "$c" registry cleanup "$rp" --preview; run3 "$c" registry cleanup "$rp" set --inherit
    run3 "$c" registry trash | grep -E "^(ID|-- )|cli3p-$t|empty"
    run3 "$c" registry login --no-docker --expires 30d | sed -E 's/^nm[a-z]*_.*/TOKEN/'; run3 "$c" registry logout
    run3 "$c" registry archive "$rp"; run3 "$c" registry ls | grep -E "^(REPO|-- )|$rp"; run3 "$c" registry unarchive "$rp"
    run3 "$c" registry rename "$rp" "${rp#*/}-n"; run3 "$c" registry info "$rp-n" | grep -E '^(repo|moved|-- )'; rp=$rp-n
    run3 "$c" registry rm "$rp"; run3 "$c" registry rm "$rp" --yes; run3 "$c" registry info "$rp"; run3 "$c" registry info "$regns/nosuch-$stamp"; run3 "$c" registry info bad
    if [ -n "${NIMBUS_TOKEN_NOSCOPE:-}" ]; then
      NIMBUS_TOKEN=$NIMBUS_TOKEN_NOSCOPE run3 "$c" s3 ls; NIMBUS_TOKEN=$NIMBUS_TOKEN_NOSCOPE run3 "$c" registry ls
    fi
    NIMBUS_TOKEN=nmu_bogus run3 "$c" s3 ls
  } 2>&1 | mask >"$work/$c.b3"
  # Out of the registry trash too (the repo, renamed), and the marked folder out of My files.
  for id in $(${CLI[node]} registry trash --json | tr -d '\n ' | grep -o "\"kind\":\"repo\",\"id\":\"[^\"]*\",\"label\":\"$rp-n\"" | cut -d'"' -f8); do ${CLI[node]} registry trash rm "$id" --yes >/dev/null; done
  unset NIMBUS_CONFIG_DIR
done

for c in go bash; do
  check "batch 3 (node vs $c)" "$work/node.b3" "$work/$c.b3"
  [ -z "${ONLY_B3:-}" ] || continue
  check "remote trees (node vs $c)" <(norm <"$work/node.tree") <(norm <"$work/$c.tree")
  check "downloaded files (node vs $c)" <(norm <"$work/node.dl") <(norm <"$work/$c.dl")
  check "sync dry-run output (node vs $c)" <(norm <"$work/node.dry") <(norm <"$work/$c.dry")
  check "sync output (node vs $c)" <(norm <"$work/node.sync") <(norm <"$work/$c.sync")
  check "photos output (node vs $c)" <(norm <"$work/node.photos") <(norm <"$work/$c.photos")
  for k in b2 link trash transfer two twotree; do
    check "$k (node vs $c)" <(norm <"$work/node.$k") <(norm <"$work/$c.$k")
  done
done
[ -n "${ONLY_B3:-}" ] || echo "-- Camera: three photos with live videos, dated 2019-01-01, each in an album named after its folder, at 15.5 / 73.8:"
[ -n "${ONLY_B3:-}" ] || tree Camera | grep -E "p-(node|goxx|bash)" || true

[ -n "${KEEP:-}" ] || ${CLI[node]} rm "$stamp-b3" >/dev/null
# A removed bucket leaves its folder in My files: those go to the trash too.
[ -n "${KEEP:-}" ] || for t in node goxx bash; do ${CLI[node]} rm "S3 buckets/cli3p-$t-${stamp#parity-}" >/dev/null; done
[ -n "${KEEP:-}" ] || [ -n "${ONLY_B3:-}" ] || ${CLI[node]} rm "$stamp" >/dev/null
if [ "$fails" = 0 ]; then echo PASS; else echo "$fails check(s) failed"; exit 1; fi
