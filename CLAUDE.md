# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

**FlexiTracker** — a personal flextime/saldo tracker. A minimal pure-Python daemon captures computer activity (idle/active transitions); a serverless Cloudflare backend turns it into trustworthy per-week working-time numbers the user transcribes into an employer's official system.

The full architecture, requirements, and rationale live in `openspec/changes/archive/2026-07-12-flexi-worker-cloud/` (`proposal.md`, `design.md`, `specs/`, `tasks.md`) and the per-capability specs under `openspec/specs/`. **Read those before implementing**, and keep them in sync when decisions change. Significant changes get a new OpenSpec proposal before code.

## Rule #1 — Zero cost, forever (non-negotiable)

This project MUST never incur any charge — not now, not after any trial or 12-month window.

- Use ONLY Cloudflare's free **plan** and **always-free** primitives: Workers, Durable Objects (SQLite), Pages, Access (≤50 users), and a small D1/KV registry. No paid tiers. No trial-expiring services (AWS 12-month free tier is banned; AWS always-free only).
- BOTH QA and PROD run within the free tier and **share account-wide quotas** (Durable Objects, Access) — budget for that.
- If a feature cannot be built within free limits, **STOP and flag it** — never resolve it by enabling billing.
- Verify current free-tier quotas (Durable Objects, Access) as part of setup. Cost is a first-class design constraint.

## Environments & deployment

- Two **isolated** environments: **QA** and **PROD** (separate Cloudflare resources and data). Never point QA tooling or seed data at PROD.
- **QA auto-deploys on every push** to `master` via GitHub Actions.
- After QA deploy, the **end-to-end suite runs against live QA** (ingest → seal → week view → correction round-trip); PROD is gated on it passing.
- **Continuous Deployment: a green QA e2e auto-promotes the SAME commit to PROD**
  in the same pipeline run (`deploy-qa.yml` → `prod` job). There is no manual
  approval step. A red e2e blocks the promotion, so **the e2e suite is the only
  safety net in front of production** — never weaken it, never mark a flaky check
  as skipped to get a deploy through; fix the root cause instead.
- `deploy-prod.yml` remains for **manual** out-of-band deploys (re-deploy, or
  rolling back by dispatching an older ref).
- The pipeline **queues** rather than cancels (`cancel-in-progress: false`) so a
  rapid second push can never cancel an in-flight PROD deploy.
- **PROD is `https://flexitracker.vuorinet.net`** — the only entrypoint
  (`workers_dev = false`). QA is `https://flexitracker-qa.jaakko-vuori.workers.dev`.
  Both are stored as the `PROD_BASE_URL` / `QA_BASE_URL` repo variables; the QA
  e2e reads `QA_BASE_URL`, and `release.yml` bakes `PROD_BASE_URL` into the daemon.
  **Renaming a Worker changes its hostname**, which invalidates its Access app +
  `ACCESS_AUD` and the `*_BASE_URL` variable — re-provision and update both.
- **TLS is Cloudflare-managed — there is no certbot here.** The
  `[[env.prod.routes]] custom_domain = true` entry makes Cloudflare create the DNS
  record *and* provision/auto-renew the edge certificate on deploy. The Worker *is*
  the edge, so there is no origin server, no private key to hold, no renewal timer,
  and no origin certificate / SSL-mode to configure.
- The **repo is public** (it is the daemon distribution channel — `releases/latest/download/...`
  must be anonymously fetchable). Secret scanning + push protection are enabled.
  Nothing secret may enter the repo *or* CI logs, which are world-readable.

## Releasing the daemon

- The daemon is a pure-Python package (`daemon-py/`). The **primary** distribution
  is the wheel published to **PyPI** (`uv tool install flexitracker`); a standalone
  single-file executable (bundled Python, built with PyInstaller) is attached to the
  GitHub Release for machines that permit running executables.
- **Cut a release with the `/release` command** (or `gh release create vX.Y.Z`):
  publishing a **GitHub Release** creates the tag and triggers `release.yml`
  (`on: release: published`), which publishes the wheel to PyPI (keyless OIDC
  **trusted publishing** — no stored token) and attaches the wheel/sdist plus the
  Windows + Linux standalone executables to the Release. **Never push a tag by
  hand** and never edit a version string.
- **The version IS the tag** — `daemon-py/pyproject.toml` has no version; hatch-vcs
  derives it from the git tag at build time (`dynamic = ["version"]`,
  `[tool.hatch.version] source = "vcs"`, `raw-options = { root = ".." }` because the
  package is in a subdirectory). So the tag, the wheel, the executables, and
  `flexitracker --version` can never drift. A development (untagged) build reports
  `flexitracker --version` = `0.0.0`.
