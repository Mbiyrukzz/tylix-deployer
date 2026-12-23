/**
 * The backup script that Flux installs on a server, and the commands that
 * install, remove and start it (routes/serverBackups.ts).
 *
 * DATABASES: MySQL ones are dumped with mysqldump as root, PostgreSQL ones with
 * pg_dump as the postgres system user, like DatabaseManager, so no database
 * password is stored. The files are <label>-YYYYMMDD-HHMMSS.sql.gz, where the
 * label is the database's name, plus ".pg" for PostgreSQL: the two engines on
 * one server can each have a database with the same name.
 *
 * SITE FILES: <domain>-YYYYMMDD-HHMMSS.tar.gz, what a deploy can't bring back.
 * For a zero-downtime site that is its shared folder (uploads, storage), as
 * the code is in the releases, from git. For any other site it is its folder,
 * without .git, node_modules, the top-level vendor and build caches, and logs
 * (EXCLUDES). Which of the two is decided when the script runs, so turning
 * zero-downtime on or off needs nothing here. A site is only archived when
 * there's room for it, so a backup doesn't fill the disk it is meant to save.
 *
 * BEFORE A DEPLOY: a backup without a schedule belongs to a site's deploys
 * (DeployBackup.ts). Its script runs as "tylix-backup-<id> deploy": it then
 * waits for a run or restore that is under way, and never ends well without
 * having made the backup.
 *
 * OFFSITE COPIES go to Dropbox or to S3-compatible storage. A file larger than
 * one part (PART_MB) goes up part by part (a Dropbox upload session, an S3
 * multipart upload), which also keeps curl's memory use down on small servers.
 * Rate limits and network errors are retried.
 *
 * No secret is ever on a command line: every user of the server can read
 * those (/proc/<pid>/cmdline), site users too. curl reads tokens from a pipe,
 * and S3 requests are signed in bash with sha256sum, so the secret key only
 * passes through shell builtins.
 */

import { engineOf, type DbEngine } from "./DatabaseEnv.js";

export interface BackupDb {
    engine: DbEngine;
    name: string;
}
/** A site whose files are backed up: /home/<user>/<domain>. */
export interface BackupSite {
    user: string;
    domain: string;
}
export interface BackupCfg {
    databases: BackupDb[];
    sites?: BackupSite[];
    retention: number;
    /** "": no schedule, it runs before deploys. */
    schedule: string;
}
export interface DropboxCreds {
    kind?: "dropbox";
    app_key: string;
    app_secret: string;
    refresh_token: string;
    folder: string;
}
export interface S3Creds {
    kind: "s3";
    /** host or host:port, as requests are signed for it. */
    host: string;
    /** "" or "/bucket" (path style): what comes before the key. */
    base: string;
    region: string;
    /** The folder (key prefix) for this backup's files, without slashes at the ends. */
    dir: string;
    access_key: string;
    secret_key: string;
}
/** Where the second copy goes. */
export type Offsite = DropboxCreds | S3Creds;
const isS3 = (o: Offsite | null): o is S3Creds => o?.kind === "s3";

export const SAFE_NAME = /^[a-z][a-z0-9_]{0,63}$/;
/** "before-restore": the copy a restore makes first (BackupRestore). Retention leaves those alone. */
export const FILE_NAME = /^[a-z][a-z0-9_]{0,63}(\.pg)?-\d{8}-\d{6}(\.before-restore)?\.sql\.gz$/;
/** A site's files. "before-restore" as above. */
export const ARCHIVE_NAME = /^([a-z0-9][a-z0-9.-]{0,252})-\d{8}-\d{6}(\.before-restore)?\.tar\.gz$/;
export const isBackupFile = (name: string) => FILE_NAME.test(name) || ARCHIVE_NAME.test(name);

export const SITE_DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const SITE_USER = /^[a-z][a-z0-9_-]{0,31}$/;
const S3_VALUE = /^[A-Za-z0-9+/=._-]{8,256}$/;
const S3_HOST = /^[a-z0-9.-]{1,253}(:\d{1,5})?$/;
const S3_PATH = /^[A-Za-z0-9._\/-]*$/;

export const ROOT_DIR = "/var/backups/tylix";
const ETC_DIR = "/etc/tylix";
export const dirOf = (id: number) => `${ROOT_DIR}/backup-${id}`;
export const scriptOf = (id: number) => `/usr/local/bin/tylix-backup-${id}`;
export const envOf = (id: number) => `${ETC_DIR}/backup-${id}.env`;
export const cronOf = (id: number) => `/etc/cron.d/tylix-backup-${id}`;
export const logOf = (id: number) => `/var/log/tylix-backup-${id}.log`;

