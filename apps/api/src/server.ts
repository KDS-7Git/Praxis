import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyCors from '@fastify/cors';
import { config } from './config.js';
import { migrate, waitForDb, query } from './db.js';
import { ensureDemoUser } from './users/service.js';
import { setDemoUserId } from './auth/service.js';
import { syncUser } from './tracker/sync.js';
import { authRoutes } from './auth/routes.js';
import { userRoutes } from './users/routes.js';
import { trackerRoutes } from './tracker/routes.js';
import { contestRoutes } from './contests/routes.js';
import { aiRoutes } from './ai/routes.js';
import { generationRoutes } from './ai/gen-routes.js';
import { learnRoutes } from './learn/routes.js';
import { cyberRoutes } from './cyber/routes.js';
import { codeRoutes } from './code/routes.js';
import { practiceRoutes } from './practice/routes.js';
import { figureRoutes } from './figures/routes.js';
import { notifyRoutes } from './notify/routes.js';
import { probeToolchain, toolchainSync } from './figures/render.js';
import { settingsRoutes } from './settings.js';
import { seedContent } from './learn/service.js';
import { seedLabs } from './cyber/service.js';
import { seedPracticeAndResources } from './practice/service.js';
import { kickWorker, resetRunningJobs } from './ai/generation.js';
import { refreshRuntimeAi } from './ai/provider.js';
import { startScheduler } from './scheduler.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = Fastify({ logger: true, bodyLimit: 2 * 1024 * 1024, trustProxy: true });

await app.register(fastifyCors, { origin: true });

// Security headers on every response (defence-in-depth).
app.addHook('onSend', async (_req, reply, payload) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'SAMEORIGIN');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  return payload;
});

app.register(fastifyStatic, { root: join(__dirname, '../../web'), prefix: '/' });

app.setErrorHandler((err, _req, reply) => {
  app.log.error(err);
  const code = (err as any).statusCode ?? 500;
  reply.code(code >= 400 && code < 600 ? code : 500).send({ error: code >= 500 ? 'Internal error' : err.message });
});

app.get('/api/health', async () => ({
  ok: true, profile: config.deploymentProfile, authMode: config.authMode,
  figures: { available: toolchainSync().available },
  // Which database this instance is actually on (no password) — so the operator
  // is never guessing. `dialect` kept for backward compatibility with the UI.
  dialect: config.dbInfo.dialect,
  db: config.dbInfo,
}));

await app.register(authRoutes);
await app.register(userRoutes);
await app.register(trackerRoutes);
await app.register(contestRoutes);
await app.register(aiRoutes);
await app.register(generationRoutes);
await app.register(learnRoutes);
await app.register(cyberRoutes);
await app.register(codeRoutes);
await app.register(practiceRoutes);
await app.register(figureRoutes);
await app.register(notifyRoutes);
await app.register(settingsRoutes);

async function main() {
  await waitForDb();
  await migrate();
  // Load any settings-driven AI provider/model/endpoint overrides into the sync cache before we
  // start serving, so the very first AI call honours what's stored (not just the boot-time env).
  await refreshRuntimeAi();
  await seedContent((m) => app.log.info(`[learn] ${m}`));
  await seedLabs((m) => app.log.info(`[cyber] ${m}`));
  await seedPracticeAndResources((m) => app.log.info(`[practice] ${m}`));

  if (config.authMode === 'demo') {
    const demoId = await ensureDemoUser();
    setDemoUserId(demoId);
    if (config.autoSync) {
      const { rows } = await query<{ n: number }>('select count(*) as n from submissions where user_id=$1', [demoId]);
      if (Number(rows[0].n) === 0) {
        app.log.info('No data yet — auto-syncing demo user…');
        syncUser(demoId, config.syncCount)
          .then((s) => app.log.info({ s }, 'auto-sync complete'))
          .catch((e) => app.log.error({ e: String(e) }, 'auto-sync failed'));
      }
    }
  }

  // Detect the LaTeX toolchain once. A box without TeX must still boot — the figure
  // routes then answer `unavailable: true` and the client falls back to a code block.
  const fig = await probeToolchain();
  app.log[fig.available ? 'info' : 'warn'](`[figures] ${fig.detail}`);
  if (config.figures.prewarm)
    prewarmFiguresLazy().catch((e) => app.log.warn(`[figures] prewarm failed: ${e}`));

  await resetRunningJobs(); // requeue jobs left 'running' by a prior crash
  kickWorker(); // resume any queued generation jobs
  // Deep-backfill full submission history in the background (rate-limit-safe, resumable).
  // A swallowed rejection here hid the fact that the deep pass aborted on its very first
  // query for months. Log it — the job also records its outcome (see getBackfillStatus).
  import('./tracker/backfill.js').then(({ runBackfill }) =>
    runBackfill((m) => app.log.info(`[backfill] ${m}`))
      .catch((e) => app.log.error(`[backfill] pass failed: ${e}`)));
  // Background, non-blocking: seed authored code exercises (derives expected via sandbox)
  // and warm the semantic-search index.
  import('./code/seed.js').then(({ seedCodeExercises }) =>
    seedCodeExercises((m) => app.log.info(`[code] ${m}`)).catch(() => {}));
  import('./ai/embeddings.js').then(({ backfillEmbeddings }) =>
    backfillEmbeddings(200).then((r) => r.embedded && app.log.info(`[embed] warmed ${r.embedded} items`)).catch(() => {}));
  // Populate the upcoming-contest feed right away so the Contests page isn't empty
  // until the first hourly cron / manual sync (contests were previously only refreshed
  // on sync or at :07 past the hour, so a fresh boot showed nothing).
  import('./tracker/sync.js').then(({ refreshContests }) =>
    refreshContests().then((n) => app.log.info(`[contests] startup refresh: ${n} contests`)).catch((e) => app.log.warn(`[contests] startup refresh failed: ${e}`)));
  // One-shot, self-limiting repair: rebuild any mastery row still keyed on a raw platform tag
  // (case-split / aliased duplicates written before mastery was canonicalised).
  import('./tracker/sync.js').then(({ repairMastery }) =>
    repairMastery((m) => app.log.info(`[mastery] ${m}`)).catch(() => {}));
  startScheduler((m) => app.log.info(`[scheduler] ${m}`));
  await app.listen({ port: config.port, host: config.host });
  app.log.info(`Praxis on http://localhost:${config.port} (profile=${config.deploymentProfile}, auth=${config.authMode})`);
}

// Dynamic so the prewarm module (and its content scan) is never loaded unless enabled.
const prewarmFiguresLazy = () =>
  import('./figures/prewarm.js').then(({ prewarmFigures }) => prewarmFigures((m) => app.log.info(`[figures] ${m}`)));

main().catch((err) => { app.log.error(err); process.exit(1); });
