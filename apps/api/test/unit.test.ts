import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, encryptSecret, decryptSecret } from '../src/crypto.js';
import { parseJSON, stripSolutionHints } from '../src/ai/generation.js';
import { LANGS, supportedLanguages } from '../src/code/runner.js';
import { fetchAuthedSubmissionsPaged, fetchAuthedSubmissionsViaGraphQL, leetcodeAdapter } from '../src/integrations/leetcode.js';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { config } from '../src/config.js';
import { validateNotifyPatch } from '../src/notify/routes.js';
import {
  buildJwtAssertion, inferProvider, maskToken, resetPushAuthCache, sendToDevice, shouldDisable,
} from '../src/notify/push.js';
import { deriveTitle, withinBudget } from '../src/ai/chat.js';
import { htmlToMarkdown, clipMarkdown } from '../src/integrations/html-md.js';
import { chunkDocument } from '../src/ai/chunk.js';
import { buildLexical, contentTerms } from '../src/ai/lexical.js';
import {
  PHASES, advancePhase, composeTurn, escalateUnclear, fallbackTurn, initialState, isSatisfied,
  mergeProbed, normalizeState, oneQuestion, phaseFloor, phaseSpec, stripPrivate, type Assessment,
} from '../src/ai/interview-phase.js';
import { normalizeAssessment, noAssessment } from '../src/ai/interview-examiner.js';
import {
  COMPANY_NAMES, SECTOR_PROFILES, canonicalCompany, companyCoverage, companyProfile,
  companyStyleBrief, gfgTagFor, companyProblems, companyProbeStyle, type CompanyProblem,
} from '../src/ai/companies.js';
import { pickCompanyProblem } from '../src/ai/interview.js';
import { leakedTech, redactTech } from '../src/ai/interview-phase.js';
import { diffBand, diffBrief, lessonWords } from '../src/ai/difficulty.js';
import { levelSpec } from '../src/ai/levels.js';

test('password hashing round-trips and rejects wrong password', () => {
  const h = hashPassword('correct horse battery staple');
  assert.ok(h.startsWith('scrypt$'));
  assert.ok(verifyPassword('correct horse battery staple', h));
  assert.ok(!verifyPassword('wrong password', h));
});

test('credential encryption round-trips (AES-256-GCM)', () => {
  const secret = 'session=abc123; verylongtoken';
  const blob = encryptSecret(secret);
  assert.ok(Buffer.isBuffer(blob));
  assert.equal(decryptSecret(blob), secret);
});

test('tampered ciphertext fails to decrypt', () => {
  const blob = encryptSecret('secret');
  blob[blob.length - 1] ^= 0xff; // flip a bit in the ciphertext
  assert.throws(() => decryptSecret(blob));
});