// ---- the saved list (server_backups.db_names) --------------------------------

/** ["mysql:shop", "postgres:blog"] as JSON. */
export function packDatabases(list: BackupDb[]): string {
    return JSON.stringify(list.map((d) => `${d.engine}:${d.name}`));
}

/** The saved list, or null when the row has none (backups made before Dec 2026 never got one). */
export function unpackDatabases(saved: unknown): BackupDb[] | null {
    if (typeof saved !== "string" || saved === "") return null;
    try {
        const list = JSON.parse(saved);
        if (!Array.isArray(list) || list.length === 0) return null;
        const out: BackupDb[] = [];
        for (const entry of list.map(String)) {
            const at = entry.indexOf(":");
            if (at < 0) return null;
            out.push({ engine: engineOf(entry.slice(0, at)), name: entry.slice(at + 1) });
        }
        return out;
    } catch {
        return null;
    }
}

/** [3, 9] as JSON: the sites whose files a backup covers. */
export function packSites(ids: number[]): string {
    return JSON.stringify([...new Set(ids)].sort((a, b) => a - b));
}

export function unpackSites(saved: unknown): number[] {
    try {
        const list = JSON.parse(String(saved ?? ""));
        return Array.isArray(list) ? list.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
    } catch {
        return [];
    }
}

/** Prints the database names an older script backs up. */
export const oldNamesScript = (id: number) => `sed -n 's/^for DB in \\(.*\\); do$/\\1/p' ${scriptOf(id)} 2>/dev/null | head -n 1`;

/**
 * What an older backup covers: the names in its script, matched with the
 * server's databases. The script doesn't say which engine a name was on, so a
 * name that exists on both is backed up from both. Names that are gone are dropped.
 */
export function matchOldNames(names: string, onServer: { name: string; engine?: unknown }[]): BackupDb[] {
    const wanted = new Set(names.split(/\s+/).filter(Boolean));
    return onServer
        .filter((d) => wanted.has(d.name) && SAFE_NAME.test(d.name))
        .map((d) => ({ engine: engineOf(d.engine), name: d.name }));
}

// ---- the script that runs on the server -------------------------------------
// Written with String.raw and no "${" anywhere, so bash "$VAR" and "$(...)" pass through untouched.

/** Replaces __KEY__ markers. A function replacer, so "$" in values is never treated as a pattern. */
function fill(text: string, values: Record<string, string>): string {
    return text.replace(/__([A-Z0-9]+(?:_[A-Z0-9]+)*)__/g, (m, key: string) => (key in values ? values[key] : m));
}

const SCRIPT_HEAD = String.raw`#!/bin/bash
# Generated by Tylix Flux. Recreate the backup in the deployer to change it.
set -uo pipefail
umask 077

DIR='__DIR__'
KEEP=__KEEP__
STAMP=$(date +%Y%m%d-%H%M%S)
FAILED=0
OFF=0

log() { echo "[$(date '+%F %T')] $*"; }

exec 9>/var/lock/tylix-backup-__ID__.lock
if [ $# -gt 0 ] && [ "$1" = "deploy" ]; then
  # A deploy must not go on without its backup, so this waits instead of skipping.
  flock -n 9 || { log "Waiting for another backup or restore to finish."; flock -w 600 9; } ||
    { log "FAILED: another backup or restore is still running after 10 minutes."; exit 9; }
else
  flock -n 9 || { log "Another run is still in progress; skipping."; exit 0; }
fi

mkdir -p "$DIR"
# Left behind by a run that was cut off. Nothing else writes here while we hold the lock.
rm -f "$DIR"/*.part "$DIR"/*.err

# dump ENGINE DATABASE. pg_dump runs from /tmp: the postgres user can't read root's home.
dump() {
  if [ "$1" = "postgres" ]; then
    (cd /tmp && runuser -u postgres -- pg_dump --no-password "$2")
  else
    mysqldump --single-transaction --quick --routines --triggers --events "$2"
  fi
}
`;

