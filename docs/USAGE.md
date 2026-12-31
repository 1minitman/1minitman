# Using this repository

A plain guide to what is here, how the parts fit, how to run them, and where every account and key
comes from.

## 1. The picture

Think of a restaurant.

- The **API** is the kitchen. Everything is made there. Nothing else touches the database.
- The **worker** is the prep cook working in the background: clean-ups, reminders, scheduled jobs.
- The **admin console** is the manager's office: staff run the business from it.
- The **website** is the shop window: it tells people what 1minitman is. Information only.
- The **web app** is the till: paying and managing a plan on the web. Billing only.
- The **member app** is the dining room: where members actually use the product.

```
                    ┌──────────── packages/contracts ────────────┐
                    │  one contract, one typed client for all    │
                    └─────────────────────┬──────────────────────┘
 admin console ──/admin/v1──┐             │
 website ───────/public/v1──┼──▶  API (Hono on Bun)  ──▶  PostgreSQL 16 + PostGIS
 web app ──────────────/v1──┤        │        ▲            Redis
 member app ───────────/v1──┘        │        │
 payment / SMS vendors ──/webhooks───┘     worker (pg-boss jobs)
```

### The one rule: API → admin → website → app

Every feature is built in that order, every time.

1. **API.** Add the route and its contract. Run `pnpm contracts:generate`.
2. **Admin.** Staff can now see and manage the thing.
3. **Website.** If the public needs to read it.
4. **App.** Members use it.

A client can never get ahead of the API, because clients only call what the generated client offers.

## 2. First run

You need: **Node 24** (run `nvm install` in the repo; it reads `.nvmrc`), **pnpm 10**, **Docker Desktop** (running). For the phone app: Xcode
(iOS simulator) or Android Studio, and a development build of the app (section 7; Expo Go cannot
run it).

```bash
pnpm install
pnpm preflight     # checks your machine and tells you what is missing
pnpm dev
```

`pnpm dev` does everything: creates `.env.development` if missing, starts the database and Redis,
applies the database schema, then starts all six programs side by side.

| What               | Where                                                                             |
| ------------------ | --------------------------------------------------------------------------------- |
| API                | http://localhost:4000 · health `/health` · readiness `/ready` · reference `/docs` |
| Admin console      | http://localhost:5173                                                             |
| Billing web app    | http://localhost:5174                                                             |
| Website            | http://localhost:4321 (also `/pcm/` and `/fr/`)                                   |
| Member app (Metro) | http://localhost:8081                                                             |
| PostgreSQL         | `localhost:5432`, user / password / database: `minitman`                          |
| Redis              | `localhost:6379`                                                                  |

### The screen you get

The terminal shows a list of tasks on the left. Arrow keys pick one; its log shows on the right.

- Pick **`@1minitman/mobile#dev`** and press **`i`** to enter it. Now Metro's keys work:
  `i` opens the app in the iOS simulator, `a` on Android, `r` reloads. Metro starts with
  `--dev-client`, so `i` and `a` open the installed development build; they never install Expo
  Go. Press **Ctrl+Z** to leave the task.
- **Ctrl+C** stops everything.

On a real phone: install a development build on it, scan the QR code in the mobile task, and set
`EXPO_PUBLIC_API_URL` in `.env.development` to your computer's Wi-Fi address (see the note in that
file), because `localhost` on a phone means the phone.

### Variations

```bash
pnpm dev --core              # API + admin + website + Metro
pnpm dev --only api,admin    # choose: api, worker, admin, web, site, mobile
pnpm dev --skip-services     # you run PostgreSQL and Redis yourself
pnpm dev:media               # API + worker, with a local S3 store for media (below)
```

### Media on this machine (`pnpm dev:media`)

Hosted, media lives in Cloudflare R2. Locally `R2_*` is empty, so uploads, photos, voice notes and
exports answer "storage not configured". `pnpm dev:media` (`node scripts/dev.mjs --media --only
api,worker`; `--media` works with any `--only`) fills that gap:

- **What starts.** PostgreSQL and Redis as usual, plus SeaweedFS (`weed mini`), an S3-compatible
  store, from the `media` profile of `docker-compose.yml`. Its S3 port is published on
  `127.0.0.1` only: http://localhost:8333, or the port in `SEAWEEDFS_S3_PORT`. Data lives in the
  `seaweedfs` volume.
- **Buckets.** Created on each start (an existing one is kept): `media-quarantine`,
  `media-originals`, `media-variants`, `exports`, `backups` (the `.env.example` names), and
  `evidence`, `invoice-documents`, `i18n-snapshots`. The store does not create a bucket on upload,
  so a wrong name fails, as on R2.
- **Settings.** The API and the worker get `R2_ENDPOINT=http://localhost:8333`, the throwaway dev
  key of `infra/dev/seaweedfs-s3.json` and every `R2_BUCKET_*`, in their environment, which wins
  over `.env.development` (Bun's `--env-file` never replaces a variable the process already
  has). Nothing is written to `.env.development`. `R2_ACCOUNT_ID` and the backups and evidence
  tokens are blanked: the backup job is skipped and evidence is signed with the dev key.
- **Stubs.** The worker's placeholder moderation, face match, transcription and upload scan stand
  in for the vendors, as everywhere outside production: every upload is approved and every
  transcript says "placeholder transcript".
- **Refusals.** Nothing starts, and the message names the variable (never its value), when
  `APP_ENV` is set to anything but `local`; when `.env.development` or the shell sets
  `R2_ACCOUNT_ID` or an `R2_ENDPOINT` off this machine; or when a database URL or `REDIS_URL` is
  not on this machine (`localhost`, `127.0.0.1` or `::1`). A hosted API or worker refuses an
  `http:` or loopback `R2_ENDPOINT` in turn, so the setting cannot leak into a deploy.
