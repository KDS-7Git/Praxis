import test from 'node:test';
import assert from 'node:assert/strict';

// Integration tests run against a live server (start it first: `npm start`).
const B = process.env.TEST_BASE ?? 'http://localhost:4000';
const get = (p: string) => fetch(B + p).then((r) => r.json() as any);
const post = (p: string, b: unknown) =>
  fetch(B + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json() as any);

/** As a specific demo profile, with the status code — the chat tests assert on both. */
const as = (uid: number, p: string, init: RequestInit = {}) =>
  fetch(B + p, {
    ...init,
    headers: { 'content-type': 'application/json', 'x-praxis-user': String(uid), ...(init.headers ?? {}) },
  }).then(async (r) => ({ code: r.status, body: (await r.json()) as any }));

/**
 * Open a scratch thread that is deleted even if the test fails.
 *
 * These run against a live instance, i.e. someone's real database. Deleting at the end of the test
 * body only works when every assertion passes — a failure throws first and leaves the thread in the
 * user's conversation rail forever. `t.after` runs regardless.
 */
async function scratchThread(t: any, uid = 1, title?: string): Promise<number> {
  const made = await as(uid, '/api/chat/conversations', { method: 'POST', body: JSON.stringify(title ? { title } : {}) });
  assert.equal(made.code, 200, 'could not open a scratch conversation');
  const id = made.body.id;
  t.after(() => as(uid, `/api/chat/conversations/${id}`, { method: 'DELETE' }));
  return id;
}

test('health responds', async () => {
  const h = await get('/api/health');
  assert.ok(h.ok);
});

test('overview aggregates platforms', async () => {
  const o = await get('/api/overview');
  assert.ok(Array.isArray(o.platforms));
  assert.equal(typeof o.solvedCount, 'number');
});

test('learn has language tracks', async () => {
  const t = await get('/api/learn/tracks');
  assert.ok(t.tracks.length >= 13);
  assert.ok(t.tracks.some((x: any) => x.domain === 'lang'));
});

test('quiz is served without leaking answers', async () => {
  const tr = await get('/api/learn/tracks/dsa-foundations');
  const quiz = await get('/api/learn/quizzes/' + tr.quizzes[0].id);
  assert.ok(quiz.questions.length > 0);
  assert.ok(!('answer' in quiz.questions[0]));
});

test('practice set can be fetched and submitted', async () => {
  const s = await get('/api/practice?n=3');
  assert.ok(s.questions.length > 0);
  const answers = s.questions.map((q: any) => ({ questionId: q.id, answer: 0 }));
  const r = await post('/api/practice/submit', { answers });
  assert.equal(typeof r.score, 'number');
  assert.equal(r.total, s.questions.length);
});

test('sandboxed code runner executes python', async () => {
  const r = await post('/api/code/run', { language: 'python', code: 'print(6*7)', stdin: '' });
  assert.equal(r.stdout.trim(), '42');
  assert.equal(r.ok, true);
});

test('code runner is network-isolated', async () => {
  // urlopen must fail because containers run with --network none.
  const r = await post('/api/code/run', {
    language: 'python',
    code: 'import urllib.request\ntry:\n urllib.request.urlopen("http://example.com",timeout=3)\n print("NET")\nexcept Exception:\n print("BLOCKED")',
    stdin: '',
  });
  assert.equal(r.stdout.trim(), 'BLOCKED');
});

test('cyber range exposes labs across difficulties', async () => {
  const l = await get('/api/labs');
  assert.ok(l.labs.length >= 9);
  const diffs = new Set(l.labs.map((x: any) => x.difficulty));
  assert.ok(diffs.has('easy') && diffs.has('medium'));
});

test('wrong flag is rejected', async () => {
  const r = await post('/api/labs/sqli-login/flag', { flag: 'praxis{definitely-wrong}' });
  assert.equal(r.correct, false);
});

test('resources and AI status are available', async () => {
  const res = await get('/api/resources');
  assert.ok(res.resources.length > 0);
  const ai = await get('/api/ai/status');
  assert.ok(ai.provider);
});

// ── Chat: saved threads, and the contract that a failed turn stays visibly failed ──

