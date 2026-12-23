# Tylix Flux

A deployer for Tylix apps (and later Laravel, Next.js, and React), built with Tylix itself.

## Setup

```bash
cp .env.example .env     # fill in DATABASE_* and AUTH_SECRET
npm install
npx tylix migrate
npm run dev
```

## Workflow

- `main` is always deployable
- Solo project: commit small and often straight to `main`
- Conventional Commits (`feat:`, `fix:`, `chore:`)
- Tagged `v0.x.0` at the end of each roadmap phase

## Tylix 2 upgrade (Nov 2026)

After pulling: `npm install && npx tylix migrate` (adds `auth_sessions`,
`oauth_accounts` and `jobs.available_at`). Everyone signs in once more.

- **Auth**: rotating 30-day sessions with theft detection, 15-minute access
  tokens refreshed by `public/app-shell.js`, Settings → Password lists
  signed-in devices, optional Google/GitHub sign-in (`GOOGLE_*`, `GITHUB_*`).
  The process runs in UTC (`tylix.config.ts`) so MySQL dates read back right.
- **Permissions**: `app/permissions.ts`; roles come from team membership
  (owner / admin / member). `can("servers.manage")` in templates,
  `requirePermission(req, res, "...")` in routes. `npx tylix permission:show`.
- **PWA**: installable, offline page, update prompt (`pwa` in tylix.config).
- **Invoices**: PDF per invoice and Excel export on Settings → Invoices
  (owner only). Seller details from `INVOICE_*` in `.env`.
- **Navigation**: see "App shell" below.

## Profile pictures, logos and source control (Nov 2026)

After pulling: `npx tylix migrate` (adds `user_avatars`, `users.avatar_hash`
and `sourceproviders.avatar_url` / `display_name`).

- **Profile pictures**: Settings → Account. The browser crops the image to a
  256×256 WebP before upload (`PUT /api/account/avatar`); it is stored in
  `user_avatars` and served at `/api/avatars/<user id>/<content hash>`
  (public, cached for good, a new upload gets a new URL). The sidebar, top
  bar and Team page show it; the page tells the shell through `flux:user`.
- **Loader**: `LoaderMark` / `PageLoader` are the same loader as Ashmif Hub
  (the Tylix mark lit stroke by stroke, `.tx-loader` in tailwind-input.css).
  The `--tx-*` colour tokens also theme the Tylix loading screen.
- **Logos**: `BrandLogo` shows a provider's logo from `public/logos` (or a
  letter). Provider and registrar sidebars load their connection and show
  its logo and name on every subpage.
- **Source control detail**: `/source-control/connection?id=` shows the
  GitHub / GitLab account behind a token (picture, profile, token scopes and
  expiry, rate limit), the sites deploying from it and, for admins, its
  repositories. Data: `GET /api/source-providers/:id/profile`.

## Passkeys, QR codes and dashboard (Nov 2026)

After pulling: `npx tylix migrate` (adds `user_passkeys`).

- **Passkeys**: Settings → Two-factor → Passkeys (needs the password to add
  one). The login page has "Sign in with a passkey". A passkey must verify
  the person (fingerprint, face or PIN), so it signs in without a password
  or code. WebAuthn checks are in `app/services/PasskeyService.ts` (no
  dependencies; ES256, EdDSA and RS256), routes in `app/routes/passkeys.ts`,
  browser side in `app/useApi/passkey.ts`. Passkeys are bound to one origin:
  `APP_URL` (or `PASSKEY_ORIGIN`) must be the address people use; localhost
  works over http, anything else needs https.
- **Authenticator QR code**: `POST /api/account/two-factor/setup` also
  returns `qr`, an SVG data URL made on the server (`app/services/QrSvg.ts`,
  the `@tylix/pdf` encoder), so the secret never goes to a QR service.
- **Source control**: repositories are paginated (10/20/50/100 per page)
  with All / Public / Private filters.
- **Overview**: a status row (servers, sites, deploys, domains) leads the
  page; problems moved from the top into a "Needs attention" card, and
  failed sites sort below healthy ones in "Recently active projects".