- **Phones and emulators.** The store answers on this machine only; there is no LAN or
  `10.0.2.2` option. Signed links point at `localhost`, so the member app on a phone or an
  emulator cannot load media from it. Use a browser or the simulator on this machine.
- **Reset.** `docker compose --profile media down -v` stops the store and deletes its data (and
  the local database and Redis). `pnpm services:reset` does not touch the store.

### A local admin for the console

Admins are invited, and inviting through the API comes later (`MOD-01-API-08`). Until then a dev
tool mints the invite on your own machine:

```bash
pnpm --filter @1minitman/api admin:dev-invite --email you@console.test   # --role super_admin by default
```

Before running it, set two settings in `.env.development`, or the admin cannot enrol a second factor:

| Setting                | Value                              | Without it                 |
| ---------------------- | ---------------------------------- | -------------------------- |
| `FIELD_ENCRYPTION_KEY` | your own `openssl rand -base64 32` | no authenticator app (503) |
| `ADMIN_CONSOLE_ORIGIN` | `http://localhost:5173`            | no passkeys                |

The key is local to your machine: never share or commit it. The tool notes either one when it is
missing.

It prints the invite link and its expiry (`admin.invite_valid_hours`, 72 h). Open the link, set a
password and enrol an authenticator app or a passkey; from then on sign in with that address. The
address must end in `.test`, `example.com` or `example.org`. The tool refuses unless `APP_ENV` is
`local` and `ADMIN_DATABASE_URL` points at `localhost` or `127.0.0.1`. Run it again for an admin
who has not finished enrolling and it issues a new link (the old one stops working); for any other
admin it refuses. Until the console has its `/invite/<token>` page (`MOD-01-ADM-01`), accept the
token with `POST /admin/v1/invites/{token}/accept`.

### A local member for the simulator

Signing in to the app needs an e-mail or SMS code. To skip that on your own machine, a dev tool
writes a made-up member to the local database and opens a session for it:

```bash
pnpm --filter @1minitman/api member:dev-seed                                      # active, dev.member@example.test
pnpm --filter @1minitman/api member:dev-seed --status onboarding --step 6     # part-way through onboarding
pnpm --filter @1minitman/api member:dev-seed --email qa.two@example.test       # a second member
```

It prints one line, `oneminitman://dev-session?rt=…`. Copy it and open it in the simulator
without typing it into the shell, so the token stays out of your shell history:

```bash
xcrun simctl openurl booted "$(pbpaste)"                                   # iOS
adb shell am start -a android.intent.action.VIEW -d "$(pbpaste)"           # Android
```

The app must be a development build made with `APP_ENV=local` (`pnpm --filter @1minitman/mobile ios`).
It ends whatever session it had, keeps the new one, and opens the member's first screen. A
release build ignores the link: the code that reads it is not in release bundles, and
`pnpm --filter @1minitman/mobile check:release-bundle` proves that on real iOS and Android exports.

- **Active** (the default): a finished member, "Dev Member" in Lagos, with a profile and no photos.
- **Onboarding** at step 3 to 10: the answers of the earlier steps only, as the onboarding screens
  would have saved them. No password is set: the link is how this member signs in.

The address must be under `@example.test`. The tool refuses unless `APP_ENV` is `local`,
`DATABASE_URL` points at `localhost` or `127.0.0.1`, and the database itself reports a local
environment. Run it again with the same address and it opens another session for the same member;
asking for another status of an existing member is refused. It writes the token nowhere but its
output.

## 3. Everyday commands

| Command                                     | What it does                                                                                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                                  | Run everything locally.                                                                                                                                        |
| `pnpm dev:media`                            | The API and the worker with a local S3 store (SeaweedFS) for media, on this machine only. See "Media on this machine".                                         |
| `pnpm check`                                | Format check, lint, type-check and tests. Run before a pull request.                                                                                           |
| `pnpm contracts:generate`                   | Rebuild the typed API client after changing a route.                                                                                                           |
| `pnpm db:migrate`                           | Apply new database migrations.                                                                                                                                 |
| `pnpm db:status`                            | List migrations and whether each is applied.                                                                                                                   |
| `pnpm db:pull`                              | Write reference Drizzle models from the live database to `packages/db/.introspected/`.                                                                         |
| `pnpm db:config-keys`                       | Rewrite the typed remote-config key registry from the migrated database.                                                                                       |
| `pnpm db:seed:legal-drafts`                 | Add the placeholder Terms, Privacy and Guidelines (draft 0.9) on a local database. `pnpm dev` and CI run it; it refuses production and any hosted environment. |
| `pnpm services:reset`                       | Wipe the local database and Redis and start clean.                                                                                                             |
| `pnpm build`                                | Production builds of everything.                                                                                                                               |
| `pnpm format`                               | Format the code.                                                                                                                                               |
| `pnpm --filter @1minitman/mobile eas <...>` | Run EAS (Expo build service) with the robot token loaded.                                                                                                      |

**Audit rows are permanent.** The admin audit tests (`apps/api`, MOD-01) write rows to
`admin_audit_log` and a synthetic admin each run, and the log refuses UPDATE and DELETE by design.
Point long-lived local runs at a separate database you can drop (as the agent worktrees do), and
recreate it with `pnpm services:reset` when it grows.

**API test timeout.** `pnpm test` gives each `apps/api` test 20 s (`--timeout 20000` in its
`test` script); a bare `bun test` keeps bun's 5 s default, so pass `--timeout 20000` for a full run.

## 4. How to add things

### An API endpoint

The API is split into **modules** (`apps/api/src/modules/<name>`). Each has four layers, and each
layer may only know about the ones above it in this list:

