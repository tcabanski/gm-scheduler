# GM Scheduler containers

Supply `POSTGRES_PASSWORD`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `COOKIE_SECRET` (a separate random value of at least 32 characters), and `APP_ORIGIN` in the Compose environment. `DISCORD_BOT_TOKEN` and `DISCORD_PUBLIC_KEY` are optional; supply both from the same Discord application to enable scheduling delivery and interactions. See [Discord setup](discord.md). Use a random URL-safe database password (for example, generate 32 random bytes as hex with `openssl rand -hex 32` in a private session). Compose uses the same password for PostgreSQL and the app and migration `DATABASE_URL`; it does not URL-encode the password. Keep secrets out of Git, build inputs, and logs. Use `docker compose config --quiet` to validate without printing interpolated credentials. Runtime environment variables remain visible to users with Docker access.

Place `admins.json` beside `compose.yaml` and make it readable by the container's `node` user. It is mounted read-only at `/app/admins.json` and is not included in the build context. Keep other secret files outside the allowed source paths.

PostgreSQL listens only on the Compose network and stores its UTC-configured database in the `pgdata` volume mounted at `/var/lib/postgresql` (PostgreSQL 18 layout). `POSTGRES_PASSWORD` initializes a new volume; changing it in the environment does not rotate an existing database role password.

After PostgreSQL is healthy, `migrate` runs `npm run db:deploy` once. The app starts only if migration succeeds and serves the Vite build on `127.0.0.1:3000`, with `/healthz` used for health checks. Set `APP_ORIGIN` to the HTTPS origin authorized browser clients use, with `/auth/callback` registered on that origin in Discord. This origin may be private (e.g. VPN-only). Set `TRUST_PROXY=1` only behind a single trusted reverse proxy that replaces forwarding headers. Plain HTTP is for local testing on loopback only. Do not expose the app port, database or admin/internal APIs to the public Internet just to support Discord.

For interactive Discord use, separately route publicly reachable HTTPS **POST `/discord/interactions`** to the app. Preserve the original request body bytes and Discord signature headers; do not route other paths or methods through that public endpoint. See [Discord setup](discord.md#public-interaction-endpoint).

## Upgrade and rollback

1. Schedule downtime and stop the app (`docker compose stop app`) to stop scheduler writes and delivery. Take a protected PostgreSQL backup (including existing schedules and queued jobs) and verify that it is restorable. Retain the previous app image/version and runtime configuration securely.
2. With the app stopped, select the new version and configure the optional Discord settings. Validate Compose without printing secrets, rebuild the app and migration images and force a fresh migration container:

   ```sh
   docker compose config --quiet
   docker compose build
   docker compose up -d db
   docker compose up -d --force-recreate migrate
   ```

   Wait for migration to exit successfully. Inspect `docker compose ps -a` and, if needed, `docker compose logs migrate` privately. Do not start the app on a failed or incomplete migration. The checked-in Prisma migration adds attendance, guild configuration, preferences, delivery jobs and interaction receipts to the existing database; do not reset or push the schema manually.
3. Start with `docker compose up -d app` and check `docker compose ps -a` for a healthy database, exited-successful migration and healthy app. Use the authorized browser origin for login and the [safe smoke plan](discord.md#safe-smoke-plan). If Discord delivery is configured, polling starts at app startup and may process due work; use a test installation first. Keep one app instance.

For rollback, stop the app first. Disable Discord delivery and the public interaction route if troubleshooting a Discord-only issue; web attendance remains usable without the bot. Otherwise prefer fixing forward. Do not assume an older image is schema-compatible or that redeploying it reverses a migration. Restore the verified pre-upgrade backup and previous version/configuration together if a database rollback is needed; reconcile writes after the backup before reopening. Database restoration cannot unsend Discord messages, and replay of restored job state can cause duplicates. Keep delivery disabled until reconciled. Never use `docker compose down -v` as an upgrade or rollback step.
