# GM Scheduler containers

Supply `POSTGRES_PASSWORD`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `COOKIE_SECRET` (a separate random value of at least 32 characters), and `APP_ORIGIN` in the Compose environment. `DISCORD_BOT_TOKEN` is optional. Use a random URL-safe database password (for example, generate 32 random bytes as hex with `openssl rand -hex 32` in a private session). Compose uses the same password for PostgreSQL and the app and migration `DATABASE_URL`; it does not URL-encode the password. Keep secrets out of Git, build inputs, and logs. Use `docker compose config --quiet` to validate without printing interpolated credentials. Runtime environment variables remain visible to users with Docker access.

Place `admins.json` beside `compose.yaml` and make it readable by the container's `node` user. It is mounted read-only at `/app/admins.json` and is not included in the build context. Keep other secret files outside the allowed source paths.

PostgreSQL listens only on the Compose network and stores its UTC-configured database in the `pgdata` volume mounted at `/var/lib/postgresql` (PostgreSQL 18 layout). `POSTGRES_PASSWORD` initializes a new volume; changing it in the environment does not rotate an existing database role password.

After PostgreSQL is healthy, `migrate` runs `npm run db:deploy` once. The app starts only if migration succeeds and serves the Vite build on `127.0.0.1:3000`, with `/healthz` used for health checks. Set `APP_ORIGIN` to the HTTPS origin clients use, with `/auth/callback` registered on that origin in Discord. Set `TRUST_PROXY=1` only behind a single trusted reverse proxy that replaces forwarding headers. Plain HTTP is for local testing on loopback only.