| Folder            | Holds                                                     | May import                  |
| ----------------- | --------------------------------------------------------- | --------------------------- |
| `domain/`         | Rules and the interfaces ("ports") the module needs.      | Nothing outside the module. |
| `application/`    | Use cases: one function per thing the module does.        | `domain/`                   |
| `infrastructure/` | The real implementations: database queries, vendor calls. | `domain/`, libraries        |
| `http/`           | Routes: turn a request into a use-case call.              | `application/`, contracts   |

`modules/system` is the worked example (health and readiness). The lint rules enforce the layering.

Steps:

1. Define the request and response in `packages/contracts/src/schemas/`, and the route in
   `packages/contracts/src/routes/`.
2. Write the use case, then the route handler, in your module.
3. Register the module's router on its surface in `apps/api/src/surfaces/index.ts`
   (`member` = `/v1`, `public` = `/public/v1`, `admin` = `/admin/v1`).
4. `pnpm contracts:generate`. The admin console, website and app can now call it, fully typed.

Errors are always `problem+json` with a request id: throw `ProblemError` and the API formats it.

#### Guarding a route

Guards live in `apps/api/src/platform/auth` and reach modules as `deps.auth` (`SurfaceDeps`).
Attach them per route, because the sign-in routes of both surfaces stay open:

```ts
router.get('/me', deps.auth.member.requireMember(), handler); // M
router.put(
  '/me/password',
  deps.auth.member.requireMember(),
  deps.auth.member.requireRecentAuth(),
  handler,
); // M+
router.get('/users', deps.auth.admin.requireAdmin('users.read'), handler);
```

Handlers read the caller with `currentMember(c)` or `currentAdmin(c)`. Every check is a port,
and until its owning module supplies it the composition root wires a stub that refuses, so a
guarded route answers 401:

