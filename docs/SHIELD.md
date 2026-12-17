# Tylix Shield: plan

Status: design, no code yet (2026-12-17).

Shield protects the sites Flux hosts at the edge of each server: a web
application firewall (WAF), rate limits, IP and country blocking, bot
challenges, and automatic bans. It is managed from a **Shield** tab on each
site and works the same on every site type (static, Node, Tylix JS, Rust, Go,
Laravel).

## What Shield can and can't do

A Flux site runs on one VPS behind nginx. That decides the limits:

| Attack | Shield on the server | What else is needed |
| --- | --- | --- |
| Scanners, brute force, credential stuffing, scrapers | Yes: rate limits, bans, challenges | — |
| Layer 7 floods (many HTTP requests from many IPs) | Yes, up to what the box's CPU and network can take | Cloudflare mode for big floods |
| Slow connections that tie up workers (slowloris, slow POST) | Yes: nginx timeouts and connection limits | — |
| SQL injection, XSS, path traversal, known exploit probes | Yes: WAF rules | Fixing the app |
| Layer 3/4 floods (SYN floods, UDP, amplification) | No. They fill the server's network link before nginx sees them | The cloud provider's DDoS filtering, or Cloudflare mode |

The Shield tab says this plainly, and links to Cloudflare mode (S5) for anyone
who needs volumetric protection.

## What Flux already has

- **Server firewall** (`FirewallService`, `FirewallSync`, `server-firewall.tyx`):
  ufw rules per server, with checks that stop you locking yourself out of SSH.
  Shield's bans and origin lock build on this. They don't replace it.
- **nginx plugins** (`SitePlugins.ts`): per-site snippets plus `conf.d` files,
  applied with `nginx -t` and rolled back if the test fails. The `rate-limit`
  plugin (20 r/s, burst 60) becomes Shield's Basic preset. Sites that have the
  plugin move over with the same values.
- **CaptchaService**: Turnstile and reCAPTCHA verification, which challenge
  mode can reuse.
- **Cloudflare registrar credentials** (`registrars/cloudflare.ts`): the
  starting point for Cloudflare mode.
- **Tylix 3.0 `router.rules`**: apps already declare `rateLimit` and
  `bodyLimit` per route. Shield reads them at deploy time and enforces them in
  nginx too, so excess traffic stops before it reaches the app.

## Architecture

nginx stays the edge. Each server gets one small Go service, the **Flux
agent**, which nginx calls only when it needs a decision. There is no new
reverse proxy in front of every request unless the site turns on the full WAF.

```
            ┌──────────────── server ─────────────────────────────┐
 visitor ──►│ nftables (ban set) ──► nginx ──► app (Node/Rust/Go/PHP)
            │                         │  ▲                            │
            │      geo / map / limit_req / limit_conn (stock nginx)   │
            │                         │  │ auth_request (challenge mode)
            │                         ▼  │                            │
            │                     flux-agent (Go, systemd)            │
            │    tails JSON logs · bans · challenges · Coraza WAF     │
            └───────────────────────────┬─────────────────────────────┘
                                        │ HTTPS, per-server token
                                        ▼
                                   Flux (stats, events, config)
```

There are three layers. Each one works without the next.

1. **nginx rules (S1).** These use only stock nginx: `limit_req`,
   `limit_conn`, timeouts, `geo` and `map` blocks, and request size limits.
   No agent and no extra modules are needed. Flux writes the files over SSH,
   the same way plugins are applied today.
2. **The agent (S2 to S4).** One static Go binary under systemd that reads
   nginx's JSON access log.
   - It bans offenders by adding them to an nftables set with a timeout.
   - It answers `auth_request` for challenge mode.
   - It can run the Coraza WAF inline.
   - It reports to Flux.
3. **Cloudflare mode (S5).** Volumetric attacks are absorbed upstream, and
   the server only accepts traffic from Cloudflare.

### Why one agent, not a Shield-only daemon

Flux does everything over SSH today. That is the root of several
performance problems listed in the improvement list: an SSH session per
command, stats polling every 3 s, and log tailing over SSH. A Go agent on
every server is the right long-term fix for all of them, and the Tylix
Realtime engine could ship in the same binary later. Shield is the first
module, which keeps it small. The agent is versioned, updated by Flux, and
never required for a site to serve traffic.

### Rules for staying safe

- **Fail open.** If the agent is down, challenge mode lets traffic through
  (nginx `error_page` on the `auth_request` location) and Flux shows a
  warning. A crashed security tool must never take a site down.
- **Never ban yourself.** The server's own IPs, Flux's control-plane IPs, the
  SSH allow-list and the team's own allow-list can't be banned or challenged.
- **Bans expire** (by default 1 h, doubling for repeat offenders, up to 7 d).
  The set is capped (50 000 entries). Bans live in a separate nftables table
  (`inet tylix_shield`), so ufw resets don't wipe them and they don't wipe ufw.
