import type { FastifyInstance } from 'fastify';
import { requireUser, rateLimited } from '../http.js';
import { providerStatus } from './provider.js';
import { askLibrary } from './ask.js';
import { explainBack } from './explain.js';
import { getSettings } from '../settings.js';
import { getLearnerProfile, generateHint, followUpHint, getMentorHistory, saveMentorExchange, deleteMentorExchange, getSuggestions, getRevisions, reviewRevision, eligiblePlatforms } from './mentor.js';
import { SUGGESTABLE_PLATFORMS, gfgKnownCompanies } from './problemsets.js';
import { COMPANY_PROFILES, COMPANY_NAMES, canonicalCompany, companyCoverage } from './companies.js';
import { getCoverage } from './topics.js';
import { getDailyPlan, getPlanProgress, setPlanProgress, PLAN_DATE_RE } from './plan.js';
import { getRoadmap, getPostmortem, getRoadmapHistory, getDayDetail, getActuals, MONTH_RE } from './roadmap.js';
import { getTopicDecay, getTopicDecayReport } from './decay.js';
import { startInterview, interviewTurn, evaluateInterview } from './interview.js';
import { initialState } from './interview-phase.js';
import { clampLevel } from './mentor.js';
import { listConversations, createConversation, renameConversation, deleteConversation, getMessages, sendMessage, retryLast } from './chat.js';