const SCRIPT_DROPBOX_SETUP = String.raw`
. '__ENV__'
OFF=1
OFF_NAME=Dropbox
PART_MB=64
PART=$((PART_MB * 1048576))
RETRY_WAIT=5
RESP=""

dbx_token() {
  printf 'user = "%s:%s"\ndata = "grant_type=refresh_token&refresh_token=%s"\n' "$DROPBOX_APP_KEY" "$DROPBOX_APP_SECRET" "$DROPBOX_REFRESH_TOKEN" |
    curl -sS --max-time 30 --config - https://api.dropboxapi.com/oauth2/token |
    sed -n 's/.*"access_token": *"\([^"]*\)".*/\1/p'
}

# dbx_send ENDPOINT ARG FILE SKIP_MB: sends one part of FILE. The answer is left in RESP.
dbx_send() {
  local try out code
  for try in 1 2 3 4; do
    out=$(dd if="$3" bs=1M skip="$4" count="$PART_MB" 2>/dev/null |
      curl -sS --max-time 900 -w '\n%{http_code}' -X POST "https://content.dropboxapi.com/2/files/$1" \
        -H @<(dbx_auth) \
        -H "Dropbox-API-Arg: $2" \
        -H "Content-Type: application/octet-stream" \
        --data-binary @-)
    code=$(echo "$out" | tail -n 1)
    RESP=$(echo "$out" | sed '$d')
    case "$code" in
      200) return 0 ;;
      401) TOKEN=$(dbx_token) ;;
      000|429|5??) if [ "$try" -lt 4 ]; then sleep $((try * RETRY_WAIT)); fi ;;
      *) return 1 ;;
    esac
    if [ -z "$RESP" ]; then RESP="HTTP $code"; fi
  done
  return 1
}

# The token goes to curl through a pipe: on its command line any user could read it.
dbx_auth() { printf 'Authorization: Bearer %s\n' "$TOKEN"; }

dbx_failed() {
  log "  Dropbox: upload failed: $(echo "$RESP" | head -n 1 | cut -c1-200)"
  return 1
}

dbx_upload() {
  local size offset session commit
  size=$(stat -c %s "$1")
  commit="{\"path\":\"$2\",\"mode\":\"overwrite\",\"mute\":true}"

  if [ "$size" -le "$PART" ]; then
    dbx_send upload "$commit" "$1" 0 || dbx_failed
    return
  fi

  dbx_send upload_session/start '{"close":false}' "$1" 0 || { dbx_failed; return 1; }
  session=$(echo "$RESP" | sed -n 's/.*"session_id": *"\([^"]*\)".*/\1/p')
  [ -n "$session" ] || { dbx_failed; return 1; }

  offset=$PART
  while [ $((size - offset)) -gt "$PART" ]; do
    if ! dbx_send upload_session/append_v2 "{\"cursor\":{\"session_id\":\"$session\",\"offset\":$offset},\"close\":false}" "$1" $((offset / 1048576)); then
      # A retry after a lost answer is refused because the part had arrived: carry on from there.
      echo "$RESP" | grep -Eq "\"correct_offset\": *$((offset + PART))([^0-9]|$)" || { dbx_failed; return 1; }
    fi
    offset=$((offset + PART))
  done
  dbx_send upload_session/finish "{\"cursor\":{\"session_id\":\"$session\",\"offset\":$offset},\"commit\":$commit}" "$1" $((offset / 1048576)) || dbx_failed
}

# dbx_prune LABEL EXT: the dot in "name.pg" must not match any other character.
dbx_prune() {
  curl -sS --max-time 60 -X POST https://api.dropboxapi.com/2/files/list_folder \
    -H @<(dbx_auth) -H "Content-Type: application/json" \
    --data "{\"path\":\"__DDIR__\"}" |
    grep -o '"name": *"[^"]*"' | sed 's/^"name": *"//; s/"$//' |
    grep -E "^$(echo "$1" | sed 's/[.]/[.]/g')-[0-9]{8}-[0-9]{6}\.$2$" | sort -r | tail -n +$((KEEP + 1)) |
    while read -r NAME; do
      curl -sS --max-time 60 -o /dev/null -X POST https://api.dropboxapi.com/2/files/delete_v2 \
        -H @<(dbx_auth) -H "Content-Type: application/json" \
        --data "{\"path\":\"__DDIR__/$NAME\"}"
    done
}

off_upload() { dbx_upload "$1" "__DDIR__/$2"; }
off_prune() { dbx_prune "$1" "$2"; }

TOKEN=$(dbx_token)
if [ -z "$TOKEN" ]; then
  log "Dropbox: couldn't get an access token. Reconnect Dropbox and recreate this backup."
  OFF=0
  FAILED=1
fi
`;