test('parseJSON tolerates code fences, prose wrappers, and arrays', () => {
  assert.deepEqual(parseJSON('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJSON('Sure! Here it is: {"b":[1,2,3]} — hope that helps'), { b: [1, 2, 3] });
  assert.deepEqual(parseJSON('[1,2,3]'), [1, 2, 3]);
  assert.deepEqual(parseJSON('{"nested":{"x":"}"}}'), { nested: { x: '}' } });
});

test('runner exposes the expected languages', () => {
  for (const l of ['python', 'javascript', 'cpp', 'java', 'go', 'bash']) {
    assert.ok(supportedLanguages.includes(l), `${l} supported`);
    assert.ok(LANGS[l].cmd.includes('/code/input.txt'), `${l} reads stdin`);
  }
});

// ── LeetCode submission paging ───────────────────────────────────────────────
// The live full-history path needs a session cookie we can't assume in CI, so the pagination
// CONTRACT is pinned here against a stubbed fetch. These are the guarantees that make the
// "393 solved / 300 stored" mismatch converge instead of parking forever at the caller's max.

/** A fake LeetCode authed REST dump of `total` submissions, served 20 per page.
 *  fetchAuthedSubmissionsPaged now probes the GraphQL submissionList endpoint FIRST; this stub
 *  only serves the REST url, and answers the GraphQL probe with an empty submissionList so the
 *  pager cleanly falls back to this REST path (the behaviour these REST-contract tests pin). */
function stubDump(total: number, onCall?: (offset: number) => void) {
  return async (url: any): Promise<any> => {
    if (!String(url).includes('/api/submissions')) {
      return { ok: true, status: 200, json: async () => ({ data: { submissionList: { lastKey: null, hasNext: false, submissions: [] } } }) };
    }
    const offset = Number(/offset=(\d+)/.exec(String(url))?.[1] ?? 0);
    onCall?.(offset);
    const rows = Array.from({ length: Math.max(0, Math.min(20, total - offset)) }, (_, i) => ({
      id: offset + i, title: `P${offset + i}`, title_slug: `p-${offset + i}`,
      status_display: 'Accepted', lang: 'python3', timestamp: 1700000000 + offset + i,
      runtime: '8 ms', memory: '17.1 MB', code: 'print(1)',
    }));
    return { ok: true, status: 200, json: async () => ({ submissions_dump: rows, has_next: offset + 20 < total }) };
  };
}

/** A fake GraphQL submissionList of `total` submissions, served 20 per page. Reads the offset
 *  from the POST body (not the url). Non-graphql urls get an empty REST dump. */
function stubSubmissionList(total: number, onCall?: (offset: number) => void) {
  return async (url: any, init?: any): Promise<any> => {
    if (!String(url).includes('/graphql')) {
      return { ok: true, status: 200, json: async () => ({ submissions_dump: [], has_next: false }) };
    }
    const vars = (JSON.parse(String(init?.body ?? '{}')).variables ?? {}) as { offset?: number };
    const offset = Number(vars.offset ?? 0);
    onCall?.(offset);
    const submissions = Array.from({ length: Math.max(0, Math.min(20, total - offset)) }, (_, i) => ({
      id: offset + i, title: `P${offset + i}`, titleSlug: `p-${offset + i}`,
      status: 10, statusDisplay: 'Accepted', lang: 'python3',
      timestamp: String(1700000000 + offset + i), url: `/submissions/detail/${offset + i}/`,
      runtime: '8 ms', memory: '17.1 MB',
    }));
    return { ok: true, status: 200, json: async () => ({ data: { submissionList: { lastKey: null, hasNext: offset + 20 < total, submissions } } }) };
  };
}

test('leetcode paging walks the whole history, not just the caller-supplied max', async () => {
  const page = await fetchAuthedSubmissionsPaged('sess', {}, stubDump(93) as any);
  assert.equal(page.submissions.length, 93, 'every submission is fetched');
  assert.equal(page.complete, true, 'reaching has_next=false marks the history complete');
  assert.equal(page.nextOffset, 0, 'a completed pass restarts from the top next time');
  assert.equal(page.error, null);
  // Unique ids: paging must not double-count rows across pages.
  assert.equal(new Set(page.submissions.map((s) => s.platformSubmissionId)).size, 93);
});

test('leetcode paging is resumable — max is a per-run budget, not a permanent ceiling', async () => {
  // This is the exact reported bug: the UI asks for 300, the account has more than that.
  const fetchA = stubDump(340);
  const first = await fetchAuthedSubmissionsPaged('sess', { max: 300 }, fetchA as any);
  assert.equal(first.submissions.length, 300, 'first run honours the per-run budget');
  assert.equal(first.complete, false, 'and does NOT claim the history is complete');
  assert.equal(first.nextOffset, 300, 'it records where to resume');

  // The next run continues from the cursor rather than re-walking the first 300.
  const seen: number[] = [];
  const second = await fetchAuthedSubmissionsPaged(
    'sess', { max: 300, startOffset: first.nextOffset }, stubDump(340, (o) => seen.push(o)) as any);
  assert.equal(second.submissions.length, 40, 'the remainder is fetched');
  assert.equal(second.complete, true, 'and the history is now complete');
  assert.ok(Math.min(...seen) >= 300, 'the resumed run never re-requests page 0');
  assert.equal(first.submissions.length + second.submissions.length, 340, 'the two runs converge on the full history');
});

test('leetcode incremental paging stops once pages are already stored', async () => {
  const known = new Set(Array.from({ length: 340 }, (_, i) => String(i)));
  const page = await fetchAuthedSubmissionsPaged(
    'sess', { stopOnKnown: true, isKnown: (id) => known.has(id) }, stubDump(340) as any);
  // Three consecutive all-known pages is the stop condition — it must not walk all 17 pages.
  assert.ok(page.submissions.length <= 60, `stopped early, got ${page.submissions.length}`);
  assert.equal(page.complete, true, 'already-stored history counts as complete');
});

test('leetcode paging reports an expired cookie instead of returning a short result', async () => {
  const dead = async () => ({ ok: false, status: 403, json: async () => ({}) });
  const page = await fetchAuthedSubmissionsPaged('sess', {}, dead as any);
  assert.equal(page.submissions.length, 0);
  assert.equal(page.complete, false, 'a refused fetch must never look like the end of history');
  assert.match(page.error ?? '', /403|cookie/i, 'the failure is reported, not swallowed');
});

test('leetcode explains its cookie-free cap and drops it once a cookie is present', () => {
  const capped = leetcodeAdapter.submissionFetchLimit!(1, 393);
  assert.equal(capped.fetchable, 20);
  assert.match(capped.capReason ?? '', /20 most recent/);
  assert.match(capped.capReason ?? '', /393/, 'the real solved count is named in the explanation');
  const uncapped = leetcodeAdapter.submissionFetchLimit!(3, 393);
  assert.equal(uncapped.fetchable, null, 'a session cookie exposes the full history');
  assert.equal(uncapped.capReason, null, 'nothing to explain when nothing is capped');
});

// ── LeetCode GraphQL submissionList (full history) + REST fallback ────────────
// submissionList pages the FULL authenticated history (what leetcode.com's own page uses),
// where the REST dump stopped short. It is now the primary path, with the REST dump as a
// never-worse fallback. These pin the pager contract and the fallback, against a stubbed fetch.

test('leetcode submissionList pager walks the whole history and maps rows canonically', async () => {
  const page = await fetchAuthedSubmissionsViaGraphQL('sess', {}, stubSubmissionList(93) as any);
  assert.equal(page.submissions.length, 93, 'every submission is paged via submissionList');
  assert.equal(page.complete, true, 'hasNext=false marks the history complete');
  assert.equal(page.nextOffset, 0, 'a completed pass restarts from the top next time');
  assert.equal(page.error, null);
  assert.equal(new Set(page.submissions.map((s) => s.platformSubmissionId)).size, 93, 'no double-counting');
  const s = page.submissions[0];
  assert.equal(s.platform, 'leetcode');
  assert.equal(s.platformProblemId, 'p-0', 'titleSlug becomes the problem id');
  assert.equal(s.verdict, 'OK', 'statusDisplay Accepted normalises to OK');
  assert.equal(s.submittedAt, new Date(1700000000 * 1000).toISOString(), 'epoch-seconds timestamp → submittedAt');
  assert.equal(s.code ?? null, null, 'submissionList carries no source code');
});

test('leetcode submissionList pager is resumable and respects the per-run budget', async () => {
  const first = await fetchAuthedSubmissionsViaGraphQL('sess', { max: 40 }, stubSubmissionList(93) as any);
  assert.equal(first.submissions.length, 40, 'the per-run budget is honoured');
  assert.equal(first.complete, false, 'and the history is not falsely claimed complete');
  assert.equal(first.nextOffset, 40, 'it records where to resume');
  const seen: number[] = [];
  const second = await fetchAuthedSubmissionsViaGraphQL(
    'sess', { startOffset: first.nextOffset }, stubSubmissionList(93, (o) => seen.push(o)) as any);
  assert.equal(second.submissions.length, 53, 'the remainder is fetched');
  assert.equal(second.complete, true);
  assert.ok(Math.min(...seen) >= 40, 'the resumed run never re-requests earlier pages');
});

test('leetcode prefers submissionList over the REST dump when both are available', async () => {
  // Serve DIFFERENT data on each endpoint; the result must come from submissionList (g-*),
  // proving GraphQL is the primary path — not the REST dump (p-*).
  const fetchImpl = async (url: any, init?: any): Promise<any> => {
    if (String(url).includes('/graphql')) {
      const offset = Number((JSON.parse(String(init?.body ?? '{}')).variables ?? {}).offset ?? 0);
      const submissions = Array.from({ length: Math.max(0, Math.min(20, 3 - offset)) }, (_, i) => ({
        id: 900 + offset + i, title: `G${offset + i}`, titleSlug: `g-${offset + i}`,
        status: 10, statusDisplay: 'Accepted', lang: 'python3', timestamp: String(1700000000 + i),
        url: '', runtime: '8 ms', memory: '17 MB',
      }));
      return { ok: true, status: 200, json: async () => ({ data: { submissionList: { lastKey: null, hasNext: offset + 20 < 3, submissions } } }) };
    }
    return { ok: true, status: 200, json: async () => ({ submissions_dump: [{ id: 1, title: 'P', title_slug: 'p-0', status_display: 'Accepted', lang: 'python3', timestamp: 1700000000, runtime: '', memory: '', code: 'x' }], has_next: false }) };
  };
  const page = await fetchAuthedSubmissionsPaged('sess', {}, fetchImpl as any);
  assert.equal(page.submissions.length, 3, 'the submissionList rows are used');
  assert.ok(page.submissions.every((s) => s.platformProblemId.startsWith('g-')), 'not the REST dump rows');
});

test('leetcode falls back to the REST dump when submissionList throws', async () => {
  let restHits = 0;
  const restStub = stubDump(5);
  const fetchImpl = async (url: any, init?: any): Promise<any> => {
    if (String(url).includes('/graphql')) throw new Error('graphql exploded');
    restHits++;
    return restStub(url);
  };
  const page = await fetchAuthedSubmissionsPaged('sess', {}, fetchImpl as any);
  assert.ok(restHits > 0, 'the REST dump was used as a fallback');
  assert.equal(page.submissions.length, 5, 'the full REST history is returned');
  assert.equal(page.complete, true);
  assert.equal(page.error, null);
  assert.ok(page.submissions.every((s) => s.platformProblemId.startsWith('p-')), 'rows came from the REST dump');
});

test('leetcode falls back to the REST dump when submissionList reports an error', async () => {
  // A 403 on the GraphQL endpoint must not surface as an empty history — the REST dump answers.
  const fetchImpl = async (url: any): Promise<any> => {
    if (String(url).includes('/graphql')) return { ok: false, status: 403, json: async () => ({}) };
    return (stubDump(7) as any)(url);
  };
  const page = await fetchAuthedSubmissionsPaged('sess', {}, fetchImpl as any);
  assert.equal(page.submissions.length, 7, 'the REST dump supplies the history');
  assert.equal(page.complete, true);
});

// ── Notifications: settings validation ───────────────────────────────────────

test('notify settings validation accepts a good patch and normalises it', () => {
  const v = validateNotifyPatch({ channels: ['telegram', 'telegram', 'push'], leadMinutes: [120, 15, 15], email: ' me@example.com ', telegramChatId: '-1001234567890' });
  assert.ok('patch' in v);
  assert.deepEqual(v.patch.channels, ['telegram', 'push'], 'duplicates collapse');
  assert.deepEqual(v.patch.leadMinutes, [15, 120], 'deduped and sorted');
  assert.equal(v.patch.email, 'me@example.com', 'trimmed');
  assert.equal(v.patch.telegramChatId, '-1001234567890', 'negative group ids are valid');
});

test('notify settings validation rejects nonsense with a reason', () => {
  const bad = (body: Record<string, unknown>) => {
    const v = validateNotifyPatch(body);
    assert.ok('error' in v, `expected a rejection for ${JSON.stringify(body)}`);
    return (v as { error: string }).error;
  };
  assert.match(bad({ channels: ['carrier-pigeon'] }), /Unknown channel/);
  assert.match(bad({ leadMinutes: [-5] }), /positive whole minutes/);
  assert.match(bad({ leadMinutes: [0] }), /positive whole minutes/);
  assert.match(bad({ leadMinutes: [99999] }), /at most 10080/);
  assert.match(bad({ leadMinutes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] }), /at most 10 entries/);
  assert.match(bad({ email: 'not-an-email' }), /does not look like an email/);
  assert.match(bad({ telegramChatId: 'kartik' }), /numeric id/);
  assert.match(bad({ telegramChatid: '1' }), /Unknown field/, 'a typo is caught, not silently ignored');
});

test('notify settings validation allows clearing a field with an empty string', () => {
  const v = validateNotifyPatch({ email: '', telegramChatId: '' });
  assert.ok('patch' in v);
  assert.equal(v.patch.email, '');
  assert.equal(v.patch.telegramChatId, '');
});

// ── Push: provider inference + FCM auth ──────────────────────────────────────

test('push provider is inferred from the token shape, not the client', () => {
  assert.equal(inferProvider('ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]'), 'expo');
  assert.equal(inferProvider('ExpoPushToken[yyyyyyyyyyyyyyyyyyyyyy]'), 'expo');
  assert.equal(inferProvider('  ExponentPushToken[abc]  '), 'expo', 'whitespace tolerated');
  assert.equal(inferProvider('dHhZ0nQ3S:APA91bH-long-fcm-registration-token'), 'fcm');
  assert.equal(inferProvider(''), 'fcm');
  assert.equal(inferProvider('ExponentPushToken-no-brackets'), 'fcm', 'the brand alone is not the shape');
});

test('push tokens are masked to their last 6 characters', () => {
  assert.equal(maskToken('ExponentPushToken[abcdef123456]'), '…23456]');
  assert.equal(maskToken('abc'), '…abc', 'a short token is not padded into something longer');
});

test('FCM JWT assertion is a verifiable RS256 bearer with the right claims', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const now = 1_700_000_000;
  const jwt = buildJwtAssertion(
    { client_email: 'praxis@proj.iam.gserviceaccount.com', private_key: privateKey }, now,
  );
  const [h, c, s] = jwt.split('.');
  assert.equal(jwt.split('.').length, 3);
  const dec = (p: string) => JSON.parse(Buffer.from(p.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
  assert.deepEqual(dec(h), { alg: 'RS256', typ: 'JWT' });
  const claims = dec(c);
  assert.equal(claims.iss, 'praxis@proj.iam.gserviceaccount.com');
  assert.equal(claims.scope, 'https://www.googleapis.com/auth/firebase.messaging');
  assert.equal(claims.aud, 'https://oauth2.googleapis.com/token');
  assert.equal(claims.iat, now);
  assert.equal(claims.exp, now + 3600, 'one hour, Google\'s maximum');
  assert.ok(!/[+/=]/.test(jwt), 'base64url, not base64 — a "+" in a JWT is a bug');

  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${h}.${c}`);
  verifier.end();
  assert.ok(
    verifier.verify(publicKey, Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')),
    'Google must be able to verify the signature we send',
  );
});

test('FCM assertion repairs a PEM whose newlines arrived escaped from an env var', () => {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const escaped = privateKey.replace(/\n/g, '\\n'); // the classic .env mangling
  assert.doesNotThrow(() => buildJwtAssertion({ client_email: 'a@b.com', private_key: escaped }));
});

test('FCM assertion refuses to sign with an incomplete service account', () => {
  assert.throws(() => buildJwtAssertion({ client_email: '', private_key: 'x' } as any), /client_email/);
  assert.throws(() => buildJwtAssertion({ client_email: 'a@b.com', private_key: '' } as any), /private_key/);
});

// ── Push: transport fallback ordering (stubbed fetch) ────────────────────────

/** Drive sendToDevice with a scripted fetch; returns the URLs it hit, in order. */
async function withStubbedPush(
  handlers: Array<{ match: RegExp; status?: number; body: unknown }>,
  fn: () => Promise<any>,
): Promise<{ result: any; calls: string[] }> {
  const realFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: any) => {
    const u = String(url);
    calls.push(u);
    const h = handlers.find((x) => x.match.test(u));
    if (!h) throw new Error(`unexpected fetch to ${u}`);
    return { ok: (h.status ?? 200) < 400, status: h.status ?? 200, json: async () => h.body } as any;
  }) as any;
  try { return { result: await fn(), calls }; }
  finally { globalThis.fetch = realFetch; resetPushAuthCache(); }
}

const OAUTH = { match: /oauth2\.googleapis\.com/, body: { access_token: 'stub-token', expires_in: 3600 } };
const FCM = /fcm\.googleapis\.com/;
const EXPO = /exp\.host/;

function withFcmCreds(on: boolean) {
  config.push.fcmProjectId = on ? 'praxis-test' : '';
  config.push.fcmServiceAccount = on
    ? JSON.stringify({ client_email: 'a@b.com', private_key: FCM_TEST_KEY })
    : '';
  resetPushAuthCache();
}
const FCM_TEST_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

test('push prefers FCM when it is configured and succeeds — Expo is never called', async () => {
  withFcmCreds(true);
  const { result, calls } = await withStubbedPush(
    [OAUTH, { match: FCM, body: { name: 'projects/praxis-test/messages/1' } }],
    () => sendToDevice({ token: 'fcm-registration-token', provider: 'fcm' }, 'T', 'B'),
  );
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'fcm');
  assert.ok(!calls.some((c) => EXPO.test(c)), 'no fallback when the primary worked');
  withFcmCreds(false);
});

test('push falls back to Expo when FCM rejects', async () => {
  withFcmCreds(true);
  const { result, calls } = await withStubbedPush(
    [OAUTH,
      { match: FCM, status: 500, body: { error: { status: 'INTERNAL', message: 'backend error' } } },
      { match: EXPO, body: { data: [{ status: 'ok', id: 'x' }] } }],
    () => sendToDevice({ token: 'fcm-registration-token', provider: 'fcm' }, 'T', 'B'),
  );
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'expo', 'the fallback delivered');
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].provider, 'fcm');
  assert.equal(result.attempts[0].ok, false);
  assert.ok(calls.some((c) => FCM.test(c)) && calls.some((c) => EXPO.test(c)));
  withFcmCreds(false);
});

test('push goes straight to Expo when FCM is not configured', async () => {
  withFcmCreds(false);
  const { result, calls } = await withStubbedPush(
    [{ match: EXPO, body: { data: [{ status: 'ok', id: 'x' }] } }],
    () => sendToDevice({ token: 'ExponentPushToken[abc]', provider: 'expo' }, 'T', 'B'),
  );
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'expo');
  assert.ok(!calls.some((c) => FCM.test(c)), 'no pointless FCM attempt without credentials');
  assert.ok(!calls.some((c) => /oauth2/.test(c)), 'and no token mint either');
});

test('an Expo-shaped token skips FCM even when FCM is fully configured', async () => {
  withFcmCreds(true);
  const { calls } = await withStubbedPush(
    [OAUTH, { match: EXPO, body: { data: [{ status: 'ok', id: 'x' }] } }],
    () => sendToDevice({ token: 'ExponentPushToken[abc]', provider: 'fcm' }, 'T', 'B'),
  );
  assert.ok(!calls.some((c) => FCM.test(c)), 'an Expo token can only ever go to Expo');
  withFcmCreds(false);
});

// ── Push: auto-disable only on a permanent rejection ─────────────────────────

test('a DeviceNotRegistered rejection retires the token', async () => {
  withFcmCreds(false);
  const { result } = await withStubbedPush(
    [{ match: EXPO, body: { data: [{ status: 'error', message: 'not a registered recipient', details: { error: 'DeviceNotRegistered' } }] } }],
    () => sendToDevice({ token: 'ExponentPushToken[dead]', provider: 'expo' }, 'T', 'B'),
  );
  assert.equal(result.ok, false);
  assert.equal(result.attempts[0].permanent, true);
  assert.equal(shouldDisable(result), true);
});

test('FCM UNREGISTERED is permanent; a transient 500 is not', async () => {
  withFcmCreds(true);
  const gone = await withStubbedPush(
    [OAUTH,
      { match: FCM, status: 404, body: { error: { status: 'UNREGISTERED', message: 'Requested entity was not found.' } } },
      { match: EXPO, body: { data: [{ status: 'error', message: 'not an Expo token' }] } }],
    () => sendToDevice({ token: 'fcm-dead-token', provider: 'fcm' }, 'T', 'B'),
  );
  assert.equal(shouldDisable(gone.result), true, 'a permanent verdict survives a vaguer fallback failure');

  const flaky = await withStubbedPush(
    [OAUTH,
      { match: FCM, status: 500, body: { error: { status: 'INTERNAL', message: 'backend error' } } },
      { match: EXPO, status: 502, body: { errors: [{ message: 'bad gateway' }] } }],
    () => sendToDevice({ token: 'fcm-live-token', provider: 'fcm' }, 'T', 'B'),
  );
  assert.equal(flaky.result.ok, false);
  assert.equal(shouldDisable(flaky.result), false, 'a bad minute must not unsubscribe a working phone');
  withFcmCreds(false);
});

test('a server-side FCM credential failure never blames the device', async () => {
  withFcmCreds(true);
  const { result } = await withStubbedPush(
    [OAUTH,
      { match: FCM, status: 401, body: { error: { status: 'UNAUTHENTICATED', message: 'invalid credentials' } } },
      { match: EXPO, status: 400, body: { errors: [{ message: 'not an Expo token' }] } }],
    () => sendToDevice({ token: 'fcm-live-token', provider: 'fcm' }, 'T', 'B'),
  );
  assert.equal(shouldDisable(result), false, 'the operator broke the credentials, not the user their phone');
  assert.match(result.error, /UNAUTHENTICATED/, 'and the reason is reported, not swallowed');
  withFcmCreds(false);
});

test('a failed send reports the reason per attempt instead of a bare false', async () => {
  withFcmCreds(false);
  const { result } = await withStubbedPush(
    [{ match: EXPO, status: 500, body: { errors: [{ message: 'Expo is down' }] } }],
    () => sendToDevice({ token: 'ExponentPushToken[abc]', provider: 'expo' }, 'T', 'B'),
  );
  assert.equal(result.ok, false);
  assert.match(result.error, /Expo is down/);
  assert.equal(result.token, '…n[abc]', 'the token never comes back whole');
});

test('only the token\'s own transport may retire it', async () => {
  // Caught against the live Expo API: with FCM unconfigured, an FCM token falls back to
  // Expo, which rejects it as "not a valid Expo push token". That is Expo being the wrong
  // address, not the device being gone — disabling on it would mean configuring FCM later
  // fixed nothing, because the row was already dead.
  withFcmCreds(false);
  const { result } = await withStubbedPush(
    [{ match: EXPO, body: { data: [{ status: 'error', message: 'not a valid Expo push token', details: { error: 'DeviceNotRegistered' } }] } }],
    () => sendToDevice({ token: 'dHhZ0nQ3S:APA91bH-real-fcm-token', provider: 'fcm' }, 'T', 'B'),
  );
  assert.equal(result.ok, false);
  assert.equal(shouldDisable(result), false, 'an FCM token survives an Expo rejection');
  assert.match(result.error, /not a valid Expo push token/, 'but the reason is still reported');
});

// ── Chat: title derivation and the context budget ─────────────────────────────

const stored = (role: 'user' | 'assistant', content: string): any =>
  ({ id: 1, role, content, provider: null, model: null, createdAt: '' });

test('a chat title comes from the first turn, stripped of markdown and collapsed to one line', () => {
  assert.equal(deriveTitle('## **Why** is `git rebase` scary?'), 'Why is git rebase scary?');
  assert.equal(deriveTitle('First line\n\nsecond paragraph'), 'First line second paragraph');
  assert.equal(deriveTitle('   '), 'New chat', 'a blank first turn still needs a label');
  assert.equal(deriveTitle(undefined as any), 'New chat');
});

test('a long first turn is capped so it cannot deform the conversation rail', () => {
  const t = deriveTitle('x'.repeat(400));
  assert.equal(t.length, 58, '57 chars plus the ellipsis');
  assert.ok(t.endsWith('…'));
  assert.equal(deriveTitle('y'.repeat(60)).length, 60, 'exactly at the limit is left whole');
});

test('the context budget keeps the newest whole turns, dropping the oldest first', () => {
  const history = Array.from({ length: 30 }, (_, i) =>
    stored(i % 2 ? 'assistant' : 'user', `turn ${i}`));
  const kept = withinBudget(history);
  assert.equal(kept.length, 20, 'bounded by CONTEXT_TURNS');
  assert.equal(kept[0].content, 'turn 10', 'oldest dropped, not newest');
  assert.equal(kept[kept.length - 1].content, 'turn 29', 'chronological order is preserved');
  assert.deepEqual([...new Set(kept.map((m) => m.role))].sort(), ['assistant', 'user']);
});

test('the character budget drops old turns even when the turn count is fine', () => {
  const kept = withinBudget([
    stored('user', 'a'.repeat(20000)),
    stored('assistant', 'b'.repeat(20000)),
    stored('user', 'what did I just ask?'),
  ]);
  assert.equal(kept.length, 2, 'the 20k pair cannot both fit under CONTEXT_CHARS');
  assert.equal(kept[kept.length - 1].content, 'what did I just ask?');
});

test('one oversized turn is still sent rather than trimmed to nothing', () => {
  // Silently sending an EMPTY history would read to the user as the model ignoring them.
  // Better to send the one turn and let the backend's own truncation be the visible limit.
  const kept = withinBudget([stored('user', 'z'.repeat(50000))]);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].content.length, 50000);
});

// ── Problem statements: HTML → Markdown ──
// These used to be flattened to one unbroken paragraph. Now the statement is the primary
// reading surface in the interview room, so its block structure has to survive the conversion.

test('statement HTML keeps its block structure as markdown', () => {
  const md = htmlToMarkdown(`<p>Given an array <code>nums</code>, return the <strong>maximum</strong> sum.</p>
    <p><strong>Example 1:</strong></p>
    <pre>Input: nums = [1,2,3]
Output: 6</pre>
    <p><strong>Constraints:</strong></p>
    <ul><li><code>1 &lt;= nums.length &lt;= 10<sup>4</sup></code></li><li><code>nums[i]</code> is an integer</li></ul>`);
  assert.match(md, /`nums`/, 'inline code survives');
  assert.match(md, /\*\*maximum\*\*/, 'bold survives');
  assert.match(md, /```text\nInput: nums = \[1,2,3\]\nOutput: 6\n```/, 'pre becomes a fenced text block');
  assert.match(md, /^- `1 <= nums\.length <= 10\^4`$/m, 'list items become tight bullets, sup becomes ^');
  assert.equal(md.split('\n').filter((l) => l.trim() === '- ').length, 0, 'no empty bullets');
});

test('statement conversion decodes entities and drops tag attributes', () => {
  // `<strong class="...">` is what LeetCode actually ships; an attribute-blind regex missed it
  // and leaked the raw tag into the reader.
  const md = htmlToMarkdown('<p><strong class="example">Note:</strong> a &lt; b &amp;&amp; b &gt; c&nbsp;always.</p>');
  assert.match(md, /\*\*Note:\*\*/, 'attributes on a tag do not defeat the match');
  assert.match(md, /a < b && b > c always\./, 'entities decode, nbsp becomes a plain space');
  // Not a bare "<" check: the decoded text legitimately contains "a < b".
  assert.doesNotMatch(md, /<\/?[a-z][^>]*>/i, 'no raw tag survives');
});

test('statement conversion collapses runaway blank lines but keeps paragraph breaks', () => {
  const md = htmlToMarkdown('<p>one</p><br><br><br><div></div><p>two</p>');
  assert.equal(md, 'one\n\ntwo');
});

test('clipping a statement cuts at a block boundary, never mid-fence', () => {
  const md = ['intro', '', '```text', 'Input: 1', 'Output: 2', '```', '', 'tail'].join('\n');
  const clipped = clipMarkdown(md, 24);
  assert.ok(clipped.length <= 24 + 2, 'respects the budget');
  assert.equal((clipped.match(/```/g) || []).length % 2, 0, 'fences stay balanced');
  assert.ok(!clipped.includes('Output: 2') || clipped.trimEnd().endsWith('```'));
});