- **Real client IPs.** Behind Cloudflare or a load balancer, nginx must use
  `set_real_ip_from` with the provider's ranges, or Shield bans the proxy
  instead of the attacker. Flux sets this up whenever Cloudflare mode or a
  load balancer is detected, and refuses to turn on bans until it's right.
- **Every change is tested** with `nginx -t`, and rolled back if the test
  fails, as plugins already are.
- **Panic button.** "Turn Shield off" removes every Shield snippet from the
  site in one step.

## Features

### Presets (S1)

| | Off | Basic (default for new sites) | Strict | Under attack |
| --- | --- | --- | --- | --- |
| Rate limit per IP, whole site | — | 20 r/s, burst 60 | 10 r/s, burst 30 | 5 r/s, burst 10 |
| Login/auth paths | — | 10/min | 5/min | 5/min + challenge |
| Connections per IP | — | 50 | 20 | 10 |
| Slow-client timeouts | nginx default | 15 s | 10 s | 5 s |
| Scanner paths blocked (`/.env`, `/.git`, `/wp-admin` on non-WordPress sites…) | — | Yes | Yes | Yes |
| Challenge page | — | — | Suspicious traffic only | Everyone without a pass |

Users can override each value. Login and auth paths come from the site type
(Laravel `/login`, Tylix Auth routes, `/wp-login.php`) plus any paths the
user adds.

### Block and allow lists (S1)

- IPs and CIDRs, for each site, or for the whole server.
- **Countries.** Flux turns a GeoIP country database into an nginx `geo`
  file that lists only the CIDRs of the chosen countries, so no GeoIP
  module is needed. The data source has to be decided (see open questions).
- **User agents and paths:** pattern lists for each site, compiled to
  `map` blocks.
- An allow list always wins.

### Automatic bans (S2)

The agent watches the log and bans an IP when it trips a rule.

- N responses of 429/403/404 within a time window, for example 30 within
  60 s. This catches scanners and floods that the rate limit is already
  slowing down.
- A request to a scanner path (one strike).
- Failed logins: repeated 401/422 responses on the site's login paths.
- WAF blocks (S4).

Each ban records its reason and a few sample requests, and can be lifted
from Flux.

### Challenge mode (S3)

For sites under the Strict or Under attack preset, nginx asks the agent
(`auth_request`, local socket) whether the request carries a valid pass
cookie. The cookie is HMAC-signed, tied to the IP's /24 (or /64 for IPv6)
and the user agent, and lasts 30 min by default.

- With no pass, the visitor gets a small page that solves a proof-of-work
  in JavaScript, or Turnstile if the team has set it up. The page then gets
  a pass and reloads.
- Verified search engines skip the challenge. Googlebot and Bingbot are
  checked by reverse DNS plus forward DNS, never by user agent alone.
- `/api/**` and non-HTML requests get a `429` with `Retry-After` instead
  of a page, because API clients can't solve challenges. Each site can
  change this.

Cost: one local round trip for each request while challenge mode is on.
This is only on Strict or Under attack, never on Basic.

### WAF (S4)

[Coraza](https://coraza.io) (OWASP, Go, compatible with ModSecurity rules)
runs the OWASP Core Rule Set inside the agent. For a WAF site, nginx sends
traffic to the agent, and the agent passes it on to the app. That's the only
way to inspect request bodies, which `auth_request` can't see.

- The WAF is off by default and turned on for each site. It starts in
  **detection only**: Flux shows what would have been blocked.
- Paranoia level 1, with exclusions for each site type (Laravel, WordPress,
  Tylix form posts).
- **Exclusions from events.** On a false positive in the event log, "allow
  this rule for this path" writes the exclusion.
- If the agent's proxy is down, nginx falls back to the app directly (fail
  open), and Flux shows a warning.

### Cloudflare mode (S5)

- One click proxies the site's DNS through Cloudflare, using the registrar
  credentials.
- It sets nginx `set_real_ip_from` with Cloudflare's ranges, and refreshes
  them every week.
- It can also lock the origin. Then ufw lets ports 80/443 in only from
  Cloudflare, so attackers can't bypass Cloudflare by using the server's IP.
- Shield's own layers keep working behind Cloudflare, now seeing real IPs.

### Tylix route rules (S1, then S6)

- **At deploy** (S1), Flux reads the app's `router.rules`. The same
  manifest that `tylix routes:explain` reads is used. Flux writes matching
  nginx `limit_req` and `client_max_body_size` locations, so a
  `rateLimit: '10/m'` on `/api/uploads` is enforced before the request
  reaches Node, Rust or Go.
- **Later** (S6), a `shield` key in a rule lets an app ask for more on its
  own paths. This needs a framework change, so it's a proposal for a later
  Tylix release:

  ```js
  router: { rules: [{ path: '/admin/**', shield: 'challenge' }] }
  ```

## In Flux

The **Shield** tab on each site has:

