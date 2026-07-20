import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, encryptSecret, decryptSecret } from '../src/crypto.js';
import { parseJSON } from '../src/ai/generation.js';
import { LANGS, supportedLanguages } from '../src/code/runner.js';
import { fetchAuthedSubmissionsPaged, leetcodeAdapter } from '../src/integrations/leetcode.js';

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

/** A fake LeetCode authed dump of `total` submissions, served 20 per page. */
function stubDump(total: number, onCall?: (offset: number) => void) {
  return async (url: any): Promise<any> => {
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
