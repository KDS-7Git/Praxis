import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { generate } from '../ai/provider.js';
import { genJSON } from '../ai/generation.js';
import { query } from '../db.js';
import { upsert } from '../dialect.js';
import { LABS_DIR, sha256, seedLabs } from './service.js';
import { upsertEmbedding } from '../ai/embeddings.js';

const exec = promisify(execFile);
const docker = (args: string[], timeout = 180000) => exec('docker', args, { timeout });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Strip ``` fences and any leading prose so a plain-code generation yields runnable source. */
function stripFences(s: string): string {
  const m = String(s || '').match(/```(?:python|py)?\s*([\s\S]*?)```/i);
  return (m ? m[1] : String(s || '')).replace(/^\s*here('?s| is)[^\n]*\n/i, '').trim();
}

// Content failures the USER can fix by retrying (bad model output) vs infrastructure
// failures the OPERATOR must fix (Docker/model down). Prefixes drive job status + the
// message shown in AI Studio, so a lab is never silently "rejected" for an infra reason.
class LabRejected extends Error { constructor(reason: string) { super('lab rejected: ' + reason); } }
class LabInfra extends Error { constructor(reason: string) { super('lab error: ' + reason); } }

/** fetch with a hard timeout — a generated (untrusted) app must never stall the worker. */
async function fetchText(url: string, opts: RequestInit = {}, ms = 6000): Promise<{ ok: boolean; text: string }> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    return { ok: r.ok, text: await r.text() };
  } catch {
    return { ok: false, text: '' };
  } finally {
    clearTimeout(t);
  }
}

const DOCKERFILE = `FROM python:3.11-alpine
WORKDIR /app
COPY app.py .
RUN adduser -D -H labuser
USER labuser
EXPOSE 5000
HEALTHCHECK --interval=5s --timeout=3s --retries=6 CMD wget -qO- http://127.0.0.1:5000/health || exit 1
CMD ["python", "app.py"]
`;

interface GenLab {
  slug: string; title: string; summary: string; guide: string; brief?: string; flag: string;
  app_py: string;
  exploit: { method: 'GET' | 'POST'; path: string; query?: Record<string, string>; form?: Record<string, string> };
}

/**
 * Generate a vulnerable web lab with a local model, then PROVE it is exploitable:
 * build → run isolated → perform the model's stated exploit → confirm the flag appears.
 * Only a validated lab is published; anything else is rejected (job records why).
 *
 * mode='practice' additionally asks for a SPOILER-FREE brief (goal + rules, no how/why)
 * — the walkthrough stays gated behind an explicit reveal in the UI.
 */
export async function generateAndValidateLab(category: string, difficulty: string, theme: string, mode: 'guided' | 'practice' = 'guided') {
  const flag = `praxis{gen_${randomBytes(4).toString('hex')}}`;
  const practice = mode === 'practice';
  // Category guidance: every lab is delivered as ONE self-contained Python HTTP service
  // (so it can be built, run isolated, and auto-validated), but the challenge THEME can be
  // any CTF category — the app embeds the artifact (ciphertext, capture, blob, endpoint…).
  const CATEGORY_HINT: Record<string, string> = {
    web: 'a classic web vulnerability (injection, IDOR, auth bypass, SSRF, path traversal, XSS-to-flag…).',
    crypto: 'a cryptography challenge: serve a ciphertext/params and reveal the flag when the correct plaintext/key is submitted (weak/misused primitive, e.g. XOR, ECB, small RSA).',
    forensics: 'a forensics challenge: serve a file/log/blob at an endpoint; reveal the flag when the hidden artifact is extracted and submitted.',
    reversing: 'a reversing-style challenge: serve an obfuscated token/algorithm; reveal the flag when the correct derived value is submitted.',
    pwn: 'a logic/exploitation challenge expressible over HTTP (state machine abuse, integer/logic bug) that reveals the flag when broken.',
    network: 'a protocol/recon challenge over HTTP: hidden headers/endpoints/verbs that reveal the flag when found.',
    osint: 'a recon challenge: clues across endpoints that lead to the flag when correlated.',
    stego: 'a steganography challenge: serve data with a hidden payload; reveal the flag when the payload is recovered and submitted.',
    cloud: 'a cloud-misconfig style challenge (exposed metadata/keys/buckets emulated in-app) that reveals the flag when abused.',
    misc: 'a self-contained misc challenge that reveals the flag when the intended trick is performed.',
  };
  const catHint = CATEGORY_HINT[category] ?? CATEGORY_HINT.misc;

  // Fail fast with a CLEAR, actionable message if Docker is unusable — labs are built,
  // run isolated, and auto-exploited to validate, so Docker is a hard requirement. Without
  // this, a missing daemon surfaced as a mislabeled "rejected" with an empty message.
  try { await docker(['version', '--format', '{{.Server.Version}}'], 8000); }
  catch { throw new LabInfra('Docker is not reachable on the server. Labs are built and auto-validated in throwaway containers, so Docker must be installed and running (and, in the container deployment, the /var/run/docker.sock socket mounted). Start Docker and try again.'); }

  const sys = `You build INTENTIONALLY VULNERABLE, self-contained teaching challenges delivered as a single Python HTTP service (isolated CTF targets) using ONLY Python stdlib (http.server, socketserver, sqlite3, os, subprocess, hashlib, base64, binascii, html, urllib, json, re). The service listens on 0.0.0.0:5000, has a GET /health returning "ok", reads the flag from os.environ["FLAG"], and reveals that flag in an HTTP response ONLY when the intended challenge is solved. This is a ${category} challenge: ${catHint} Keep it self-contained and correct.`;

  // ── Step 1: small JSON — metadata + the exploit recipe. Deliberately NO program body
  // inside the JSON (packing a whole program into a JSON string is where local models most
  // often break), so this parses reliably. ──
  const briefField = practice
    ? `"brief":"markdown: the challenge goal + rules ONLY — what to achieve and any constraints. MUST NOT reveal the vulnerability type, the exploit, or any hint on how to solve it.",`
    : '';
  const metaUser = `Design a ${difficulty} ${category} challenge lab${theme ? ' themed: ' + theme : ''}. Respond as JSON ONLY:
{"slug":"kebab-case","title":"...","summary":"one line",${briefField}"guide":"markdown: objective, how to exploit, why it works, the fix (secure code)","exploit":{"method":"GET|POST","path":"/...","query":{"param":"payload"},"form":{"param":"payload"}}}
The exploit object must describe the EXACT request that makes the app print the flag. Use "query" for GET params or "form" for POST form fields (omit the unused one).${practice ? ' The "brief" must be solvable-from-scratch: state the goal without spoiling the technique.' : ''}`;
  let lab: GenLab;
  try { lab = await genJSON<GenLab>(sys, metaUser, 1500); }
  catch { throw new LabRejected('the model did not return a valid lab spec (JSON). Try again, or pick a more specific topic.'); }
  if (!lab.slug || !lab.title || !lab.exploit?.path) throw new LabRejected('the model omitted required fields (slug / title / exploit). Try again.');

  // ── Step 2: the vulnerable app as PLAIN Python (fence-stripped), built to match the
  // exploit recipe above. Generating code as plain text (not a JSON string) is far more
  // reliable with local models. ──
  const exploitInputs = JSON.stringify(lab.exploit.query || lab.exploit.form || {});
  const appUser = `Write the COMPLETE Python program for this ${category} challenge.
