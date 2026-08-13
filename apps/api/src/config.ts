import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const bool = (v: string | undefined, def: boolean) =>
  v === undefined ? def : v === 'true' || v === '1';

// apps/api/src → repo root
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Database connection, resolved strictly from the environment.
 *
 * There is deliberately NO fallback URL. A default here meant the process could
 * start cleanly against a database nobody intended — which is exactly what
 * happened: `.env` pointed at MySQL, the default pointed at Postgres, and both
 * held real-looking data, so "it works" and "it is reading the right rows" came
 * apart silently. Failing loudly at boot is the only honest option.
 */
type DbProvider = 'postgres' | 'mysql';
const SCHEME_PROVIDER: Record<string, DbProvider> = {
  postgres: 'postgres', postgresql: 'postgres', mysql: 'mysql', mariadb: 'mysql',
};

function resolveDb() {
  let url = (process.env.DATABASE_URL ?? '').trim();
  const declared = (process.env.DB_PROVIDER ?? '').trim().toLowerCase();
  const setup = (process.env.DB_SETUP ?? '').trim().toLowerCase() || 'docker';

  // No DATABASE_URL → fall back to the bundled docker Postgres, but say so LOUDLY
  // so the operator always knows which database they are on and can point it at
  // their own server (set DATABASE_URL in apps/api/.env). A silent guess would be
  // the invisible trap this whole module warns about — the loud log is the guard.
  const DOCKER_FALLBACK = 'postgres://praxis:praxis@localhost:5432/praxis';
  if (!url) {
    url = DOCKER_FALLBACK;
    console.warn(
      '[db] DATABASE_URL is not set — falling back to the bundled docker Postgres:\n'
      + `      ${DOCKER_FALLBACK}\n`
      + '      Start it with:  docker compose --profile all-in-one up -d db\n'
      + '      To use your own database, set DATABASE_URL in apps/api/.env (e.g. mysql://user:pass@host:3306/db).',
    );
  }
  const scheme = /^([a-z]+):\/\//i.exec(url)?.[1]?.toLowerCase() ?? '';
  const fromUrl = SCHEME_PROVIDER[scheme];
  if (!fromUrl) {
    throw new Error(
      `DATABASE_URL has an unsupported scheme "${scheme || url.slice(0, 12)}".\n`
      + '  Expected postgres://… or mysql://….\n',
    );
  }
  // If the operator states a provider, it must agree with the URL. Disagreement
  // is always a mistake, and a silent winner would be another invisible trap.
  if (declared) {
    const norm = SCHEME_PROVIDER[declared];
    if (!norm) throw new Error(`DB_PROVIDER="${declared}" is not recognised. Use "postgres" or "mysql".`);
    if (norm !== fromUrl) {
      throw new Error(
        `DB_PROVIDER=${declared} contradicts DATABASE_URL, which is a ${fromUrl} URL.\n`
        + '  Fix one of them — refusing to pick a winner on your behalf.\n',
      );
    }
  }
  if (setup !== 'docker' && setup !== 'local') {
    throw new Error(`DB_SETUP="${setup}" is not recognised. Use "docker" or "local".`);
  }
  return { url, provider: fromUrl, setup: setup as 'docker' | 'local' };
}

