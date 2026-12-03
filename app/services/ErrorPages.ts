/**
 * The page nginx shows when it can't reach a site's app: the app is
 * restarting during a deploy, has crashed, or PHP-FPM is down. Without it,
 * visitors get nginx's bare "502 Bad Gateway".
 *
 * nginx's own 502 and 504 become a 503 with Retry-After, so browsers and
 * crawlers know it is temporary. Errors the app itself returns are passed
 * through untouched (proxy_intercept_errors stays off), and so is a 503 from
 * the maintenance or rate-limit plugins.
 *
 * Pieces on the server:
 *   /var/www/flux-errors/503.html                     the page (one per server)
 *   /etc/nginx/tylix-plugins/<domain>/flux-503.conf   error_page + location
 * The snippet sits in the folder the site's plugins use, which the vhost
 * includes at server level.
 *
 * flux_error_page is idempotent and quiet: it writes only what differs and
 * reloads nginx only then. It runs when a site is created and before each
 * deploy restarts the app, which also brings it to sites made before it
 * existed. It never fails the caller.
 */

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="15">
<title>Back in a moment</title>
<style>
  :root { color-scheme: light dark; --bg: #f7f7f8; --card: #ffffff; --text: #18181b; --muted: #71717a; --line: #e4e4e7; --accent: #6366f1; }
  @media (prefers-color-scheme: dark) { :root { --bg: #09090b; --card: #131316; --text: #f4f4f5; --muted: #a1a1aa; --line: #27272a; --accent: #818cf8; } }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body { display: flex; align-items: center; justify-content: center; padding: 24px; background: var(--bg); color: var(--text);
    font: 16px/1.6 system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
  main { width: 100%; max-width: 440px; padding: 40px 32px; text-align: center; background: var(--card); border: 1px solid var(--line); border-radius: 20px; }
  .ring { width: 44px; height: 44px; margin: 0 auto 24px; border-radius: 50%; border: 3px solid var(--line); border-top-color: var(--accent); animation: spin 1s linear infinite; }
  @media (prefers-reduced-motion: reduce) { .ring { animation: none; } }
  @keyframes spin { to { transform: rotate(360deg); } }
  h1 { margin: 0 0 8px; font-size: 22px; font-weight: 650; letter-spacing: -0.01em; }
  p { margin: 0; color: var(--muted); }
  .host { margin-top: 24px; font-size: 13px; color: var(--muted); }
  .code { font-variant-numeric: tabular-nums; }
</style>
</head>
<body>
<main>
  <div class="ring" aria-hidden="true"></div>
  <h1>Back in a moment</h1>
  <p>This site is updating or briefly unavailable. The page tries again by itself every few seconds.</p>
  <p class="host"><span id="host"></span> <span class="code">503</span></p>
</main>
<script>document.getElementById("host").textContent = location.hostname + " \\u00b7";</script>
</body>
</html>
`;

const SNIPPET = `# Written by Flux: the page shown while the app can't be reached (see ErrorPages.ts).
error_page 502 504 =503 /__flux/503.html;

location = /__flux/503.html {
    internal;
    alias /var/www/flux-errors/503.html;
    default_type text/html;
    add_header Retry-After 15 always;
    add_header Cache-Control "no-store" always;
}
`;

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/**
 * Bash: defines flux_error_page. Needs $DOMAIN, and $SUDO / set -eu from
 * Shell.ts. Does nothing on a server without nginx or without the site's vhost.
 */
export const ERROR_PAGE_FN = `
flux_error_page() {
  ( set -eu
    CONF="/etc/nginx/sites-available/$DOMAIN.conf"
    command -v nginx >/dev/null 2>&1 && [ -f "$CONF" ] || exit 0
    PAGE="/var/www/flux-errors/503.html"
    SNIP="/etc/nginx/tylix-plugins/$DOMAIN/flux-503.conf"
    T="$(mktemp -d)"
    trap 'rm -rf "$T"' EXIT
    printf %s '${b64(PAGE)}' | base64 -d > "$T/page"
    printf %s '${b64(SNIPPET)}' | base64 -d > "$T/snip"
    CHANGED=0
    if ! $SUDO cmp -s "$T/page" "$PAGE" 2>/dev/null; then
      $SUDO mkdir -p "$(dirname "$PAGE")"
      $SUDO cp "$T/page" "$PAGE"
      $SUDO chmod 644 "$PAGE"
      CHANGED=1
    fi
    if ! $SUDO cmp -s "$T/snip" "$SNIP" 2>/dev/null; then
      $SUDO mkdir -p "$(dirname "$SNIP")"
      $SUDO cp "$T/snip" "$SNIP"
      CHANGED=1
    fi
    if ! grep -qF "tylix-plugins/$DOMAIN/" "$CONF"; then
      $SUDO sed -i "/server_name /a include /etc/nginx/tylix-plugins/$DOMAIN/*.conf;" "$CONF"
      CHANGED=1
    fi
    [ "$CHANGED" = "1" ] || exit 0
    if ! $SUDO nginx -t >/dev/null 2>&1; then
      $SUDO rm -f "$SNIP"
      echo "nginx didn't accept the 503 page, so it was left out (the site works as before)." >&2
      exit 0
    fi
    $SUDO systemctl reload nginx
    echo "nginx now shows a 503 page while the app can't be reached"
  ) || echo "Couldn't set up the 503 page (nothing else changed)." >&2
}`;