- Executable assets use stable names so `releases/latest/download/<asset>` is durable,
  and the web onboarding links to exactly those names — **renaming an asset breaks the
  download buttons** in `backend/src/ui/render.ts`. Keep the two in sync.
- The PROD backend URL is baked into the wheel/exe at build time (release.yml rewrites
  `daemon-py/src/flexitracker/_backend.py::BAKED_BACKEND_URL` from the `PROD_BASE_URL`
  variable; the `FLEXITRACKER_BACKEND_URL` env var overrides it), so a user runs only
  `flexitracker login` then `flexitracker test`.
- **One-time bootstrap:** configure this repo as a PyPI **Trusted Publisher** for the
  `flexitracker` project (analogous to the Google IdP bootstrap) — no secret is stored.

## Cloudflare changes go through GitHub Actions (mandatory)

**All Cloudflare operations — deploys AND infrastructure (Access apps/policies, D1, bindings) — are performed by version-controlled scripts run in GitHub Actions, never by ad-hoc dashboard clicks or local `wrangler` commands.** Reproducible, reviewable, no config drift.

- Deploys: `deploy-qa.yml` (auto on `master`; promotes to PROD on a green e2e), `deploy-prod.yml` (manual dispatch, gated — for re-deploys/rollbacks).
- Access apps: `provision-access.yml` (manual dispatch, takes a **hostname**) → `backend/tools/setup-access-app.mjs` (the *protected* app + policies; prints the **AUD** to commit) and `backend/tools/setup-access-bypass.mjs` (the *bypass* apps for non-browser paths). Both idempotent.
- Daemon releases: `release.yml` on a `v*` tag (see *Releasing the daemon* below).
- Decommissioning renamed-away resources: `decommission.yml` → `backend/tools/decommission.mjs` (dry-run by default; refuses anything still declared in `wrangler.toml`).
- New Cloudflare infra ⇒ add/extend a script in `backend/tools/` + a workflow; do **not** run it by hand.
- **QA vs PROD is derived from the HOSTNAME inside the provisioning scripts**, never from a dispatch flag — a forgotten checkbox must never be able to delete QA's `/test` bypass or its CI Service Auth policy. Keep it that way if you touch them.
- The **only** allowed manual bootstrap (chicken-and-egg / secret-bearing, done once):
  1. creating the `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` GitHub secrets,
  2. the **Google IdP** in Zero Trust (the Access *applications* are codified — see `setup-access-app.mjs`; their generated **AUD** is committed to `wrangler.toml`),
  3. `wrangler d1 create` for the two registry DBs (their ids are committed to `wrangler.toml`),
  4. the Zero Trust **team domain** (`ACCESS_TEAM_DOMAIN`) — renaming it also requires updating the Google OAuth client's authorized redirect URI to `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback`, or every Google login breaks.
  Everything after that is codified.
- **Required `CLOUDFLARE_API_TOKEN` scopes** — Account: *Workers Scripts: Edit*, *D1: Edit*, *Access: Apps and Policies: Edit*, *Access: Organizations, Identity Providers, and Groups: Read* (the provisioning script auto-discovers the Google IdP), *Account Settings: Read*. Zone (`vuorinet.net`): *Workers Routes: Edit*, *DNS: Edit*, *SSL and Certificates: Edit*, *Zone: Read* — required for the PROD custom domain. Missing scopes fail as `code 10000 "Authentication error"`.

## Local development

- The full stack runs locally on the Cloudflare local runtime (wrangler/Miniflare) with persisted local Durable Object SQLite — no cloud, no cost.
- A configurable **identity stub** replaces Cloudflare Access locally.
- Use the **synthetic-activity generator** to seed a local account and exercise bridging + corrections in a browser. Synthetic events flow through the REAL ingest + rules pipeline — never inject precomputed rollups (local behavior must match production).

## Testing

- **Unit tests** where appropriate: Python (`uv run pytest`, including the behavioural vectors in `daemon-py/tests/vectors/`) for the daemon and its state machine; TypeScript unit tests for Worker/DO rules (gap-bridging, span-pairing, saldo).
- **Basic E2E integration tests** run post-QA-deploy and must validate ingest → seal → week view → correction round-trip. These gate PROD.

## QA test data (fixtures) & the PROD data firewall