test('a chat thread is created, listed, renamed, and deleted', async () => {
  const made = await as(1, '/api/chat/conversations', { method: 'POST', body: JSON.stringify({}) });
  assert.equal(made.code, 200);
  const id = made.body.id;
  assert.equal(made.body.title, 'New chat', 'an empty thread carries the placeholder title');

  const listed = await as(1, '/api/chat/conversations');
  assert.ok(listed.body.conversations.some((c: any) => c.id === id));

  const named = await as(1, `/api/chat/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ title: '  Graph algorithms  ' }) });
  assert.equal(named.body.title, 'Graph algorithms');

  assert.equal((await as(1, `/api/chat/conversations/${id}`, { method: 'DELETE' })).code, 200);
  const gone = await as(1, `/api/chat/conversations/${id}`);
  assert.equal(gone.code, 404, 'and it is really gone, not just hidden from the list');
});

test('another profile cannot reach a thread, and gets 404 rather than 403', async (t) => {
  // 403 would confirm the row exists. Whether conversation 12 is real is itself information
  // about someone else's account, so a thread you do not own must be indistinguishable
  // from one that was never created.
  const id = await scratchThread(t, 1, 'private');
  for (const [verb, init] of [
    ['read', {}],
    ['rename', { method: 'PATCH', body: JSON.stringify({ title: 'hijacked' }) }],
    ['send', { method: 'POST', body: JSON.stringify({ content: 'hello' }) }],
    ['delete', { method: 'DELETE' }],
  ] as const) {
    const path = verb === 'send' ? `/api/chat/conversations/${id}/messages` : `/api/chat/conversations/${id}`;
    const r = await as(2, path, init as RequestInit);
    assert.equal(r.code, 404, `${verb} by a non-owner must 404`);
  }
  // Untouched for its owner.
  const mine = await as(1, `/api/chat/conversations/${id}`);
  assert.equal(mine.body.conversation.title, 'private');
  assert.equal(mine.body.messages.length, 0, 'and the non-owner\'s send stored nothing');
});

test('a turn never fabricates an assistant reply, whatever the provider does', async (t) => {
  // Deliberately provider-agnostic: this asserts the INVARIANT, so it holds whether the
  // configured model answers, times out, or is not configured at all. The bug it guards
  // against is a canned apology persisted as role='assistant', which is indistinguishable
  // from a real answer after a reload.
  const id = await scratchThread(t);
  const sent = await as(1, `/api/chat/conversations/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Name one sorting algorithm.' }) });

  assert.equal(sent.code, 200, 'a provider failure is still a 200 — the transcript must come back');
  assert.ok(sent.body.userMessage?.id, 'the question is committed before the model is called');
  assert.equal(sent.body.conversation.title, 'Name one sorting algorithm.', 'the first turn names the thread');

  const stored = (await as(1, `/api/chat/conversations/${id}`)).body.messages;
  if (sent.body.status === 'ok') {
    assert.ok(sent.body.reply.content.length > 0);
    assert.ok(sent.body.reply.provider, 'a real reply records which provider produced it');
    assert.deepEqual(stored.map((m: any) => m.role), ['user', 'assistant']);
  } else {
    assert.equal(sent.body.reply, null);
    assert.match(sent.body.error ?? '', /\S/, 'a failed turn must say why in words');
    assert.deepEqual(stored.map((m: any) => m.role), ['user'],
      'nothing is written as an assistant turn on failure');
  }
});

test('retry re-answers the stored question instead of asking it twice', async (t) => {
  const id = await scratchThread(t);
  const sent = await as(1, `/api/chat/conversations/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: 'Define idempotence.' }) });
  const retried = await as(1, `/api/chat/conversations/${id}/retry`, { method: 'POST' });

  const users = (await as(1, `/api/chat/conversations/${id}`)).body.messages.filter((m: any) => m.role === 'user');
  assert.equal(users.length, 1, 'one question, however many times the turn was retried');
  assert.equal(users[0].id, sent.body.userMessage.id, 'and it is the original row, not a copy');

  if (sent.body.status === 'ok') {
    // Already answered — retrying must not re-ask and store a second reply.
    assert.equal(retried.body.status, 'nothing-to-retry');
    assert.match(retried.body.error ?? '', /\S/);
  } else {
    assert.ok(['ok', 'failed', 'empty', 'no-provider', 'budget'].includes(retried.body.status));
    assert.equal(retried.body.userMessage.id, sent.body.userMessage.id);
  }
});

test('a chat send with no content is rejected before anything is stored', async (t) => {
  const id = await scratchThread(t);
  const bad = await as(1, `/api/chat/conversations/${id}/messages`, { method: 'POST', body: JSON.stringify({ content: '   ' }) });
  assert.equal(bad.code, 400);
  assert.equal((await as(1, `/api/chat/conversations/${id}`)).body.messages.length, 0);
});

test('a bodyless JSON POST reaches its handler instead of dying on the parser', async (t) => {
  // /retry deliberately takes no body. Fastify's stock parser 400s an empty one with a
  // message about content types, which tells a caller nothing about chat — so an empty
  // body is parsed as {} and each route's own validation reports the real fault.
  const id = await scratchThread(t);
  const r = await as(1, `/api/chat/conversations/${id}/retry`, { method: 'POST' });
  assert.equal(r.code, 200);
  assert.equal(r.body.status, 'nothing-to-retry', 'an empty thread has no question to re-ask');

  const junk = await fetch(`${B}/api/chat/conversations/${id}/retry`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-praxis-user': '1' }, body: '{oops',
  });
  assert.equal(junk.status, 400, 'malformed JSON is still an error');
  assert.match((await junk.json() as any).error, /valid JSON/, 'and it says so in plain words');
});