test('clipping leaves a short statement untouched', () => {
  const md = 'short enough\n\n- a bullet';
  assert.equal(clipMarkdown(md, 500), md);
});

// ── Retrieval: chunking and the lexical signals the relevance gate depends on ──
// These guard the two bugs that made Ask the Library deny having material it owned: a document
// indexed only to its first 1500 characters, and degenerate fragments outranking real prose.

test('chunking indexes the WHOLE document, not a truncated prefix', () => {
  const body = Array.from({ length: 12 }, (_, i) =>
    `## Section ${i}\n\n${'This section explains a distinct idea in enough words to be retrievable. '.repeat(6)}`,
  ).join('\n');
  const chunks = chunkDocument('Long Lesson', body);
  assert.ok(chunks.length > 1, 'a long document produces several passages');
  // The old single-vector path indexed 1500 chars; every later section was unsearchable.
  const indexed = chunks.join('').length;
  assert.ok(indexed > body.length * 0.8, `indexes most of the body (got ${indexed} of ${body.length})`);
  const last = body.slice(-120).replace(/\s+/g, ' ').trim().slice(0, 40);
  assert.ok(chunks.some((c) => c.replace(/\s+/g, ' ').includes(last)), 'the END of the document is reachable');
});

test('every chunk carries its document title, so a passage cited alone says what it is about', () => {
  const chunks = chunkDocument('TCP vs UDP', '## Handshake\n\n' + 'SYN then SYN-ACK then ACK. '.repeat(20));
  assert.ok(chunks.length > 0);
  for (const c of chunks) assert.ok(c.startsWith('TCP vs UDP'), 'title prefixes the passage');
});

