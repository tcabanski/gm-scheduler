# Discord scheduling setup

Discord login and web attendance work without a bot. Enable Discord scheduling only when ready to send real messages. Use a separate test application, database, guild and channels for initial setup.

## Discord application

1. In the Discord Developer Portal, register the exact `<APP_ORIGIN>/auth/callback` OAuth2 redirect. Browser login uses only `identify`; no guild or bot grant is required from each player or GM. See [sign-in and access](../README.md#signing-in-and-access).
2. For scheduling, use the bot belonging to that same application. Install the application into each intended server (guild install) with the `bot` and `applications.commands` scopes. An authorized guild administrator must approve the install. This is separate from browser OAuth login.
3. Grant the bot **View Channel**, **Send Messages** and **Embed Links** (for long teasers) in the intended text channels only; allow members to use application commands there. Do not grant Administrator, Manage Messages, Mention Everyone or broad server permissions. No privileged gateway intents (including Message Content, Server Members and Presence) are needed: interactions arrive over HTTPS and outbound messages use Discord's HTTP API.
4. Set `DISCORD_CLIENT_ID` (application ID), `DISCORD_CLIENT_SECRET` (OAuth secret), `DISCORD_BOT_TOKEN` (bot token) and `DISCORD_PUBLIC_KEY` (application public key, 64 hex characters) in the private runtime configuration. Keep the secret and token out of source control, screenshots and logs. Both token and public key are required to enable Discord scheduling; a token alone can still support channel lookup. Recreate the app after environment changes; see [container startup and upgrades](containers.md).

## Public interaction endpoint

The browser origin (`APP_ORIGIN`) may remain private, accessible only from an authorized network/VPN. Discord does not need access to that origin or its login callback; the user's browser does. Configure the application's **Interactions Endpoint URL** to a publicly reachable HTTPS URL ending in `/discord/interactions`, possibly on a separate hostname.

At the trusted proxy, forward only the exact path `/discord/interactions` with method POST, preserving the raw request body and `X-Signature-Ed25519` / `X-Signature-Timestamp` headers. Do not parse or reserialize JSON or require a browser session on this route. Deny all other routes on the public listener, including `/auth`, `/api/ui`, `/api/v1`, `/admin` and `/healthz`; do not expose the database. The handler verifies the Ed25519 signature over the timestamp and raw body, timestamp freshness and application identity, rejects invalid requests and responds to Discord's signed PING validation. Keep browser cookies and OAuth redirects on `APP_ORIGIN`; GM links require real browser login and reachability of that origin.

## Register commands and select channels

Once the migrated app is healthy and the interaction endpoint validates, register commands for each intended guild from the running Compose app:

```sh
docker compose exec -e DISCORD_GUILD_ID='<guild-id>' app node server/register.js
```

Replace the placeholder with the guild ID (Discord Developer Mode → Copy Server ID). The script uses the running app's client ID and bot token and creates/updates individual guild commands, rather than replacing all commands globally. Repeat when command definitions change and for each additional guild.

- As an unrestricted superadmin, configure the guild-wide notification channel, IANA timezone (e.g. `UTC`) and Monday local hour (integer 0–23). Use a dedicated global schedule channel, not a campaign scheduling channel.
- In each campaign's settings, select the correct Discord guild and scheduling channel. Use a unique scheduling channel per active campaign in that guild; ambiguous, missing or mismatched routes are unsafe and should not deliver or accept attendance interactions. Manual IDs are supported. Do not confuse the recording channel with the scheduling channel.
- Sign in at `<APP_ORIGIN>/auth/login`. Assign the GM and, in the campaign's **Cast** tab, use **Add player** or edit each existing player to enter their **Discord user ID (optional)** (Discord Developer Mode → Copy User ID). Activate only campaigns ready to be published. Player actions always require exactly one active non-GM cast member linked to that Discord ID, even for scheduler superadmins. Discord server/channel permissions, roles and usernames never grant attendance access.

## Cadence, attendance and privacy

| Destination | Expected scheduling behavior |
| --- | --- |
| Global schedule channel | Monday digest from the configured local cutoff (inclusive) until the next Monday cutoff (exclusive), respecting local DST, plus separate approximately 24-hour and 1-hour reminders. The compact digest includes campaign, session number/title, GM and Discord timestamps, without teaser/location. No attendance details. |
| Campaign scheduling channel | Separate 24-hour and 1-hour reminders with counts, non-private absence reasons and Manage Attendance; dated out/back-in updates, refreshed reminders after changes (reason edits do not create a separate announcement), and skip/restore notices. |
| Assigned GM DM | Attendance updates including private reasons, session link and skip/restore actions, only after opt-in. |

In the campaign scheduling channel, `/out` defaults to the next playable session; `/in` returns from an outstanding future absence, including a skipped date. Choose a date when needed (including extra sessions) or use **Manage Attendance** on a reminder. Check the date in the response before acting again; the controls use dated slots rather than session numbers. An optional reason (up to 180 characters) is shared with the campaign by default; select `private` or **Only share with GM and scheduler admins** to restrict it to the player concerned, assigned GM and scheduler superadmins. Other players see counts/names, not private reasons or any private flag. Reasons entered on a player's behalf by a GM or superadmin are always private. Discord names, not real names, identify attendees. Avoid sensitive information even in private notes or DMs; Discord retains messages independently of the scheduler.

Absences never automatically cancel or renumber a game. The assigned GM and configured scheduler superadmins can use **Manage Attendance** in the campaign scheduling channel to view the full roster and preview and confirm skip/restore for eligible dates. GM DM controls remain exclusive to the assigned GM. If a proposal becomes stale, refresh it before confirming. Repeated attendance actions are idempotent; changing an existing reason requires an explicit edit. Discord responses are private to the invoking user where supported by the interaction, but a successful change can also generate channel posts. Marking a previously public reason private queues edits to the tracked current absence announcement and reminders, even if delivery is delayed until after the session starts. Verify the old posts if the campaign route or schedule changes or delivery fails; manual removal may be necessary. This cannot retract information already seen or copied.

GM DMs default to off and are sent only to assigned, opted-in GMs, not to superadmins by virtue of admin status. In your signed-in notification preferences, choose **Enable & send test DM** explicitly; enabling sends a test DM and records failure if it cannot be delivered. Disable from preferences or the DM disable button. If DMs fail, adjust Discord privacy settings and retry opt-in/test; do not enable for someone else. Opt-out stops future DM delivery; it does not erase old DMs.

Delivery is queued in PostgreSQL with deduplication, independent retries/backoff and rate-limit handling; actual changes enqueue work, duplicate interactions are recorded, and sends use Discord nonce deduplication where applicable. The app polls at startup and every 30 seconds; no separate cron service is needed. It checks the current schedule and routes before sending. After downtime it looks back up to two hours for the Monday digest and 24-hour reminders, and 15 minutes for 1-hour reminders. New attendance events may need two poll cycles for delivery. These are target times, not delivery guarantees or exactly-once messaging. Downtime, blocked channels/DMs, Discord failures and retries can delay, omit or occasionally duplicate messages. Treat the web schedule as authoritative.

## Safe smoke plan

Run the offline tests in [README](../README.md#tests) first. For a deliberate end-to-end check, use only synthetic campaigns and consenting test accounts in an isolated guild/installation. A real command, preference change, registration or active campaign can write data or send messages; do not experiment in a production channel.

- Check database migration, app health, private browser login and Discord's endpoint validation. Verify that unsigned POSTs fail and no other public path reaches the app.
- Sign in as authorized admin, assigned GM, linked player and unrelated user; check normal and direct limited-mode login. No impersonation: verify restricted access with each account's own assignments, including an admin without a player assignment. Check that limited sessions cannot access admin routes.
- Activate a test campaign with a future slot. Exercise `/out`, repeat it, explicitly edit a reason (including private), then `/in`; check web attendance and the personalized Manage Attendance response. Ensure no private reason appears in campaign/global posts or another player's view. Test a wrong channel/account rejection and a skipped date. Preview/cancel/reconfirm a skip or restore, including a stale preview rejection.
- Opt in as test GM and confirm test DM, dated links/actions and opt-out. Check global versus campaign messages at a test cutoff and reminder times, and observe a restart without immediate duplicate announcements. Do not change the production clock or replay production jobs to force notifications.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Login rejected or missing campaigns | Exact redirect and origin, actual account ID and active assignments, admin configuration, restricted mode. Log out and use normal login to leave limited mode. |
| Endpoint validation fails or commands time out | Correct app ID/public key, public DNS/TLS, POST-only routing, unchanged body/signature headers, synchronized clock and healthy migration/app. Discord requires a prompt response; do not put OAuth in front of this path. |
| Commands missing or rejected | Correct guild install scopes, run guild registration, check channel use permissions, unique active campaign route and linked account. Select an eligible future date. |
| No/late digest or reminders | Both bot settings, configured guild timezone/hour, active campaign and matching guild/channel IDs, bot channel visibility/send permissions, startup/worker health and Discord rate limits. Catch-up does not replay every missed message. |
| GM DM failed | Check assigned GM, preference/test result and recipient DM privacy settings; retry opt-in after correcting the issue. |

Inspect Compose app/migration logs privately and redact credentials, identifiers and absence details before sharing. Do not manually replay jobs or delete receipts to fix a missing message. For persistent failures, disable Discord scheduling by removing the public key and recreate the app with the interaction route closed; remove the bot token as well to disable bot lookups. Web scheduling remains available. See [rollback guidance](containers.md#upgrade-and-rollback) before restoring data.