const SCRIPT_S3_SETUP = String.raw`
. '__ENV__'
OFF=1
OFF_NAME=S3
S3_HOST='__S3_HOST__'
S3_BASE='__S3_BASE__'
S3_REGION='__S3_REGION__'
S3_DIR='__S3_DIR__'
S3_URL="https://$S3_HOST"
PART_MB=64
PART=$((PART_MB * 1048576))
RETRY_WAIT=5
RESP=""
CODE=""
HDRS=$(mktemp)
trap 'rm -f "$HDRS" "$HDRS.xml"' EXIT

# Signing (AWS Signature Version 4) with sha256sum and builtins only, so the
# secret key is never on a command line.
sha() { sha256sum | cut -c1-64; }
unhex() { printf "$(printf '%s' "$1" | sed 's/../\\x&/g')"; }
# hmac HEXKEY MESSAGE: HMAC-SHA256, in hex.
hmac() {
  local k=$1 b h ipad="" opad="" inner
  if [ "$(printf '%s' "$k" | wc -c)" -gt 128 ]; then k=$(unhex "$k" | sha); fi
  k=$(printf '%s%0128d' "$k" 0 | cut -c1-128)
  for b in $(printf '%s' "$k" | sed 's/../& /g'); do
    printf -v h '%02x' $((0x$b ^ 0x36)); ipad=$ipad$h
    printf -v h '%02x' $((0x$b ^ 0x5c)); opad=$opad$h
  done
  inner=$({ unhex "$ipad"; printf '%s' "$2"; } | sha)
  { unhex "$opad"; unhex "$inner"; } | sha
}
# The signing key changes once a day.
S3_DAY=""
S3_SIGNING=""
s3_key() {
  if [ "$S3_DAY" != "$1" ]; then
    local k
    k=$(printf '%s' "AWS4$S3_SECRET_KEY" | od -An -v -tx1 | tr -d ' \n')
    k=$(hmac "$k" "$1"); k=$(hmac "$k" "$S3_REGION"); k=$(hmac "$k" s3)
    S3_SIGNING=$(hmac "$k" aws4_request)
    S3_DAY=$1
  fi
}
# s3_esc VALUE: escaped for a query string.
s3_esc() {
  printf '%s' "$1" | od -An -v -tx1 | tr -s ' \n' '\n\n' | while read -r h; do
    case "$h" in
      '') ;;
      3[0-9]|4[1-9a-f]|5[0-9a]|6[1-9a-f]|7[0-9a]|2d|2e|5f|7e) printf "\\x$h" ;;
      *) printf '%%%s' "$(echo "$h" | tr a-f A-F)" ;;
    esac
  done
}
# s3_body FILE SKIP_MB COUNT_MB: the bytes to send (all of FILE when COUNT_MB is 0).
s3_body() {
  if [ -z "$1" ]; then return 0; fi
  if [ "$3" -gt 0 ]; then dd if="$1" bs=1M skip="$2" count="$3" 2>/dev/null; else cat "$1"; fi
}
s3_auth() {
  printf 'Authorization: AWS4-HMAC-SHA256 Credential=%s/%s/%s/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=%s\n' \
    "$S3_ACCESS_KEY" "$1" "$S3_REGION" "$2"
}

# s3_curl METHOD URL DAY SIGNATURE DATE HASH [CURL ARGS...]
s3_curl() {
  local method=$1 url=$2 day=$3 sig=$4 now=$5 hash=$6
  shift 6
  curl -sS --max-time 900 -D "$HDRS" -w '\n%{http_code}' -X "$method" "$url" \
    -H @<(s3_auth "$day" "$sig") -H "x-amz-date: $now" -H "x-amz-content-sha256: $hash" -H "Expect:" "$@"
}

# s3_send METHOD PATH QUERY [FILE SKIP_MB COUNT_MB]: PATH and QUERY as they go
# on the wire (QUERY sorted and escaped). The answer is left in RESP and CODE,
# its headers in $HDRS.
s3_send() {
  local method=$1 path=$2 query=$3 file="" skip=0 count=0 url try now day hash creq sig out
  if [ $# -ge 4 ]; then file=$4; fi
  if [ $# -ge 6 ]; then skip=$5; count=$6; fi
  url="$S3_URL$path"
  if [ -n "$query" ]; then url="$url?$query"; fi
  for try in 1 2 3 4; do
    now=$(date -u +%Y%m%dT%H%M%SZ)
    day=$(echo "$now" | cut -c1-8)
    if [ -n "$file" ]; then hash=$(s3_body "$file" "$skip" "$count" | sha); else hash=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855; fi
    creq=$(printf '%s\n%s\n%s\nhost:%s\nx-amz-content-sha256:%s\nx-amz-date:%s\n\nhost;x-amz-content-sha256;x-amz-date\n%s' \
      "$method" "$path" "$query" "$S3_HOST" "$hash" "$now" "$hash")
    s3_key "$day"
    sig=$(hmac "$S3_SIGNING" "$(printf 'AWS4-HMAC-SHA256\n%s\n%s/%s/s3/aws4_request\n%s' "$now" "$day" "$S3_REGION" "$(printf '%s' "$creq" | sha)")")
    if [ -n "$file" ]; then
      out=$(s3_body "$file" "$skip" "$count" | s3_curl "$method" "$url" "$day" "$sig" "$now" "$hash" --data-binary @- -H "Content-Type: application/octet-stream")
    else
      out=$(s3_curl "$method" "$url" "$day" "$sig" "$now" "$hash" </dev/null)
    fi
    CODE=$(echo "$out" | tail -n 1)
    RESP=$(echo "$out" | sed '$d')
    case "$CODE" in
      2??) return 0 ;;
      000|429|5??) if [ "$try" -lt 4 ]; then sleep $((try * RETRY_WAIT)); fi ;;
      *) return 1 ;;
    esac
  done
  return 1
}

s3_failed() {
  local why
  why=$(echo "$RESP" | sed -n 's:.*<Code>\([^<]*\)</Code>.*:\1:p' | head -n 1)
  if [ "$why" = "RequestTimeTooSkewed" ]; then why="the server's clock is wrong: turn on time sync (timedatectl set-ntp true)"; fi
  log "  S3: upload failed: HTTP $CODE $why"
  return 1
}

# off_upload FILE NAME
off_upload() {
  local size key="$S3_BASE/$S3_DIR/$2" upload n=0 offset=0 etag parts="" abort
  size=$(stat -c %s "$1")
  if [ "$size" -le "$PART" ]; then
    s3_send PUT "$key" "" "$1" || s3_failed
    return
  fi
  s3_send POST "$key" "uploads=" || { s3_failed; return 1; }
  upload=$(echo "$RESP" | sed -n 's:.*<UploadId>\([^<]*\)</UploadId>.*:\1:p')
  [ -n "$upload" ] || { s3_failed; return 1; }
  abort="uploadId=$(s3_esc "$upload")"
  while [ "$offset" -lt "$size" ]; do
    n=$((n + 1))
    # A part sent twice (its answer was lost) just replaces itself.
    if ! s3_send PUT "$key" "partNumber=$n&$abort" "$1" $((offset / 1048576)) "$PART_MB"; then
      s3_failed
      # Parts of an upload that never finishes are kept, and paid for, until it is aborted.
      s3_send DELETE "$key" "$abort" || true
      return 1
    fi
    etag=$(tr -d '\r' < "$HDRS" | sed -n 's/^[Ee][Tt][Aa][Gg]: *//p' | tail -n 1)
    parts+="<Part><PartNumber>$n</PartNumber><ETag>$etag</ETag></Part>"
    offset=$((offset + PART))
  done
  printf '<CompleteMultipartUpload>%s</CompleteMultipartUpload>' "$parts" > "$HDRS.xml"
  # It can answer 200 and still have failed: the error is then in the body.
  if s3_send POST "$key" "$abort" "$HDRS.xml" && ! echo "$RESP" | grep -q '<Error>'; then return 0; fi
  s3_failed
  s3_send DELETE "$key" "$abort" || true
  return 1
}

# off_prune LABEL EXT: the newest KEEP of LABEL stay.
off_prune() {
  local prefix="$S3_DIR/$1-"
  s3_send GET "$S3_BASE/" "list-type=2&prefix=$(s3_esc "$prefix")" || return 1
  echo "$RESP" | grep -o '<Key>[^<]*</Key>' | sed 's:</*Key>::g' |
    grep -E "^$(echo "$prefix" | sed 's/[.]/[.]/g')[0-9]{8}-[0-9]{6}\.$2$" | sort -r | tail -n +$((KEEP + 1)) |
    while read -r KEY; do s3_send DELETE "$S3_BASE/$KEY" "" || true; done
}
`;