test('chunking drops degenerate fragments that would outrank real prose', () => {
  // A lone "." scored 0.582 against "what is TCP" — higher than a correct 1100-char TCP passage.
  // Near-empty text sits near the corpus mean, and everything is near the corpus mean.
  const real = 'This paragraph carries a genuine explanation with plenty of substantive words in it.';
  const chunks = chunkDocument('Doc', `${real}\n\n.\n\nincluded.\n\n?`);
  for (const c of chunks) {
    const bodyOnly = c.replace(/^Doc\n\n/, '');
    assert.ok(bodyOnly.split(/\s+/).length >= 5, `no fragment passage survives: ${JSON.stringify(bodyOnly)}`);
  }
});

test('a short document still yields one retrievable passage', () => {
  const chunks = chunkDocument('Brief', 'Only a sentence.');
  assert.equal(chunks.length, 1);
  assert.ok(chunks[0].includes('Only a sentence.'));
});

test('query coverage separates topics the library has from ones it does not', () => {
  const lex = buildLexical([
    'TCP vs UDP: the three-way handshake, SYN and ACK, congestion control',
    'Subnetting and CIDR: prefix lengths and address ranges',
  ]);
  // Every content word present → full coverage. This is the signal that admits real questions.
  assert.equal(lex.coverage('what is the TCP handshake'), 1);
  // A word the corpus has never seen drags coverage down, which is what rejects off-topic asks
  // that cosine alone still scores at 0.58-0.61 against some passage.
  assert.ok(lex.coverage('how do I make sourdough bread') < 1);
  assert.ok(lex.coverage('how do I make sourdough bread') < lex.coverage('explain CIDR subnetting'));
});

