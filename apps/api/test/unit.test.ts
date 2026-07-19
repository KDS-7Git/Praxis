import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, encryptSecret, decryptSecret } from '../src/crypto.js';
import { parseJSON } from '../src/ai/generation.js';
import { LANGS, supportedLanguages } from '../src/code/runner.js';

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
