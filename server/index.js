import { PrismaClient } from '@prisma/client';
import { configFromEnv } from './auth.js';
import { extendAll, makeApp } from './app.js';
import { startDelivery } from './delivery.js';

if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL');
const config = await configFromEnv(process.env);
const db = new PrismaClient();
await db.$connect();
await extendAll(db);
const stopDelivery = startDelivery(db, config);
const server = makeApp(db, config).listen(
  Number(process.env.PORT || 3000),
  process.env.HOST || '127.0.0.1',
  () => console.log('GM Scheduler ready'),
);
const timer = setInterval(
  () => extendAll(db).catch((err) => console.error('Schedule extension failed:', err.code || err.name)),
  3600000,
);
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => {
    clearInterval(timer);
    server.close(async () => {
      await stopDelivery();
      await db.$disconnect();
    });
  });