test('BM25 ranks a passage that shares the query vocabulary above one that does not', () => {
  const texts = [
    'Arrays and the Two-Pointer Trick: walk two indices to collapse a nested loop into one pass',
    'Count and Say: generate the run-length encoding of the previous term',
  ];
  const lex = buildLexical(texts);
  const terms = lex.terms('how do I use the two-pointer technique');
  // Problem rows are cited on this signal precisely because their cosine is uninformative:
  // "Count and Say" scored 0.819 against a TCP question, above the correct lesson's 0.724.
  assert.ok(lex.score(terms, 0) > lex.score(terms, 1), 'the two-pointer passage wins on terms');
  assert.equal(lex.score(lex.terms('sourdough bread baking'), 1), 0, 'no overlap scores zero');
});

test('content terms drop question scaffolding but keep the technical shape', () => {
  const terms = contentTerms('What is the difference between TCP and UDP?');
  assert.ok(terms.includes('tcp') && terms.includes('udp'));
  for (const stop of ['what', 'the', 'between', 'difference']) {
    assert.ok(!terms.includes(stop), `${stop} is scaffolding, not signal`);
  }
});

// ── Interview phase machine ─────────────────────────────────────────────────
// These are the anti-stall invariants. The bug they exist to prevent: an interviewer that probed the
// same edge case on three consecutive turns, never acknowledged a correct answer, and never let the
// candidate reach the editor. Each guard below is the code half of a prompt instruction, because a
// prompt is a request and these have to hold.

const asmt = (o: Partial<Assessment> = {}): Assessment => ({ ...noAssessment(), ...o });
/** Mirrors the internals stripPrivate removes; kept local so the test asserts behaviour, not source. */
const LEAK_WORDS = /\b(examiner|round state|your move|judgement of the message|phase \d\s*\/\s*\d)\b/i;

test('a phase advances when its criterion is satisfied', () => {
  const adv = advancePhase({ ...initialState(), phase: 'approach' }, { satisfied: true, mode: 'code' });
  assert.equal(adv.state.phase, 'complexity');
  assert.equal(adv.advanced, true);
  assert.equal(adv.forcedByBudget, false);
  assert.equal(adv.state.turnsInPhase, 0, 'the new phase starts with a fresh budget');
});

test('a phase advances when its turn budget is spent, even unsatisfied', () => {
  const spec = phaseSpec('approach');
  const adv = advancePhase(
    { ...initialState(), phase: 'approach', turnsInPhase: spec.maxTurns - 1 },
    { satisfied: false, mode: 'code' },
  );
  assert.equal(adv.state.phase, 'complexity', 'the round cannot stall on one phase forever');
  assert.equal(adv.forcedByBudget, true, 'and the scorecard is told it was forced');
});

test('an unsatisfied phase inside its budget does not advance', () => {
  const adv = advancePhase({ ...initialState(), phase: 'approach' }, { satisfied: false, mode: 'code' });
  assert.equal(adv.state.phase, 'approach');
  assert.equal(adv.state.turnsInPhase, 1);
});

test('wrap-up is terminal and phases never run backwards', () => {
  const adv = advancePhase({ ...initialState(), phase: 'wrapup', turnsInPhase: 9 }, { satisfied: true, mode: 'code' });
  assert.equal(adv.state.phase, 'wrapup');
  assert.equal(adv.advanced, false);
});

test('a whiteboard round gets the smaller code budget', () => {
  const at = (mode: 'code' | 'whiteboard') => advancePhase(
    { ...initialState(), phase: 'code', turnsInPhase: 2 }, { satisfied: false, mode });
  assert.equal(at('whiteboard').state.phase, 'dryrun', 'pseudocode needs fewer turns than an editor');
  assert.equal(at('code').state.phase, 'code');
});

test('a wrong or flawed answer can never close a phase on satisfaction', () => {
  // The failure being prevented: an interviewer waving a broken answer through because the model
  // claimed the phase was done. Only the budget may close a phase over a bad answer.
  assert.equal(isSatisfied({ phaseSatisfied: true, verdict: 'wrong', flaw: 'off by one' }), false);
  assert.equal(isSatisfied({ phaseSatisfied: true, verdict: 'partly-correct', flaw: 'off by one' }), false);
  assert.equal(isSatisfied({ phaseSatisfied: true, verdict: 'unclear', flaw: '' }), false);
  assert.equal(isSatisfied({ phaseSatisfied: true, verdict: 'partly-correct', flaw: '' }), true);
  assert.equal(isSatisfied({ phaseSatisfied: true, verdict: 'correct', flaw: '' }), true);
  assert.equal(isSatisfied({ phaseSatisfied: false, verdict: 'correct', flaw: '' }), false);
});

test('normalizeState rejects a bogus phase and clamps the counters', () => {
  const s = normalizeState({ phase: 'ascend-to-godhood', turnsInPhase: 9999, turns: -4, probed: 'nope' });
  assert.equal(s.phase, 'clarify');
  assert.equal(s.turnsInPhase, 12);
  assert.equal(s.turns, 0);
  assert.deepEqual(s.probed, []);
  assert.equal(normalizeState(undefined).phase, 'clarify', 'a missing state is the opening state');
});

test('a client cannot rewind a round that visibly happened', () => {
  // The state travels through the client, so it can arrive cleared or edited. The transcript is the
  // one witness it cannot fake without deleting its own history.
  const transcript = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x' }));
  assert.equal(phaseFloor(transcript), 1, '6 interviewer turns is at least one phase in');
  assert.notEqual(normalizeState({ phase: 'clarify' }, transcript).phase, 'clarify', 'a forged restart is refused');
  assert.equal(normalizeState({ phase: 'dryrun' }, transcript).phase, 'dryrun', 'genuine progress is kept');
  assert.equal(phaseFloor([]), 0);
  assert.ok(phaseFloor(Array.from({ length: 400 }, () => ({ role: 'assistant' }))) < PHASES.length);
});

test('the topic ledger dedupes, and settled wins over reopened', () => {
  let probed = mergeProbed([], [], ['k > N', 'empty list']);
  assert.deepEqual(probed.map((p) => p.topic), ['k-n', 'empty-list']);
  assert.equal(probed.every((p) => !p.settled), true);
  probed = mergeProbed(probed, ['K > n!!'], ['k-n']);
  assert.equal(probed.length, 2, 'the same topic in two spellings is one entry');
  assert.equal(probed.find((p) => p.topic === 'k-n')?.settled, true, 'settled is not reopened');
  assert.ok(mergeProbed(Array.from({ length: 90 }, (_, i) => ({ topic: `t${i}`, settled: false }))).length <= 24);
});