- **QA is a disposable, fully self-provisioning scenario lab.** Every deploy runs `backend/e2e/fixtures.mjs`, which calls `POST /test/bootstrap` to **wipe ALL QA data** (registry + the fixtures tenant) and **mint its own machine keys** — no seed key, no manual step. It then re-materializes `backend/e2e/fixtures.data.mjs`: fixed scenarios (normal day, auto-bridged gaps, manual add/remove, reviewable meeting, out-of-hours, weekend, multi-machine) on **relative** weeks (this week, last week, …) so there are no fixed dates, and validates every day's computed numbers against a hand-specified oracle. Then the Access-authed smoke runs.
- **QA data may be freely manipulated by pipelines/tests** and is fully reset each deploy, so manual exploration between deploys is overwritten (that's the point — no legacy data spoils tests). Fixtures load into a fixed `qa-fixtures` account; in QA a login with `QA_FIXTURE_EMAIL` is mapped to that account so you can browse the seeded scenarios.
- Account ids are **deterministic** (derived from the identity subject) so a registry wipe re-maps to the same Durable Object instead of orphaning it.
- **PROD data is never touched.** Layered protection — all must hold:
  1. The `/test/*` endpoints (reset/machine/correction/week) exist only where `QA_TEST_MODE=1`, set **only** in `[env.qa.vars]` + local vars — **never** in `[env.prod.vars]`.
  2. `fixtures.mjs` hard-refuses any `BASE` matching `/prod/i`.
  3. No workflow runs fixtures against PROD (`deploy-prod.yml` deploys code only).
  Never add `QA_TEST_MODE` to prod, weaken the loader's prod guard, or point a fixtures run at a prod URL.

## Coding principles

- **Fail fast.** On unexpected conditions, crash loudly rather than masking or "coping" — surface the root cause immediately. Do not swallow errors or add defensive fallbacks that hide bugs.
- **Document root causes.** When a failure is investigated and its root cause found, record it here (or the relevant doc) so the same mistake never recurs. Treat this file as a living postmortem log — see *Known pitfalls* below.
- **Built to grow.** This is the first of many features. Keep capabilities modular and independently specifiable; version the DO SQLite schema with migrations; version public APIs.

## Quality bars (world-class, non-optional)

- **Security:** least privilege everywhere; per-machine access keys are write-only and rotatable; secrets only via GitHub/Cloudflare secret stores — never in code, logs, or the repo; validate all input at the ingest boundary; the two-realm auth (Google for humans via Access, per-machine keys for daemons) is load-bearing — do not weaken it.
- **UX:** node-free HTMX, accessible, and **fluent on both laptop and mobile** (responsive, touch-friendly); the day timeline always shows raw idle periods even when auto-bridged — never hide *why* a minute counts.
- **Architecture & code quality:** typed, linted, formatted, tested, reviewed in CI; keep the Worker a thin router and the per-account Durable Object the unit of isolation; store timestamps in UTC and compute in the account timezone.

## Stack & conventions

- **Backend:** TypeScript + Hono on Cloudflare Workers; per-account Durable Object with embedded SQLite. **Daemon:** pure Python (stdlib-only, `ctypes` for OS idle), managed with `uv`. **UI:** vanilla JS / HTMX on Cloudflare Pages. **GA primitives only — no beta.**
- All Python tooling uses `uv` exclusively (per global rules): `uv sync`, `uv run pytest`, `uv build`. No `pip`/`python`/`virtualenv`.

## Known pitfalls (root causes — keep this updated)

<!-- Append an entry whenever a bug's root cause is identified, so it is never repeated.
     Format: - **Symptom** → root cause → fix/prevention. -->

- **UI served the static placeholder instead of the Worker-rendered app** → a
  `wrangler.toml` `assets = { directory = "../ui" }` binding serves static files
  first, so `/` resolved to `ui/index.html` and shadowed the Worker route. Fix:
  the UI is fully Worker-rendered, so the assets binding was removed. If static
  assets are reintroduced, use a non-root path or `run_worker_first` so `/` still
  hits the Worker.
- **A deployed QA/PROD Worker is missing a var you set** (e.g. `/test/*` returns
  404, or Access JWT verification errors) → wrangler **named environments do NOT
  inherit top-level `[vars]`**. Fix: set every var explicitly in `[env.qa.vars]`
  / `[env.prod.vars]`. The `wrangler deploy` warning "vars.X exists at the top
  level, but not on env.qa.vars" is the tell — don't ignore it.
- **A JSON `fetch` to `/ingest`, `/config`, `/health`, `/device/token`, or `/test/*`
  returns `{}` / undefined fields (with `r.ok` true), then a later call 401s with a
  bogus token** → the path is **not bypassed in Cloudflare Access**, so the request
  got the HTML login page (HTTP 200) which parsed to `{}`. Fix: those non-browser
  paths need Access "Bypass / Everyone" apps — run `provision-access.yml`.
  `/device/token` (the daemon `login` command's code-exchange step) needs this
  bypass too — `/device/authorize` deliberately does NOT, since that's the
  browser step where Google sign-in must happen. Rule of thumb: an unexpected
  `{}` from a JSON fetch on Cloudflare = a login
  redirect on a non-bypassed path.
- **Local totals look wrong (e.g. a correction you didn't add persists)** →
  `wrangler dev --local` persists to `.wrangler/state` and shares it across ports
  and runs. Fix: `rm -rf .wrangler` (or use a fresh identity) between independent
  local test runs.
- **`npx wrangler` errors "requires Node 22" or behaves oddly** → run outside
  `backend/` it fetches the *latest* wrangler; run `./node_modules/.bin/wrangler`
  from `backend/` to use the pinned v4.86 (works on Node 20).
- **Access service-token (CI) requests fail identity** → service-token JWTs carry
  `common_name`, not `email`; `identity.ts` falls back to `common_name`/`sub` —
  keep that fallback if you touch identity resolution.
- **Day timeline appears shifted ~1 hour: a bar at 15:00 sits under the "16"
  label, so a gap reads an hour late** → the `.hours` ruler labels used
  `display:flex; justify-content:space-between` (+`translateX(-50%)`), which does
  NOT place label centers at `hour/24` once the labels have width — they drift
  while the tick gradient and segment `left%` are exact. Fix: position each hour
  label absolutely at `left:(h/24*100)%`. If you touch the ruler, keep labels,
  ticks, and segment `pct()` on the identical `hour/24` scale (verify by measuring
  `getBoundingClientRect` of a seg vs its hour label, not by eye — the drift is
  subtle). This misalignment made a user edit the wrong hour ("can't fill the gap").
  **The same failure mode recurred across two separate tracks**, not just within
  one: the per-machine raw lanes (`.mlane .track`) used `grid-template-columns:96px
  1fr` while the merged lane (`.lane-head`) used `96px 1fr 118px` — both tracks'
  segments position correctly *within their own* `pct()` scale, but the shared `1fr`
  column resolved to a different pixel width in each grid, so the same instant
  landed at different x-offsets across the two tracks, defeating the whole point of
  stacking them for comparison. Fix: give every track that must visually align with
  another the *identical* column template (raw lanes now mirror `lane-head`'s
  `96px 1fr 118px`, including an intentionally-empty trailing column, in both the
  desktop and the `@media max-width:640px` layouts). Rule of thumb: whenever a new
  timeline-scale element is added, verify alignment by comparing
  `getBoundingClientRect().left`/`.width` of its track against an existing track's,
  not by eye — matching `pct()` math on both sides is necessary but not sufficient
  if the two tracks don't render at the same width to begin with.
- **`add_work` silently does nothing on a period you previously `remove_work`'d**
  (looks like "a gap I can't fill") → in `computeDay`, removals were applied last
  and unconditionally beat a later add, and a removed period renders identically
  to a plain gap. Fix: compose provenance as layers that never merge — carve the
  sensor/auto-bridged layers by `removes`, then let `add_work` cover whatever the
  *surviving* sensor/bridged does not (`manualAdded = subtract(adds, subtract(sensor∪bridged, removes))`).
  A re-added removed span thus counts again and shows as a distinct **manual**
  (never merged back into sensor). Keep add-overrides-remove if you touch it.
- **The CI smoke's Access service token gets the login page (every `/api/*`
  returns `{}`) while `/health` + `/test/*` pass** → the protected Access app
  authorizes the service token with a plain **`allow`** policy. A service token
  is non-interactive, so `allow` (even with an `any_valid_service_token` include)
  still forces interactive auth and Access serves the login HTML (HTTP 200,
  parses to `{}`). Fix: the service token needs its **own dedicated policy with
  `decision: "non_identity"`** (the API name for "Service Auth") — see
  `backend/tools/setup-access-app.mjs`. `auto_redirect_to_identity` is a red
  herring here. The bypass apps (`/ingest`,`/test`,…) are unaffected because
  they don't authenticate at all.

- **The QA smoke passes once then fails with inflated hours (e.g. Monday gross 9h
  instead of 5h, always a whole-hours overshoot)** → `/test/bootstrap` wipes the
  registry and the *fixtures* account, but **not** the smoke's own (deterministic,
  persistent) account Durable Object. The kick-out section ingests an `active`
  event at 20:00 that is never closed, so a *second run in the same week* counts
  20:00→24:00 as +4h. It hid for months because deploys were normally days apart —
  different `at()` week. Fix (in place): the smoke calls `/test/reset` with its own
  key right after minting it. Keep any new persistent-account test idempotent —
  don't assume one run per week.
- **A brand-new hostname 404s / won't resolve for ~30 min after deploy, only from
  your LAN** → something queried it *before* Cloudflare's DNS record existed, and
  the zone's SOA sets a **1800s negative-cache TTL**, so your router/resolver is
  pinned to NXDOMAIN. Public resolvers are already correct. It self-heals; don't go
  reconfiguring split-horizon DNS (the router forwarding is fine — verify by
  checking whether the NXDOMAIN carries Cloudflare's SOA and whether its TTL counts
  down, which proves it is *cached*, not locally authoritative). Avoid it entirely
  by not curling a new hostname until the deploy reports the custom domain attached.
- **Access changes (new bypass/protected apps, policy edits) don't take effect for
  a few minutes** → Cloudflare Access config propagates asynchronously. A CI run
  fired seconds after provisioning can legitimately fail. Re-run before assuming a
  logic bug — but if the *same* failure repeats after propagation, it is real
  (that's how the `non_identity` bug above was found).
- **A `urllib`-based client gets `HTTP 403` with body `error code: 1010` against
  the Worker, on ANY route (bypassed or not) — including the released
  `flexitracker` daemon itself in the wild (`sender.py`)** → Cloudflare's
  **bot-fight mode** is a zone-level WAF check that blocks the default
  `Python-urllib/x.y` User-Agent outright, independent of and *before* Access
  ever evaluates the request — an Access bypass does not help. Same trap bit an
  ad-hoc `curl`-free Python migration script during this project's history. Fix:
  send a real `User-Agent` header (the daemon does, via `sender.USER_AGENT`).
  Rule of thumb: `403` + `error code: 1010` from this domain = bot-fight mode,
  not Access, not an app-level rejection (which is `401`/`403` with a JSON
  body) — check the User-Agent first.
- **A QA/local `/test/bootstrap` re-run leaves duplicate-looking machine rows
  (e.g. 6 rows for 3 machines in the Machines tab)** → `wipeRegistry()`
  (`registry.ts`) deleted `machine_key` but never `machine`. This was harmless
  for years because `machine` rows were created almost exclusively by the
  browser `/device/authorize` flow, which the fixtures loader never exercises —
  but once every key-issuing path (including the headless `POST /machines`)
  started guaranteeing a backing `machine` row (`work-personal-ledgers`
  change), every bootstrap left the previous run's rows behind. Fix: wipe
  `machine` (and `device_auth`, a similar near-miss) alongside `machine_key`.
  Rule of thumb: a "wipe everything" function needs updating whenever a new
  table starts being written by a path that function's callers rely on being
  clean — grep for `INSERT INTO <table>` across every code path, not just the
  one you're changing, before trusting an existing wipe/reset is still complete.
- **A day marked as a holiday (or any other correction) keeps its stale figures
  in the week view — e.g. a holiday with no work still shows a full-day norm
  deficit** → `getWeek`'s tiered-retention fallback used "does this day
  currently have any raw event" (`daysWithRaw`) as its only signal for "trust
  the sealed `daily_rollup` instead of the live computation." That conflates
  two different things: a day whose raw was genuinely **pruned**, and a day
  that simply **never had any activity** (any day off) — both look like zero
  raw events, but only the first is what tiered retention is for. If that
  empty day was ever swept into a sealed rollup *before* the correction
  existed — which any `PUT /settings` does for every day between the
  account's earliest and latest event, via `markAllDaysDirty`, regardless of
  whether those days have activity — the read path then serves that
  pre-correction rollup forever, until the next maintenance alarm happens to
  reseal it. Fix: also check `dirty_day` for the day; a dirty day's rollup, if
  one exists, is stale by definition (that's what dirty means), so the
  already-correct live `computeWeek` result must win instead of being
  overwritten. Reproduced and verified entirely via `/api/dev/maintenance`
  (dev-only, forces an immediate reseal) rather than waiting for the alarm —
  useful for any bug shaped like "the correction landed, but an old sealed
  number is still showing."
- **A tracked day shows one long "active" span spanning a period the machine
  was actually asleep/lid-closed with no input** → investigated via
  `~/.config/flexitracker/flexitracker.log*` + `journalctl --user -u
  flexitracker.service` (fastest way to diagnose this class of report).
  Confirmed the reconcile-on-restart path (`StateMachine.recover`) does
  correctly back-date the closed span to the last real evidence once the
  daemon gets a tick to run it — a 2-day lid-closed gap on one machine closed
  correctly. Also confirmed a real, separate gap on that same machine:
  `platform_source()` raising (observed as "cannot open X display") previously
  **crashed the whole daemon outright** with no retry of its own — right after
  login/resume, before the display server has finished (re)initializing, is
  exactly when that's likely to fire, and nothing in-process retried it (only
  the OS-level service supervisor, if any, did). Fixed:
  `_acquire_idle_source()` (`cli.py`) retries with a short backoff for up to
  `IDLE_SOURCE_MAX_WAIT_S` before giving up.
  A *second* incident, on a corporate Windows laptop, pinned an actual
  active-span-doesn't-close case: `min_inactivity` (protocol-fixed at 600s)
  should make `now - idle_ms` on close read back at least 600s every time, but
  this machine's INFO log showed every single close reading back only
  15–300s — for weeks. At the time this was blamed on Modern Standby (S0ix)
  making `GetTickCount`/`idle_ms` untrustworthy — **that theory was wrong**;
  the real cause (found once DEBUG-level per-tick `idle_ms` was available, see
  below) is a genuine state-machine bug, not a Windows quirk, and reproduces
  identically on any platform. Fixed at the root anyway by adding
  **session-lock state** as an idle signal independent of `idle_ms`:
  `windows_session_locked()` via `WTSQuerySessionInformationW(...,
  WTSSessionInfoEx, ...)` on Windows, `linux_session_locked()` via `loginctl
  show-session <id> -p LockedHint` on Linux (both best-effort: any failure to
  query falls back to `locked=False`, never crashes the daemon). This
  activates the state machine's existing `tick.locked` branch (already
  covered by vector 08) on both platforms for the first time — previously
  both `LinuxIdle` and `WindowsIdle` hardcoded `locked=False`, so that branch
  was dead code in production.
  **The real root cause**, found from that same machine's DEBUG log once it
  had accumulated data: `idle_ms` was climbing perfectly linearly the whole
  time (no drift, no resets) — e.g. one closed span's real last input was
  14:01:33 (`idle_ms` growing cleanly from there), correctly confirmed idle
  at 14:11:42 (the 10-minute mark), which should have back-dated the close to
  14:01:33 — but the event was emitted with ts **14:07:11**, exactly matching
  the most recent heartbeat. `StateMachine.emit()`'s out-of-order clamp (a
  backwards-clock guard: "never emit below the watermark") was being fed by
  **heartbeat emissions too**, and since `heartbeat_ms` (5 min) is shorter
  than `min_inactivity_ms` (10 min), a heartbeat has *always* fired since the
  true last input by the time idle_long confirms — so the clamp was pulling
  every single idle close forward to the last heartbeat's ts, silently
  inflating every active span by up to ~5 minutes, systematically, on every
  idle transition, forever. At the time `pairSpans` (`worktime.ts`) was believed to
  prove the clamp was never load-bearing — **that was wrong**: a heartbeat could
  *open* a span there, and the clamp was what hid it (see the next entry).
  Daemon-side fix: heartbeats now go
  through `StateMachine.emit_heartbeat()`, a separate path that does not
  touch `last_emitted_ts`; regression vector `25-heartbeat-does-not-clamp-
  idle-backdate.json` reproduces the exact production numbers above. Rule of
  thumb for this class of report ("day shows less/more time than it should,
  off by single-digit minutes, consistently") — check whether a periodic event
  (heartbeat, or anything else on a wall-clock cadence) is leaking into a
  watermark/clamp meant for something else; single-digit-minute, *consistent*
  offsets are a strong tell for an interval-sized systematic bug rather than a
  one-off clock/timing fluke.
  Lock detection is still not yet verified against a real lock in production
  on either machine — if a `locked=False`-despite-being-locked case recurs,
  DEBUG (`FLEXITRACKER_LOG_LEVEL=DEBUG`, restarted *before* the next
  occurrence) logs every tick's `locked` value plus every state-machine
  decision, which will show conclusively whether it fired.
- **A user's whole week is missing from the app — the web page shows nothing
  past a specific day, with zero errors anywhere** → **v0.5.0's Windows lock
  detection (`windows_session_locked()`, the exact "not yet verified" gap
  called out just above) shipped broken: on the machine that upgraded, DEBUG
  showed `locked=True` on the very first poll of the very first v0.5.0 run,
  and never once `locked=False` again — 20,000+ polls over 6 days.** Since
  `input_fresh()` is `(not locked) and idle_ms < FRESH_INPUT_MS`, a
  permanently-locked reading isn't "less accurate," it's a hard stop: the
  state machine becomes structurally incapable of ever confirming `active`
  again, silently, with no error anywhere — `reported_state` just sits at
  `Idle` forever and nothing is ever sent to `/ingest`. The bug almost
  certainly lives in the unverified `WTSINFOEXW`/`WTSINFOEX_LEVEL1_W`
  struct-offset read (`_WTS_SESSION_FLAGS_OFFSET = 12`) landing on the wrong
  bytes and happening to read `0` (`WTS_SESSIONSTATE_LOCK`) every time — a
  wrong-but-confident answer, not a failure the existing `except OSError:
  locked = False` fallback could ever catch, since the WTS call itself
  succeeds. Diagnosed entirely from a downloaded copy of the machine's own
  `flexitracker.log*` (`grep -c "locked=False"` across the whole file =
  `0` was the tell) — the daemon *was* still polling and logging the whole
  time, it just never had anything true to report. Fixed (emergency,
  v0.5.1): `WindowsIdle` no longer loads `wtsapi32`/calls
  `windows_session_locked()` at all — hardcoded back to the known-safe
  pre-v0.5.0 `locked=False` — rather than trying to patch an offset guess
  blind a second time. **Rule of thumb this incident earns:** a best-effort
  external signal that's designed to "fail to `False` on error" only
  protects against the call *failing* — it does nothing against the call
  *succeeding* with a wrong answer, which is the more dangerous failure
  mode for anything gating a boolean AND (here, "return to active" requires
  BOTH fresh input AND not-locked, so a stuck-`True` lock signal silently
  masks 100% of real activity, forever, with zero symptoms until someone
  notices the data is missing). Any future OS-native signal read via raw
  struct offsets (not a documented stable ABI call) needs verification on
  real hardware before shipping, not just careful reasoning about the
  struct layout — this one looked careful and was still wrong.
  **Resolved in v0.5.2**: `tools/wts_lock_diagnostic.py` (added for exactly
  this) dumped the raw WTSINFOEXW buffer on the real affected machine plus
  an independent `WTSGetActiveConsoleSessionId()` cross-check. Confirmed by
  actual measurement, two ways at once: `[8]` exactly matched the
  independently-fetched console session id in every sample (pinning
  `SessionId`'s real offset), and `[16]` was the one that actually flipped
  `1↔0` in lockstep with real Win+L lock/unlock — matching the documented
  `WTS_SESSIONSTATE_UNLOCK=1`/`_LOCK=0`. `[12]` (the original, wrong offset)
  sat at a constant `0` the whole time: `SessionState` (`WTSActive`), not
  `SessionFlags` — confirming the 8-byte-alignment theory (the several
  `LARGE_INTEGER` fields further into `WTSINFOEX_LEVEL1_W` give the whole
  struct, and the union wrapping it, 8-byte alignment, pushing the union 4
  bytes later than a naive reading of Microsoft's field list assumes).
  `_WTS_SESSION_FLAGS_OFFSET` corrected to 16; `WindowsIdle` re-enabled.
  Verified on one real 64-bit Windows machine only — a 32-bit process would
  plausibly use 4-byte `LARGE_INTEGER` alignment instead (no padding, offset
  12 would've been right there); re-run the diagnostic before trusting this
  offset on anything that isn't x86_64 Windows.
  **Backfilling the 6 missing days was attempted and abandoned** — offline
  replay of the real `StateMachine` against the `DEBUG tick: now=...
  idle_ms=... mono_elapsed_ms=...` lines already in the log, forcing
  `locked=False` throughout (since the recorded value is known-wrong for
  this whole window), reconstructed 20 candidate active/idle spans. Spot-
  checking one against its surrounding raw ticks found it was fabricated:
  `idle_ms` repeatedly dove to near-zero every ~15s for several consecutive
  polls late Thursday evening — the *exact same noise signature* observed
  during a period independently known to be genuinely locked earlier that
  week — sustained long enough to fool even the 30s return-to-active
  debounce, opening a bogus "active" span that then rode the entire
  machine-off weekend (zero log lines at all for Fri–Sun, confirmed) until
  the next real Monday tick closed it. **This means `idle_ms` alone is not
  a trustworthy presence signal on this machine during locked periods, at
  any sustain threshold checked so far** — not just "less precise without
  lock detection," genuinely capable of fabricating multi-day fake active
  spans. Decision: do not auto-inject the reconstruction; the user adds any
  real work time for 2026-09-22 (from 14:22) through whichever day they
  actually upgrade to v0.5.1 via manual `add_work` corrections instead,
  from their own memory/calendar — slower, but nothing goes into the
  account that a human didn't vouch for. If this shape of incident recurs
  and backfill is wanted again, don't repeat the blind-replay approach;
  either require a much longer sustained-low-idle_ms window before trusting
  a span, or show each candidate span with context for a human yes/no
  before ever calling `/ingest`.

- **A day's work runs on until the next morning (or fills an evening), with no
  errors and nothing missing from the daemon's log** → `pairSpans` let a
  `heartbeat` *open* a span. Idle is confirmed after 10 min but back-dated to the
  last input, so the 1–2 heartbeats sent during that wait have **later**
  timestamps than the idle. Sorted by ts, the first one reopened the span, the
  next `active` was a no-op, and it only closed at the following idle. The grace
  bound hid it until that idle arrived. Latent until v0.5.1 stopped clamping idles
  forward to the last heartbeat; afterwards it hit 28 of 40 idles on the work
  laptop (19–30 Nov 2026: 3783 min paired vs ~2020 real). Walking away *unlocked*
  triggered it; locking did not (no heartbeat follows a lock's close). Fixed in
  the backend: a heartbeat extends an open span, never opens one; `getWeek` gained
  the one-day lookback `sealDay` already had (it had relied on heartbeats to open
  sessions crossing Sunday midnight); `PAIRING_VERSION` re-seals retained days
  once. **Bump it whenever pairing changes.** Rules of thumb: (1) diagnose from the
  stored event stream *including heartbeats* through the real `pairSpans` — the
  INFO-level active/idle lines looked perfect here; (2) removing a "redundant"
  guard needs a test of the consumer with the new event order, not just a reading
  of it; (3) all fixtures had tidy `active … idle` blocks, so e2e could not see
  it — fixture blocks now take `hbs` for trailing heartbeats.

- **Suspend is never detected on Windows; a whole sleep can count as work** →
  detection compared wall time with `time.monotonic()`, assuming the latter stops
  during suspend. On Windows it keeps running (62 h weekend: monotonic 5 s *ahead*;
  largest positive divergence in 11 days of logs: 3 ms), so it never fired and only
  the lock state saved the numbers. Fixed: wall-clock time since the previous poll
  and since the last recorded input. Corollary: a stalled poll loop now looks like
  absence, so every network call must have a timeout (`REQUEST_TIMEOUT_S`).
- **Active time starts long before the user sat down, right after a restart** →
  `pending_active_since` is persisted, and reconciliation returned early when idle
  without clearing it, so a touch before shutdown was confirmed after it. Fixed:
  downtime ≥ `min_inactivity` drops it in every state.

## Environment & tooling gotchas (this machine)

- **Node:** the `!` embed and non-interactive shells default to an old Node (18)
  despite nvm's default being 20, and `nvm use` doesn't persist across separate
  `!` invocations. Prefix Node/wrangler commands with
  `export PATH="$HOME/.nvm/versions/node/v20.x/bin:$PATH"` (or source nvm + `nvm use 20`).
- **Secrets:** interactive prompts don't work in the `!` embed (no TTY), so
  `gh secret set <NAME>` (and `wrangler login` paste) silently read empty and
  store a blank value. Set repo secrets via the GitHub web UI, or run them in a
  real interactive terminal.
- **`gh` CLI surprises seen here:** `gh repo edit --visibility public
  --accept-visibility-change-consequences` is unsupported on this version — it
  prints help and silently leaves the repo private; use
  `gh api -X PATCH repos/:owner/:repo -F private=false`. A *newly pushed*
  `workflow_dispatch` workflow 404s on `gh workflow run` until GitHub indexes it —
  retry for ~30s rather than assuming a permissions problem.
