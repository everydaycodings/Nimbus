#!/usr/bin/env bash
# Interactive production setup: asks a few questions, writes .env, starts Nimbus
# with Docker Compose, and (if you say so) puts nginx with HTTPS in front.
# Run from anywhere as a user that can use Docker: ./setup.sh
set -euo pipefail
cd "$(dirname "$0")"

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

# ask VAR "Question" [default]. Answers go into .env single-quoted, so they
# can't contain a single quote.
ask() {
  local answer
  while :; do
    read -rp "$2${3:+ [$3]}: " answer
    [[ "$answer" != *"'"* ]] && break
    warn "Single quotes (') aren't allowed."
  done
  printf -v "$1" '%s' "${answer:-${3:-}}"
}
ask_secret() {
  local answer
  while :; do
    read -rsp "$2: " answer
    echo
    [[ "$answer" != *"'"* ]] && break
    warn "Single quotes (') aren't allowed."
  done
  printf -v "$1" '%s' "$answer"
}
# confirm "Question" y|n  → exit status
confirm() {
  local answer hint="y/N"
  [ "$2" = y ] && hint="Y/n"
  read -rp "$1 [$hint]: " answer
  answer="${answer:-$2}"
  [[ "$answer" =~ ^[Yy] ]]
}
# choose VAR "Question" "option 1" "option 2" … → VAR is the number picked
choose() {
  local var=$1 q=$2 i answer
  shift 2
  echo "$q"
  for i in $(seq $#); do echo "  $i) ${!i}"; done
  while :; do
    read -rp "Choose 1-$# [1]: " answer
    answer=${answer:-1}
    [[ "$answer" =~ ^[0-9]+$ ]] && [ "$answer" -ge 1 ] && [ "$answer" -le $# ] && break
  done
  printf -v "$var" '%s' "$answer"
}
# set_env KEY VALUE: sets KEY's line in .env, adding it if missing.
set_env() {
  KEY="$1" VALUE="$2" awk 'BEGIN { k = ENVIRON["KEY"] "=" }
    index($0, k) == 1 { print k ENVIRON["VALUE"]; found = 1; next } { print }
    END { if (!found) print k ENVIRON["VALUE"] }' .env > .env.tmp
  mv .env.tmp .env
}
# Free text goes in single quotes so compose takes $ and # literally.
quoted() { [ -n "$1" ] && printf "'%s'" "$1" || true; }
valid_domain() { [[ "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}$ ]]; }
env_value() { sed -n "s/^$1=['\"]\{0,1\}\([^ #'\"]*\).*/\1/p" .env 2>/dev/null | tail -n1; }
has_profile() { [[ ",$PROFILES," == *",$1,"* ]]; }

# --- Checks -------------------------------------------------------------------
bold "Nimbus setup"
command -v docker >/dev/null || die "Docker isn't installed. See https://docs.docker.com/engine/install/"
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 isn't installed (docker compose)."
docker info >/dev/null 2>&1 ||
  die "Can't talk to Docker. Start it, or add yourself to the docker group: sudo usermod -aG docker \$USER (then log in again)."

# --- Questions ----------------------------------------------------------------
write_env=y
if [ -f .env ]; then
  warn ".env already exists."
  echo "  Keeping it is right if Nimbus has run before: a new .env makes new secrets,"
  echo "  and the existing database won't accept the new password."
  if confirm "Keep the existing .env?" y; then write_env=n; fi
fi

if [ "$write_env" = y ]; then
  bold "Domain"
  echo "The app's public name needs a DNS A record pointing at this server."
  while :; do
    ask DOMAIN "App domain, e.g. nimbus.example.com"
    valid_domain "$DOMAIN" && break
    warn "That doesn't look like a domain name."
  done

  bold "Database"
  choose db "Which Postgres should Nimbus use?" \
    "Run one here in Docker (recommended)" \
    "My own Postgres (managed, or already on this server)"
  PROFILES=""
  if [ "$db" = 1 ]; then
    PROFILES=postgres
    POSTGRES_PASSWORD=$(openssl rand -hex 24)
    DATABASE_URL="postgres://nimbus:$POSTGRES_PASSWORD@postgres:5432/nimbus"
    HOST_DATABASE_URL="postgres://nimbus:$POSTGRES_PASSWORD@127.0.0.1:54340/nimbus"
  else
    echo "Use an empty database. Its user must be allowed to create the pg_trgm extension."
    while :; do
      ask_secret DATABASE_URL "Database URL, postgres://user:password@host:5432/dbname (hidden)"
      [[ "$DATABASE_URL" =~ ^postgres(ql)?://[^@]+@[^/]+/.+ ]] && break
      warn "That doesn't look like postgres://user:password@host:port/dbname."
    done
    # Inside a container, localhost is the container. This host is host.docker.internal
    # there, while the backup worker (host network) still sees it as 127.0.0.1.
    HOST_DATABASE_URL="$DATABASE_URL"
    if [[ "$DATABASE_URL" =~ @(localhost|127\.0\.0\.1)[:/] ]]; then
      DATABASE_URL=$(sed -E 's/@(localhost|127\.0\.0\.1)([:\/])/@host.docker.internal\2/' <<<"$DATABASE_URL")
      HOST_DATABASE_URL=$(sed -E 's/@(localhost|127\.0\.0\.1)([:\/])/@127.0.0.1\2/' <<<"$HOST_DATABASE_URL")
      warn "Postgres on this server: it must listen on the Docker bridge (listen_addresses) and"
      warn "allow 172.16.0.0/12 in pg_hba.conf, or the containers can't reach it."
    fi
  fi

  bold "File storage"
  choose storage "Where should files be stored?" \
    "Run MinIO here in Docker (needs a second domain, e.g. s3.$DOMAIN)" \
    "My own S3-compatible storage (AWS S3, Cloudflare R2, Backblaze B2, Wasabi, …)"
  if [ "$storage" = 1 ]; then
    PROFILES="${PROFILES:+$PROFILES,}minio"
    echo "Browsers download files from storage directly, so it needs its own public name"
    echo "with a DNS A record pointing here too."
    while :; do
      ask S3_DOMAIN "Storage domain" "s3.$DOMAIN"
      valid_domain "$S3_DOMAIN" && [ "$S3_DOMAIN" != "$DOMAIN" ] && break
      warn "Use a domain name different from the app's."
    done
    S3_ENDPOINT="https://$S3_DOMAIN" S3_REGION=us-east-1 S3_BUCKET=nimbus S3_ACCESS_KEY=nimbus
    S3_SECRET_KEY=$(openssl rand -hex 24) S3_FORCE_PATH_STYLE=true
  else
    S3_DOMAIN=""
    echo "Examples of endpoints: R2 https://<account-id>.r2.cloudflarestorage.com,"
    echo "B2 https://s3.<region>.backblazeb2.com, Wasabi https://s3.<region>.wasabisys.com."
    ask S3_ENDPOINT "Endpoint URL (empty for AWS S3)"
    [ -z "$S3_ENDPOINT" ] || [[ "$S3_ENDPOINT" =~ ^https?:// ]] || S3_ENDPOINT="https://$S3_ENDPOINT"
    ask S3_REGION "Region (R2 uses auto)" us-east-1
    while :; do
      ask S3_BUCKET "Bucket name (create it first)"
      [ -n "$S3_BUCKET" ] && break
    done
    ask S3_ACCESS_KEY "Access key ID"
    ask_secret S3_SECRET_KEY "Secret access key (hidden)"
    S3_FORCE_PATH_STYLE=false
    confirm "Use path-style URLs? (only self-hosted MinIO, Garage, SeaweedFS usually need it)" n &&
      S3_FORCE_PATH_STYLE=true
  fi

  bold "Email (optional)"
  echo "Used for password resets and notices. You can also set it up later in Admin → System → Email."
  EMAIL_TRANSPORT=""
  if confirm "Set up email now?" n; then
    while :; do
      ask EMAIL_TRANSPORT "Send with smtp or resend" smtp
      [[ "$EMAIL_TRANSPORT" =~ ^(smtp|resend)$ ]] && break
    done
    ask EMAIL_FROM "From address" "Nimbus <nimbus@$DOMAIN>"
    if [ "$EMAIL_TRANSPORT" = smtp ]; then
      ask SMTP_HOST "SMTP host"
      ask SMTP_PORT "SMTP port" 587
      SMTP_SECURE=false
      [ "$SMTP_PORT" = 465 ] && SMTP_SECURE=true
      ask SMTP_USER "SMTP username (empty for none)"
      SMTP_PASSWORD=""
      [ -n "$SMTP_USER" ] && ask_secret SMTP_PASSWORD "SMTP password (hidden)"
    else
      ask_secret RESEND_API_KEY "Resend API key (hidden)"
    fi
  fi

  bold "Sign in with Google or GitHub (optional)"
  GOOGLE_CLIENT_ID="" GOOGLE_CLIENT_SECRET="" GITHUB_CLIENT_ID="" GITHUB_CLIENT_SECRET=""
  if confirm "Add Google sign-in?" n; then
    echo "  Callback URL: https://$DOMAIN/api/auth/callback/google"
    ask GOOGLE_CLIENT_ID "Google client ID"
    ask_secret GOOGLE_CLIENT_SECRET "Google client secret (hidden)"
  fi
  if confirm "Add GitHub sign-in?" n; then
    echo "  Callback URL: https://$DOMAIN/api/auth/callback/github"
    ask GITHUB_CLIENT_ID "GitHub client ID"
    ask_secret GITHUB_CLIENT_SECRET "GitHub client secret (hidden)"
  fi
else
  DOMAIN=$(env_value DOMAIN)
  S3_DOMAIN=$(env_value S3_DOMAIN)
  [ -n "$DOMAIN" ] || die "DOMAIN is empty in .env."
  if grep -q '^COMPOSE_PROFILES=' .env; then
    PROFILES=$(env_value COMPOSE_PROFILES)
  else
    # Written by the first setup.sh, which always ran Postgres and MinIO here.
    PROFILES=postgres,minio
    pw=$(env_value POSTGRES_PASSWORD)
    [ -n "$pw" ] && [ -n "$S3_DOMAIN" ] || die "This .env is missing POSTGRES_PASSWORD or S3_DOMAIN."
    set_env DATABASE_URL "postgres://nimbus:$pw@postgres:5432/nimbus"
    set_env HOST_DATABASE_URL "postgres://nimbus:$pw@127.0.0.1:54340/nimbus"
    set_env S3_ENDPOINT "https://$S3_DOMAIN"
    set_env S3_REGION us-east-1
    set_env S3_BUCKET nimbus
    set_env S3_ACCESS_KEY nimbus
    set_env S3_FORCE_PATH_STYLE true
    echo "Updated .env from the earlier setup's format (same secrets)."
  fi
  has_profile postgres || has_profile minio || grep -q '^DATABASE_URL=.' .env ||
    die "DATABASE_URL is empty in .env."
fi

bold "Backups (optional)"
echo "The backup worker dumps the database and copies files to S3-compatible storage"
echo "you choose later in Admin → System → Backups. It needs this server's Docker socket,"
echo "which is root-level access, so it's opt-in."
PROFILES=$(tr ',' '\n' <<<"$PROFILES" | grep -vx -e backup -e '' | paste -sd, || true)
default=n
[ "$write_env" = n ] && [[ ",$(env_value COMPOSE_PROFILES)," == *",backup,"* ]] && default=y
confirm "Run the backup worker?" "$default" && PROFILES="${PROFILES:+$PROFILES,}backup"

bold "Push notifications (optional)"
echo "The Android app gets instant notifications through ntfy or another UnifiedPush app."
echo "Without a server here it uses ntfy.sh (or your distributor's own): no change needed."
PROFILES=$(tr ',' '\n' <<<"$PROFILES" | grep -vx -e push -e '' | paste -sd, || true)
default=n
[ "$write_env" = n ] && [[ ",$(env_value COMPOSE_PROFILES)," == *",push,"* ]] && default=y
confirm "Self-host push notifications (ntfy)?" "$default" && PROFILES="${PROFILES:+$PROFILES,}push"

bold "AI search (optional)"
echo "Search speech in videos, find photos by what's in them, and group faces. It runs on"
echo "this server's CPU, needs about 3 GB of RAM while working and a few GB of disk for models."
echo "You turn each feature on later in Admin → System → AI."
PROFILES=$(tr ',' '\n' <<<"$PROFILES" | grep -vx -e ml -e '' | paste -sd, || true)
default=n
[ "$write_env" = n ] && [[ ",$(env_value COMPOSE_PROFILES)," == *",ml,"* ]] && default=y
confirm "Run the AI service (nimbus-ml)?" "$default" && PROFILES="${PROFILES:+$PROFILES,}ml"

bold "Website archive (optional)"
echo "Members save web pages as HTML, PDF, a screenshot and text (More → Website archive)."
echo "Pages open in a separate headless Chromium container, capped at 2 GB of RAM by default."
PROFILES=$(tr ',' '\n' <<<"$PROFILES" | grep -vx -e browser -e '' | paste -sd, || true)
default=n
[ "$write_env" = n ] && [[ ",$(env_value COMPOSE_PROFILES)," == *",browser,"* ]] && default=y
BROWSER=n
if confirm "Run the browser service for Website archive?" "$default"; then
  PROFILES="${PROFILES:+$PROFILES,}browser"
  BROWSER=y
fi

bold "Virus scanning (optional)"
echo "ClamAV checks every uploaded file and quarantines infected ones. It needs about 1.5 GB of RAM"
echo "and downloads its signatures on first start. You turn scanning on later in Admin → System → Virus scanning."
PROFILES=$(tr ',' '\n' <<<"$PROFILES" | grep -vx -e clamav -e '' | paste -sd, || true)
default=n
[ "$write_env" = n ] && [[ ",$(env_value COMPOSE_PROFILES)," == *",clamav,"* ]] && default=y
confirm "Run ClamAV for virus scanning?" "$default" && PROFILES="${PROFILES:+$PROFILES,}clamav"

bold "Hardware video encoding (optional)"
echo "The worker can encode video copies and conversions on a graphics card instead of the CPU."
echo "This only gives the worker the device; you pick the encoder in Admin → System → Media processing,"
echo "where a Test button tries it. Skip it if you have no GPU, or want to pass it through yourself."
HW_MARK="# nimbus-hwaccel: written by setup.sh"
HW_RENDER=""
[ -e /dev/dri/renderD128 ] && HW_RENDER=y
HW_NVIDIA=""
command -v nvidia-smi >/dev/null 2>&1 && nvidia-smi -L >/dev/null 2>&1 && HW_NVIDIA=y
HW_DRI=n
HW_NV=n
if [ -n "$HW_RENDER" ]; then
  default=n
  grep -qs '/dev/dri' docker-compose.override.yml && default=y
  confirm "Found /dev/dri (Intel or AMD). Give the worker VAAPI / Quick Sync?" "$default" && HW_DRI=y
fi
if [ -n "$HW_NVIDIA" ]; then
  default=n
  grep -qs 'driver: nvidia' docker-compose.override.yml && default=y
  confirm "Found an NVIDIA GPU. Give the worker NVENC? (needs nvidia-container-toolkit)" "$default" && HW_NV=y
fi
bold "Libraries (optional)"
echo "Show folders from this server's disk (a photo archive, a NAS mount) in a member's Photos and Files,"
echo "read-only: Nimbus never changes them and doesn't count them against anyone's storage. Each folder is"
echo "mounted read-only into the app and the worker at /libraries/<name>; you add it in Admin → Storage → Libraries."
LIB_HOSTS=()
# Each kept folder keeps its /libraries/<name>: a library row points at that name, so it must never move.
declare -A LIB_NAME=()
if grep -qs "^$HW_MARK" docker-compose.override.yml; then
  while IFS=$'\t' read -r host name; do
    [ -n "$host" ] && [ -z "${LIB_NAME[$host]:-}" ] && LIB_HOSTS+=("$host") && LIB_NAME[$host]="$name"
  done < <(sed -n 's|^ *- "\(.*\):/libraries/\([^:]*\):ro"$|\1\t\2|p' docker-compose.override.yml | sort -u)
  if [ ${#LIB_HOSTS[@]} -gt 0 ]; then
    printf '  %s\n' "${LIB_HOSTS[@]}"
    confirm "Keep these library folders?" y || LIB_HOSTS=()
  fi
fi
while confirm "Add a library folder?" n; do
  ask LIB_PATH "Folder on this server (full path)" ""
  LIB_PATH="${LIB_PATH%/}"
  if [[ "$LIB_PATH" != /* ]] || [ ! -d "$LIB_PATH" ]; then
    warn "$LIB_PATH isn't a folder here."
  elif [[ "$LIB_PATH" == *:* || "$LIB_PATH" == *\"* ]]; then
    warn "Paths with : or \" in them can't be mounted. Link the folder to a plainer path."
  elif [[ " ${LIB_HOSTS[*]} " == *" $LIB_PATH "* ]]; then
    warn "$LIB_PATH is already a library folder."
  else
    LIB_HOSTS+=("$LIB_PATH")
  fi
done
if [ ${#LIB_HOSTS[@]} -gt 0 ] && [ "$(cat /proc/sys/fs/inotify/max_user_watches 2>/dev/null || echo 0)" -lt 524288 ]; then
  echo "Nimbus watches library folders for new files. This server allows $(cat /proc/sys/fs/inotify/max_user_watches) watches,"
  echo "which a big photo archive can use up (a nightly scan still catches everything)."
  if confirm "Raise the limit to 524288? (asks for sudo)" y; then
    echo "fs.inotify.max_user_watches=524288" | sudo tee /etc/sysctl.d/60-nimbus-inotify.conf >/dev/null &&
      sudo sysctl -q --system || warn "Couldn't raise it. Set fs.inotify.max_user_watches yourself."
  fi
fi

# docker-compose.override.yml, written here for the GPU and the library folders. If it isn't ours, it's left alone.
if [ -e docker-compose.override.yml ] && ! grep -qs "^$HW_MARK" docker-compose.override.yml; then
  if [ "$HW_DRI$HW_NV" != nn ] || [ ${#LIB_HOSTS[@]} -gt 0 ]; then
    warn "docker-compose.override.yml is yours, so it was left alone. Give the worker the GPU, and the app and worker the library folders (read-only, at /libraries/<name>), there."
  fi
elif [ "$HW_DRI$HW_NV" = nn ] && [ ${#LIB_HOSTS[@]} -eq 0 ]; then
  rm -f docker-compose.override.yml
else
  LIB_MOUNTS=()
  declare -A LIB_USED=()
  for host in "${LIB_HOSTS[@]}"; do [ -n "${LIB_NAME[$host]:-}" ] && LIB_USED[${LIB_NAME[$host]}]=1; done
  for host in "${LIB_HOSTS[@]}"; do
    if [ -n "${LIB_NAME[$host]:-}" ]; then
      LIB_MOUNTS+=("      - \"$host:/libraries/${LIB_NAME[$host]}:ro\"")
      continue
    fi
    base=$(basename "$host" | tr -c 'A-Za-z0-9._\n-' '_')
    name="$base"
    n=2
    while [ -n "${LIB_USED[$name]:-}" ]; do name="$base-$n"; n=$((n + 1)); done
    LIB_USED[$name]=1
    LIB_MOUNTS+=("      - \"$host:/libraries/$name:ro\"")
  done
  {
    echo "$HW_MARK"
    echo "services:"
    echo "  worker:"
    if [ "$HW_DRI" = y ]; then
      echo "    devices: [\"/dev/dri:/dev/dri\"]"
      echo "    group_add: [\"$(stat -c %g /dev/dri/renderD128)\"]"
    fi
    if [ "$HW_NV" = y ]; then
      echo "    deploy:"
      echo "      resources:"
      echo "        reservations:"
      echo "          devices:"
      echo "            - driver: nvidia"
      echo "              count: all"
      echo "              capabilities: [gpu, video]"
    fi
    if [ ${#LIB_MOUNTS[@]} -gt 0 ]; then
      echo "    volumes:"
      printf '%s\n' "${LIB_MOUNTS[@]}"
      echo "  app:"
      echo "    volumes:"
      printf '%s\n' "${LIB_MOUNTS[@]}"
    fi
  } >docker-compose.override.yml
fi

bold "S3-compatible API (optional)"
echo "Lets aws cli, rclone, restic, Terraform and backup tools use your folders as S3 buckets,"
echo "on its own subdomain (members make keys and buckets in Nimbus under S3 buckets)."
PROFILES=$(tr ',' '\n' <<<"$PROFILES" | grep -vx -e s3api -e '' | paste -sd, || true)
default=n
[ "$write_env" = n ] && [[ ",$(env_value COMPOSE_PROFILES)," == *",s3api,"* ]] && default=y
S3API_DOMAIN=""
if confirm "Turn on the S3-compatible API?" "$default"; then
  PROFILES="${PROFILES:+$PROFILES,}s3api"
  S3API_DOMAIN=$(env_value S3API_DOMAIN)
  while :; do
    ask S3API_DOMAIN "S3 API domain" "${S3API_DOMAIN:-s3api.$DOMAIN}"
    valid_domain "$S3API_DOMAIN" && [ "$S3API_DOMAIN" != "$DOMAIN" ] && [ "$S3API_DOMAIN" != "$S3_DOMAIN" ] && break
  done
fi

bold "Container registry (optional)"
echo "docker, podman, helm and buildx push and pull images here, kept in your own storage, on"
echo "its own subdomain and also under https://$DOMAIN/v2/ (members make tokens under Registry)."
PROFILES=$(tr ',' '\n' <<<"$PROFILES" | grep -vx -e registry -e '' | paste -sd, || true)
default=n
[ "$write_env" = n ] && [[ ",$(env_value COMPOSE_PROFILES)," == *",registry,"* ]] && default=y
PROFILES=$(tr ',' '\n' <<<"$PROFILES" | grep -vx -e scan -e build -e '' | paste -sd, || true)
REGISTRY_DOMAIN=""
REGISTRY_SCAN=n
REGISTRY_BUILD=n
if confirm "Turn on the container registry?" "$default"; then
  PROFILES="${PROFILES:+$PROFILES,}registry"
  REGISTRY_DOMAIN=$(env_value REGISTRY_DOMAIN)
  while :; do
    ask REGISTRY_DOMAIN "Registry domain" "${REGISTRY_DOMAIN:-registry.$DOMAIN}"
    valid_domain "$REGISTRY_DOMAIN" && [ "$REGISTRY_DOMAIN" != "$DOMAIN" ] && [ "$REGISTRY_DOMAIN" != "$S3_DOMAIN" ] && [ "$REGISTRY_DOMAIN" != "$S3API_DOMAIN" ] && break
  done
  echo "Image scanning shows known vulnerabilities per image and can refuse pulls with Critical ones."
  default=n
  [ "$write_env" = n ] && [[ ",$(env_value COMPOSE_PROFILES)," == *",scan,"* ]] && default=y
  if confirm "Turn on image scanning (Trivy, ~1 GB)?" "$default"; then
    PROFILES="${PROFILES:+$PROFILES,}scan"
    REGISTRY_SCAN=y
  fi
  echo "Image builds run Dockerfiles from GitHub, any git URL or an upload inside BuildKit, with a hard"
  echo "CPU and RAM cap, then scan, tag and sign the image. A build waits while the server is busy and"
  echo "is stopped if RAM or disk run short."
  default=n
  [ "$write_env" = n ] && [[ ",$(env_value COMPOSE_PROFILES)," == *",build,"* ]] && default=y
  if confirm "Turn on image builds (BuildKit, needs 2+ GB free RAM)?" "$default"; then
    PROFILES="${PROFILES:+$PROFILES,}build"
    REGISTRY_BUILD=y
    # Defaults: half the cores, a quarter of the RAM (at least 2 GB), a 10 GB layer cache.
    cores=$(nproc 2>/dev/null || echo 2)
    mem_gb=$(awk '/MemTotal/ { printf "%d", $2 / 1024 / 1024 }' /proc/meminfo 2>/dev/null || echo 8)
    cpu_default=$(( cores / 2 )); [ "$cpu_default" -ge 1 ] || cpu_default=1
    mem_default=$(( mem_gb / 4 )); [ "$mem_default" -ge 2 ] || mem_default=2
    BUILD_CPUS=$(env_value BUILD_CPUS); BUILD_MEM=$(env_value BUILD_MEM); BUILD_CACHE_GB=$(env_value BUILD_CACHE_GB)
    ask BUILD_CPUS "CPU cores builds may use (this machine has $cores)" "${BUILD_CPUS:-$cpu_default}"
    ask BUILD_MEM "RAM builds may use, like 2g (this machine has ${mem_gb}g)" "${BUILD_MEM:-${mem_default}g}"
    ask BUILD_CACHE_GB "Layer cache size in GB (older cache is removed)" "${BUILD_CACHE_GB:-10}"
    echo "Building for another architecture (say arm64 on an x86 server) needs QEMU."
    if confirm "Install QEMU support for other architectures now (runs a privileged container once)?" n; then
      docker run --privileged --rm tonistiigi/binfmt --install arm64,amd64 || warn "QEMU support didn't install; same-architecture builds still work."
    fi
    # Ubuntu 23.10+ blocks unprivileged user namespaces, which rootless BuildKit needs. A tiny
    # AppArmor profile (docker/buildkit/apparmor-nimbus-buildkit) allows them for that container only.
    BUILDKIT_APPARMOR=""
    if [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null)" = 1 ]; then
      echo "This server restricts user namespaces, so BuildKit needs a small AppArmor profile (asks for sudo)."
      if sudo install -m 644 docker/buildkit/apparmor-nimbus-buildkit /etc/apparmor.d/nimbus-buildkit &&
        sudo apparmor_parser -r /etc/apparmor.d/nimbus-buildkit; then
        BUILDKIT_APPARMOR=nimbus-buildkit
      else
        warn "The AppArmor profile didn't install, so builds won't start. See docker/buildkit/apparmor-nimbus-buildkit."
      fi
    fi
  fi
fi

bold "nginx and HTTPS"
names="https://$DOMAIN${S3_DOMAIN:+ and https://$S3_DOMAIN}"
echo "Nimbus listens only on 127.0.0.1. nginx makes it public on $names"
echo "with free Let's Encrypt certificates (Debian/Ubuntu, needs sudo). It skips this if"
echo "that's already set up and working, and leaves your other nginx sites alone (it does"
echo "remove nginx's 'default' site)."
NGINX=n
if confirm "Set up nginx and HTTPS for you?" y; then
  NGINX=y
  CERTBOT_EMAIL=$(env_value CERTBOT_EMAIL)
  [ "$CERTBOT_EMAIL" = you@example.com ] && CERTBOT_EMAIL=""
  while :; do
    ask CERTBOT_EMAIL "Email for Let's Encrypt expiry notices" "$CERTBOT_EMAIL"
    [[ "$CERTBOT_EMAIL" == *@*.* ]] && break
  done
fi

# --- Ports and old data -------------------------------------------------------
ports=(3400 3401 3404 3406 6340)
has_profile postgres && ports+=(54340)
has_profile minio && ports+=(3402 3403)
has_profile push && ports+=(3405)
has_profile s3api && ports+=(3407)
has_profile registry && ports+=(3408)
if [ -z "$(docker compose ps -q 2>/dev/null || true)" ] && command -v ss >/dev/null; then
  for p in "${ports[@]}"; do
    [ -z "$(ss -ltnH "sport = :$p")" ] ||
      die "Port $p is already in use. Change it in docker-compose.yml and production_script/nginx/*.template, then run this again."
  done
fi

if [ "$write_env" = y ]; then
  old=()
  for v in postgres minio; do
    has_profile "$v" && docker volume inspect "nimbus_$v" >/dev/null 2>&1 && old+=("nimbus_$v")
  done
  if [ ${#old[@]} -gt 0 ]; then
    warn "Data from an earlier Nimbus install is still here: ${old[*]}"
    echo "  It was set up with the old .env's passwords and won't accept the new ones."
    confirm "Delete it? Everything stored in it is lost" n ||
      die "Stopped. Restore the old .env (keep it when asked), or delete ${old[*]} yourself."
    docker compose down --remove-orphans >/dev/null 2>&1 || true
    docker volume rm "${old[@]}" >/dev/null
  fi
fi

# --- Write .env ---------------------------------------------------------------
if [ "$write_env" = y ]; then
  bold "Writing .env"
  cp production_script/.env.example .env
  set_env DOMAIN "$DOMAIN"
  set_env S3_DOMAIN "$S3_DOMAIN"
  set_env TUS_HOOK_SECRET "$(openssl rand -hex 24)"
  set_env BETTER_AUTH_SECRET "$(openssl rand -base64 32)"
  set_env BACKUP_ENCRYPTION_KEY "$(openssl rand -base64 32)"
  set_env SECRETS_ROOT_KEY "$(openssl rand -base64 32)"
  set_env ML_TOKEN "$(openssl rand -hex 24)"
  set_env POSTGRES_PASSWORD "${POSTGRES_PASSWORD:-}"
  set_env DATABASE_URL "$(quoted "$DATABASE_URL")"
  set_env HOST_DATABASE_URL "$(quoted "$HOST_DATABASE_URL")"
  set_env S3_ENDPOINT "$(quoted "$S3_ENDPOINT")"
  set_env S3_REGION "$(quoted "$S3_REGION")"
  set_env S3_BUCKET "$(quoted "$S3_BUCKET")"
  set_env S3_ACCESS_KEY "$(quoted "$S3_ACCESS_KEY")"
  set_env S3_SECRET_KEY "$(quoted "$S3_SECRET_KEY")"
  set_env S3_FORCE_PATH_STYLE "$S3_FORCE_PATH_STYLE"
  set_env GOOGLE_CLIENT_ID "$(quoted "$GOOGLE_CLIENT_ID")"
  set_env GOOGLE_CLIENT_SECRET "$(quoted "$GOOGLE_CLIENT_SECRET")"
  set_env GITHUB_CLIENT_ID "$(quoted "$GITHUB_CLIENT_ID")"
  set_env GITHUB_CLIENT_SECRET "$(quoted "$GITHUB_CLIENT_SECRET")"
  if [ -n "$EMAIL_TRANSPORT" ]; then
    set_env EMAIL_TRANSPORT "$EMAIL_TRANSPORT"
    set_env EMAIL_FROM "$(quoted "$EMAIL_FROM")"
    if [ "$EMAIL_TRANSPORT" = smtp ]; then
      set_env SMTP_HOST "$(quoted "$SMTP_HOST")"
      set_env SMTP_PORT "$SMTP_PORT"
      set_env SMTP_SECURE "$SMTP_SECURE"
      set_env SMTP_USER "$(quoted "$SMTP_USER")"
      set_env SMTP_PASSWORD "$(quoted "$SMTP_PASSWORD")"
    else
      set_env RESEND_API_KEY "$(quoted "$RESEND_API_KEY")"
    fi
  fi
fi
set_env COMPOSE_PROFILES "$PROFILES"
[ -n "$(env_value ML_TOKEN)" ] || set_env ML_TOKEN "$(openssl rand -hex 24)"
set_env S3API_DOMAIN "$S3API_DOMAIN"
if [ "$BROWSER" = y ]; then
  [ -n "$(env_value BROWSER_TOKEN)" ] || set_env BROWSER_TOKEN "$(openssl rand -hex 24)"
  set_env ARCHIVER_BROWSER_URL "ws://browser:3000?token=$(env_value BROWSER_TOKEN)"
else
  set_env ARCHIVER_BROWSER_URL ""
fi
set_env REGISTRY_DOMAIN "$REGISTRY_DOMAIN"
if [ "$REGISTRY_SCAN" = y ]; then
  # The scanner reads images through the registry service on the compose network (plain http).
  set_env REGISTRY_SCAN_URL "http://registry-scan:4954"
  set_env REGISTRY_SCAN_REGISTRY "registry:3408"
  [ -n "$(env_value REGISTRY_SCAN_SECRET)" ] || set_env REGISTRY_SCAN_SECRET "$(openssl rand -hex 24)"
else
  set_env REGISTRY_SCAN_URL ""
  set_env REGISTRY_SCAN_REGISTRY ""
fi
if [ "$REGISTRY_BUILD" = y ]; then
  set_env BUILDKIT_HOST "tcp://buildkitd:1234"
  set_env BUILD_CPUS "$BUILD_CPUS"
  set_env BUILD_MEM "$BUILD_MEM"
  set_env BUILD_CACHE_GB "$BUILD_CACHE_GB"
  set_env BUILD_CACHE_MB "$(( BUILD_CACHE_GB * 1000 ))"
  set_env BUILDKIT_APPARMOR "$BUILDKIT_APPARMOR"
else
  set_env BUILDKIT_HOST ""
fi
[ "$NGINX" = y ] && set_env CERTBOT_EMAIL "$CERTBOT_EMAIL"
chmod 600 .env
[ "$write_env" = y ] && echo "Saved .env (readable only by you)."

# --- Start --------------------------------------------------------------------
bold "Starting Nimbus (the first build takes a few minutes)"
echo "Services: app, worker, webdav, ssh-terminal, tusd, redis${PROFILES:+, ${PROFILES//,/, }}"
docker compose up -d --build --remove-orphans

printf "Waiting for the app"
for _ in $(seq 60); do
  curl -fs -o /dev/null http://127.0.0.1:3400/sign-in && break
  printf .
  sleep 2
done
echo
curl -fs -o /dev/null http://127.0.0.1:3400/sign-in ||
  die "The app didn't come up. See: docker compose logs migrate app"
echo "The app is running on 127.0.0.1:3400."

# The first setup.sh tagged its image nimbus:latest; this one builds nimbus-app.
if docker image inspect nimbus:latest >/dev/null 2>&1 &&
  confirm "Remove the old nimbus:latest image an earlier setup built?" y; then
  docker image rm nimbus:latest >/dev/null && echo "Removed nimbus:latest."
fi

# --- nginx --------------------------------------------------------------------
for d in "$DOMAIN" ${S3_DOMAIN:+"$S3_DOMAIN"} ${S3API_DOMAIN:+"$S3API_DOMAIN"} ${REGISTRY_DOMAIN:+"$REGISTRY_DOMAIN"}; do
  ip=$(getent ahostsv4 "$d" | awk 'NR == 1 { print $1 }' || true)
  if [ -z "$ip" ]; then warn "$d doesn't resolve yet. Add its DNS A record before HTTPS can work."
  else echo "$d → $ip"; fi
done

if [ "$NGINX" = y ]; then
  bold "Setting up nginx (asks for your sudo password)"
  sudo ./production_script/setup-nginx.sh ||
    die "nginx setup failed. Fix the error above (often DNS not pointing here yet), then run: sudo ./production_script/setup-nginx.sh"
else
  bold "Set up your reverse proxy yourself"
  cat <<EOF
Point your proxy at these (all on 127.0.0.1), with HTTPS:

  https://$DOMAIN/files/  → 127.0.0.1:3401  (resumable uploads: no body size limit,
                                           no request buffering, X-Forwarded-Host/Proto)
  https://$DOMAIN/        → 127.0.0.1:3400  (no response buffering: zips stream)
EOF
  [ -n "$S3_DOMAIN" ] &&
    echo "  https://$S3_DOMAIN/     → 127.0.0.1:3402  (pass the Host header through unchanged)"
  [ -n "$S3API_DOMAIN" ] &&
    echo "  https://$S3API_DOMAIN/  → 127.0.0.1:3407  (pass the Host header through unchanged; no body limit)"
  [ -n "$REGISTRY_DOMAIN" ] &&
    echo "  https://$REGISTRY_DOMAIN/ and https://$DOMAIN/v2/  → 127.0.0.1:3408  (no body limit, no request or response buffering)"
  cat <<EOF

Ready nginx configs are in production_script/nginx/. Or let the script do it later:
  sudo ./production_script/setup-nginx.sh
EOF
fi

# --- Done ---------------------------------------------------------------------
bold "Done"
if ! has_profile minio; then
  cat <<EOF
Your bucket must let the browser read from it. Add this CORS rule to it
(AWS: bucket → Permissions → CORS; R2: bucket → Settings → CORS policy):

  [{"AllowedOrigins": ["https://$DOMAIN"], "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["Range"], "ExposeHeaders": ["Content-Range", "Content-Length", "ETag"],
    "MaxAgeSeconds": 3600}]

EOF
fi
if has_profile push; then
  cat <<EOF
ntfy runs on 127.0.0.1:3405. Add a DNS A record for ntfy.$DOMAIN pointing here;
setup-nginx.sh serves it over HTTPS. Then enter https://ntfy.$DOMAIN as the server in the ntfy app.

EOF
fi
if has_profile s3api; then
  cat <<EOF
The S3 API runs on 127.0.0.1:3407. Add a DNS A record for $S3API_DOMAIN pointing here;
setup-nginx.sh serves it over HTTPS. Endpoint https://$S3API_DOMAIN, region us-east-1, path-style.
Members create keys and buckets under S3 buckets in Nimbus.

EOF
fi
if has_profile registry; then
  cat <<EOF
The container registry runs on 127.0.0.1:3408. Add a DNS A record for $REGISTRY_DOMAIN pointing here;
setup-nginx.sh serves it over HTTPS (also under https://$DOMAIN/v2/). Members make tokens under
Registry in Nimbus, then: docker login $REGISTRY_DOMAIN  (any username, the token as password),
docker push $REGISTRY_DOMAIN/<your registry name>/app:1.0

EOF
fi
cat <<EOF
1. Open https://$DOMAIN and sign up right away: the first account becomes the owner.
2. Turn on two-factor in Account, then check Admin → System → Health is all green.
3. Copy BACKUP_ENCRYPTION_KEY from .env somewhere off this server. Without it, no backup
   can be restored.

Update later with: git pull && ./setup.sh   (keep the existing .env when asked)
Day to day, plain "docker compose up -d" starts the same services (COMPOSE_PROFILES in .env).
EOF