test('one question per turn, and a question mark inside code is not a question', () => {
  assert.equal(oneQuestion('Where does slow land? Also, what is the complexity?'), 'Where does slow land?');
  assert.equal(oneQuestion('What does `a ? b : c` evaluate to?'), 'What does `a ? b : c` evaluate to?');
  assert.equal(oneQuestion('No question here.'), 'No question here.');
});

test('the ack is back-filled from the credit list when the model omits it', () => {
  const a = asmt({ correct: ['the gap of k between the pointers'] });
  assert.equal(
    composeTurn('', 'What does it return when k equals the length?', a),
    'That part is right: the gap of k between the pointers. What does it return when k equals the length?',
  );
  assert.equal(composeTurn('Good.', 'And the complexity?', a), 'Good. And the complexity?');
  assert.equal(composeTurn('', 'And the complexity?', asmt()), 'And the complexity?', 'credit is never invented');
});

test('the outage fallback pins the candidate down rather than challenging them', () => {
  const spec = phaseSpec('approach'), next = phaseSpec('complexity');
  const unclear = fallbackTurn(asmt({ missing: ['whether fast stops on the last node or on NULL'] }), spec, next, false);
  assert.match(unclear, /commit to one thing/);
  assert.match(unclear, /stops on the last node or on NULL/);
  assert.equal((unclear.match(/\?/g) || []).length, 1, 'one question, even on the fallback path');

  const witness = fallbackTurn(asmt({
    precision: 'precise', verdict: 'partly-correct', correct: ['two-pointer'], flaw: 'off by one',
    witness: { input: 'n=5, k=5', theirs: '-1', expected: '1' },
  }), spec, next, false);
  assert.match(witness, /Trace it for me on n=5, k=5/, 'a witness becomes a trace request, not a lecture');
  assert.ok(!/expected|correct answer/i.test(witness), 'the expected answer is never handed over');

  assert.match(fallbackTurn(asmt({ precision: 'precise', verdict: 'correct' }), spec, next, true), /complexity/i);
});

// ── Interview examiner: the witness rule ────────────────────────────────────
// The examiner is the same model class that produced the false objection this change exists to
// delete. What makes it trustworthy is not its prompt but this coercion: no witness, no accusation.

test('a "wrong" verdict with no witness is demoted, not passed through', () => {
  const a = normalizeAssessment({ precision: 'precise', verdict: 'wrong', flaw: 'it feels off', correct: [] });
  assert.equal(a.verdict, 'partly-correct', 'a symptom with no counterexample is not proof of wrong');
  const b = normalizeAssessment({ precision: 'precise', verdict: 'wrong', flaw: '', correct: [] });
  assert.equal(b.verdict, 'unclear', 'no symptom and no witness means we do not know');
});

test('an ambiguous answer cannot carry a verdict', () => {
  // This is the exact bug. The candidate said "return slow->next when fast reaches the end", which
  // is correct if the loop stops on the last node and wrong if it stops on NULL — and the
  // interviewer picked the reading that made them wrong. An unpinned answer is now "unclear": ask.
  const a = normalizeAssessment({
    precision: 'ambiguous', verdict: 'wrong', flaw: 'off by one',
    witness: { input: 'n=5,k=2', theirs: '3', expected: '4' },
  });
  assert.equal(a.verdict, 'unclear');
  assert.equal(a.phaseSatisfied, false);
});

test('a partial witness is not a witness', () => {
  const a = normalizeAssessment({ precision: 'precise', verdict: 'partly-correct', flaw: 'boundary', witness: { input: 'n=1,k=1' } });
  assert.equal(a.witness, null, 'without theirs AND expected there is nothing checkable');
});

test('a correct verdict carries no flaw and no witness', () => {
  const a = normalizeAssessment({
    precision: 'precise', verdict: 'correct', flaw: 'leftover', phaseSatisfied: true,
    witness: { input: 'x', theirs: 'y', expected: 'z' }, correct: ['the k-gap two-pointer'],
  });
  assert.equal(a.flaw, '');
  assert.equal(a.witness, null);
  assert.equal(a.phaseSatisfied, true);
  assert.deepEqual(a.correct, ['the k-gap two-pointer']);
});

test('the examiner fails toward asking, never toward objecting', () => {
  for (const junk of [null, undefined, 'not json', 42, {}]) {
    const a = normalizeAssessment(junk);
    assert.equal(a.verdict, 'unclear');
    assert.equal(a.phaseSatisfied, false);
    assert.equal(a.witness, null);
  }
});

test('a traced answer with nothing missing is precise, not ambiguous', () => {
  // A model that walked the algorithm and then filed no missing commitments was not uncertain about
  // the candidate's WORDS — it just declined to commit. Leaving that as "ambiguous" is what made the
  // interviewer ask a candidate to restate the loop condition they had stated one line earlier.
  const a = normalizeAssessment({
    precision: 'ambiguous', verdict: 'unclear', missing: [],
    trace: 'n=5,k=2: fast at node 3 after setup, loop runs twice, slow at node 3, returns 3; reference says 4',
  });
  assert.equal(a.precision, 'precise');
});

test('a second consecutive unclear stops asking and demands a trace', () => {
  // The relocation risk: the pin-down question is the right first move on an unjudgeable answer, but
  // asking it twice is the original complaint again. Escalation is deterministic, not prompt hope.
  assert.equal(escalateUnclear({ ...initialState(), lastVerdict: 'unclear' }, 'unclear'), true);
  assert.equal(escalateUnclear({ ...initialState(), lastVerdict: 'correct' }, 'unclear'), false);
  assert.equal(escalateUnclear(initialState(), 'unclear'), false, 'the first unclear may still ask');
  assert.equal(escalateUnclear({ ...initialState(), lastVerdict: 'unclear' }, 'wrong'), false);

  const escalated = fallbackTurn(asmt({ correct: ['two-pointer'] }), phaseSpec('approach'), phaseSpec('complexity'), false, true);
  assert.match(escalated, /walk your own algorithm/);
  assert.ok(!/commit to one thing/.test(escalated), 'it must not re-ask the pin-down');
  assert.equal((escalated.match(/\?/g) || []).length, 0, 'a directive to trace needs no question mark');
});

test('the last verdict survives a round-trip through the client', () => {
  assert.equal(normalizeState({ phase: 'approach', lastVerdict: 'unclear' }).lastVerdict, 'unclear');
  assert.equal(normalizeState({ phase: 'approach', lastVerdict: 'nonsense' }).lastVerdict, undefined);
  const adv = advancePhase({ ...initialState(), lastVerdict: 'unclear' }, { satisfied: false, mode: 'code' });
  assert.equal(adv.state.lastVerdict, 'unclear', 'advancing a phase does not forget it');
});

test('the private machinery never reaches the candidate', () => {
  // Observed on a live round: "Since the examiner could not pin down your answer, commit to…".
  const leaked = 'Since the examiner could not pin down your answer, commit to one thing. Does your loop stop at the last node or at NULL?';
  const clean = stripPrivate(leaked);
  assert.ok(!/examiner/i.test(clean), 'the examiner is never mentioned to the candidate');
  assert.match(clean, /Does your loop stop at the last node or at NULL\?/, 'the real question survives');

  for (const leak of ['Phase 2/6 is next.', 'YOUR MOVE: confirm it.', "Per the examiner's judgement of the message above, no."]) {
    assert.ok(!LEAK_WORDS.test(stripPrivate(leak)), `stripped: ${leak}`);
  }
  assert.equal(stripPrivate('What is the complexity of that?'), 'What is the complexity of that?', 'ordinary speech is untouched');
  assert.equal(composeTurn('The examiner says you are right.', 'And the space complexity?', asmt({ correct: ['two-pointer'] })),
    'That part is right: two-pointer. And the space complexity?', 'a leaked ack is replaced by real credit');
});

// ── Difficulty calibration ──────────────────────────────────────────────────

