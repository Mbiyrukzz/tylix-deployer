/**
 * Writing a site's .env on deploy without losing lines added on the server.
 *
 * Every deploy used to replace the whole .env with the environment saved in
 * Flux, so anything added on the server (by hand, by `./app reverb:install`,
 * by a framework's own installer) was gone after the next deploy. Now the file
 * is built from:
 *
 *   1. the saved environment, written as is (it wins for every key it has);
 *   2. the lines of the current .env whose key the saved environment doesn't
 *      have, unless Flux itself wrote that key last time (so deleting a key in
 *      Flux still deletes it on the server);
 *   3. the defaults (envDefaults), once per site, for keys still missing.
 *
 * Which keys Flux wrote last time is kept on the server, next to the site:
 * /home/<user>/.flux-env-<domain>.keys (one key per line, plus "@defaults"
 * once the defaults were applied). Without that file (the first deploy after
 * this change) every server line is kept: nothing is ever lost by guessing.
 *
 * An empty saved environment still means "leave the file as it is": the
 * current file is kept line for line, and only missing defaults are added.
 *
 * Only key names are logged, never values.
 */

import { randomBytes, randomInt } from "node:crypto";

/** The keys file on the server (bash, uses $SITE_USER and $DOMAIN). */
export const ENV_KEYS_FILE = `/home/$SITE_USER/.flux-env-$DOMAIN.keys`;

/**
 * The lines every site's .env starts with, written once and then left to the
 * user. Reverb's client keys point at the server keys, so the front end build
 * (Vite expands ${...}) always matches whatever REVERB_* ends up being.
 */
export function envDefaults(site: { domain: string; ssl_mode?: unknown }): string {
    const mode = String(site.ssl_mode ?? "");
    const https = mode === "letsencrypt" || mode === "custom";
    return [
        `REVERB_APP_ID=${randomInt(100000, 1000000)}`,
        `REVERB_APP_KEY=${randomBytes(10).toString("hex")}`,
        `REVERB_APP_SECRET=${randomBytes(16).toString("hex")}`,
        `REVERB_HOST=${site.domain}`,
        `REVERB_PORT=${https ? 443 : 80}`,
        `REVERB_SCHEME=${https ? "https" : "http"}`,
        `VITE_REVERB_APP_KEY="\${REVERB_APP_KEY}"`,
        `VITE_REVERB_HOST="\${REVERB_HOST}"`,
        `VITE_REVERB_PORT="\${REVERB_PORT}"`,
        `VITE_REVERB_SCHEME="\${REVERB_SCHEME}"`,
    ].join("\n") + "\n";
}

/** base64 of the saved environment ("" when none is saved), ending in a newline. */
export function envB64(text: string): string {
    if (text.trim() === "") return "";
    return Buffer.from(text.endsWith("\n") ? text : text + "\n", "utf8").toString("base64");
}

/** The variables flux_write_env reads. */
export function envVars(site: { domain: string; ssl_mode?: unknown }, savedEnv: string): Record<string, string> {
    return {
        ENV_B64: envB64(savedEnv),
        ENV_DEFAULTS_B64: Buffer.from(envDefaults(site), "utf8").toString("base64"),
    };
}

// The merge itself. ARGV: keys file, saved env, current .env, defaults.
// A value that opens a quote and doesn't close it on the same line runs on
// to the line that does (multi-line keys and certificates), and moves as one.
const MERGE_AWK = String.raw`
function keyof(line,   l) {
  l = line
  sub(/^[ \t]+/, "", l)
  sub(/^export[ \t]+/, "", l)
  if (match(l, /^[A-Za-z_][A-Za-z0-9_.-]*[ \t]*=/) == 0) return ""
  l = substr(l, 1, RLENGTH - 1)
  sub(/[ \t]+$/, "", l)
  return l
}
function opens(line,   v, q) {
  v = line
  sub(/^[^=]*=[ \t]*/, "", v)
  q = substr(v, 1, 1)
  if (q != "\"" && q != "'") return ""
  if (index(substr(v, 2), q) > 0) return ""
  return q
}
FILENAME == ARGV[1] {
  if ($0 == "@defaults") done = 1
  else if ($0 != "") managed[$0] = 1
  next
}
FILENAME == ARGV[2] {
  print
  if (nq != "") { if (index($0, nq) > 0) nq = ""; next }
  k = keyof($0)
  if (k != "") { have[k] = 1; print k > keysout; nq = opens($0) }
  next
}
FILENAME == ARGV[3] {
  if (!saved) {
    print
    if (oq != "") { if (index($0, oq) > 0) oq = ""; next }
    k = keyof($0)
    if (k != "") { seen[k] = 1; oq = opens($0) }
    next
  }
  if (cont != "") { kept[++nk] = $0; if (index($0, cont) > 0) cont = ""; next }
  if (skip != "") { if (index($0, skip) > 0) skip = ""; next }
  k = keyof($0)
  if (k == "") next
  q = opens($0)
  if ((k in have) || (k in managed) || (k in seen)) { skip = q; next }
  seen[k] = 1
  kept[++nk] = $0
  print k > keptout
  cont = q
  next
}
FILENAME == ARGV[4] {
  if (done) next
  k = keyof($0)
  if (k == "" || (k in have) || (k in seen)) next
  added[++na] = $0
  print k > addedout
  next
}
END {
  if (nk > 0) {
    print ""
    print "# Kept from the server's .env (these keys aren't in the environment saved in Flux)"
    for (i = 1; i <= nk; i++) print kept[i]
  }
  if (na > 0) {
    print ""
    print "# Defaults written once by Flux. Change or remove them as you like."
    for (i = 1; i <= na; i++) print added[i]
  }
}`;