/** Password-free view of the connection, for logs and the Settings screen. */
function describeDb(url: string, provider: DbProvider) {
  try {
    const u = new URL(url);
    return {
      dialect: provider,
      host: u.hostname || 'localhost',
      port: u.port || (provider === 'mysql' ? '3306' : '5432'),
      database: u.pathname.replace(/^\//, '') || '(default)',
      user: u.username || '',
      // e.g. "mysql · DashUser@localhost:3306/UltDashboard"
      summary: `${provider} · ${u.username ? u.username + '@' : ''}${u.hostname || 'localhost'}:${u.port || (provider === 'mysql' ? '3306' : '5432')}/${u.pathname.replace(/^\//, '') || '(default)'}`,
    };
  } catch {
    return { dialect: provider, host: 'localhost', port: '', database: '', user: '', summary: provider };
  }
}

const db = resolveDb();

/** Central config — every knob is env-driven so deployment profiles just change env. */
export const config = {
  // ── Server / deployment ──
  port: Number(process.env.PORT ?? 4000),
  host: process.env.HOST ?? '0.0.0.0',
  deploymentProfile: process.env.DEPLOYMENT_PROFILE ?? 'all-in-one',
  // Resolved above from DATABASE_URL, or the bundled docker Postgres as a
  // clearly-logged fallback when it is unset.
  databaseUrl: db.url,
  db,
  // A password-free descriptor of the active database, safe to show in the UI so
  // the operator always knows exactly which server/db they are connected to.
  dbInfo: describeDb(db.url, db.provider),

  // ── Auth ──
  // 'demo' = single-user, no login required (auto-connects DEMO_HANDLE). 'multi' = accounts.
  authMode: (process.env.AUTH_MODE ?? 'demo') as 'demo' | 'multi',
  jwtSecret: process.env.JWT_SECRET ?? 'dev-insecure-change-me',
  encryptionPepper: process.env.ENCRYPTION_PEPPER ?? 'dev-pepper-change-me',

  // ── Single-user convenience ──
  codeforcesHandle: process.env.CODEFORCES_HANDLE ?? 'tourist',
  demoPlatforms: (process.env.DEMO_PLATFORMS ?? 'codeforces:tourist')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // Optional Tier-3 session cookies (unlock full history + code). Paste in Settings or set here.
  cookies: {
    leetcode: process.env.LEETCODE_SESSION ?? '',
    gfg: process.env.GFG_COOKIE ?? '',
    codeforces: process.env.CF_COOKIE ?? '',
  } as Record<string, string>,
  syncCount: Number(process.env.SYNC_COUNT ?? 500),        // quick initial sync
  deepSyncMax: Number(process.env.DEEP_SYNC_MAX ?? 50000), // background full backfill cap
  autoSync: bool(process.env.AUTO_SYNC, true),
  backfillEnabled: bool(process.env.BACKFILL_ENABLED, true),

  // ── Scheduler ──
  syncEveryMin: Number(process.env.SYNC_EVERY_MIN ?? 30),
  contestSyncEveryMin: Number(process.env.CONTEST_SYNC_EVERY_MIN ?? 60),
  schedulerEnabled: bool(process.env.SCHEDULER_ENABLED, true),

  // ── AI provider (swappable) ──
  ai: {
    provider: (process.env.AI_PROVIDER ?? 'heuristic') as
      | 'anthropic'
      | 'ollama'
      | 'openai-compatible'
      | 'heuristic',
    model: process.env.AI_MODEL ?? 'claude-fable-5',
    // Model used for heavy generation (content/labs); can differ from chat model.
    genModel: process.env.AI_GEN_MODEL ?? process.env.AI_MODEL ?? 'claude-fable-5',
    // Cheap/fast model for tiny tasks (classification, one-line notes). Defaults to the chat
    // model. Per-role model ids mean swapping to bigger models later is an env-only change.
    fastModel: process.env.AI_FAST_MODEL ?? process.env.AI_MODEL ?? 'claude-fable-5',
    endpoint: process.env.AI_ENDPOINT ?? 'http://localhost:11434',
    anthropicKey: process.env.ANTHROPIC_API_KEY ?? '',
    apiKey: process.env.AI_API_KEY ?? '',
    privacy: (process.env.AI_PRIVACY ?? 'off') as 'off' | 'local-only',
    dailyTokenBudget: Number(process.env.AI_DAILY_TOKEN_BUDGET ?? 0),
    // Embeddings (local nomic via Ollama by default) — independent of the chat provider.
    embedEnabled: (process.env.AI_EMBED_ENABLED ?? 'true') === 'true',
    embedEndpoint: process.env.AI_EMBED_ENDPOINT ?? process.env.AI_ENDPOINT ?? 'http://localhost:11434',
    embedModel: process.env.AI_EMBED_MODEL ?? 'nomic-embed-text',
    embedDim: Number(process.env.AI_EMBED_DIM ?? 768),
    genTimeoutMs: Number(process.env.AI_GEN_TIMEOUT_MS ?? 300000),
    /**
     * Deadline for INTERACTIVE calls (mentor hint/follow-up, interviewer turn, Ask, Explain-Back)
     * where a human is watching a spinner. Generation jobs run in the background and may take
     * minutes, but a chat turn that inherited that 300 s budget looked exactly like a hang — so
     * the two deadlines are separate.
     *
     * 240 s, not the 90 s this used to be. 90 s was set against a *short* reply and it silently
     * broke Ask once Ask started producing complete answers. Measured on the dev box (RTX 4060
     * 8 GB, qwen3.5:9b — an 8.8 GB model, so 2.5 GB spills to CPU and it runs at ~21 tok/s):
     *
     *   warm model, idle machine                    62 s
     *   cold model (load 8.8 GB from disk first)    71 s
     *   warm model, background sync running         92 s → TIMED OUT at 90 s
     *   cold model, RAM exhausted and swapping     148 s → would ALSO have timed out
     *
     * A grounded "difference between TCP and UDP" answer is ~1000 tokens; at 21 tok/s that is 47 s
     * of generation before any load or contention, so the old ceiling sat *inside* the normal
     * operating range and Ask failed intermittently — returning "The AI is momentarily unavailable"
     * on a perfectly healthy provider. This is a deadline for a hung provider, not a target
     * latency: cloud providers finish in a few seconds and never approach it, and a local model
     * that has not answered in four minutes really is wedged.
     */
    chatTimeoutMs: Number(process.env.AI_CHAT_TIMEOUT_MS ?? 240000),
    /**
     * Let reasoning models emit their chain-of-thought. OFF by default: Ollama budgets thinking
     * and the visible answer against the SAME num_predict, so at conversational token caps the
     * think block ate the entire budget and the user got an empty reply. Turn on only with a
     * large model and generous maxTokens.
     */
    thinking: bool(process.env.AI_THINKING, false),
  },

  // ── Notifications ──
  // These identify the SERVER's shared credentials (one bot, one mail relay) and belong in
  // env. Everything per-user — chat id, address, channels, lead times, devices — lives in
  // the database and is set through the API, never here.
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN ?? '',
  smtpUrl: process.env.SMTP_URL ?? '',
  notifyFrom: process.env.NOTIFY_FROM ?? 'praxis@localhost',

  // ── Mobile push ──
  push: {
    // Firebase Cloud Messaging HTTP v1. Both must be set for FCM to be usable.
    fcmProjectId: process.env.FCM_PROJECT_ID ?? '',
    // Either the service-account JSON itself, or a path to the key file.
    fcmServiceAccount: process.env.FCM_SERVICE_ACCOUNT ?? '',
    // Expo's push service needs no credentials, so it is on by default — it is the
    // fallback that actually delivers to an Expo-managed build with no Firebase setup.
    expoEnabled: bool(process.env.EXPO_PUSH_ENABLED, true),
  },

  // ── Labs ──
  labOrchestratorUrl: process.env.LAB_ORCHESTRATOR_URL ?? 'http://localhost:9000',
  labDefaultTtlMin: Number(process.env.LAB_DEFAULT_TTL_MIN ?? 120),

  // ── Figures (server-side LaTeX/TikZ → SVG) ──
  figures: {
    // Content-addressed SVG cache. Under data/, which is already gitignored.
    dir: process.env.FIGURES_DIR ?? join(repoRoot, 'data', 'figures'),
    timeoutMs: Number(process.env.FIGURES_TIMEOUT_MS ?? 10000), // hard per-compile kill
    maxSourceBytes: Number(process.env.FIGURES_MAX_SOURCE ?? 20 * 1024),
    maxSvgBytes: Number(process.env.FIGURES_MAX_SVG ?? 4 * 1024 * 1024),
    concurrency: Number(process.env.FIGURES_CONCURRENCY ?? 2), // simultaneous LaTeX runs
    maxQueue: Number(process.env.FIGURES_MAX_QUEUE ?? 16),     // shed load past this
    // Opt-in warm pass over content/tracks/*.json ```tikz fences. Off by default so it
    // never slows a normal boot.
    prewarm: bool(process.env.FIGURES_PREWARM, false),
  },

  // ── Contests (CLIST aggregator — many platforms in one feed) ──
  clist: {
    enabled: (process.env.CLIST_ENABLED ?? 'true') === 'true',
    username: process.env.CLIST_USERNAME ?? '',
    apiKey: process.env.CLIST_API_KEY ?? '',
  },
};

export type Config = typeof config;
