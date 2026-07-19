import test from 'node:test';
import assert from 'node:assert/strict';

// Integration tests run against a live server (start it first: `npm start`).
const B = process.env.TEST_BASE ?? 'http://localhost:4000';
const get = (p: string) => fetch(B + p).then((r) => r.json() as any);
const post = (p: string, b: unknown) =>
  fetch(B + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json() as any);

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