test('difficulty reaches generators as demands, not an adjective', () => {
  // The six UI labels are two synonym triples plus expert; storing the band means a difficulty
  // filter matches what the user picked regardless of which synonym they picked it under.
  assert.equal(diffBand('hard'), 'advanced');
  assert.equal(diffBand('MEDIUM'), 'intermediate');
  assert.equal(diffBand('easy'), 'beginner');
  assert.equal(diffBand('expert'), 'expert');
  assert.equal(diffBand(undefined), 'beginner', 'absent difficulty falls to the floor, never throws');
  assert.equal(diffBand('???'), 'beginner');

  // Each band's exercise brief must carry its load-bearing demand — the sentence that stops a
  // "hard" exercise being a for-loop. If someone edits the brief and drops it, this is the tripwire.
  assert.match(diffBrief('exercise', 'hard'), /too slow for the stated constraints/i);
  assert.match(diffBrief('exercise', 'expert'), /competitive programmer/i);
  assert.match(diffBrief('question', 'advanced'), /multi-step reasoning/i);
  assert.match(diffBrief('question', 'expert'), /counterexample/i);
  assert.match(diffBrief('lesson', 'expert'), /NOT in the text/);
  assert.match(diffBrief('lab', 'advanced'), /chain/i);

  // The word budget scales with the band — an advanced treatment does not fit in 300 words.
  const [bLo] = lessonWords('beginner');
  const [xLo] = lessonWords('expert');
  assert.ok(xLo >= 2 * bLo, `expert floor (${xLo}) should dwarf beginner floor (${bLo})`);
});

test('a generated exercise states the task, never the method', () => {
  // Verbatim from a live advanced generation: the statement handed over the whole algorithm, which
  // makes the difficulty calibration self-defeating — the harder the band, the more the model
  // explains, so the exercise that most needs thinking is the one that requires none.
  const leaked = `You are given N intervals [start, end]. You must select the maximum number of non-overlapping intervals.

Constraints:
- 1 <= N <= 2*10^5
- Time limit: 1.0s

Note: A naive O(N^2) approach will fail. You must use the greedy strategy: sort intervals by their end times and pick the first one that doesn't overlap with the previously selected one.`;
  const clean = stripSolutionHints(leaked);
  assert.ok(!/greedy/i.test(clean), 'the algorithm is gone');
  assert.ok(!/sort intervals by their end times/i.test(clean), 'and so are its steps');

  // What must SURVIVE: the task, and the constraints. A required complexity is part of the
  // problem, not a hint about how to reach it — stripping it would make the exercise unstatable.
  assert.match(clean, /maximum number of non-overlapping intervals/);
  assert.match(clean, /1 <= N <= 2\*10\^5/);
  assert.match(clean, /Time limit: 1\.0s/);
  assert.match(clean, /naive O\(N\^2\) approach will fail/, 'saying the naive way is too slow is a constraint, not a method');

  // An ordinary statement is untouched.
  const fine = 'Read an integer N, then N integers. Print their sum.\n\nConstraints:\n- 1 <= N <= 100';
  assert.equal(stripSolutionHints(fine), fine);
  // A statement that legitimately says "sort" as the TASK is not a method hint about something else.
  assert.equal(stripSolutionHints('Print the input numbers in sorted order.'), 'Print the input numbers in sorted order.');
});

// ── Technique-leak guard ────────────────────────────────────────────────────

test('a hint may point at a property, never name the technique', () => {
  // The speaker's context names the solution twice over — keyInsight and the official topic tags —
  // and a hint turn invites a "leading" question. The boundary cannot rest on the prompt.
  const publicText = 'Kth from End of Linked List. Given a linked list, return the kth node from the end.';
  const leak = 'Think about using two pointers here. What would the gap between them be?';
  const leaks = leakedTech(leak, publicText);
  assert.deepEqual(leaks, ['two pointers']);
  assert.equal(redactTech(leak, leaks), 'What would the gap between them be?', 'the clean question survives');

  const nudge = 'What happens if you walk the list twice — once to measure, once to fetch?';
  assert.deepEqual(leakedTech(nudge, publicText), [], 'pointing at a property is not naming the move');
});

test('what the candidate has said is fair game; what they have not is not', () => {
  const said = 'Problem statement here.\nI was thinking of a hash map to store the indices.';
  assert.deepEqual(leakedTech('Good — a hash table works. What do you store as the key?', said), [],
    'hash map unlocks hash table: same family, either spelling');
  assert.deepEqual(leakedTech('Have you considered a heap instead?', said), ['heap'],
    'a different technique is still a leak even mid-discussion');
});

test('the problem\'s own public text unlocks its vocabulary', () => {
  const stmt = 'Implement Queue using Stacks. Implement a FIFO queue using only two stacks.';
  assert.deepEqual(leakedTech('Push everything onto the first stack. What breaks on pop?', stmt), [],
    'a problem ABOUT stacks makes "stack" sayable');
  // XOR problems, dictionary problems (Word Break) etc. work the same way — the statement grounds
  // the term, so the guard never mangles a round about that very structure.
  assert.deepEqual(leakedTech('Could XOR help?', 'Single Number: every element appears twice except one.'), ['xor'],
    'but a technique the statement does NOT name stays off-limits');
});

test('complexity talk about their own approach is not a technique suggestion', () => {
  const publicText = 'Some tree problem. I would solve it recursively.';
  assert.deepEqual(leakedTech('What is the depth of the call stack in the worst case?', publicText), [],
    '"call stack" is not a data-structure hint');
  assert.deepEqual(leakedTech('How much stack space does that use?', publicText), []);
  assert.deepEqual(leakedTech('Could you use a stack to avoid recursion?', publicText), ['stack'],
    'an actual stack suggestion still fires');
});

test('short technique names need word boundaries', () => {
  assert.deepEqual(leakedTech('Standard pens cost more.', 'x'), [], 'no substring matches');
  assert.deepEqual(leakedTech('Would DP help here?', 'x'), ['dynamic programming']);
  assert.deepEqual(leakedTech('Try a two-pointer walk.', 'x'), ['two pointers'], 'hyphenation is normalized');
  assert.equal(redactTech('Try a two-pointer walk.', ['two pointers']), '',
    'a reply that is nothing but leak redacts to empty — the caller must serve its fallback');
});

// ── Company targeting ───────────────────────────────────────────────────────

test('GfG tag aliases resolve, because the display name returns nothing', () => {
  // Measured: company=Meta -> 0 problems, company=Facebook -> 51. Same for SAP/SAP Labs (40),
  // Walmart Labs/Walmart (63), X/Twitter (7) and TCS/tcs (15). Taking the display name literally
  // reported zero tagged problems for four major employers that between them have 161.
  assert.equal(gfgTagFor('Meta'), 'Facebook');
  assert.equal(gfgTagFor('SAP'), 'SAP Labs');
  assert.equal(gfgTagFor('X (Twitter)'), 'Twitter');
  assert.equal(gfgTagFor('TCS'), 'tcs');
  assert.equal(gfgTagFor('Amazon'), 'Amazon', 'a company whose spelling already works is unchanged');
  // An old name a user might still type must reach the same employer, not a dead end.
  assert.equal(canonicalCompany('Facebook'), 'Meta');
  assert.equal(canonicalCompany('Twitter'), 'X (Twitter)');
  assert.equal(gfgTagFor('facebook'), 'Facebook', 'lookup is case-insensitive');
});

test('every company the picker offers can actually be sourced', () => {
  // The failure this prevents: a name in the dropdown with no tagged problems AND no house style,
  // which produces an interview grounded in nothing at all.
  const ungrounded = COMPANY_NAMES.filter((n) => {
    const c = companyCoverage(n);
    return c.gfgTotal === 0 && c.profile === 'none';
  });
  // IIT Bombay is in the upstream vocabulary but is a research institute, not a company loop; it has
  // no house style to describe and inventing one would be worse than declining.
  assert.deepEqual(ungrounded, ['IIT Bombay'], `ungrounded: ${ungrounded.join(', ')}`);
  assert.ok(COMPANY_NAMES.length > 480, `expected the full vocabulary, got ${COMPANY_NAMES.length}`);
});

test('the companies that were missing are present and grounded', () => {
  for (const n of ['Arista Networks', 'InMobi', 'Nvidia', 'Zomato', 'Sprinklr', 'Quadeye']) {
    assert.ok(COMPANY_NAMES.includes(n), `${n} is selectable`);
    const p = companyProfile(n);
    assert.ok(p, `${n} has a profile to ground a generated problem`);
    assert.ok(p.topics.length && p.rounds && p.followUp, `${n}'s profile is complete`);
  }
  assert.equal(companyProfile('Quadeye')?.viaSector, 'quantitative trading / HFT');
  assert.equal(companyProfile('Arista Networks')?.viaSector, 'networking, systems, storage and silicon');
  assert.equal(companyProfile('Amazon')?.viaSector, undefined, 'a profiled company is not diluted to its sector');
});

