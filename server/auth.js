import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { HttpError, name, parse, snowflake, zone } from './input.js';
import { castConflict } from './campaigns.js';

export const token = () => randomBytes(32).toString('base64url');
export const digest = (value) => createHash('sha256').update(value).digest('hex');
const equal = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
const cookie = (req, key) =>
  req.headers.cookie
    ?.split(';')
    .map((v) => v.trim())
    .find((v) => v.startsWith(`${key}=`))
    ?.slice(key.length + 1);
const opaque = (value) => typeof value === 'string' && /^[\w-]{43}$/.test(value);
const playerPrefix = 'player.';
const actingPrefix = 'acting.';
const linkedPlayer = (discordId) => ({ discordId, retired: false, isGm: false });
const hasPlayer = async (db, actor) => Boolean(await db.castMember.findFirst({
  where: linkedPlayer(actor), select: { id: true },
}));
const sessionAge = 7 * 86400000;
const gmCampaignSelect = {
  gmId: true,
  cast: {
    where: { isGm: true, retired: false },
    orderBy: { id: 'asc' },
    select: { discordId: true, discordName: true },
  },
};
const gmCampaign = (db, id) => db.campaign.findFirst({
  where: { gmId: id },
  orderBy: { id: 'asc' },
  select: gmCampaignSelect,
});
const castName = (campaign, id) =>
  campaign?.cast.find((row) => row.discordId === id)?.discordName ?? id;
async function effectiveProfile(db, id) {
  const [account, campaign] = await Promise.all([
    db.account.findUnique({ where: { id }, select: { id: true, handle: true, timezone: true } }),
    gmCampaign(db, id),
  ]);
  if (!campaign) return null;
  return account ?? { id, handle: castName(campaign, id), timezone: 'UTC' };
}
const actingEvent = (tx, actor, actingAs, action) =>
  tx.actingEvent.create({ data: { actor, actingAs, action } });
const adminList = z
  .array(z.strictObject({ id: snowflake, handle: name(100) }))
  .min(1)
  .refine((rows) => new Set(rows.map((a) => a.id)).size === rows.length, 'Duplicate admin IDs');
export async function configFromEnv(env) {
  const origin = new URL(env.APP_ORIGIN);
  if (
    !['https:', 'http:'].includes(origin.protocol) ||
    origin.href !== `${origin.origin}/` ||
    (origin.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))
  )
    throw new Error('APP_ORIGIN must be an HTTPS origin (HTTP only on loopback)');
  const secret = env.COOKIE_SECRET;
  const clientId = parse(snowflake, env.DISCORD_CLIENT_ID);
  if (!secret || secret.length < 32 || !env.DISCORD_CLIENT_SECRET)
    throw new Error('Set COOKIE_SECRET (32+ characters) and DISCORD_CLIENT_SECRET');
  const publicKey = env.DISCORD_PUBLIC_KEY ? parse(z.string().regex(/^[0-9a-f]{64}$/i), env.DISCORD_PUBLIC_KEY) : undefined;
  const admins = parse(adminList, JSON.parse(await readFile(env.ADMINS_FILE || 'admins.json', 'utf8')));
  return {
    origin: origin.origin,
    secure: origin.protocol === 'https:',
    secret,
    clientId,
    clientSecret: env.DISCORD_CLIENT_SECRET,
    admins: new Map(admins.map((a) => [a.id, a.handle])),
    trustProxy: env.TRUST_PROXY === '1',
    botToken: env.DISCORD_BOT_TOKEN,
    ...(publicKey ? { publicKey } : {}),
  };
}

// ponytail: limits are per process; use a shared limiter before running multiple replicas.
export function rateLimit(limit, interval = 60000) {
  const buckets = new Map();
  let reset = Date.now() + interval;
  return (req, res, next) => {
    const now = Date.now();
    if (now >= reset) {
      buckets.clear();
      reset = now + interval;
    }
    const key = req.ip;
    if (!buckets.has(key) && buckets.size >= 10000) throw new HttpError(429, 'Too many requests');
    const count = (buckets.get(key) ?? 0) + 1;
    buckets.set(key, count);
    if (count > limit) {
      res.set('Retry-After', String(Math.ceil((reset - now) / 1000)));
      throw new HttpError(429, 'Too many requests');
    }
    next();
  };
}

