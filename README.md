# GM Scheduler — The Campaign Ledger

GM Scheduler is an independent, mobile-first scheduling application for tabletop RPG communities. It manages recurring games, session changes, attendance and Discord reminders without requiring an editorial or content-processing system.

- **GMs:** manage rosters, sessions and attendance for assigned campaigns through the responsive web interface, and use Discord attendance and skip/restore controls when configured. Unrestricted superadmins manage installation, campaign configuration and API keys.
- **Players:** the intended everyday experience is in Discord — reminders, attendance, absence reasons and session updates. Players do not need to visit the website for that flow; linked players can also sign in for optional web attendance management.

One Node/Express app serves the Vite build and both APIs; PostgreSQL stores schedules, attendance, sessions, audit events, API-key hashes and Discord delivery state. Discord bot features are optional; web scheduling works without them.

### Optional integration: GM Chronicler

[GM Chronicler](https://github.com/tcabanski/gm-chronicler) is a separate, desktop-first, privately hosted editorial workspace for session material and player notes. Standalone local Chronicler campaigns do not need Scheduler, and Scheduler does not need Chronicler.

For linked campaigns, Scheduler is the single source of campaign configuration (schedule, session numbering, roster, integration settings and Discord routing). Chronicler consumes that configuration and owns its local editorial inputs, drafts and artifacts. The integration uses outgoing HTTPS requests from Chronicler to Scheduler's scoped, versioned `/api/v1` API, not a shared database or inbound calls to Chronicler. Scheduler alone holds the Discord bot token for linked Discord deliveries.

If Chronicler is unavailable, Scheduler can continue scheduling, attendance and reminders independently. If Scheduler itself is down, its web and Discord interactions are unavailable and notifications may be delayed or missed. If Chronicler cannot reach Scheduler, manual editorial work can continue from locally available frozen inputs; fresh configuration, linked processing coordination and linked publication must wait for connectivity to return. Recheck current eligibility and any existing delivery receipt before publishing; an outage is not evidence that a delivery failed.

## License

Copyright © 2026 Tom Cabanski. GM Scheduler is free software under the [GNU General Public License, version 3 or (at your option) any later version](LICENSE). Third-party dependencies retain their own licenses. See [Third-party notices](public/THIRD_PARTY_NOTICES.md).

See [Contributing](CONTRIBUTING.md) for development and [Security](SECURITY.md) for private vulnerability reporting.

## Quick start with Docker Compose

Use Docker Compose v2 or later. The [container guide](docs/containers.md) covers the network, persistent volume and upgrade behavior. The images use Node.js **26.15.0 LTS** and PostgreSQL **18.7**.

1. Copy `.env.example` to `.env` and `admins.example.json` to `admins.json`. Replace the example admins with your own Discord IDs and handles. Keep both local files out of Git.
2. Register the exact redirect URL `APP_ORIGIN/auth/callback` in Discord (for local testing, `http://127.0.0.1:3000/auth/callback`). Set `APP_ORIGIN`, `DISCORD_CLIENT_ID`, and `DISCORD_CLIENT_SECRET`. For optional channel suggestions or Discord scheduling and attendance interactions, see the [Discord setup guide](docs/discord.md).
3. Generate **two different** random values with `openssl rand -hex 32` for `POSTGRES_PASSWORD` and `COOKIE_SECRET`. Compose sets `DATABASE_URL` internally. Use an HTTPS origin behind a trusted proxy for remote access.
4. Run `docker compose config --quiet`, then `docker compose up --build -d`. Check `docker compose ps -a`. Expect a healthy `db`, `migrate` exited with status 0, and a healthy `app` on `127.0.0.1:3000`. Open the configured origin, sign in and create your first campaign. Set it to **active** under **Configure** when ready.

`docker compose down` retains the database. Do not use `-v` unless you intend to erase it. Follow the [migration, upgrade and rollback guide](docs/containers.md#upgrade-and-rollback) before changing versions.

## Local development without Docker

Requires Node.js 26.15.0 LTS (see `.nvmrc`), npm, a PostgreSQL database, and a Discord developer application.

```sh
npm ci
cp .env.example .env
cp admins.example.json admins.json
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

- In `.env`, set `DATABASE_URL`, `APP_ORIGIN`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, and `COOKIE_SECRET` (use the generated value). `APP_ORIGIN` is the browser-facing origin, with HTTPS required except for HTTP loopback.
- Register **exactly** `<APP_ORIGIN>/auth/callback` in the Discord application's OAuth2 redirects, e.g. `http://127.0.0.1:3000/auth/callback`. The only OAuth scope is `identify`.
- Edit the ignored `admins.json`: an array of `{ "id": "…", "handle": "…" }` entries. Use Discord Developer Mode → Copy User ID. IDs are strings; handles are display labels, never access checks. `ADMINS_FILE` overrides the path. Restart after editing. Keep any custom file outside version control as well.
- Optional: `HOST` (default `127.0.0.1`), `PORT` (default `3000`), `TRUST_PROXY=1` (only behind exactly one trusted reverse proxy that replaces forwarded headers), `DISCORD_BOT_TOKEN` (channel suggestions), and `DISCORD_PUBLIC_KEY` (64 hexadecimal characters). Scheduling notifications and interactions require both Discord bot settings; see [Discord setup](docs/discord.md). Web scheduling works without them.

```sh
npm run db:deploy       # applies checked-in migrations; run before first start and after upgrades
npm run build
npm start
```

Open `APP_ORIGIN`. For Vite hot reload, set that origin to `http://127.0.0.1:5173`, register its OAuth callback, and run `npm start` and `npm run dev` in two terminals; Vite proxies API/auth to port 3000.

As a superadmin, open **Create a campaign** on the dashboard and use **Create campaign** to save campaign details, scheduling, and any integrations together. New campaigns default to **Setup** (not published), or you can choose **Active** to publish immediately. Assign the GM by Discord ID even if they have not signed in. In the campaign's **Cast** tab, use **Add player** or edit an existing player and enter their **Discord user ID (optional)** to link their account for attendance. The first roster entry is always the current GM; retired players and prior GMs remain visible.

**Configure** has collapsible settings sections and one **Save campaign** button. Select **Change recurrence** only when you want to revise the schedule; ordinary saves leave recurrence rules alone. The separate **Activate campaign**, **Pause campaign**, **Resume campaign**, and **Archive campaign…** actions require confirmation and do not save unsaved settings. Activation and resumption publish the schedule; pausing unpublishes it and stops new processing. Archiving is permanent. You can schedule without any integrations. Full processing requires the exact, unique Obsidian folder name under `RPG/Campaigns`, such as `5 Friday - The Silver Lantern` (not the full path).

Within a campaign, nonretired cast members (including the GM) must have distinct Discord usernames and distinct character names, ignoring case and surrounding whitespace. `GM` is reserved for the current GM. Retirement releases both names. GM and player access use linked Discord account IDs, never names. If a Discord sign-in username collides with another current cast member, sign-in succeeds and that campaign keeps the previous roster username.

Nonblank **Foundry world ID** and **Recording channel ID** are each unique across Active campaigns, even when posting or processing is off. Setup, Paused, and Ended campaigns may share them; activation requires resolving any conflicts. World IDs are compared without regard to case or surrounding whitespace. Use the internal Foundry world ID; it is required when posting is on and can be kept, edited, or cleared when posting is off. Recording IDs are optional and pasted whitespace is trimmed.

### Signing in and access

Normal Discord sign-in (`<APP_ORIGIN>/auth/login`) uses the account's real assignments: configured superadmins administer the installation, assigned GMs manage their campaigns, and active players linked by Discord ID can access their own campaigns' future attendance. Unrelated accounts cannot sign in. A username match alone does not grant access. The assigned GM and unrestricted scheduler superadmins can see the full attendance list, including private reasons. Players cannot see other players' private reasons.

After Discord sign-in, the role screen shows your real Discord handle under **Signed in as** and lets an unrestricted superadmin choose **Continue as Superadmin**, **Act as GM**, or **Sign out**. This screen appears only for unrestricted superadmins, never at a public URL. **Act as GM** lists GMs assigned to at least one campaign, including never-signed-in GMs (default timezone UTC), with each GM's campaign count; duplicate handles also show the Discord ID. Selecting a GM shows a full confirmation line with their handle, Discord ID, campaign count, and the warning **Changes are live for the selected GM, including notifications.** You **can choose yourself** when your account is assigned as a GM. The same **Act as GM…** dialog is available later from the superadmin profile menu; Cancel keeps unsaved work in place.

Acting as GM is not simulated impersonation: saves apply to the selected GM and edits use that GM's real access, keeping their assigned-campaign management plus any player attendance linked to the same Discord ID, without superadmin-only pages. While acting, campaign **Audit** records the real superadmin account as `actor` and the selected GM as `actingAs`. Nested role switching is not allowed while acting; return with **Return to Superadmin** in the sticky **Acting as GM: … · Changes are live.** banner, or sign out.

Role switches refresh the app so stale data is cleared, and other open tabs reload too. Drafts stay tied to the active account and acting session.

The player-only option is unchanged: `<APP_ORIGIN>/auth/login?mode=player` gives a player-only session limited to the account's active player assignments (empty if none). The removed `gm` login parameter (`?mode=gm`) is no longer accepted or forwarded; sign-in uses the account's real assignments. Use separate browser profiles for simultaneous independent sessions. The campaign **Audit** tab, **Calendar**, processing administration and API-key administration are restricted to unrestricted superadmin sessions.

### Attendance and Discord

Players can mark themselves out, back in, or explicitly edit an absence reason for an eligible future session. Reasons are shared with the group by default; choose **Only share with GM and scheduler admins** to restrict a reason to yourself, the assigned GM and scheduler superadmins. From an active campaign, the assigned GM or unrestricted superadmin can open **Manage attendance**, override player attendance (reasons are always private), or review skip/restore options. The limited login modes retain only their assigned access. An absence does not automatically skip or reschedule a game; attendance follows the dated slot through renumbering and skip/restore.

Optional Discord scheduling sends both 24-hour and 1-hour reminders to the guild's global schedule channel and the campaign's scheduling channel. Assigned GMs can opt in to attendance DMs from their signed-in notification preferences; enabling sends a test DM. See the [Discord setup guide](docs/discord.md) for safe configuration, commands and opt-out instructions.

The signed-in header shows `v0.1.0`, `v0.1.1`, `v0.1.2`, and so on. The first two numbers come from `package.json`; the last is the build number, starting at 0. Native Vite builds save the counter per checkout in ignored `.build-counter`; Docker builds save it per BuildKit builder cache. Dev uses the saved number (or 0 if none) without advancing it. Refreshes, restarts and cached Docker builds keep the same label. Deleting the native counter or pruning the builder cache resets its sequence. Run native builds one at a time; if interrupted, remove `.build-counter.lock` only after the build has stopped.

## Scheduling behavior

- The dashboard lists each campaign’s regular schedule and the next session’s date and time in the viewer’s timezone, with a **Status** filter (Active, Setup, Paused, Archived). A campaign shows the latest started slot and four upcoming playable sessions. Skipped dates appear inline without using up playable places, including in **Browse further**. **Skipped slots** lists upcoming skips nearest first, then past skips newest first. The first login (including limited modes) uses the browser timezone. Later sign-ins preserve the saved choice. Changing it in the profile menu refreshes the cards immediately. Extra sessions and time overrides do not redefine the regular weekday. If timezone conversion shifts monthly dates over the next year, the card shows just **Monthly**. Individual session edits use the profile timezone. Recurrence settings are defined in the campaign timezone.
- The first date anchors each rule; for monthly rules it is always the first occurrence, and subsequent months use the chosen nth/last matching weekday. Missing fifth weekdays are omitted. **DST** defaults to checked if the campaign timezone has a clock change in the 12 months starting on the first session date; otherwise it is disabled and unchecked. Checked keeps the same local time in the campaign timezone; unchecked keeps the first session's UTC clock time. Ambiguous wall times use the earlier instant; nonexistent times advance by the gap. Times in the API are UTC ISO `Z` and stored as `timestamptz`.
- Recurrence extends through twelve calendar months on startup, hourly and on schedule access; reruns do not duplicate slots. Changes are effective-dated in the local calendar, preserve started history, and retain future overrides on unchanged slot dates. Setup can replace its initial rule before any slot starts. Initial anchors may be up to one year in the past; this is not a bulk history importer. Paused schedules remain visible internally but are not published and cannot start new processing; ended campaigns stop extending.
- **Skip session** keeps the date available. Use **Restore session** on that date even after signing in again. The preview shows which numbered session would return, its current date and title, whether its teaser follows it, and how many other sessions move earlier. Cancel leaves the schedule untouched. If the proposed move changes, refresh the preview before confirming.
- Title/teaser belong to the session number; time/duration overrides belong to the calendar slot. Skipping and restoring move numbers transactionally without moving their content. Only an unprocessed future slot or the latest started slot can change its skipped state. A future slot's time edit may not change its date in either the profile or slot timezone. Extra dates are future-only and one slot per campaign local date. Start numbering at 0, or for a campaign starting at 1 insert an explicit Session 0 before all numbered sessions. Started numbered history and attempted processing are protected from renumbering.
- Unsaved session text and timing edits are drafts kept in the current browser tab (including refresh, if browser storage is available), not server saves. **Session drafts** lists drafts; resume on the session number (text) or date (timing), or discard. Stale drafts must be discarded before saving current values; copy edits first. Save or discard drafts before renumbering or archiving.
- Manual title and teaser edits lock each field independently against automation. Type notes intended for players into title/teaser only; **schedule readers see those strings**, so do not put personal data there.

### Weekly calendar

**Calendar** (`/admin/calendar`) is read-only and available only to unrestricted superadmins (not in GM-only or player-only mode). Weeks run Monday–Sunday in your profile timezone. Use **Previous week** and **Next week** for adjacent weeks, **Month** and **Year** to jump within the available dates (under **Jump to** on phones), or **This week** to return. **Timeline** shows all seven days with time bars; **Agenda** lists only days with visible games and is the default on phones. Navigation runs from the earliest retained occurrence (or today if earlier) through twelve months ahead. That forward limit does not expire old sessions.

By default, active campaigns and past sessions of archived campaigns are shown. Use **Skipped sessions**, **Paused campaigns**, and **Setup campaigns** under **Also show** (**Filters** on phones) to include those entries; **Clear filters** restores the default. Both views show campaign status, skipped indicators, and a hidden-entry count. Cancelled occurrences and unplayed future dates of archived campaigns are excluded. Select a session for its title, teaser, GM and timing. **View in campaign** highlights that occurrence with up to two earlier and two later dates, including skipped slots. Step through the schedule with **Earlier sessions** and **Later sessions**, or choose **Return to current schedule** for the usual overview. Use **Return to calendar** or browser Back to return to the selected week, filters and view. The calendar reads stored occurrences, including extra games and time changes; it never changes a schedule or contacts an external calendar.

## External API

Contract: [openapi.yaml](openapi.yaml). `/api/ui` is a private browser API protected by server-side sessions, exact origin checks and a CSRF token. Use `/api/v1` for clients. Superadmins issue, rotate, and revoke scoped keys from **API keys**. The plaintext appears once; store it securely. `Authorization: Bearer <key>` is required. Keys are installation-wide within their scopes, not restricted to an individual campaign or GM. Treat a companion key as a trusted service credential: grant only the scopes needed (`workflow:read` for configuration and session data, `processing:write` for attempt coordination, `content:write` for optional next-session content updates, `notes:write` for optional PDF delivery and receipts). Use only `schedule:read` for schedule-only clients; it does not grant roster or processing access. Rotate or revoke compromised keys.

A linked deployment does not require the community/cloud Scheduler to access Chronicler's private vault, recordings, transcripts or working drafts. Scheduler does receive campaign and session metadata, processing reports, submitted title/teaser text and player PDFs when those features are used. Trust the Scheduler host/operator with that data, the Chronicler host/operator with the granted API capabilities, and Discord with delivered content. Do not mount or expose the private vault to Scheduler. Keep private material and secrets out of submitted content and error reports, restrict API reachability to authorized clients, and limit the delivery bot to the channels and permissions it needs (see [Discord setup](docs/discord.md)). Scopes and HTTPS are not a guarantee against host compromise or operator access.

| Method and path (under `/api/v1`) | Scope | Behavior |
| --- | --- | --- |
| `GET /schedule` | `schedule:read` | Active campaign list, with guild and scheduling channel IDs |
| `GET /campaigns/{id}/schedule` | `schedule:read` | Active campaign's upcoming, non-skipped schedule; no cast or process data |
| `GET /campaigns` | `workflow:read` | Discover campaign IDs, names and statuses |
| `GET /campaigns/{id}/workflow` | `workflow:read` | Schedule rules, description, numbering, integration settings, Discord routing and roster including retirees |
| `GET /campaigns/{id}/sessions?offset=0` | `workflow:read` | Up to 100 slot and processing-status records; includes skipped slots |
| `POST /campaigns/{id}/sessions/{slot}/processing/start` | `processing:write` | Bind a first attempt to a started session in an active, enabled campaign |
| `PUT /campaigns/{id}/sessions/{slot}/processing/result` | `processing:write` | Report `attempt`, `status`, and optional `reason`/`lastError` for the current attempt |
| `PUT /campaigns/{id}/sessions/{slot}/processing/progress` | `processing:write` | Report ordered, current-attempt stage and state |
| `POST /campaigns/{id}/sessions/{slot}/notes` | `notes:write` | Attempt player PDF delivery using a durable per-slot intent; returns receipt |
| `GET /campaigns/{id}/sessions/{slot}/notes?attempt=N` | `notes:write` | Read the durable publication receipt; 404 before intent exists |
| `POST /processing/retries/claim` | `processing:write` | Atomically claim a superadmin's one-use retry; `204` when none is eligible |
| `PATCH /campaigns/{id}/next-content` | `content:write` | Send current upcoming `slotId`, `number`, and `title` and/or `teaser`; switches/manual locks can make this a no-op |

Set the optional **Title prefix** under **Campaign information**, even with processing or title automation off. Both `schedule:read` endpoints and the workflow response return it separately as `titlePrefix` (`""` when unset). Automation saves the submitted session title without adding the prefix. Clients format external headings as `[optional prefix] [campaign name] #[number]: [title]`, omitting the prefix and its following space when blank. Foundry uses `#N: Title`.

Workers should record the returned attempt number and pass it back when reporting a result. An old result cannot replace a newer attempt. Send meaningful error text without secrets. **Processing** is the superadmin-only status, error and retry view. Workers are responsible for interpreting the configured processing mode, posting and delivery switches; independently configured next-content writes are enforced by this app.

### GM Chronicler companion

Grant `notes:write` explicitly to the companion key for linked player-note delivery; existing keys are unchanged. The linked delivery bot token stays in Scheduler. For an ended, numbered, non-skipped session in an active campaign with full processing and notes delivery enabled, POST multipart form-data with one positive integer `attempt` (the current processing attempt) and 1–5 repeated `files` parts. Each must be a player PDF starting with `%PDF-`, with a unique safe ASCII filename ending in `.pdf` (up to 120 characters; letters, digits, spaces, hyphen, underscore and dot, no paths or consecutive dots; uniqueness ignores case). Maximum combined PDF size is 8 MiB; uploads are held in memory, never stored as files. JSON requests retain the 32 KiB limit.

Scheduler verifies the configured guild and notes channel, creates its own announcement from the session number, title and date with mentions disabled, and commits a per-slot publication intent containing the document names and SHA-256 digests before sending. The POST and GET return `{status, messageId, attachments: [{filename, sha256}]}`; `messageId` is an empty string until known. `verified` means Discord message and attachment bytes were read back and checked, `sending` means an intent is in flight, and `uncertain` means delivery could not be confirmed. A receipt still marked `sending` after two minutes is marked `uncertain` on the next eligible receipt lookup or publication request. The same documents in any order return the existing receipt, including on a later current processing retry; changed documents are rejected (409). Never treat `sending` or `uncertain` as success or blindly repost: poll GET while the attempt is processing, and have a superadmin investigate uncertain delivery. No automatic resend or manual reset API exists. Channel lookup failures before creating an intent return 502 and can be retried safely. Stale attempts, disabled delivery, unended or otherwise ineligible sessions are rejected.

Report progress with `PUT .../processing/progress` and JSON `{attempt, sequence, stage, state}`. Stage is one of `intake`, `writing`, `review`, `publication`, `delivery`, `cleanup`; state is one of `running`, `waiting`, `attention`, `interrupted`. Use an increasing sequence for each attempt; progress resets on a new attempt and is visible only in superadmin Processing. Progress does not replace the existing result endpoint.

## Tests

Use the Node version in `.nvmrc` and `npm ci`. Run **`npm run test:all` before publishing**. It builds the UI in a temporary directory with a private counter, runs all `test/**/*.test.js` files, and enforces the coverage minimums below. No live scheduler or Discord configuration is needed.

- `npm test` — unit and hardening tests, no services required.
- `npm run test:integration` — real HTTP handlers, authorization and persistence. Set `TEST_DATABASE_URL` to a **disposable PostgreSQL test database** with schema creation rights. Never use a real campaign database. Each case migrates and drops a different random schema. `DATABASE_URL` is not a fallback.
- `npm run test:browser` — Playwright against an isolated production build with synthetic API responses. Install Chromium once with `npx playwright install chromium` or set `CHROMIUM_PATH` to a working Chromium executable.
- `npm run test:all` — requires both prerequisites. Includes `test/e2e.test.js` exercising React through Express to PostgreSQL. Discord exchanges use fixtures, never live credentials. The full run fails on missing prerequisites, a skipped, focused or TODO test, or a coverage shortfall.

| Coverage gate | Lines | Branches |
| --- | ---: | ---: |
| Server (Node/V8, including unloaded modules) | 90% | 85% |
| `server/schedule.js` | 100% | 95% |
| Frontend JS/JSX (Istanbul, before Vite transforms) | 80% | 75% |

GitHub Actions runs a clean production build and the full suite on pushes and pull requests. The console lists uncovered lines. Open `coverage/web/index.html` or import `coverage/server.lcov` and `coverage/web/lcov.info` into a coverage viewer. CI keeps these reports for seven days. Test builds do not modify `dist/` or `.build-counter`.

For a focused check use e.g. `node --test --test-name-pattern="concurrent skip" test/integration/schedule.test.js`. A direct browser or end-to-end file run needs an existing `dist/` or `TEST_DIST` pointing at a built UI. Add named cases in the relevant test directory; do not depend on a previous test's records. Use `fixture(t)` from `test/support/db.js` and `openPage(t)` from `test/support/browser.js` for isolation and cleanup. Add each new protected method/path to the matching allow/deny table in `test/integration/access.test.js`; the tests compare those tables against the mounted Express routes.

## V1 limits

- No recording, transcription, summary generation, calendar sync or direct Foundry calls. Optional Discord scheduling, attendance and approved player PDF delivery are supported; GM Chronicler is a separate companion and is not required for scheduling.
- An external content-processing worker crash after claiming can leave an attempt in `processing`; it needs a matching failure result before a superadmin can request another retry. No lease expiry or autonomous retry for those attempts (Discord delivery has its own retry queue).
- Rate limits are in process. Use one app instance for a shared limit, or put a shared limit at the trusted proxy. Local admin changes require a restart. Public schedule reads are scoped bearer reads, not anonymous.