export async function aiRoutes(app: FastifyInstance) {
  app.get('/api/ai/status', async () => providerStatus());

  // Canonical DSA/CP topic coverage: strong / learning / weak / never-touched.
  app.get('/api/coverage', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getCoverage(uid);
  });

  // Cross-platform pattern transfer: same-topic unsolved problems on another platform.
  app.get('/api/coverage/transfer', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const { getPatternTransfer } = await import('./transfer.js');
    return getPatternTransfer(uid);
  });

  // Per-canonical-topic decay: what the user is quietly losing, most-decayed first.
  app.get('/api/decay', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return { topics: await getTopicDecay(uid) };
  });

  // Same signal under the coverage namespace, with the full report shape
  // ({ decaying, steady, counts, methodology }) — decay is a coverage dimension.
  app.get('/api/coverage/decay', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getTopicDecayReport(uid);
  });

  // Today's plan: focus topic + problems to solve + revisions due + reading + a drill.
  // `?date=YYYY-MM-DD` inspects an earlier day (its ticks, and what was actually solved).
  app.get('/api/plan', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const date = (req.query as any)?.date;
    if (date && !PLAN_DATE_RE.test(String(date))) return reply.code(400).send({ error: 'date must be YYYY-MM-DD' });
    return getDailyPlan(uid, date ? String(date) : undefined);
  });

  // Server-side daily-plan completion (replaces index-keyed browser localStorage).
  app.get('/api/plan/progress', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const date = (req.query as any)?.date;
    if (date && !PLAN_DATE_RE.test(String(date))) return reply.code(400).send({ error: 'date must be YYYY-MM-DD' });
    const d = date ? String(date) : new Date().toISOString().slice(0, 10);
    return { date: d, progress: await getPlanProgress(uid, d) };
  });
  app.post('/api/plan/progress', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'plan-progress', 120, 60000)) return;
    const b = (req.body ?? {}) as { date?: string; itemKey?: string; done?: boolean };
    if (!b.itemKey) return reply.code(400).send({ error: 'itemKey is required' });
    if (b.date && !PLAN_DATE_RE.test(String(b.date))) return reply.code(400).send({ error: 'date must be YYYY-MM-DD' });
    const d = b.date ? String(b.date) : new Date().toISOString().slice(0, 10);
    return setPlanProgress(uid, d, String(b.itemKey), b.done !== false);
  });
  // Tick one plan item. Same operation as POST /api/plan/progress, accepting `key` as well as
  // `itemKey` so either spelling of the stable item key works.
  app.post('/api/plan/item', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'plan-progress', 120, 60000)) return;
    const b = (req.body ?? {}) as { date?: string; key?: string; itemKey?: string; done?: boolean };
    const key = b.key ?? b.itemKey;
    if (!key) return reply.code(400).send({ error: 'key is required' });
    if (b.date && !PLAN_DATE_RE.test(String(b.date))) return reply.code(400).send({ error: 'date must be YYYY-MM-DD' });
    const d = b.date ? String(b.date) : new Date().toISOString().slice(0, 10);
    return setPlanProgress(uid, d, String(key), b.done !== false);
  });

  // Roadmap hierarchy: this month + active week + today's derived focus (all visible).
  // `?period=YYYY-MM` reaches a PAST month; stored plans are returned as-is, never rebuilt.
  app.get('/api/roadmap', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const q = (req.query as any) ?? {};
    const force = q.regenerate === '1';
    if (q.period && !MONTH_RE.test(String(q.period))) return reply.code(400).send({ error: 'period must be YYYY-MM' });
    return getRoadmap(uid, { force, period: q.period ? String(q.period) : undefined });
  });

  // Which plan periods exist for this user — the index for browsing plan history.
  app.get('/api/roadmap/history', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getRoadmapHistory(uid);
  });

  // What the user ACTUALLY did on one day — this is what makes a past plan day clickable.
  app.get('/api/roadmap/day/:date', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const date = String((req.params as any).date || '');
    if (!PLAN_DATE_RE.test(date)) return reply.code(400).send({ error: 'date must be YYYY-MM-DD' });
    return getDayDetail(uid, date);
  });

  // A RANGE of actual days — what powers "how much did I do that week/month?". The service
  // clamps the span to 366 days, so a wide ?from= can't turn into a full-table scan.
  app.get('/api/roadmap/actuals', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'roadmap-actuals', 60, 60000)) return;
    const q = (req.query as any) ?? {};
    for (const k of ['from', 'to']) {
      if (q[k] && !PLAN_DATE_RE.test(String(q[k]))) return reply.code(400).send({ error: `${k} must be YYYY-MM-DD` });
    }
    return getActuals(uid, q.from ? String(q.from) : undefined, q.to ? String(q.to) : undefined);
  });
  app.post('/api/roadmap/regenerate', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getRoadmap(uid, { force: true });
  });
  // Post-mortem of the latest rated contest, feeding suggested focus back into the roadmap.
  app.get('/api/roadmap/postmortem', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getPostmortem(uid);
  });

  // Interview mode (stateless; client holds the transcript).
  // Bound client-held transcripts so a forged/huge transcript can't blow up prompt size/cost.
  const capTranscript = (t: any): any[] => (Array.isArray(t) ? t.slice(-30).map((m: any) => ({ role: m?.role === 'assistant' ? 'assistant' : 'user', content: String(m?.content ?? '').slice(0, 2000) })) : []);
  app.post('/api/interview/start', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'iv-start', 10, 60000)) return;
    const b = (req.body ?? {}) as { platform?: string; mode?: 'code' | 'whiteboard' | 'auto'; level?: number; company?: string };
    const mode = ['code', 'whiteboard', 'auto'].includes(b.mode as string) ? b.mode! : 'auto';
    // Level is clamped to 1–5 inside startInterview; anything unusable falls back to the default
    // rather than throwing, because a bad level should never block starting an interview.
    const level = Number(b.level);
    // "random" is a real choice, not an absent one: pick among the user's connected platforms now,
    // rather than falling through to the daily rotation, which would hand back the same platform
    // all day and make the option look broken.
    let plat = String(b.platform || '').trim();
    if (plat.toLowerCase() === 'random') {
      const { shares } = await eligiblePlatforms(uid).catch(() => ({ shares: [] as { platform: string }[] }));
      const pool = shares.length ? shares.map((s) => s.platform) : [...SUGGESTABLE_PLATFORMS];
      plat = pool[Math.floor(Math.random() * pool.length)];
    }
    // No platform given → let startInterview draw from the user's own platforms (see below);
    // this used to hardcode 'codeforces', so every "just start an interview" was a CF interview.
    const started = await startInterview(uid, plat || undefined, mode, level, String(b.company || '').trim() || undefined);
    // The round opens in the `clarify` phase. The client echoes this back on every turn, exactly
    // like the transcript, and the server re-validates it (normalizeState) rather than trusting it.
    return { ...started, state: initialState() };
  });
  /** Companies we can actually source an interview for — real tagged problems or a known style. */
  app.get('/api/interview/companies', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const discovered = await gfgKnownCompanies().catch(() => [] as string[]);
    // The baked vocabulary (509 names, every one probed against GfG) is the floor; `discovered` is
    // the ceiling, catching companies GfG has begun tagging since the last probe. Discovered names
    // are canonicalised first, or GfG's "Facebook" would sit in the list beside our "Meta".
    const names = [...new Set([...COMPANY_NAMES, ...discovered.map(canonicalCompany)])]
      .sort((a, b) => a.localeCompare(b));
    // Coverage travels with the list so the picker can say what a choice will actually yield
    // instead of letting the user discover mid-round that we had nothing tagged for it.
    const coverage = names.map((n) => {
      const c = companyCoverage(n);
      const tagged = c.lcTotal + c.gfgTotal;
      return {
        name: c.name, gfgTotal: c.gfgTotal, lcTotal: c.lcTotal,
        // How many of this company's problems were asked within the last three months. The picker
        // surfaces it because "39 problems, none in a year" and "39, a third this quarter" are very
        // different offers and the old shape could not tell them apart.
        recent: c.lcRecent,
        tagged,
        source: c.rich ? 'tagged' : tagged > 0 ? 'thin' : 'generated',
        grounded: c.profile !== 'none', via: c.profile === 'sector' ? c.sector : undefined,
      };
    });
    return { companies: names, coverage, profiled: COMPANY_PROFILES.map((p) => p.name) };
  });
  app.post('/api/interview/turn', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    // 20, not 30: a turn is now two model calls (the silent examiner, then the interviewer), and
    // 20/min is still an order of magnitude above human interview pace.
    if (rateLimited(req, reply, 'iv-turn', 20, 60000)) return;
    const b = (req.body ?? {}) as {
      problem?: any; transcript?: any[]; message?: string; wantHint?: boolean; code?: string;
      state?: any; mode?: string; level?: number; company?: string; hintCount?: number;
    };
    if (!b.message) return reply.code(400).send({ error: 'message is required' });
    return interviewTurn({
      problem: b.problem ?? {}, transcript: capTranscript(b.transcript),
      message: String(b.message).slice(0, 4000), wantHint: !!b.wantHint,
      code: b.code ? String(b.code).slice(0, 10000) : undefined,
      // Client-held, never trusted: normalizeState validates the phase against the enum, clamps the
      // counters, and refuses to rewind below the floor implied by the transcript itself.
      state: b.state,
      mode: b.mode === 'code' ? 'code' : 'whiteboard',
      // Level and company reached the OPENING message only, so from turn two an L5 staff round was
      // prompted byte-identically to an L1 warm-up and the company profile never reached the room.
      level: clampLevel(b.level),
      company: String(b.company ?? '').trim().slice(0, 64),
      hintCount: Math.max(0, Math.min(50, Number(b.hintCount) || 0)),
    });
  });
  app.post('/api/interview/evaluate', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'iv-eval', 10, 60000)) return;
    const b = (req.body ?? {}) as { problem?: any; transcript?: any[]; code?: string; hintCount?: number; submit?: { passed: number; total: number } | null; integrity?: { away?: number; exits?: number }; state?: any };
    const integrity = { away: Math.max(0, Number(b.integrity?.away) || 0), exits: Math.max(0, Number(b.integrity?.exits) || 0) };
    return evaluateInterview({ problem: b.problem ?? {}, transcript: capTranscript(b.transcript), code: b.code ? String(b.code).slice(0, 10000) : undefined, hintCount: Number(b.hintCount) || 0, submit: b.submit || null, integrity, state: b.state });
  });

  app.get('/api/mentor/profile', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return getLearnerProfile(uid);
  });

  app.post('/api/mentor/hint', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'mentor-hint', 20, 60000)) return;
    const b = (req.body ?? {}) as { platform?: string; problemId?: string; custom?: string; code?: string; level?: number };
    if (!b.custom && (!b.platform || !b.problemId)) return reply.code(400).send({ error: 'platform+problemId or a custom question are required' });
    return generateHint(uid, { platform: b.platform ?? 'custom', problemId: b.problemId, custom: b.custom ? String(b.custom).slice(0, 4000) : undefined, code: b.code ? String(b.code).slice(0, 10000) : undefined, level: b.level ?? 0 });
  });

  app.get('/api/mentor/history', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const limit = Math.max(1, Math.min(200, Number((req.query as any)?.limit ?? 40)));
    return { history: await getMentorHistory(uid, limit) };
  });

  // Follow-up question within an ongoing hint conversation (same problem grounding).
  app.post('/api/mentor/followup', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'mentor-followup', 20, 60000)) return;
    const b = (req.body ?? {}) as { platform?: string; problemId?: string; custom?: string; question?: string; level?: number; transcript?: any[] };
    if (!b.question || (!b.custom && (!b.platform || !b.problemId))) return reply.code(400).send({ error: 'question plus platform+problemId (or custom) are required' });
    return followUpHint(uid, { platform: b.platform ?? 'custom', problemId: b.problemId, custom: b.custom ? String(b.custom).slice(0, 4000) : undefined, question: String(b.question).slice(0, 2000), level: b.level, transcript: Array.isArray(b.transcript) ? b.transcript.slice(-12) : [] });
  });

  // Delete one saved exchange.
  app.delete('/api/mentor/history/:id', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const id = Number((req.params as any).id);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'bad id' });
    return deleteMentorExchange(uid, id);
  });

  // Explicit, user-initiated save of one exchange — hints are NOT kept otherwise.
  app.post('/api/mentor/history', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { eventId?: number; hint?: string; code?: string };
    if (!b.eventId || !b.hint) return reply.code(400).send({ error: 'eventId and hint are required' });
    return saveMentorExchange(uid, Number(b.eventId), String(b.hint), b.code ? String(b.code) : undefined);
  });

  app.get('/api/mentor/suggestions', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    // No `?platform=` → let getSuggestions choose from the user's connected/pinned platforms.
    // Defaulting the string to 'codeforces' here made every unparameterised call a Codeforces
    // call, which is a preference the user never expressed.
    const platform = String((req.query as any)?.platform || '').trim();
    return getSuggestions(uid, platform || undefined);
  });

  app.get('/api/mentor/revisions', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return { revisions: await getRevisions(uid) };
  });

  app.post('/api/mentor/revise', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { itemId?: string; quality?: number };
    if (!b.itemId) return reply.code(400).send({ error: 'itemId is required' });
    return reviewRevision(uid, b.itemId, b.quality ?? 3);
  });

  // ── New AI features (toggle-gated in Settings so cost can be capped) ──
  // Ask the Library: grounded RAG Q&A over your own lessons/labs/resources, with citations.
  app.post('/api/ask', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'ask', 15, 60000)) return;
    if (!(await getSettings()).aiAskLibrary) return reply.code(403).send({ error: 'Ask the Library is disabled in Settings.' });
    const b = (req.body ?? {}) as { question?: string; k?: number };
    if (!b.question) return reply.code(400).send({ error: 'question is required' });
    return askLibrary(String(b.question), { k: Number(b.k) || undefined });
  });

  // Explain-Back (Feynman check): grade the learner's own-words explanation against the source.
  app.post('/api/mentor/explain', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'explain', 15, 60000)) return;
    if (!(await getSettings()).aiExplainBack) return reply.code(403).send({ error: 'Explain-Back is disabled in Settings.' });
    const b = (req.body ?? {}) as { lessonId?: number; topic?: string; text?: string };
    if (!b.text) return reply.code(400).send({ error: 'text is required' });
    return explainBack({ lessonId: b.lessonId ? Number(b.lessonId) : undefined, topic: b.topic ? String(b.topic) : undefined, text: String(b.text) });
  });

  // Which optional AI features are enabled right now (client shows/hides their UI accordingly).
  app.get('/api/ai/features', async () => {
    const s = await getSettings();
    return { askLibrary: s.aiAskLibrary, explainBack: s.aiExplainBack };
  });

  // ── General-purpose chat, with saved history ───────────────────────────────
  // A missing / unowned conversation is 404, never 403: whether id 12 exists is itself
  // information about another user's account.
  const NOT_FOUND = { error: 'That conversation does not exist.' };

  app.get('/api/chat/conversations', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    return { conversations: await listConversations(uid) };
  });

  app.post('/api/chat/conversations', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'chat-new', 30, 60000)) return;
    const b = (req.body ?? {}) as { title?: string };
    return createConversation(uid, b.title ? String(b.title) : undefined);
  });

  app.get('/api/chat/conversations/:id', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const r = await getMessages(uid, Number((req.params as { id: string }).id));
    return r ?? reply.code(404).send(NOT_FOUND);
  });

  app.patch('/api/chat/conversations/:id', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const b = (req.body ?? {}) as { title?: string };
    if (!b.title || !String(b.title).trim()) return reply.code(400).send({ error: 'title is required' });
    const r = await renameConversation(uid, Number((req.params as { id: string }).id), String(b.title));
    return r ?? reply.code(404).send(NOT_FOUND);
  });

  app.delete('/api/chat/conversations/:id', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    const ok = await deleteConversation(uid, Number((req.params as { id: string }).id));
    return ok ? { ok: true } : reply.code(404).send(NOT_FOUND);
  });

  // Post a turn and get the answer. A provider failure is a 200 carrying status!=='ok' rather
  // than an HTTP error: the user's message WAS saved, and the client needs the transcript back
  // to render it alongside the reason the reply is missing. See the note atop chat.ts — nothing
  // is ever persisted as an assistant turn on a failure.
  app.post('/api/chat/conversations/:id/messages', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'chat-send', 30, 60000)) return;
    const b = (req.body ?? {}) as { content?: string };
    if (!b.content || !String(b.content).trim()) return reply.code(400).send({ error: 'content is required' });
    const r = await sendMessage(uid, Number((req.params as { id: string }).id), String(b.content));
    return r ?? reply.code(404).send(NOT_FOUND);
  });

  // Re-ask the last question after a failed turn. Takes no body on purpose: the question is
  // already stored, and re-posting the text would append a second identical user message for one
  // failure that was never the user's. Shares the send rate limit — it is the same model call.
  app.post('/api/chat/conversations/:id/retry', async (req, reply) => {
    const uid = requireUser(req, reply); if (uid == null) return;
    if (rateLimited(req, reply, 'chat-send', 30, 60000)) return;
    const r = await retryLast(uid, Number((req.params as { id: string }).id));
    return r ?? reply.code(404).send(NOT_FOUND);
  });
}