const SCRIPT_START = String.raw`
log "Backup started."
`;

// The list is read on descriptor 3, so a dump or curl can't swallow it as its input.
const SCRIPT_LOOP_START = String.raw`while read -r ENGINE DB LABEL <&3; do
  FILE="$DIR/$LABEL-$STAMP.sql.gz"
  if dump "$ENGINE" "$DB" | gzip > "$FILE.part"; then
    mv "$FILE.part" "$FILE"
    log "$DB ($ENGINE): dumped ($(du -h "$FILE" | cut -f1))"
`;

const SCRIPT_DB_UPLOAD = String.raw`    if [ "$OFF" -eq 1 ]; then
      if off_upload "$FILE" "$(basename "$FILE")"; then
        log "$DB ($ENGINE): uploaded to $OFF_NAME"
      else
        FAILED=1
      fi
    fi
`;

const SCRIPT_LOOP_MIDDLE = String.raw`  else
    rm -f "$FILE.part"
    log "$DB ($ENGINE): FAILED to dump"
    FAILED=1
    continue
  fi
  ls -1 "$DIR"/"$LABEL"-????????-??????.sql.gz 2>/dev/null | sort -r | tail -n +$((KEEP + 1)) | xargs -r rm -f --
`;

const SCRIPT_DB_PRUNE = String.raw`  if [ "$OFF" -eq 1 ]; then off_prune "$LABEL" 'sql\.gz' || true; fi
`;

