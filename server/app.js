import express from 'express';
import { resolve } from 'node:path';
import { auth, digest, rateLimit } from './auth.js';
import { campaignRoutes, campaignTx, fail } from './campaigns.js';
import { reconcile } from './schedule.js';
import { adminRoutes, workflowRoutes } from './workflows.js';
import { HttpError, parse, zone } from './input.js';
import { z } from 'zod';
import { mountInteractions } from './interactions.js';
import { discordUiRoutes } from './discord-ui.js';
import { notesRoutes } from './notes.js';

export function makeApp(db, config, { staticDir = 'dist' } = {}) {
  const app = express();
  if (config.trustProxy) app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.disable('etag');
  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    if (config.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
    next();
  });
  app.get('/healthz', async (req, res) => {
    try {
      await db.$queryRaw`SELECT 1`;
    } catch {
      return res.status(503).json({ ok: false });
    }
    res.json({ ok: true });
  });
  mountInteractions(app, db, config);
  app.use(['/auth', '/api'], rateLimit(300), express.json({ limit: '32kb' }));
  app.use(['/auth/login', '/auth/callback'], rateLimit(20));
  const login = auth(db, config);
  const sendIndex = (req, res) => res.sendFile('index.html', { root: resolve(staticDir) });
  app.get('/auth/login', (req, res) => {
    if (staticDir && req.get('Sec-Fetch-Mode') === 'navigate' && req.query.tz === undefined)
      return sendIndex(req, res);
    return login.start(req, res);
  });
  app.get('/auth/callback', login.callback);
  const v1 = express.Router();
  workflowRoutes(v1, db);
  notesRoutes(v1, db, config);
  app.use('/api/v1', v1);
  const ui = express.Router();
  ui.use(login.user);
  ui.get('/me', (req, res) =>
    res.json({
      ...req.session.account,
      csrf: req.session.csrf,
      admin: req.admin,
      playerOnly: req.playerOnly,
      ...(req.admin && req.session.chooseRole ? { chooseRole: true } : {}),
      ...(req.session.actingAs
        ? { actingAs: true, actingScope: digest('draft:' + req.session.hash) }
        : {}),
      ...(req.admin
        ? { adminHandle: config.admins.get(req.actor), botLookup: Boolean(config.botToken) }
        : {}),
    }),
  );
  ui.patch('/me', async (req, res) => {
    const data = parse(z.strictObject({ timezone: zone }), req.body);
    const actor = req.session.accountId;
    res.json(
      await db.$transaction(async (tx) => {
        const account = await tx.account.upsert({
          where: { id: req.actor },
          create: { id: req.actor, handle: req.session.account.handle, timezone: data.timezone },
          update: data,
        });
        if (req.session.actingAs)
          await tx.actingEvent.create({
            data: { actor, actingAs: req.session.actingAs, action: 'profile.updated' },
          });
        return account;
      }),
    );
  });
  ui.post('/logout', login.logout);
  ui.get('/act-as', login.actAsList);
  ui.post('/act-as', login.actAsStart);
  ui.post('/act-as/stop', login.actAsStop);
  ui.post('/act-as/continue', login.actAsContinue);
  discordUiRoutes(ui, db, config);
  ui.use('/campaigns', (req, res, next) => {
    if (req.playerOnly) fail(403, 'GM access required');
    next();
  });
  campaignRoutes(ui, db);
  adminRoutes(ui, db, config);
  app.use('/api/ui', ui);
  app.use(['/api', '/auth'], (req, res) => fail(404, 'Route not found'));
  if (staticDir) {
    app.use(express.static(resolve(staticDir), { cacheControl: false }));
    app.get(['/', '/campaigns/:id', '/admin/keys', '/admin/processing', '/admin/calendar', '/admin/discord', '/attendance'], sendIndex);
  }
  app.use((req, res) => fail(404, 'Page not found'));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Payload too large' });
    if (err.code === 'P2002') return res.status(409).json({ error: 'A conflicting record already exists' });
    if (err instanceof URIError) return res.status(400).json({ error: 'Invalid URL encoding' });
    console.error('Request failed:', err.code || err.name);
    res.status(500).json({ error: 'Unexpected server error' });
  });
  return app;
}

export async function extendAll(db) {
  const rows = await db.campaign.findMany({ where: { status: { not: 'ended' } }, select: { id: true } });
  for (const { id } of rows) {
    try {
      await campaignTx(
        db,
        id,
        () => true,
        (tx, c, now) => c.status !== 'ended' && reconcile(tx, c, now),
      );
    } catch (err) {
      console.error(`Schedule extension failed for ${id}:`, err.code || err.name);
    }
  }
}