export function auth(db, config) {
  const prefix = config.secure ? '__Host-' : '';
  const sessionKey = `${prefix}gm_session`;
  const oauthKey = `${prefix}gm_oauth`;
  const opts = { httpOnly: true, secure: config.secure, sameSite: 'lax', path: '/' };
  const callback = () => `${config.origin}/auth/callback`;
  const sign = (value) => createHmac('sha256', config.secret).update(value).digest('base64url');
  const empty = z.strictObject({});
  const canActAs = (req) => req.admin && !req.playerOnly && !req.session.actingAs;
  const invalidate = (session) => db.$transaction(async (tx) => {
    const { count } = await tx.loginSession.deleteMany({ where: { hash: session.hash } });
    if (count && session.actingAs) await actingEvent(tx, session.accountId, session.actingAs, 'invalidated');
  });
  const rotate = async (req, res, target, before) => {
    const raw = target ? `${actingPrefix}${token()}` : token();
    const csrf = token();
    const expiresAt = req.session.expiresAt;
    const actor = req.session.accountId;
    const actingAs = target ?? req.session.actingAs;
    await db.$transaction(async (tx) => {
      if (before) await before(tx);
      const { count } = await tx.loginSession.deleteMany({ where: { hash: req.session.hash } });
      if (!count) throw new HttpError(401, 'Sign in with Discord');
      await tx.loginSession.create({
        data: {
          hash: digest(raw),
          accountId: actor,
          csrf,
          expiresAt,
          chooseRole: false,
          actingAs: target,
        },
      });
      if (actingAs) await actingEvent(tx, actor, actingAs, target ? 'started' : 'stopped');
    }, { timeout: 20000, isolationLevel: 'ReadCommitted' });
    res.cookie(sessionKey, raw, { ...opts, maxAge: Math.max(0, expiresAt.getTime() - Date.now()) });
    res.sendStatus(204);
  };
  return {
    async user(req, res, next) {
      const raw = cookie(req, sessionKey);
      const normal = opaque(raw);
      const playerOnly = raw?.startsWith(playerPrefix) && opaque(raw.slice(playerPrefix.length));
      const acting = raw?.startsWith(actingPrefix) && opaque(raw.slice(actingPrefix.length));
      const session = (normal || playerOnly || acting) &&
        (await db.loginSession.findUnique({ where: { hash: digest(raw) }, include: { account: true } }));
      if (!session || Boolean(acting) !== Boolean(session.actingAs)) throw new HttpError(401, 'Sign in with Discord');
      if (session.expiresAt <= new Date()) {
        if (session.actingAs) await invalidate(session);
        throw new HttpError(401, 'Sign in with Discord');
      }
      const actingAs = session.actingAs;
      if (actingAs) {
        const profile = config.admins.has(session.accountId) ? await effectiveProfile(db, actingAs) : null;
        if (!profile) {
          await invalidate(session);
          throw new HttpError(401, 'Sign in with Discord');
        }
        req.session = { ...session, account: profile };
        req.actor = actingAs;
        req.admin = false;
        req.playerOnly = false;
      } else {
        req.session = session;
        req.actor = session.accountId;
        req.admin = normal && config.admins.has(req.actor);
      }
      if (
        !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
        (req.get('origin') !== config.origin || !equal(req.get('x-csrf-token'), session.csrf))
      )
        throw new HttpError(403, 'Invalid CSRF token or origin');
      if (!actingAs)
        req.playerOnly = Boolean(playerOnly || (normal && !req.admin && await hasPlayer(db, req.actor) &&
          !(await db.campaign.findFirst({ where: { gmId: req.actor }, select: { id: true } }))));
      next();
    },
    start(req, res) {
      const tz = zone.safeParse(req.query.tz);
      const state = token();
      const payload = Buffer.from(
        JSON.stringify({
          state, tz: tz.success ? tz.data : 'UTC', exp: Date.now() + 600000,
          player: req.query.mode === 'player',
        }),
      ).toString('base64url');
      res.cookie(oauthKey, `${payload}.${sign(payload)}`, { ...opts, maxAge: 600000 });
      const params = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: callback(),
        response_type: 'code',
        scope: 'identify',
        state,
      });
      res.redirect(`https://discord.com/oauth2/authorize?${params}`);
    },
    async callback(req, res) {
      const [payload, signature] = (cookie(req, oauthKey) || '').split('.');
      res.clearCookie(oauthKey, opts);
      if (!payload || !equal(signature, sign(payload)))
        throw new HttpError(400, 'Invalid OAuth state; sign in again');
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString());
      if (
        data.gm === true ||
        Date.now() > data.exp ||
        !equal(req.query.state, data.state) ||
        typeof req.query.code !== 'string' ||
        req.query.code.length > 512
      )
        throw new HttpError(400, 'Invalid or expired OAuth response; sign in again');
      const { tz } = data;
      const playerOnly = data.player === true;
      let profile;
      try {
        const response = await fetch('https://discord.com/api/v10/oauth2/token', {
          method: 'POST',
          signal: AbortSignal.timeout(8000),
          body: new URLSearchParams({
            client_id: config.clientId,
            client_secret: config.clientSecret,
            grant_type: 'authorization_code',
            code: req.query.code,
            redirect_uri: callback(),
          }),
          redirect: 'error',
        });
        if (!response.ok) throw new Error('Token rejected');
        const data = await response.json();
        const user = await fetch('https://discord.com/api/v10/users/@me', {
          headers: { Authorization: `Bearer ${data.access_token}` },
          redirect: 'error',
          signal: AbortSignal.timeout(8000),
        });
        if (!user.ok) throw new Error('Profile rejected');
        profile = parse(z.object({ id: snowflake, username: name(100) }), await user.json());
      } catch {
        throw new HttpError(502, 'Discord sign-in failed; try again');
      }
      const { id, username: handle } = profile;
      const admin = config.admins.has(id);
      const existing = cookie(req, sessionKey);
      const existingHash = existing ? digest(existing) : '';
      const raw = await db.$transaction(async (tx) => {
        // Use the same campaign locks as roster writes, in ID order before reading the cast.
        const campaigns = await tx.$queryRaw`SELECT id, "gmId" FROM "Campaign" WHERE "gmId" = ${id} OR id IN (SELECT "campaignId" FROM "CastMember" WHERE "discordId" = ${id} AND NOT retired AND NOT "isGm") ORDER BY id FOR UPDATE`;
        const gmCampaigns = campaigns.filter((c) => c.gmId === id);
        const player = await hasPlayer(tx, id);
        if (!admin && !(playerOnly ? player : gmCampaigns.length || player))
          throw new HttpError(403, 'No campaign assignment');
        const prefixed = playerOnly || (!admin && !gmCampaigns.length) ? playerPrefix : '';
        const raw = prefixed + token();
        await tx.account.upsert({ where: { id }, create: { id, handle, timezone: tz }, update: { handle } });
        for (const { id: campaignId } of playerOnly ? [] : gmCampaigns) {
          const gm = await tx.castMember.findFirst({
            where: { campaignId, discordId: id, isGm: true, retired: false },
          });
          if (!gm || gm.discordName === handle) continue;
          if (await castConflict(tx, campaignId, { discordName: handle }, gm.id)) continue;
          await tx.castMember.update({
            where: { id: gm.id },
            data: { discordName: handle, ...(gm.realName === gm.discordName ? { realName: handle } : {}) },
          });
        }
        const now = new Date();
        const removed = await tx.$queryRaw`
          DELETE FROM "LoginSession"
          WHERE "expiresAt" <= ${now} OR "hash" = ${existingHash}
          RETURNING "hash", "accountId", "actingAs"
        `;
        const events = removed.flatMap((row) => row.actingAs ? [{
          actor: row.accountId,
          actingAs: row.actingAs,
          action: row.hash === existingHash ? 'replaced' : 'invalidated',
        }] : []);
        if (events.length) await tx.actingEvent.createMany({ data: events });
        await tx.loginSession.create({
          data: {
            hash: digest(raw),
            accountId: id,
            csrf: token(),
            expiresAt: new Date(Date.now() + sessionAge),
            chooseRole: admin && !playerOnly,
          },
        });
        return raw;
      }, { timeout: 20000, isolationLevel: 'ReadCommitted' });
      res.cookie(sessionKey, raw, { ...opts, maxAge: sessionAge });
      res.redirect('/');
    },
    async logout(req, res) {
      await db.$transaction(async (tx) => {
        const { count } = await tx.loginSession.deleteMany({ where: { hash: req.session.hash } });
        if (count && req.session.actingAs)
          await actingEvent(tx, req.session.accountId, req.session.actingAs, 'logout');
      });
      res.clearCookie(sessionKey, opts).sendStatus(204);
    },
    async actAsList(req, res) {
      if (!canActAs(req)) throw new HttpError(403, 'Superadmin access required');
      const campaigns = await db.campaign.findMany({
        orderBy: { id: 'asc' },
        select: gmCampaignSelect,
      });
      const counts = new Map();
      const handles = new Map();
      for (const c of campaigns) {
        counts.set(c.gmId, (counts.get(c.gmId) ?? 0) + 1);
        if (!handles.has(c.gmId)) handles.set(c.gmId, castName(c, c.gmId));
      }
      const accounts = await db.account.findMany({
        where: { id: { in: [...counts.keys()] } },
        select: { id: true, handle: true },
      });
      const accountHandles = new Map(accounts.map((a) => [a.id, a.handle]));
      res.json(
        [...counts]
          .map(([id, count]) => ({ id, handle: accountHandles.get(id) || handles.get(id) || id, count }))
          .sort((a, b) => a.handle.localeCompare(b.handle) || a.id.localeCompare(b.id)),
      );
    },
    async actAsStart(req, res) {
      if (!canActAs(req)) throw new HttpError(403, 'Superadmin access required');
      const { gmId } = parse(z.strictObject({ gmId: snowflake }), req.body);
      await rotate(req, res, gmId, async (tx) => {
        if (!(await tx.campaign.findFirst({ where: { gmId }, select: { id: true } })))
          throw new HttpError(404, 'GM assignment not found');
      });
    },
    async actAsStop(req, res) {
      if (!req.session.actingAs) throw new HttpError(403, 'Not acting as a GM');
      parse(empty, req.body);
      await rotate(req, res, null);
    },
    async actAsContinue(req, res) {
      if (!canActAs(req)) throw new HttpError(403, 'Superadmin access required');
      parse(empty, req.body);
      await db.loginSession.updateMany({ where: { hash: req.session.hash }, data: { chooseRole: false } });
      res.sendStatus(204);
    },
  };
}