- **Status:** the preset, whether the agent is online, whether real-IP
  handling is right, and whether Cloudflare mode is on.
- **Traffic:** allowed, rate-limited, blocked, challenged and banned
  requests per minute for 24 h, from the agent's one-minute rollups.
- **Top lists:** IPs, paths, countries and user agents for blocked traffic.
- **Events:** sampled blocked requests (time, IP, country, method, path,
  rule, action), with filters, "Unban", "Allow this IP" and "Allow this
  rule for this path".
- **Settings:** the preset, limits, lists, challenge, WAF mode and the
  panic button.

The server page gets a server-wide Shield card: agent version, bans across
all sites, and server-wide block lists. Team activity records every change,
like firewall rules do now.

### Data

- `site_shields`: `site_id`, `preset`, `limits` (JSON), `lists` (JSON),
  `challenge` (JSON), `waf_mode` (`off` | `detect` | `block`),
  `waf_exclusions` (JSON), `applied_at`, `applied_hash`.
- `server_agents`: `server_id`, `version`, token hash, `last_seen_at`,
  `modules`.
- `shield_minutes`: rollups (`site_id`, `minute`, counts by action), kept
  14 days.
- `shield_events`: sampled events, capped per site per day (for example
  2 000), kept 7 days.
- `shield_bans`: the IP, its scope (site or server), reason, `expires_at`
  and repeat count. The agent holds the live set; this table is the copy
  the UI shows.

The agent sends its rollups once a minute, in one request per server. The
Flux database never stores one row per request.

## Milestones

| Step | What ships | Needs the agent |
| --- | --- | --- |
| **S0** Groundwork | Real-IP handling, a per-site JSON access log format, the `site_shields` table, a read-only Shield tab showing current protections, and the rate-limit plugin moved into the Basic preset | No |
| **S1** nginx rules | Presets, timeouts and connection limits, scanner paths, IP, country, user agent and path lists, `router.rules` turned into nginx config, apply with rollback, and the panic button | No |
| **S2** Agent and bans | The `flux-agent` binary (install, update, token), log tailing, the nftables ban set, rollups and events to Flux, the traffic chart, the events list, unban | Yes |
| **S3** Challenge mode | `auth_request`, proof-of-work page, Turnstile option, verified bots, the API 429 behaviour, fail-open | Yes |
| **S4** WAF | Coraza and CRS inline, detection only first, exclusions from events, block mode | Yes |
| **S5** Cloudflare mode | DNS proxying, origin lock through ufw, refreshing Cloudflare's ranges | No |
| **S6** Tylix integration | The `shield` key in `router.rules` (framework release), and Shield settings in `flux.json` / deploy config | — |

S0 and S1 are useful on their own and carry little risk, because they're the
plugin mechanism Flux already trusts. Each step after that can stop and ship.

## Acceptance

Measured on a 2 vCPU / 4 GB server, with a Tylix JS site and a Rust site:

- **nginx rules (Basic or Strict):** under 0.1 ms added at p50 and 0.3 ms
  at p99, compared with Shield off, at 5 000 requests per second.
- **Challenge mode, visitor with a valid pass:** under 1 ms added at p50.
  The agent handles at least 20 000 checks per second.
- **WAF (Coraza, CRS paranoia level 1):** under 2 ms added at p50 for
  typical requests. Request bodies up to 1 MB are inspected, and larger ones
  follow the site's limit.
- **The agent:** under 5% of a CPU and 64 MB of memory while tailing 2 000
  log lines per second.
- **Ban speed:** a ban takes effect within 2 s of the threshold. A banned IP
  costs nothing in nginx, because nftables drops it first.
- **Flood test:** a layer 7 flood from 200 IPs at 20 000 requests per
  second in total, with the Under attack preset. The site still answers
  real browsers, and banned IPs are dropped within 5 s.
- **Fail open:** if the agent is killed, the site keeps serving within one
  request, in every mode.
- **No lockout:** no setting can block SSH, Flux's control plane or the
  server's own IPs. This is tested in the same way as the firewall's
  lockout guards.
- **False positives:** zero CRS blocks across the Flux e2e suite, and
  across the Tylix JS, Rust and Go e2e apps, at paranoia level 1.

## Open questions

1. **GeoIP data.** MaxMind GeoLite2 needs each user to have a licence key.
   DB-IP Lite is CC BY and needs no key. Proposal: DB-IP Lite, refreshed
   monthly by Flux and pushed to servers.
2. **Plans.** Proposal: Basic and S1 on every plan. Agent features (bans,
   challenge mode, WAF, traffic charts) go on paid plans through
   `EntitlementService`.
3. **The agent as the base for everything.** Should the agent also take
   over stats, log tailing and deploy streaming from SSH? Later, the Tylix
   Realtime engine could join it. Proposal: yes, one binary with modules,
   with Shield first.
4. **Shield for sites not on Flux servers.** Out of scope for now. The
   agent and the rule set don't depend on Flux, so this could be a product
   later.