const SCRIPT_DB_END = String.raw`done 3<<'TYLIX_DATABASES'
__DBS__
TYLIX_DATABASES
`;

/**
 * What a deploy builds again, or nobody needs back. "./x" is only the top level
 * of the site (a WordPress plugin's own vendor folder is part of the plugin);
 * the rest anywhere.
 */
export const EXCLUDES = {
    top: [
        "./vendor", "./.next/cache", "./.nuxt", "./target", "./.venv", "./venv", "./bootstrap/cache",
        "./storage/framework/cache", "./storage/framework/views", "./storage/framework/sessions", "./storage/logs",
    ],
    anywhere: ["node_modules", "__pycache__"],
};

// Sites are read on descriptor 4, like the databases on 3.
const SCRIPT_SITES = String.raw`
# Room to spare after an archive, so a backup never fills the disk.
SPARE=536870912
while read -r SUSER SDOMAIN <&4; do
  LIVE="/home/$SUSER/$SDOMAIN"
  SHARED="/home/$SUSER/.flux/$SDOMAIN/shared"
  if [ -L "$LIVE" ] && [ -d "$SHARED" ]; then
    SRC=$SHARED
    WHAT="shared files"
  elif [ -d "$LIVE" ]; then
    SRC=$LIVE
    WHAT="files"
  else
    log "$SDOMAIN (files): FAILED to archive: $LIVE isn't there"
    FAILED=1
    continue
  fi
  NEED=$(du -sxb --exclude=.git --exclude=node_modules --exclude=__pycache__ "$SRC" 2>/dev/null | cut -f1)
  ROOM=$(df -P -B1 "$DIR" 2>/dev/null | awk 'NR == 2 { print $4 }')
  if [ -n "$NEED" ] && [ -n "$ROOM" ] && [ "$ROOM" -lt $((NEED + SPARE)) ]; then
    log "$SDOMAIN ($WHAT): FAILED to archive: not enough free space. It needs up to $(( (NEED + SPARE) / 1048576 )) MB, and $((ROOM / 1048576)) MB is free."
    FAILED=1
    continue
  fi
  FILE="$DIR/$SDOMAIN-$STAMP.tar.gz"
  tar -C "$SRC" -czf "$FILE.part" --warning=no-file-changed --warning=no-file-removed --exclude-vcs     --anchored __TOP__ --no-anchored __ANYWHERE__ . 2> "$FILE.err"
  TAR_CODE=$?
  # 1: a file changed while it was read, which happens on a live site. The rest is in.
  if [ "$TAR_CODE" -le 1 ]; then
    mv "$FILE.part" "$FILE"
    log "$SDOMAIN ($WHAT): archived ($(du -h "$FILE" | cut -f1))"
    rm -f "$FILE.err"
  else
    log "$SDOMAIN ($WHAT): FAILED to archive: $(grep -v '^tar: Removing' "$FILE.err" | head -n 1 | cut -c1-200)"
    rm -f "$FILE.part" "$FILE.err"
    FAILED=1
    continue
  fi
  if [ "$OFF" -eq 1 ]; then
    if off_upload "$FILE" "$(basename "$FILE")"; then
      log "$SDOMAIN ($WHAT): uploaded to $OFF_NAME"
    else
      FAILED=1
    fi
  fi
  ls -1 "$DIR"/"$SDOMAIN"-????????-??????.tar.gz 2>/dev/null | sort -r | tail -n +$((KEEP + 1)) | xargs -r rm -f --
  if [ "$OFF" -eq 1 ]; then off_prune "$SDOMAIN" 'tar\.gz' || true; fi
done 4<<'TYLIX_SITES'
__SITES__
TYLIX_SITES
`;