| Port (`platform/auth`)                          | Supplied by     | Contract                                                                                                                                                                                                    |
| ----------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AccessTokenVerifier.verify(token)`             | `MOD-03-API-02` | The `{memberId, sessionId}` of a valid 15-minute EdDSA access token, `null` for any other token (401 `unauthenticated`)                                                                                     |
| `SessionDenyList.isDenied(sessionId)`           | built here      | Redis `sess:deny:{session}` (MOD-03 writes it); denied is 401 `session_expired`; Redis down or no answer within 100 ms (GAP-STD16-02) is 503 `dependency_unavailable` (GAP-MOD00-17)                        |
| `RecentAuthCheck.isRecent(principal)`           | `MOD-03-API-02` | Re-authenticated within the window of [TR §8.2]; otherwise 403 `reauth_required`                                                                                                                            |
| `AdminAuthPorts.session(request)`               | `MOD-01-API-01` | Resolves the session cookie to `{adminId, sessionId}`, or refuses with `unauthenticated` or `session_expired`                                                                                               |
| `status`, `permission`, `scope`, `ip`, `reauth` | `MOD-01-API-03` | Run in this order after the session ([ADM §1.1]); each returns `{allow: true}` or a refusal with its registry code: `permission` (with the key), `not_found` for scope, `ip_not_allowed`, `reauth_required` |

The first refusal ends the request and later checks never run. A member token is never read on
`/admin/v1`, and the admin cookie is never read on `/v1`.

#### Writes, lists and versions

Three platform helpers cover rules 6 to 8 of the MOD-00 plan (§4.3):

- **`Idempotency-Key`**: `idempotent(deps.idempotency)` per write route, after the auth guard.
  The first request runs the handler and its response is kept in Redis
  `idem:{METHOD route}:{key}` for 24 h; the same key and body replays it without running the
  handler; another body is 409 `idempotency_key_reused`; a replay while the first runs is 409
  `idempotency_in_progress`; no key or a key that is not a UUID is 400
  `idempotency_key_required` (`{ required: false }` makes the header optional). 5xx and
  problems the client answers by resending (`auth`, `backoff`, `fix`, `refresh`) free the key.
  If Redis does not answer within 100 ms the request is 503 and the handler does not run.
- **Lists**: `listQuerySchema([...sorts], default)` from `@1minitman/contracts` for the query
  (`limit` 25, 50 or 100; unknown `sort` is 422), and `defineKeysetList({ list, sorts, id })` from
  `platform/pagination` for the query parts and the response (`next_cursor`, `prev_cursor`,
  `has_more`). Each sort is a NOT NULL, indexed column; the cursor is checked against the list and
  sort that issued it, and a bad one is 422 on `cursor`. Never OFFSET.
- **`If-Match`**: send `setETag(c, token)` on reads (token from `versionToken()` in
  `@1minitman/db`), put `requireIfMatch()` on the write (428 without it), write with
  `updateIfMatch(tx, …)` and answer with `settleConditionalWrite(c, result)`: a stale tag is 412
  and changes nothing, a missing row is 404. The version is the row's `version` column where it
  has one, otherwise `updated_at` in whole microseconds.
- **Website forms** (`/public/v1`): besides `rateLimit(deps.rateLimits, 'public.forms')` and
  `idempotent(deps.idempotency)`, attach `websiteFormGuard(deps.siteConfig, '<form>')` from
  `modules/platform-config`. During website maintenance it answers 503 `maintenance` with
  `Retry-After`, unless `<form>` is in `site_settings.maintenance.exempt_forms` (the safety
  report, OD-32). Use the same form name the setting uses (`safety_report`).

### A database change

1. Add the next numbered file in `packages/db/migrations/` (the next unused number: one above the
   highest file there). Never edit a
   file that has been applied.
2. `pnpm db:migrate`, then `pnpm db:roles` (new tables get the standard grants; add any
   table-specific `REVOKE` to `packages/db/roles/roles.sql`).
3. If code needs the table, add its model in `packages/db/src/schema/` (copy from `pnpm db:pull`
   output and tidy).
4. If the migration adds, removes or retypes a `remote_config` key, run `pnpm db:config-keys`:
   it rewrites `packages/db/src/generated/remote-config-keys.ts`, and a test fails until it does.

The schema has 221 tables already. `packages/db/SCHEMA_DATA_DICTIONARY.md` explains each one.

### A background job

Create a file in `apps/worker/src/jobs/` with `defineJob({ name, cron?, handle })` and add it to the
list in `jobs/index.ts`. Names come from the job catalogue in the Technical Reference (section 11).

### An admin page

Add a route file under `apps/admin/src/routes/`. The left navigation already lists every module from
the admin spec; until a module has its own route file it shows a placeholder naming its spec id,
milestone and permission. shadcn components go in `packages/ui-web`
(`pnpm dlx shadcn@latest add <name>` from that folder).

### A website page

Add a file under `apps/site/src/pages/`, then set `ready: true` for its link in
`apps/site/src/lib/navigation.ts`. Links only appear once their page exists.

The website ships no inline code: its Content-Security-Policy allows none, and the build fails
on an inline script, a `<style>` element or a style attribute. Put scripts in a component's
`<script>` (Astro emits a file) and styles in classes. Run `pnpm check:site` before you push: it
builds the site and runs the colour, link, JSON-LD, size and browser tests, then Lighthouse.

Size budgets are in `budgets.json` at the repository root. After a build, `pnpm check:budgets`
measures every page of the website against them (HTML, CSS, first-view JavaScript, the text font,
hero images, which are the files matching `heroPattern` there, and the first view as a whole); add `-- --report` to see each measure. Text files
are counted gzip-compressed, and 1 KB is 1,000 bytes.

Lighthouse CI holds the website to its budgets: every category 95 or more, LCP at most 2.5 s, CLS
at most 0.1, on the home page of each locale (median of three runs, throttled mobile profile).
The numbers are in `apps/site/lighthouserc.json`; to run it alone after a build,
`pnpm --filter @1minitman/site lighthouse`. Reports land in `apps/site/.lighthouseci/`.

The member app's download size is the `app` section of the same file. After an Android release
build (section 7), `pnpm --filter @1minitman/mobile check:size` works out what one phone downloads
for each ARM processor type (the shared files plus that type's native libraries, each counted
gzip-compressed) and fails at 30 MB or more; add `-- --report` to see what the total is made of,
or `-- --apk <file>` to measure another build. It is an estimate from the build, not the store's
figure, and iOS is not measured (GAP-MOD00-68). CI holds the budget on the store's figure
instead: the job `app-size` builds the release bundle, makes the split APKs with `bundletool`
(a pinned, checked jar that runs only in CI, 1MM-ADR-0086) and passes its table with
`-- --sizes <csv>`; with `--apk` beside it, the universal APK's file size and the estimate are
recorded, and fail nothing. Run it with the repository's Node (`.nvmrc`):
the figure depends on the zlib library inside Node, so another Node can read differently on the
same build (one build read 16.0 MB and 16.5 MB on 8 Dec 2026). The script prints the Node and
zlib versions with the figure and says when the Node is not the repository's. The CI job `app-size` (workflow `Mobile health`)
makes the build and runs it when the app changes. It restores Gradle's downloads from a cache
that only develop's own runs write, and tries a build that cannot resolve a dependency again, at
most three times in all; any other failure fails the job at once.

The website has a service worker (production builds only). It keeps the offline page, the legal
pages and the help articles a visitor has read, and nothing else.

- **One device** (yours, or a visitor you are helping): open `/sw-kill`. It removes the worker and
  what it stored on that device. The next page view installs the worker again.
- **Every device** (a released worker misbehaves): in `apps/site/astro.config.mjs` set
  `remove: true` in `serviceWorker({ … })` and release that through a pull request as usual.
  The site then ships a `sw.js` that deletes everything stored and unregisters itself; browsers
  fetch `/sw.js` past the worker they have, so it reaches every visitor on their next visit. Leave
  it in place for at least a release, fix the worker, then set `remove: false` again. While it is
  deployed, each page view installs the removal worker again and it removes itself again: that
  is by design, and costs one small request.

To check that a deployed copy of the website sends the headers the build wrote, build the same
commit and run `pnpm --filter @1minitman/site check:deployed-headers <site url>`. It sends GET
requests for five public paths and compares each answer with `apps/site/dist/_headers`.

- **The API origin.** The one part that differs by design is the API origin in `connect-src`.
  Set `EXPECTED_API_ORIGIN` (for example `https://api.example.org`) to the API the deployed site
  must name; any other origin then fails. Without it, a different `https` origin passes with a
  note that says `connect-src` was not checked.
- **Behind a sign-in.** A copy behind Cloudflare Access answers with its sign-in page, which the
  check reports as such. To read through it, set a service token in the environment for that one
  command (`CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET`); never write it to a file or to the
  command line. The token is sent to an `https` address only.

SVG files are served under the same policy. Used as an image or an icon, an SVG keeps its own
`<style>`; opened as a document or embedded with `<object>` or `<iframe>`, it loses it. Use SVGs
as images only. The build refuses a script or an event handler inside one.

### An app screen

Add a file under `apps/mobile/src/app/`. Route names follow the screen inventory (for example
`spec/[id].tsx` for D4). Shared pieces go in `packages/ui-native`. Use `testID` values copied from
the design (`welcome.cta.getStarted`).

### Colours, type, spacing

They come from one file: `packages/tokens/tokens.json`. Never write a hex colour in a component.
Change the token, run `pnpm --filter @1minitman/tokens build`, and web, admin, website and app all
follow.

## 5. Settings and secrets