- **Settings → Members**: pictures, role counts, search, inline role
  changes, confirm-in-place for remove / revoke / leave, and what each role
  can do. Section sidebars share the main sidebar's look.
- **Cloud and domain providers**: both list pages show each connection with
  its provider's logo, a filter by provider, and a "Connect another account"
  gallery of every supported provider. `ProviderForm` / `RegistrarForm`
  take `start="<kind>" variant="tile"` for those tiles. New logos in
  `public/logos` (from Simple Icons): `aws`, `route53`, `spaceship`.
  Dynadot and Name.com have no Simple Icons logo, so they show a letter.

## Flux admin: users and "sign in as" (Nov 2026)

After pulling: `npx tylix migrate` (adds `admin_impersonations`) and set
`FLUX_ADMIN_EMAILS=you@example.com` in `.env`, then restart.

- **Who**: accounts whose verified email is in `FLUX_ADMIN_EMAILS`. It's
  env-only on purpose, so nothing in the app can grant it. They see
  **Flux admin → Users** (`/admin`) in the sidebar; everyone else gets 404s
  from `/api/admin/*`.
- **Sign in as**: needs the admin's own two-factor (a fresh code) and a
  written reason. It opens a new session for the user, tagged server-side
  with the admin's id (`auth_sessions.data.imp`, `imp` claim on the access
  token), and ends the admin's own session. Hard limit: 60 minutes
  (`IMPERSONATION_MINUTES`). A banner under the top bar shows it on every
  page; **Return to admin** (or Sign out in the menu) signs the admin back in.
- **Locked while signed in as someone** (403 `IMPERSONATION_BLOCKED`): the
  user's password, two-factor, passkeys and sessions, billing checkout and
  cancel, provider payments, leaving a team and accepting invites. Not
  allowed at all: signing in as another Flux admin, or nesting. The list is
  `BLOCKED` in `app/services/FluxAdmin.ts`, enforced by the global
  middleware in `app/routes/web.ts`.
- **Accountability**: step-up codes (deleting a server, ...) are checked
  against the admin's two-factor, not the user's. Server log entries
  written meanwhile carry `meta.impersonated_by`. Every session is a row in
  `admin_impersonations` (who, as whom, why, IP, start, end and how it
  ended), listed on the Admin page.
- An admin whose two-factor is texted codes only can start a session, but
  can't receive step-up texts from inside the user's account (texting
  would go to the user). Use an authenticator app.

## Importing a server (Vito and hand-built servers, Nov 2026)

After pulling: `npx tylix migrate` (adds `sites.origin`).

Add the server as usual (Servers → New server, SSH as root or a passwordless
sudo user), then Sites → **Import from server**
(`/servers/server-import?id=`). The scan is read-only; importing adopts what
you tick and reinstalls nothing. Code: `app/services/ServerImport.ts`, routes
`POST /api/servers/:id/import/scan` and `POST /api/servers/:id/import`.

- **Sites**: offered when the nginx root is `/home/<user>/<domain>[/<web dir>]`
  (Vito's layout), owned by that user. The nginx file is renamed to
  `sites-available/<domain>.conf` (same content, original in
  `/etc/nginx/tylix-backups`, rolled back if `nginx -t` fails); PHP sites get
  Flux's pool `pool.d/<user>.conf` next to the existing ones (reload, no
  restart). The `.env` is stored in Flux, so later deploys write it back. An
  SSH git remote can be switched to HTTPS so deploys use the team's GitHub /
  GitLab connection instead of the old deploy key.
- **Shared users**: imported sites may share a user (Vito runs everything as
  `vito`). They are stored with `origin = "import"`, and deleting one removes
  only its nginx file, certificate and `/home/<user>/<domain>`, never the
  user. Per-user plugins (queue, Octane, Reverb, scheduler, rate limit,
  resource limits) are refused while the user is shared, deploys never write
  or restart PHP-FPM pools for them, and a Node site needs a user of its own
  (its service is `app-<user>`).
- **Databases**: records only. Owners are the `@localhost` users with grants;
  passwords are filled in from a site's `.env` / `wp-config.php` when the
  user name matches, otherwise left unknown (reset it on the Databases page).