const SCRIPT_TAIL = String.raw`
if [ "$FAILED" -eq 0 ]; then
  log "Backup finished."
else
  log "Backup finished with errors."
  exit 1
fi
`;

function checkOffsite(o: Offsite | null): void {
    if (!isS3(o)) return;
    const ok = S3_HOST.test(o.host) && S3_PATH.test(o.base) && /^[a-z0-9-]{1,32}$/.test(o.region) && S3_PATH.test(o.dir) && o.dir !== "" &&
        S3_VALUE.test(o.access_key) && S3_VALUE.test(o.secret_key);
    if (!ok) throw new Error("Unsafe S3 settings.");
}

export function backupScript(id: number, cfg: BackupCfg, offsite: Offsite | null): string {
    for (const d of cfg.databases) if (!SAFE_NAME.test(d.name)) throw new Error("Unsafe database name.");
    const sites = cfg.sites ?? [];
    for (const x of sites) if (!SITE_USER.test(x.user) || !SITE_DOMAIN.test(x.domain)) throw new Error("Unsafe site.");
    checkOffsite(offsite);

    const values = {
        ID: String(id),
        DIR: dirOf(id),
        KEEP: String(cfg.retention),
        DBS: cfg.databases.map((d) => `${d.engine} ${d.name} ${d.name}${d.engine === "postgres" ? ".pg" : ""}`).join("\n"),
        SITES: sites.map((x) => `${x.user} ${x.domain}`).join("\n"),
        TOP: EXCLUDES.top.map((p) => `--exclude='${p}'`).join(" "),
        ANYWHERE: EXCLUDES.anywhere.map((p) => `--exclude='${p}'`).join(" "),
        ENV: envOf(id),
        DDIR: isS3(offsite) ? "" : offsite?.folder ?? "",
        S3_HOST: isS3(offsite) ? offsite.host : "",
        S3_BASE: isS3(offsite) ? offsite.base : "",
        S3_REGION: isS3(offsite) ? offsite.region : "",
        S3_DIR: isS3(offsite) ? offsite.dir : "",
    };

    const setup = !offsite ? "" : isS3(offsite) ? SCRIPT_S3_SETUP : SCRIPT_DROPBOX_SETUP;
    const databases = cfg.databases.length === 0
        ? ""
        : SCRIPT_LOOP_START + (offsite ? SCRIPT_DB_UPLOAD : "") + SCRIPT_LOOP_MIDDLE + (offsite ? SCRIPT_DB_PRUNE : "") + SCRIPT_DB_END;
    return fill(SCRIPT_HEAD + setup + SCRIPT_START + databases + (sites.length ? SCRIPT_SITES : "") + SCRIPT_TAIL, values);
}

/** The credentials file the script reads (root, 600). */
function envLines(o: Offsite): string[] {
    if (isS3(o)) return [`S3_ACCESS_KEY='${o.access_key}'`, `S3_SECRET_KEY='${o.secret_key}'`];
    return [`DROPBOX_APP_KEY='${o.app_key}'`, `DROPBOX_APP_SECRET='${o.app_secret}'`, `DROPBOX_REFRESH_TOKEN='${o.refresh_token}'`];
}