test('a sector-derived brief says it is the sector norm, not the employer\'s process', () => {
  const sector = companyStyleBrief('Quadeye');
  assert.match(sector, /no company-specific profile for Quadeye/);
  assert.match(sector, /probability/i);
  const exact = companyStyleBrief('Amazon');
  assert.ok(!/no company-specific profile/.test(exact), 'a real profile does not disclaim itself');
  assert.equal(companyStyleBrief('Definitely Not A Real Employer Ltd'), '', 'an unknown company grounds nothing');
});

test('every sector member exists in the vocabulary and belongs to exactly one sector', () => {
  // A typo here is invisible at runtime: the company silently loses its grounding and the
  // interviewer is handed nothing, which is the failure mode this whole layer exists to remove.
  const known = new Set(COMPANY_NAMES.map((n) => n.toLowerCase()));
  const home = new Map();
  for (const s of SECTOR_PROFILES) {
    assert.ok(s.topics.length && s.rounds && s.followUp, `${s.id} is fully described`);
    for (const m of s.members) {
      assert.ok(known.has(m.toLowerCase()), `${s.id} lists "${m}", which is not in the vocabulary`);
      assert.equal(home.get(m.toLowerCase()) ?? s.id, s.id, `"${m}" is in two sectors`);
      home.set(m.toLowerCase(), s.id);
    }
  }
});

// ── Company problems (LeetCode tags) ────────────────────────────────────────

const cp = (o: Partial<CompanyProblem>): CompanyProblem => ({
  slug: o.slug ?? 's', title: o.title ?? 'T', difficulty: o.difficulty ?? 'medium',
  topics: o.topics ?? [], frequency: o.frequency ?? 50, recency: o.recency ?? 4,
});

test('a company draws from what it asks NOW, not what it asked once', () => {
  const g = companyProblems('Google');
  assert.ok(g.length > 50, `Google should have a deep pool, got ${g.length}`);
  // Recency is the primary sort key. If this inverts, every round drifts to stale questions.
  for (let i = 1; i < g.length; i++) {
    assert.ok(g[i].recency >= g[i - 1].recency, `out of order at ${i}: r${g[i - 1].recency} then r${g[i].recency}`);
  }
  const p = g[0];
  assert.ok(p.slug && p.title, 'a drawn problem is identifiable');
  assert.ok(['easy', 'medium', 'hard'].includes(p.difficulty), `difficulty is graded: ${p.difficulty}`);
  assert.ok(p.topics.length, 'topics survive the index round-trip');
  // The statement is NOT carried: it is fetched first-party at interview time, never vendored.
  assert.ok(!('statement' in p), 'no problem prose is held locally');
});

test('the repo\'s directory names resolve to our display names', () => {
  // These four are the spellings that silently return nothing when alias resolution breaks: the
  // company reports zero problems and the round quietly downgrades to a generated one.
  for (const n of ['Meta', 'TCS', 'X (Twitter)', 'Walmart', 'Amazon']) {
    assert.ok(companyProblems(n).length > 0, `${n} resolves to a real problem list`);
  }
  assert.equal(companyProblems('Definitely Not A Real Employer Ltd').length, 0);
});

test('the companies that were missing now have real problems, not just a style', () => {
  // The whole point of the LeetCode layer: GfG had 0 for Arista and 4 for Nvidia.
  for (const [n, min] of [['Arista Networks', 30], ['Nvidia', 100], ['Zomato', 20], ['Sprinklr', 30]] as const) {
    const got = companyProblems(n).length;
    assert.ok(got >= min, `${n}: expected >= ${min} tagged problems, got ${got}`);
  }
  const cov = companyCoverage('Arista Networks');
  assert.equal(cov.gfgTotal, 0, 'GfG genuinely has nothing for Arista');
  assert.ok(cov.rich, 'but LeetCode does, so the round is drawn rather than generated');
});

test('L4 and L5 draw hard problems; L1 does not', () => {
  // The level bands are the entire contract of levels 4 and 5 — an L5 round that serves an easy
  // problem is the feature silently not working, and nothing else in the pipeline would catch it.
  const pool = [
    cp({ slug: 'e1', difficulty: 'easy', recency: 1, frequency: 100 }),
    cp({ slug: 'm1', difficulty: 'medium', recency: 1, frequency: 90 }),
    cp({ slug: 'h1', difficulty: 'hard', recency: 3, frequency: 10 }),
  ];
  // Sampling is weighted-random, so assert over many draws rather than one.
  const draw = (level: number) => new Set(
    Array.from({ length: 200 }, () => pickCompanyProblem(pool, levelSpec(level))?.difficulty));

  assert.deepEqual([...draw(5)], ['hard'], 'L5 draws ONLY hard, even though hard is the least recent');
  assert.deepEqual([...draw(1)], ['easy'], 'L1 draws ONLY easy');
  const l4 = draw(4);
  assert.ok(l4.has('medium') && !l4.has('easy'), `L4 draws medium/hard but never easy, got ${[...l4]}`);
});

test('a level with nothing in its band still gets an interview', () => {
  // A company with only easy problems must not sink an L5 round: an off-level company problem beats
  // abandoning the company target the candidate asked for.
  const easyOnly = [cp({ slug: 'e1', difficulty: 'easy' }), cp({ slug: 'e2', difficulty: 'easy' })];
  const got = pickCompanyProblem(easyOnly, levelSpec(5));
  assert.ok(got && got.difficulty === 'easy', 'falls back rather than returning nothing');
  assert.equal(pickCompanyProblem([], levelSpec(5)), null, 'an empty pool is still null');
});

test('the draw is varied, and weighted toward what is asked most recently', () => {
  // Deterministic ranking would serve the same problem every round; uniform random would throw away
  // the recency data. Both failure modes are invisible without this test.
  const pool = [
    cp({ slug: 'fresh', difficulty: 'medium', recency: 1, frequency: 90 }),
    cp({ slug: 'stale', difficulty: 'medium', recency: 4, frequency: 90 }),
  ];
  const spec = levelSpec(3);
  const seen = new Map<string, number>();
  for (let i = 0; i < 600; i++) {
    const s = pickCompanyProblem(pool, spec)!.slug;
    seen.set(s, (seen.get(s) ?? 0) + 1);
  }
  assert.equal(seen.size, 2, 'both problems can come up — the round is not deterministic');
  assert.ok(seen.get('fresh')! > seen.get('stale')!,
    `recent should dominate: fresh=${seen.get('fresh')} stale=${seen.get('stale')}`);
});

test('the interviewer gets a house style, and it cannot license a leak', () => {
  const s = companyProbeStyle('Amazon');
  assert.match(s, /HOUSE STYLE/);
  assert.match(s, /never justifies/i, 'the scope limit travels with the style');
  // It must not tell a live interviewer to WRITE a problem — that is the generation brief's verb,
  // and mid-round it reads as "here is a new problem for you".
  assert.ok(!/Write a problem/i.test(s), 'the generation instruction never reaches the speaker');
  assert.match(companyProbeStyle('Quadeye'), /inferred from/, 'a sector-derived style says so');
  assert.equal(companyProbeStyle('Definitely Not A Real Employer Ltd'), '');
});

test('measured coverage is carried per source, not assumed or merged away', () => {
  const amazon = companyCoverage('Amazon');
  assert.ok(amazon.gfgTotal > 100, `Amazon should have hundreds of GfG problems, got ${amazon.gfgTotal}`);
  assert.equal(amazon.rich, true);
  assert.equal(companyCoverage('Arista Networks').gfgTotal, 0, 'GfG really has nothing for Arista');
  assert.equal(companyCoverage('Meta').gfgTotal > 0, true, 'coverage follows the alias, not the display name');

  // Zomato is the case that shows why the two sources are counted separately rather than summed
  // into one opaque number: GfG has exactly one tagged problem, which alone is nowhere near a
  // varied round, but LeetCode has ~27 — so the round IS drawn, and `rich` must say so.
  const zomato = companyCoverage('Zomato');
  assert.equal(zomato.gfgTotal, 1, `GfG thinness is still recorded honestly, got ${zomato.gfgTotal}`);
  assert.ok(zomato.lcTotal >= 20, `LeetCode carries the round: ${zomato.lcTotal}`);
  assert.ok(zomato.rich, 'either source being deep enough makes the company drawable');
});