/**
 * Bash: defines flux_write_env TARGET OLD. Writes TARGET (mode 600, owned by
 * the site user) from $ENV_B64, the lines of OLD that are kept, and the
 * defaults in $ENV_DEFAULTS_B64. OLD may be TARGET itself, or missing.
 * Needs $SITE_USER and $DOMAIN, and $SUDO / set -eu from Shell.ts.
 */
export const ENV_WRITE_FN = `
flux_write_env() {
  local target="$1" old="$2" keys="${ENV_KEYS_FILE}" tmp saved=0
  tmp="$(mktemp -d)"
  printf %s "$ENV_B64" | base64 -d > "$tmp/new"
  printf %s "$ENV_DEFAULTS_B64" | base64 -d > "$tmp/defaults"
  : > "$tmp/old"; : > "$tmp/keys"; : > "$tmp/newkeys"; : > "$tmp/kept"; : > "$tmp/added"
  if [ -n "$old" ] && $SUDO test -f "$old"; then $SUDO cat "$old" > "$tmp/old"; fi
  if $SUDO test -f "$keys"; then $SUDO cat "$keys" > "$tmp/keys"; fi
  if [ -s "$tmp/new" ]; then saved=1; fi
  awk -v saved="$saved" -v keysout="$tmp/newkeys" -v keptout="$tmp/kept" -v addedout="$tmp/added" '${MERGE_AWK.replace(/'/g, `'\\''`)}' \\
    "$tmp/keys" "$tmp/new" "$tmp/old" "$tmp/defaults" > "$tmp/out"

  if [ "$saved" = "0" ] && [ ! -s "$tmp/added" ] && $SUDO test -f "$target" && $SUDO cmp -s "$tmp/out" "$target"; then
    echo "No environment is saved in Flux: $target is left as it is"
  else
    $SUDO mkdir -p "$(dirname "$target")"
    $SUDO tee "$target" < "$tmp/out" >/dev/null
    $SUDO chown "$SITE_USER:$SITE_USER" "$target"
    $SUDO chmod 600 "$target"
    if [ "$saved" = "1" ]; then echo "Wrote $target"; else echo "No environment is saved in Flux: added the missing defaults to $target"; fi
  fi
  if [ -s "$tmp/kept" ]; then
    echo "Kept $(wc -l < "$tmp/kept" | tr -d ' ') key(s) from the server's .env that aren't saved in Flux: $(paste -sd, "$tmp/kept" | sed 's/,/, /g')"
  fi
  if [ -s "$tmp/added" ]; then
    echo "Added default keys: $(paste -sd, "$tmp/added" | sed 's/,/, /g')"
  fi

  # What Flux wrote this time (a key removed in Flux is removed next deploy),
  # and that the defaults are done. An empty saved environment keeps the old list.
  if [ "$saved" = "1" ]; then cp "$tmp/newkeys" "$tmp/keys.next"; else grep -vx '@defaults' "$tmp/keys" > "$tmp/keys.next" || true; fi
  echo "@defaults" >> "$tmp/keys.next"
  $SUDO tee "$keys" < "$tmp/keys.next" >/dev/null
  $SUDO chown "$SITE_USER:$SITE_USER" "$keys"
  $SUDO chmod 600 "$keys"
  rm -rf "$tmp"
}`;

/**
 * Writes keys that a plugin owns (PluginDef.envPins: the port its service
 * listens on) into the saved environment before a deploy writes it, so an old
 * copy of .env pasted into Flux can't move the app off that port. That is how
 * a Reverb ended up on 8080 again, next to another app's Reverb.
 *
 * An empty saved environment stays empty: it means "keep the server's .env",
 * and the plugin wrote these keys there itself. Returns what was changed
 * (values too: they are ports, never secrets).
 */
export function pinEnv(
    text: string,
    pins: Record<string, string>,
): { text: string; changed: { key: string; from: string; to: string }[] } {
    const changed: { key: string; from: string; to: string }[] = [];
    if (text.trim() === "" || Object.keys(pins).length === 0) return { text, changed };

    const lines = text.replace(/\r\n/g, "\n").split("\n");
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

    for (const [key, value] of Object.entries(pins)) {
        const re = new RegExp(`^\\s*(?:export\\s+)?${key.replace(/[.]/g, "\\.")}\\s*=(.*)$`);
        let found = false;
        for (let i = 0; i < lines.length; i++) {
            const m = re.exec(lines[i]);
            if (!m) continue;
            found = true;
            const current = m[1].trim().replace(/^(["'])(.*)\1$/, "$2");
            if (current !== value) {
                changed.push({ key, from: current, to: value });
                lines[i] = `${key}=${value}`;
            }
        }
        if (!found) {
            changed.push({ key, from: "", to: value });
            lines.push(`${key}=${value}`);
        }
    }

    return { text: lines.join("\n") + "\n", changed };
}

/**
 * Puts KEY=value lines into env text: a line with the same key is replaced
 * where it is, any other line is added at the end. Everything else is kept.
 */
export function mergeEnv(current: string, incoming: string[]): string {
    const lines = current.replace(/\r\n/g, "\n").split("\n");
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

    for (const line of incoming) {
        const eq = line.indexOf("=");
        if (eq < 1) continue;
        const key = line.slice(0, eq);
        const at = lines.findIndex((l) => l.startsWith(key + "="));
        if (at >= 0) lines[at] = line;
        else lines.push(line);
    }

    return lines.join("\n") + "\n";
}