Hard requirements:
- Use ONLY the Python standard library.
- Listen on 0.0.0.0:5000. A GET request to /health must return exactly the body: ok
- Read the flag with exactly: flag = os.environ["FLAG"]
- Reveal that flag in the HTTP response ONLY when this exact request solves the challenge: ${lab.exploit.method} ${lab.exploit.path} with parameters ${exploitInputs}
- The intended vulnerability: ${catHint}
- The program must run to completion with no missing imports and no syntax errors.
Output ONLY the raw Python source code. No prose, no explanation, no markdown fences.`;
  let appRaw: string;
  try { appRaw = await generate(sys, appUser, { maxTokens: 3500, temperature: 0.3 }); }
  catch (e) { throw new LabInfra('the code model could not be reached (' + (e instanceof Error ? e.message : String(e)) + '). Is Ollama running?'); }
  lab.app_py = stripFences(appRaw);
  lab.flag = 'USE_ENV';
  if (!lab.app_py || lab.app_py.length < 40) throw new LabRejected('the model produced no usable app code. Try again.');
  if (!/os\.environ\[["']FLAG["']\]|os\.environ\.get\(["']FLAG|os\.getenv\(["']FLAG/.test(lab.app_py)) {
    throw new LabRejected('the generated app never reads the flag from the FLAG environment variable. Try again.');
  }

  const slug = 'gen-' + lab.slug.replace(/[^a-z0-9-]/gi, '-').toLowerCase().slice(0, 40);
  const dir = join(LABS_DIR, slug);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'app.py'), lab.app_py);
  await writeFile(join(dir, 'Dockerfile'), DOCKERFILE);
  const briefFallback = `## Goal\n${lab.summary || 'Exploit the vulnerability in this app and capture the flag.'}\n\nFind and exploit the flaw yourself, then submit the \`praxis{...}\` flag. Stuck? Reveal the walkthrough when you're ready.`;
  const manifest = {
    slug, title: lab.title || slug, category, difficulty,
    points: difficulty === 'hard' ? 200 : difficulty === 'medium' ? 150 : 100,
    containerPort: 5000, requires: [], flag,
    mode, brief: practice ? (lab.brief || briefFallback) : undefined,
    summary: lab.summary || 'AI-generated vulnerability lab.',
    guide: (lab.guide || '') + '\n\n_(AI-generated lab — validated by automated exploit.)_',
  };
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  // ── Validate: build → run isolated → exploit → confirm flag ──
  const token = randomBytes(4).toString('hex');
  const image = `praxis-lab-${slug}`;
  const name = `praxis-genval-${token}`;
  const network = `praxis-net-${token}`;
  const port = 30000 + Math.floor(Math.random() * 20000);
  let validated = false, reason = 'unknown', infra = false;
  try {
    try { await docker(['build', '-t', image, dir], 240000); }
    catch (e) { infra = true; throw new Error('could not build the lab image (' + (e instanceof Error ? e.message.slice(0, 200) : String(e)) + ')'); }
    await docker(['network', 'create', network]).catch(() => {});
    await docker(['run', '-d', '--rm', '--name', name, '--network', network,
      '-p', `127.0.0.1:${port}:5000`, '--memory=256m', '--cpus=0.5', '--pids-limit=256',
      '--cap-drop=ALL', '--security-opt', 'no-new-privileges', '-e', `FLAG=${flag}`, image]);
    // wait for health (bounded fetches so a hung app can't stall the generation worker)
    let up = false;
    for (let i = 0; i < 24; i++) {
      if ((await fetchText(`http://127.0.0.1:${port}/health`, {}, 2000)).ok) { up = true; break; }
      await sleep(500);
    }
    if (!up) { reason = 'the generated app failed to start / stay healthy (likely a bug in its code)'; }
    else {
      const base = `http://127.0.0.1:${port}`;
      // Build the exploit URL safely: model-controlled path must stay on the loopback host
      // (new URL treats "@evil.com/x" as a relative path, not userinfo → no blind SSRF).
      const rawPath = lab.exploit.path.startsWith('/') ? lab.exploit.path : '/' + lab.exploit.path;
      const target = new URL(rawPath, base);
      if (target.hostname !== '127.0.0.1' || target.port !== String(port)) {
        reason = 'exploit path escaped the lab host';
      } else {
        for (const [k, v] of Object.entries(lab.exploit.query ?? {})) target.searchParams.set(k, String(v));
        let res: { ok: boolean; text: string };
        if (lab.exploit.method === 'GET') {
          res = await fetchText(target.toString(), {}, 8000);
        } else {
          const form = new URLSearchParams(lab.exploit.form ?? lab.exploit.query ?? {});
          res = await fetchText(target.toString(), { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() }, 8000);
        }
        validated = res.text.includes(flag);
        reason = validated ? 'ok' : 'the flag was not capturable via the model\'s stated exploit';
      }
    }
  } catch (e) {
    reason = e instanceof Error ? e.message : String(e);
  } finally {
    await docker(['rm', '-f', name]).catch(() => {});
    await docker(['network', 'rm', network]).catch(() => {});
  }

  if (!validated) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await docker(['rmi', '-f', image]).catch(() => {});
    // Infra problems (Docker build/exec) are the operator's to fix → 'error'; a lab that
    // simply failed its own exploit check is a content miss the user can retry → 'rejected'.
    throw infra ? new LabInfra(reason) : new LabRejected(reason);
  }

  // Publish: register the lab (flag hash only) + embed.
  await query(
    `insert into labs (slug, title, category, difficulty, summary, guide, requires, compose_ref, flag_hash, points, mode, brief)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     ${upsert('slug',
       'title=excluded.title, guide=excluded.guide, flag_hash=excluded.flag_hash, mode=excluded.mode, brief=excluded.brief',
       'title=values(title), guide=values(guide), flag_hash=values(flag_hash), mode=values(mode), brief=values(brief)')}`,
    [slug, manifest.title, category, difficulty, manifest.summary, manifest.guide, [], slug, sha256(flag), manifest.points, mode, manifest.brief ?? null],
  );
  await upsertEmbedding('lab', slug, `${manifest.title} ${manifest.summary} ${category}`).catch(() => {});
  await seedLabs().catch(() => {});
  return { type: 'lab', slug, title: manifest.title, validated: true, category, difficulty, mode };
}