- **Workers / cron**: rewritten as `tylix-worker-<id>` / `/etc/cron.d/tylix-cron-<id>`
  (new one first, then the old program or crontab line is removed; old
  Supervisor files go to `/etc/supervisor/tylix-backups`). Their file
  builders are shared with the Workers and Cron pages
  (`app/services/WorkerFiles.ts`, `CronFiles.ts`).
- **Reconnecting a repository**: Site → Settings → Repository (also linked
  from the Deploy page when a site has none). `PUT /api/sites/:id/source`
  (`app/services/SiteSource.ts`) points the checkout's origin at the repo over
  HTTPS, fetches the branch with the team's token (proving access) and
  switches branch only when nothing would be lost. A folder with no checkout,
  or code that isn't on that branch, needs an explicit "match the folder"
  (`git checkout -f -B`; untracked files such as `.env` and uploads stay).
  Any failure restores the old origin. Needs a 2FA code when two-factor is
  on; `source_control_id: 0` disconnects without touching the server.
- **Moving off Vito**: import, deploy each site once from Flux, then shut the
  Vito panel down. Don't delete the server or its sites inside Vito: that can
  remove files, deploy keys or (for provider servers) the VPS itself.

## App shell (Tylix Flux redesign, Nov 2026)

Every Tylix page is its own document, so a plain link used to rebuild the
sidebar and top bar on every click. `public/app-shell.js` now keeps them:

- **One shell per visit.** `app/pages/_layout.tyx` renders the sidebar
  (`components/Sidebar.tyx`), top bar (`Topbar.tyx`) and command palette
  (`CommandPalette.tyx`) once. Clicking between app pages (dashboard,
  servers, providers, registrars, source control, team, settings) fetches
  the next page, runs its script against a hidden staging area and moves
  only the page into `<main>`. The old page stays on screen (frozen) until
  the new one has data, then they swap with a short fade. URLs, titles,
  back/forward, scroll position and `window.location.href = ...` in page
  code all work as before.
- **Pages clean up after themselves.** Timers, sockets, EventSources and
  window/document listeners a page creates are released when you leave it.
  `__flux.stats()` in the console shows what the current page holds and
  what the last page released. Shell components register theirs with
  `__flux.on(...)` / `__flux.every(...)`, which are never released.