- **`.env.example`** is the full list: every variable, what it is for and where to get it. Committed.
- **`.env.development`** is your local copy. Never committed. Created for you by `pnpm dev`.
- One file at the repo root feeds every app.
- A value reaches a browser or a phone only if its name starts with `VITE_`, `PUBLIC_` or
  `EXPO_PUBLIC_`. Never put a secret behind those prefixes.
- Hosted environments do not use files: the same names are set in Railway, Cloudflare Pages and EAS.

Section 1 of `.env.example` is all you need to run locally. Fill a vendor's section when you start
the feature that uses it.

## 6. Where to get each account and key

All chosen for near-zero fixed cost (owner decisions OD-06 and OD-11). "When" says when you need it.

| Service             | Used for                                             | Cost to start             | Where                                                  | When                                                                                    |
| ------------------- | ---------------------------------------------------- | ------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| Docker Desktop      | Local database and Redis                             | Free                      | docker.com                                             | Now                                                                                     |
| Expo / EAS          | Building and updating the app                        | Free tier                 | expo.dev (account `minitnetwork`, project `1minitman`) | App builds                                                                              |
| GitHub              | Code, reviews, CI                                    | Free (public repo)        | github.com/1minitman/1minitman                         | Now                                                                                     |
| Neon                | Hosted PostgreSQL + PostGIS (Frankfurt)              | Free tier                 | console.neon.tech                                      | First hosted environment                                                                |
| Upstash             | Hosted Redis (Frankfurt)                             | Free tier                 | console.upstash.com                                    | First hosted environment                                                                |
| Railway             | Runs the API and worker (EU West)                    | Small usage-based fee     | railway.com                                            | First hosted environment                                                                |
| Cloudflare          | DNS, CDN, WAF, Pages (admin, web, website), R2 media | Free plan                 | dash.cloudflare.com                                    | First hosted environment                                                                |
| Resend              | Email                                                | Free tier                 | resend.com                                             | Sign-up codes by email                                                                  |
| Termii              | SMS / WhatsApp codes (Nigeria)                       | Pay as you go             | accounts.termii.com                                    | Phone verification                                                                      |
| Twilio Verify       | Fallback for codes                                   | Pay as you go             | console.twilio.com                                     | Phone verification                                                                      |
| AWS                 | Face liveness checks, encryption keys                | Pay per check             | console.aws.amazon.com                                 | Production go-live only (KMS, Rekognition with Black Badge; 1MM-ADR-0082, 1MM-ADR-0083) |
| RevenueCat          | App Store and Google Play purchases                  | Free tier                 | app.revenuecat.com                                     | Paid plans in the app                                                                   |
| Flutterwave         | Web payments                                         | Per transaction           | dashboard.flutterwave.com                              | Web billing                                                                             |
| Apple Developer     | iOS builds, Sign in with Apple                       | USD 99 a year             | developer.apple.com                                    | iOS builds                                                                              |
| Google Play Console | Android releases                                     | USD 25 once               | play.google.com/console                                | Android releases                                                                        |
| Google Cloud        | Google sign-in, Places                               | Free tier / pay as you go | console.cloud.google.com                               | Google sign-in, meet-ups                                                                |
| Sentry              | Crash and error reports                              | Free tier                 | sentry.io                                              | Before beta                                                                             |
| PostHog (EU)        | Product analytics, after consent                     | Free tier                 | eu.posthog.com                                         | Before beta                                                                             |
| daily.co            | Gold calls                                           | Free minutes              | dashboard.daily.co                                     | After public launch                                                                     |

The exact screen to click through for each key is written next to its variable in `.env.example`.

## 7. The member app in more detail

- The app needs a **development build**: it uses native code (MMKV, secure storage, Sentry,
  over-the-air updates), so it no longer runs in Expo Go. Build and install one on a simulator
  or emulator from `apps/mobile`:
  `pnpm --filter @1minitman/mobile build:ios` or `build:android`. The native projects
  (`ios/`, `android/`) are generated and never committed. Then `pnpm dev` serves the code to it.
- **Store ids.** `APP_IOS_BUNDLE_ID` and `APP_ANDROID_PACKAGE` are the ids of the **existing**
  store listings and come from build settings; they are deliberately not guessed in the
  repository. Leave them empty on your machine: with `APP_ENV=local` the build uses an id that
  exists only on a simulator. Every other environment refuses to build without them.
- **Tests.** `pnpm --filter @1minitman/mobile test` runs the unit and component tests (Jest,
  React Native Testing Library) and fails under 90% of lines or 85% of branches, the same in
  `packages/ui-native`. `pnpm --filter @1minitman/mobile e2e`
  runs the Maestro flows in `apps/mobile/.maestro/` against the app installed on the running
  simulator or emulator (install Maestro first: maestro.dev). Flows find elements by `testID`.
  Maestro runs on a developer's machine, not in CI (GAP-MOD00-48).
- **Start-up.** `src/lib/bootstrap.ts` runs between the splash (A0) and the first screen. A
  module that must do something before the app opens adds its step to the list in
  `src/lib/bootstrap-steps.ts` (in code, so a step cannot arrive too late and be skipped). A step
  that throws `no_connection` or `timeout`, or takes longer than the request timeout, shows the
  offline screen (A0·E); any other failure shows the start-up error with its reference and "Try
  again".
- **Offline.** `src/lib/outbox.ts` keeps small actions taken with no connection and sends them in
  order, once, when it returns. A module that owns such an action calls
  `outbox.registerSender(kind, { send, onDropped, visible })` and `outbox.enqueue(kind, payload)`
  (null means it was not kept: show the action as failed). The auth module calls
  `outbox.setMember(id)` at sign-in and when a session is restored; until it has, the outbox
  sends and queues nothing;
  `send` passes the item's `id` to the API as the client id. Register a sender when the app
  starts, not when a screen opens: an item whose kind has no sender yet is kept, and holds
  everything queued behind it until one registers (or until it is seven days old). Registering
  sends that kind's kept items at once, and `setMember(id)` sends what is queued, when a member is
  known and the phone is online; the reconnect watcher tries again for what such a send leaves.
  The "Back online" banner shows the outbox's own count (`outbox.visibleSent()`) of `visible`
  items sent since the connection returned, whoever started the send; `outbox.onRun(listener)`
  tells of every run. `useOutboxStore`'s `pending`
  (and `outbox.waiting()`) counts what waits to be sent and leaves out items whose kind has no
  sender; `outbox.pending()` lists everything kept. Messages are never queued. The banner (ES5) is in the root layout and needs nothing from a screen.