export function installScript(id: number, cfg: BackupCfg, offsite: Offsite | null): string {
    const uses = (engine: DbEngine) => cfg.databases.some((d) => d.engine === engine);
    const lines = ["set -e"];
    if (uses("mysql")) {
        lines.push('command -v mysqldump >/dev/null 2>&1 || { echo "mysqldump is not installed. Install MySQL from the Packages page first." >&2; exit 4; }');
    }
    if (uses("postgres")) {
        lines.push('command -v pg_dump >/dev/null 2>&1 || { echo "pg_dump is not installed. Install PostgreSQL from the Packages page first." >&2; exit 4; }');
    }
    if ((cfg.sites ?? []).length > 0) {
        lines.push('command -v tar >/dev/null 2>&1 || { echo "tar is not installed on this server." >&2; exit 4; }');
    }
    lines.push(
        'command -v flock >/dev/null 2>&1 || { echo "flock is not installed on this server (util-linux)." >&2; exit 4; }',
    );
    if (cfg.schedule) {
        lines.push('[ -d /etc/cron.d ] || { echo "Cron is not installed on this server. Install it first (Packages)." >&2; exit 5; }');
    }
    if (offsite) {
        lines.push('command -v curl >/dev/null 2>&1 || { echo "curl is not installed on this server." >&2; exit 4; }');
    }
    if (isS3(offsite)) {
        lines.push('command -v sha256sum >/dev/null 2>&1 || { echo "sha256sum is not installed on this server (coreutils)." >&2; exit 4; }');
    }

    lines.push(
        `mkdir -p ${ROOT_DIR} ${ETC_DIR}`,
        `chmod 700 ${ROOT_DIR} ${ETC_DIR}`,
    );

    if (offsite) {
        lines.push(
            "umask 077",
            `cat > ${envOf(id)} <<'TYLIX_ENV_EOF'`,
            ...envLines(offsite),
            "TYLIX_ENV_EOF",
            `chmod 600 ${envOf(id)}`,
        );
    } else {
        // It had an offsite copy before: its credentials go.
        lines.push(`rm -f ${envOf(id)}`);
    }

    // Written aside and renamed: bash reads a script as it runs, so overwriting
    // one in place would break a run that is under way.
    lines.push(
        `cat > ${scriptOf(id)}.new <<'TYLIX_BACKUP_EOF'`,
        backupScript(id, cfg, offsite).trimEnd(),
        "TYLIX_BACKUP_EOF",
        `chmod 700 ${scriptOf(id)}.new`,
        `mv -f ${scriptOf(id)}.new ${scriptOf(id)}`,
        ...(cfg.schedule
            ? [
                  `cat > ${cronOf(id)} <<'TYLIX_CRON_EOF'`,
                  "PATH=/usr/local/sbin:/usr/local/bin:/sbin:/bin:/usr/sbin:/usr/bin",
                  `${cfg.schedule} root ${scriptOf(id)} >> ${logOf(id)} 2>&1`,
                  "TYLIX_CRON_EOF",
                  `chmod 644 ${cronOf(id)}`,
              ]
            : []),
        `touch ${logOf(id)}`,
        `chmod 600 ${logOf(id)}`,
        "if [ -d /etc/logrotate.d ] && [ ! -f /etc/logrotate.d/tylix-backup ]; then",
        "  printf '%s\\n' '/var/log/tylix-backup-*.log {' '  weekly' '  rotate 4' '  compress' '  missingok' '  notifempty' '  copytruncate' '}' > /etc/logrotate.d/tylix-backup",
        "fi",
    );

    return lines.join("\n");
}

/** Removes the schedule, script, credentials and log. The backup files stay. */
export function removeScript(id: number): string {
    return `rm -f ${cronOf(id)} ${scriptOf(id)} ${envOf(id)} ${logOf(id)} ${logOf(id)}.*`;
}

/** Runs the backup now and waits for it, for a deploy. Needs bash and SUDO (Shell.shellScript). */
export const deployRunScript = (id: number) => `set -o pipefail
$SUDO ${scriptOf(id)} deploy 2>&1 | $SUDO tee -a ${logOf(id)}`;

/** Why a run failed, from what it printed, or "". */
export function runProblems(output: string): string {
    const lines = output.split("\n").filter((l) => /FAILED|failed:/.test(l)).map((l) => l.replace(/^\[[^\]]*\]\s*/, "").trim());
    return lines.join("; ").slice(0, 200);
}

export function runScript(id: number): string {
    return [
        `[ -x ${scriptOf(id)} ] || { echo "The backup script isn't installed on this server. Recreate the backup." >&2; exit 3; }`,
        `nohup ${scriptOf(id)} >> ${logOf(id)} 2>&1 </dev/null &`,
        "exit 0",
    ].join("\n");
}