- **Falls back safely.** Terminals (`HARD_PATHS` in app-shell.js), public
  pages, links with `data-no-soft`, `target` or `download`, and anything
  unexpected (a failed fetch, a page that doesn't render in 20 s) are
  normal page loads. It runs under the default Tylix CSP (no eval).
- **Faster clicks.** Hovering or touching a link prefetches the page.
- **Resilient requests.** GET/HEAD `/api` calls retry twice on network
  errors and 502/503/504; any 401 refreshes the session once. Offline,
  back-online and "session ended" notices appear as toasts, and signing in
  again returns you to the page you were on (`/login?next=`).
- **Keyboard.** Cmd/Ctrl+K or `/` opens the palette (pages, servers, sites,
  cloud accounts, registrars, actions). `g` then `d s p r c t ,` jumps to a
  section. `[` collapses the sidebar.
- **Overview data.** `GET /api/insights/deployments?range=daily|weekly|monthly`
  (`app/routes/insights.ts`) feeds the deployments chart and the latest
  deployments list, team-scoped.

Design tokens live in `tailwind.config.js` (one crimson accent, one neutral
scale that zinc/stone/slate/neutral/gray all point to) and the surface
variables in `app/tailwind-input.css`. Geist and Geist Mono are served from
`public/fonts` so they work offline and under a strict CSP. Technical
identifiers that servers already depend on (`tylix-deploy` cloud tags, the
AWS security group name, `/var/lib/tylix-deploy`, key comments) keep their
old names on purpose.

## Laravel (Go / Rust) and the backend menu (Dec 2026)

No migration: `sites.type` is a plain string.

- **Backend menu.** Stacks with more than one backend are one tile in the
  create form with a backend menu: Tylix (Node.js, Rust) and Laravel (PHP,
  Go, Rust). Each backend is still its own type id (`tylix`, `tylix-rust`,
  `laravel`, `laravel-go`, `laravel-rust`), so existing sites are untouched.
  Families live in `SITE_FAMILIES` (`app/services/SiteTypes.ts`); a backend
  a family doesn't have yet is listed there as `unavailable` and shown
  disabled (Tylix has no Go backend: `tylix.config` takes `node` or `rust`).
  Adding `tylix-go` later is one `SITE_TYPES` entry with `family: "tylix"`.
- **Laravel (Go)** deploys like a Go site: `npm run build` when there's a
  package.json, `go build -o app .`, `./app migrate --force`, then
  `./app serve` as the service.
- **Laravel (Rust)** (`laravel new --rust`): `npm run build`, `cargo build
  --release`, then `target/release/app` is linked to the package's binary,
  a missing `APP_KEY` is added to .env, and `migrate --force` runs. The
  default start command `./target/release/app` works whatever the package
  is called; the app listens on `SERVER_PORT`. Needs Node.js and Rust.
- **Plugins.** The queue worker (`go-queue`) covers Go, Laravel (Go) and
  Laravel (Rust); Laravel (Go / Rust) also get a Task scheduler
  (`app-scheduler`: a systemd timer running `<binary> schedule:run` every
  minute with the app's .env) and Reverb (`app-reverb`: `<binary>
  reverb:start` as `reverb-<user>`, on a port checked free on the server at
  install, written to REVERB_SERVER_PORT / REVERB_PORT and pinned on every
  deploy via `envPins`). Deploys also restart any running unit that runs
  from the site folder as the site user, so hand-made services don't keep
  the previous binary. Plugin type lists are derived from
  `SITE_TYPES`, so new types get the generic plugins automatically.

## Restoring a backup (Dec 2026)

Backups page → **Restore** (`app/services/BackupRestore.ts`). Runs on the server
in the background; the page follows its log. The current database is always saved
first (`<db>-<time>.before-restore.sql.gz`, newest 3 kept), so a restore can be
undone. PostgreSQL loads in one transaction; MySQL is recreated and loaded, and
the copy goes back if that fails. Needs the admin role, the database's name
typed out, and a code when two-factor is on. It holds the locks of every backup
that covers the database. Files that are only offsite (Dropbox or S3) can't be restored yet.

**Site files** restore the same way (type the domain). The archive is unpacked
over the site's folder as the site's own user, never as root; files that aren't
in it stay. Left alone: git-tracked files, build output (`StagingCopy.NOT_COPIED`),
`.env` and an existing `wp-config.php`. A zero-downtime site only gets its shared
paths, in its shared folder. The current files are saved first
(`<domain>-<time>.before-restore.tar.gz`, newest 2 kept) and go back when unpacking fails.

## Backup before deploy (Dec 2026)

After pulling: `npx tylix migrate` (adds `server_backups.deploy_site_id`).

Off until an admin turns it on for a site: site page → **Backup before deploy**
(`app/routes/site-deploy-backup.ts`, `app/services/DeployBackup.ts`). It is a
`server_backups` row without a schedule, so it has its own retention and is
restored from the Backups page. `SiteDeployer` runs it as the first phase of
every deployment except a rollback, and the deployment fails if it does. When
another backup or restore holds the lock it waits, up to 10 minutes. The files
stay on the server. A failure is reported by the failed-deploy alert.

## Alerts (Dec 2026)

After pulling: `npx tylix migrate` (adds `alert_settings`, `alerts`,
`server_health` and `site_health`). Email
needs `MAIL_DRIVER=smtp` and the other `MAIL_*` settings; with the default
`log` driver nothing is really sent.

- **Settings → Alerts**: websites that are down, failed deploys, failed or missed backups, unreachable
  servers and expiring SSL certificates, by email (owner and admins), Slack or Discord. A team that
  never opened the page gets everything by email.
- **How it finds problems**: `app/services/Alerts.ts` runs one loop, in the
  process holding the `alerts` lease. It reads failed deployments from the
  database, and the backup logs (every 30 minutes) and certificates from the
  servers over SSH, read-only. `TYLIX_ALERTS=off` turns the loop off in a process.
- **Unreachable servers** (`app/services/ServerMonitor.ts`): one SSH login per
  server every 5 minutes, every minute while one isn't answering. An alert needs
  3 failures in a row over at least 5 minutes; another says when it's back. It
  also keeps `servers.status` right. When no server answers, Flux checks its own
  connection first (the mail server, 1.1.1.1 and 8.8.8.8 on port 443).
- **Websites** (`app/services/SiteMonitor.ts`, `SiteProbe.ts`): one request per
  ready site every 5 minutes, with the same rules as for servers. Below 500 is up.
  A site is watched from its first good answer on, not while it is deployed, and
  stays quiet while its server is unreachable. The domain is user input, so only
  public addresses are requested (checked after the DNS lookup, at connect time).
  The state is in `site_health` and shows on the sites pages.
- **Missed backups**: a run that left no log line or file 90 minutes after it was due.
- **Certificate dates**: `sites.ssl_expires_at` now follows certbot's renewals.
- **Disk, memory and CPU** (`app/services/ResourceRules.ts`, `ResourceMonitor.ts`):
  the 5-minute login also runs a read-only script (`df`, `/proc`), so there is no
  extra SSH. Readings go to `server_metrics` (8 days kept) and feed the History
  card on the server page (`GET /api/servers/:id/metrics?range=24h|7d`). Alerts:
  disk (space or inodes) on 2 readings at or above the limit, again at 98%, with a
  fill-rate forecast; memory after 10 minutes; CPU after 15; OOM kills at most
  every 6 hours. Limits are per team (80–95% or off, default 90). The episode
  state is in `server_resources`.

## S3 backups and site files (Dec 2026)

After pulling: `npx tylix migrate` (adds `server_metrics`, `server_resources`,
alert limits, `backup_storages.settings` and `server_backups.site_ids`).

- **Storage**: a connection is Dropbox or S3-compatible (`app/services/S3.ts`):
  Amazon S3, Cloudflare R2, Backblaze B2, DigitalOcean Spaces, Wasabi or any
  HTTPS endpoint by name. Connecting writes, lists and deletes a test object;
  the AWS region is corrected from the bucket's answer. The endpoint is user
  input, so only public addresses are contacted (as for website checks).
- **On the server** (`BackupScript.ts`): SigV4 is done in bash with
  `sha256sum`, so neither the S3 secret nor the Dropbox token ever appears on a
  command line (curl gets the header through `-H @<(...)`). Uploads of 64 MB and
  over are multipart, with retries; the offsite copies are pruned to the same
  retention as on the server.
- **Site files**: each chosen site becomes `<domain>-<date>.tar.gz`: the shared
  folder of a zero-downtime site, otherwise the site folder minus rebuildables
  (`EXCLUDES`). It skips a site when the disk lacks room for the archive plus
  512 MB. Deleting a site removes it from its backups (`BackupInstall.dropSite`).
  Restoring them: see "Restoring a backup".

## API keys (Dec 2026)

After pulling: `npx tylix migrate` (adds `api_keys` and `deployments.api_key_id`).

- **Settings → API keys** (`app/routes/api-keys.ts`): owners and admins make
  keys (`flux_` + 40 characters; only the SHA-256 is stored), limited to some
  sites or all, with the abilities *deploy* and *read logs*, expiring in
  30/90/365 days or never. Making one needs a 2FA code when it's on. The page
  shows a GitHub Actions step and a curl line once, with the key filled in.
- **API** (`app/routes/api-v1.ts`, `/api/v1/*`): `apiAuth` in
  `app/services/ApiKeys.ts` accepts only `Authorization: Bearer flux_…` (no
  session cookies, and a key works nowhere else). A key works only while its
  creator is still an owner or admin of the team. 120 requests/min per key; no
  per-IP lockout, as CI runners share addresses. A site is given by id or domain.
- **Deploys from the API** (`triggered_by = "api"`) reuse a deployment that is
  still queued and wait behind a running one: the runner now runs one deployment
  per site at a time. History shows an "API" badge with the key's name.

## Staging copies (Dec 2026)

After pulling: `npx tylix migrate` (adds `sites.staging_of` and `sites.staging_info`).

- **Site → Staging** (`app/routes/site-staging.ts`, `app/services/StagingCopy.ts`,
  job `CopyToStaging`): a new site on the same server with the live site's type,
  repo and settings, on a chosen branch. Chosen databases are copied to
  `<db>_staging` (owned by a new `<user>_db` database user); the env is rewritten
  to point at them and at the new domain (Laravel also gets `MAIL_MAILER=log` and
  its own Redis/cache prefix); uploads are copied (the shared folder, or the
  files git doesn't track). Then nginx gets an `X-Robots-Tag: noindex` header
  and, by default, basic auth (ACME is let through), and the copy is deployed.
- Each step can run again (**Try again**); **Copy the live data again** re-copies
  databases and/or files. Deleting the copy drops its databases and database user.
  Workers, cron, plugins, redirects and SSL are not copied. WordPress, Docker and
  imported sites can't be copied yet.
- Not tested against a real server here: the MySQL/PostgreSQL copy scripts and the
  nginx snippet were only checked with `bash -n`; the files step runs in tests.

## Preview deployments (Dec 2026)

After pulling: `npx tylix migrate` (adds `sites.preview_settings` and `sites.preview_number`).

- **Site → Previews** (`app/routes/site-previews.ts`, `app/services/Previews.ts`):
  a base domain (`pr-<n>.<base>`, needs a wildcard DNS record), the databases
  each preview gets a copy of, files, password, HTTPS and a limit (1–10).
  Turning it on adds a `pull_request` / merge request webhook
  (`POST /api/webhooks/previews/:id`, its own HMAC secret) with the site's token.
- **A preview is a staging copy** with `preview_number` set, made by
  `StagingCopy.create`: user `<live>_pr<n>`, databases `<db>_pr<n>`, the shared
  password (user `preview`). Opened → made; pushed → deployed again (a failed
  make is retried); closed/merged → deleted. Fork PRs and the live branch are refused.
- **The sweep** (`Previews.sync`, from the deploy runner's tick every 15 s, so
  only in the process holding the deploy-runner lease): keeps one PR comment up
  to date (never the password), asks Let's Encrypt for a certificate after the
  first good deploy, and deletes closed previews once nothing runs on them
  (queued deploys cancelled, a running one asked to stop). Previews whose live
  site is gone, or has previews off, are deleted the same way.
- Turning previews off, deleting the live site or changing its repository removes
  the webhook and deletes the previews.

## Copies and API keys: live updates and speed-ups (Dec 2026)

After pulling: `npx tylix migrate` (adds `api_keys.recent_calls`). Run
`tylix channels:work` as before: it now also serves the `sitecopies` channel.

- **Live Staging and Previews pages** (`app/services/SiteCopiesChannel.ts`,
  component `CopyFeed`): the channel only sends "read again"; the page re-reads
  through its normal API, so the channel has no access rules of its own to get
  wrong. Signals come from `CopyEvents.notify()` (store topic `flux.copies`,
  throttled to 1/s per site) and from deploy notifications of the site's copies.
  The pages poll only while the socket is down. Tickets
  (`POST /api/sites/:id/copies-ticket`) are bound to their channel.
- **DNS check** (`app/services/DnsCheck.ts`, `GET /api/sites/:id/dns-check`):
  public resolvers (1.1.1.1, 8.8.8.8); a wildcard is tested with a made-up name.
- **Environment diff** (`app/services/EnvDiff.ts`, `GET /api/sites/:id/staging/env`,
  admins): masked, and flags payment/mail/API keys still shared with live.
- **API key activity** (`GET /api/team/api-keys/:id/activity`): last 25 calls and
  the deployments a key started. Usage is buffered in memory and written every
  30 s (`ApiKeyUsage`), not on each request.
- **Sites list**: preview and staging counts per live site; the overview reads
  every site's latest deployment in one grouped query (`LatestDeployments.ts`,
  falls back to one query per site on adapters without SQL).
- **Command palette**: on a site page, that site's pages come first.
- **Previews**: can copy their data from a staging copy (`copy_from`); new copies
  start with the live user's package caches (`cacheSeedBody`, tar as the two
  users, never root); the sweep doesn't read the database while there are no
  previews (woken by copy events, full look every 5 minutes).