- **Tab shell and menu.** `src/app/(tabs)/_layout.tsx` holds the five tabs and the menu drawer
  (D3). Words come from `useTranslate()`, which follows `locale` in the preferences store: call
  `usePreferencesStore.getState().setLocale(code)` and every label is drawn again. A tab with a
  `flag` is hidden while that flag is off in `src/stores/flags.ts` (`setFlags` takes what
  `GET /v1/config` returns). Open the menu with `useMenuStore.getState().show()`. A module adds
  its destinations to the drawer in the tab layout with `MenuSection` and `MenuRow`
  (`src/components/menu/menu-parts.tsx`), and the member's card and Sign out through the
  drawer's `header` and `footer`.
- **Maestro.** `pnpm --filter @1minitman/mobile e2e` runs every flow (Android emulator);
  `e2e:ios` leaves out the flows tagged `android-only`, which need airplane mode.
- **Project health.** `pnpm --filter @1minitman/mobile run expo:doctor` checks that the Expo
  packages agree with each other; the `Mobile health` workflow runs it (its own job, not part of
  `verify`, because the checker asks Expo's servers). It is advisory on
  another lane's pull request that only changes the lockfile; a red run, including the weekly
  one, is the mobile lane's to fix. After adding or upgrading an Expo package, run
  `npx expo install --fix` in `apps/mobile` first. (`pnpm doctor` is pnpm's own command.)
- **Crash reporting** is off while `EXPO_PUBLIC_SENTRY_DSN` is empty. A build uploads source
  maps only when it is given `SENTRY_AUTH_TOKEN`.
- `eas.json` has three profiles: `development`, `preview` (internal testers), `production`, each
  tied to the EAS environment and update channel of the same name.
- The robot token (`EXPO_TOKEN`) lets EAS run without a personal login, locally and in CI.

## 8. Branches and releases

- **`develop`**: the default branch. Nobody pushes to it directly; work arrives by pull request,
  CI must pass, a review is required.
- **`production`**: what is live. It changes only by an approved merge commit from `develop`.

Flow: branch from `develop` → pull request → CI green + review → merge. To release: pull request
from `develop` into `production` → approval → merge commit.

### Turning the protection on (repository owner, once)

Branch rules can only be set by an account with **admin** rights on the repository. They are written
down in `.github/rulesets/` so nothing has to be typed by hand:

1. GitHub → the repository → **Settings → Rules → Rulesets → New ruleset → Import a ruleset**.
2. Import `.github/rulesets/develop.json`, then `.github/rulesets/production.json`.

Or from a terminal signed in as the owner:

```bash
gh api -X POST repos/1minitman/1minitman/rulesets --input .github/rulesets/develop.json
gh api -X POST repos/1minitman/1minitman/rulesets --input .github/rulesets/production.json
```

What they enforce: no direct pushes, no force pushes, no deleting the branch, signed commits, a pull
request with one approving code-owner review (never the author), resolved conversations, a green
`verify` check and no new high-severity CodeQL finding. `develop` takes
squash merges only; `production` takes merge commits only.

Also switch on, under **Settings → Code security**: secret scanning, push protection, Dependabot
alerts and private vulnerability reporting (all free on a public repository).

The repository is **public**: anyone can read both branches. Rules control who can change them, not
who can see them. If `production` must not be readable, make the repository private (branch rules
on a private repository need a paid GitHub plan).

### How the code is protected

| Risk                                   | Guard                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A poisoned dependency                  | Frozen lockfile in CI; install scripts run only for an allow-list and anything else fails the install; versions younger than 3 days are never resolved; a version with weaker publishing trust than its predecessor is refused; updates are proposed by hand (Dependabot alerts only); CI fails on high or critical advisories; CodeQL on every pull request. |
| A secret in the code                   | Pre-commit hook, GitHub push protection, CI secret scan.                                                                                                                                                                                                                                                                                                      |
| A secret in a browser or app bundle    | Only `VITE_`, `PUBLIC_` and `EXPO_PUBLIC_` names can reach a client; each app validates its settings when it starts; CI scans the built bundles for server-only names and values.                                                                                                                                                                             |
| Bad input                              | Every route is declared with a zod schema; invalid requests are rejected before any use case runs.                                                                                                                                                                                                                                                            |
| Flooding and guessing                  | Redis limiter (`rateLimit(deps.rateLimits, '<policy key>')` in `apps/api/src/platform/rate-limit`): limits, scope, algorithm and lockout come from `rate_limit_policies` and reload on change without a restart.                                                                                                                                              |
| A compromised program reaching too far | Separate database users: the API cannot change the schema or read admin-only tables, the worker cannot run DDL, the job queue cannot see member data, nobody can rewrite the audit log. Tests prove each of these on a real database.                                                                                                                         |
| Data left in the job queue             | Job payloads carry ids only: never secrets, codes or personal data.                                                                                                                                                                                                                                                                                           |
| Stolen sign-in                         | Web: HttpOnly, Secure cookies only. App: tokens in `expo-secure-store` (Keychain / Keystore) only. Never one shared storage helper for both.                                                                                                                                                                                                                  |

Not set up, on purpose, until there is something to protect: a hosted secret manager (local
development keeps the git-ignored `.env.development`; hosted environments use each platform's
own encrypted variables), Turborepo remote cache (off; if enabled later, pull requests must be
read-only), and keyless (OIDC) deploys, which arrive with the first deploy workflow.

### Security habits

- **A leaked secret is a dead secret.** If a key ever reaches GitHub, revoke and replace it at the
  vendor straight away. Deleting the commit is not enough; bots copy public commits within minutes.
- **Three nets catch secrets:** the pre-commit hook on your machine (install `gitleaks` with
  `brew install gitleaks` for the deeper scan), GitHub push protection, and the CI secret scan.
- **Sign your commits** (`git config commit.gpgsign true` with an SSH or GPG key added to GitHub).
  Merges made by GitHub are signed for you; the protected branches refuse anything unsigned.
- **Turn on two-factor sign-in** with a passkey or security key on every account with access.
- **Tokens:** use fine-grained, expiring tokens limited to this repository, never a classic
  all-access token.
- **Outside contributors** work from forks. Their pull requests do not run CI until a maintainer
  approves the run, and CI never has write access or secrets for fork code.

CI (`.github/workflows/ci.yml`) runs on every pull request: secret scan, format, lint, banned
terms, the full schema on PostgreSQL 16 + PostGIS, generated-client check, type-check, tests, builds.

## 9. Deploying (when the first hosted environment is set up)

| Part                | Goes to                     | How                                                                       |
| ------------------- | --------------------------- | ------------------------------------------------------------------------- |
| API, worker         | Railway                     | `infra/docker/service.Dockerfile` with `infra/railway/*.json`             |
| Database            | Neon                        | `pnpm db:migrate` then `pnpm db:roles`, the gated first job of the deploy |
| Admin, web, website | Cloudflare Pages            | Built in GitHub Actions, `dist/` uploaded with `wrangler pages deploy`    |
| Member app          | EAS Build / Submit / Update | `eas build`, `eas submit`, `eas update`                                   |

Staging and production never share a database, Redis, bucket or key.

### Provisioning staging with Terraform (owner, locally)

Agents and CI never run `plan` or `apply`. The layout, credentials and the one-time state bucket
are in [infra/README.md](../infra/README.md); the whole setup, in order (accounts, tokens,
GitHub environments, Terraform, bootstrap, the switch), is its "Owner setup checklist".

```sh
cd infra/terraform/envs/edge        # once per zone, then envs/staging
cp backend.hcl.example backend.hcl  # fill in; never committed
cp terraform.tfvars.example terraform.tfvars
export CLOUDFLARE_API_TOKEN=… AWS_ACCESS_KEY_ID=… AWS_SECRET_ACCESS_KEY=…
terraform init -backend-config=backend.hcl
terraform plan    # read it; then terraform apply
```

`envs/staging` also needs `TF_VAR_cloudflare_account_id`, `NEON_API_KEY`, `UPSTASH_EMAIL`,
`UPSTASH_API_KEY` and `RAILWAY_TOKEN` (a Railway account or workspace token); `envs/edge` needs
`TF_VAR_origin_secrets`. To change a provider version, edit
`versions.tf`, run `terraform init -upgrade` and
`terraform providers lock -platform=linux_amd64 -platform=darwin_arm64 -platform=darwin_amd64`,
and commit the lock file.

### Staging on Railway

Staging is the only hosted environment before production; there is no hosted dev environment.
Terraform creates the Railway project with the `api` and `worker` services in EU West and sets
their plain variables; the owner adds every secret by hand as a **sealed** variable. The variable
table (each `.env.example` name, which service needs it and where its value comes from), the
one-time bootstrap (extensions through `pnpm db:migrate`, roles, logins, first deploy) and why
Railway's own health check is turned off are in [infra/README.md](../infra/README.md).

After a deploy, check staging from a shell that holds the staging values (never a file):

```sh
STAGING_API_URL=https://<staging api host> STAGING_ORIGIN_URL=<terraform output api_origin_url> \
R2_ACCOUNT_ID=… R2_ENDPOINT=… R2_ACCESS_KEY_ID=… R2_SECRET_ACCESS_KEY=… \
R2_BUCKET_QUARANTINE=staging-media-quarantine pnpm smoke:staging
```

It passes when `/ready` is 200 through Cloudflare, the origin answers 404 to direct calls, and
staging R2 refuses a presigned upload with another type, another size or after expiry.

### Launch-state audit

Before launch (MOD-19-QA-06) the owner checks a database's launch state, production included,
with a read-only audit. Copy `apps/api/launch-audit.expect.example.json` outside the repository,
confirm its market states and deferred switches, then run it from a shell that holds the
address (never a file):

```sh
LAUNCH_AUDIT_DATABASE_URL=postgres://… pnpm launch:audit --expect ~/launch-audit.expect.json
```

Every read runs in one READ ONLY transaction, so it writes nothing whatever the login may do. It
prints PASS or FAIL for: `v_role_drift` and `v_admin_mfa_gaps` empty; no `TBD:` product id on a
price on sale; a verified emergency number in every country with a live or beta city; the audit
chain verifying (the same walk as `audit.verify_chain`, recording no run); market states as
confirmed; the deferred switches off. Exit 0 all passed, 1 a check failed, 2 it could not run. A
check the login cannot read fails as "cannot read (permission)".

### Continuous deployment

Once the staging switch is on (below), merging a pull request into `develop` deploys staging with no manual step
(`.github/workflows/deploy.yml`): migrations and roles first, then `railway up` of the `api` and
`worker` services, then a wait for `/health` to report the merged commit and `pnpm smoke:staging`,
then the three Pages apps.
A failed migration stops the run before anything is deployed. Pull requests never deploy to
staging; they get previews only. The
`production` job is written but skipped until the owner creates the protected GitHub
`production` environment and sets the repository variable `PRODUCTION_DEPLOY_ENABLED`. The
secrets and variables it reads, and why it deploys with the Railway CLI, are in
[infra/README.md](../infra/README.md), "Continuous deployment".

### Deploy switches

Nothing deploys until the owner turns it on with a repository variable: `STAGING_DEPLOY_ENABLED`
= `true` turns on the staging deploy and the pull request previews, `PRODUCTION_DEPLOY_ENABLED`
= `true` the production deploy. Unset means skipped, not failed. Set the staging switch only
after Terraform is applied and the GitHub `staging` and `preview` environments hold their
secrets and variables.

### Website, console and web app on Cloudflare Pages

Terraform creates one Direct Upload project per app (`1minitman-staging-site`, `-admin`,
`-web`); Cloudflare builds nothing. After the API deploy and smoke check, the staging run builds
the three apps with the `staging` environment's `VITE_API_URL`, `PUBLIC_API_URL` and
`PUBLIC_SITE_URL`, checks the bundles and uploads them. The job then fails unless Pages took each
upload as the project's production deployment (a preview would leave the custom host on an older
one), and unless the website at `PUBLIC_SITE_URL` answers with the headers of this build
(`check:deployed-headers`, above; five tries). On staging every page also carries
`X-Robots-Tag: noindex`, which `scripts/add-noindex-header.mjs` writes inside the `/*` rule of each
`_headers` file: Pages keeps one rule per path, so a second `/*` block would replace the first.
Every pull request that touches the
console, the web app or a package gets preview links for both in a comment
(`.github/workflows/preview.yml`); fork pull requests get none. Everything on staging, previews
included, is behind Cloudflare Access: sign in with a one-time code sent to an allowed address.

Owner inputs for this step (names only; the steps are in [infra/README.md](../infra/README.md),
"Cloudflare Pages and staging protection"):

- Cloudflare: Zero Trust organisation on the Free plan; Terraform's token extended with Pages
  Edit and Access Apps and Policies Edit; a separate CI token with Pages Edit only.
- `envs/staging/terraform.tfvars`: `access_allowed_emails` or `access_allowed_email_domains`;
  optionally `pages_hosts` (GAP-MOD00-13).
- GitHub `staging`: secrets `CLOUDFLARE_PAGES_API_TOKEN`, `CF_ACCESS_CLIENT_ID` and
  `CF_ACCESS_CLIENT_SECRET` (a Cloudflare Access service token that may read the staging site;
  the deploy's header check sends it); variables `VITE_API_URL`, `PUBLIC_API_URL`,
  `PUBLIC_SITE_URL`.
- GitHub `preview` environment: secrets `CLOUDFLARE_PAGES_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`;
  variable `VITE_API_URL`.
- Repository variable `STAGING_DEPLOY_ENABLED` = `true`, last.

## 10. When something goes wrong

| Symptom                                        | Fix                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------- |
| "Node … is too old" / "not supported by Astro" | `nvm install && nvm use` in the repo folder, then `pnpm dev`.                   |
| "Docker is not running"                        | Start Docker Desktop, then `pnpm dev` again.                                    |
| A port is already in use                       | A previous `pnpm dev` is still running. `pnpm preflight` names the port.        |
| API says "Invalid environment"                 | Compare `.env.development` with `.env.example`; the message names the variable. |
| `/ready` says the database is down             | `pnpm services:up`, then `pnpm db:migrate`.                                     |
| Database in a strange state                    | `pnpm services:reset` then `pnpm db:migrate` (local data is disposable).        |
| App on a phone can't reach the API             | Use your computer's Wi-Fi address in `EXPO_PUBLIC_API_URL`, same Wi-Fi network. |
| App shows old code                             | In the mobile task press `r`; if still stale, restart with `expo start -c`.     |
| Types wrong after changing a route             | `pnpm contracts:generate`.                                                      |
| `dev:media`: "Refused to start…"               | Do what the message says: it names the variable that is not local.              |
| `dev:media`: port 8333 in use                  | Set `SEAWEEDFS_S3_PORT` to a free port (in the shell or `.env.development`).    |
| Media links fail on a phone or emulator        | Expected: the local store answers on this computer only (`pnpm dev:media`).     |
| Local media in a strange state                 | `docker compose --profile media down -v`, then `pnpm dev:media`.                |

**Checking an audit export offline.** A console audit export (CSV or JSONL) carries each row's
`prev_hash`, `row_hash` and `hash_input`, the exact text the database hashed. Anyone with the
file can re-check it, with no database and nothing installed but Node:

```sh
node scripts/verify-audit-export.mjs audit-export.csv
```

It prints `N rows, 0 failures` and exits 0 when every row verifies, 1 when one does not (each is
named by `chain_seq`), 2 when the file cannot be read. An export with filters leaves gaps in
`chain_seq`; those are listed as "not contiguous", not failed. Only an export without filters
shows that no row is missing.

**Many console tabs, and requests hang (local only).** Each signed-in console tab keeps one
stream open (`GET /admin/v1/stream`). The local dev server speaks HTTP/1.1, where a browser
allows six connections to one origin, so with six tabs open further requests wait. Close a tab.
Hosted environments use HTTP/2 and have no such limit.

## 11. Where the product decisions live

The specifications (the "dev-ready pack": Technical Reference, admin and website specs, user flows,
brand guide, decisions log) are kept **outside this repository**, because this repository is public
and they include business plans. Ask the owner for the pack. Two pieces of it live here because the
code needs them: the schema (`packages/db/migrations/0001_baseline_v3_4.sql`) with its data
dictionary, and the design tokens (`packages/tokens/tokens.json`).

When documents disagree, the owner decisions log (OD-01 onwards) wins, newest first.
