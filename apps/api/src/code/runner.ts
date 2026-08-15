import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Versioned tag: bumping it makes every install rebuild the image on next run, which is how
// a new toolchain (sqlite3 for SQL judging) reaches machines that already had the old image.
const RUNNER_IMAGE = 'praxis-runner:v2';
const RUNNER_CTX = join(__dirname, '../../../../infra/docker/runner');

export interface LangSpec { file: string; cmd: string; }
// `cmd` runs inside the container via `sh -c`, reading stdin from /code/input.txt.
export const LANGS: Record<string, LangSpec> = {
  python: { file: 'main.py', cmd: 'python3 /code/main.py < /code/input.txt' },
  javascript: { file: 'main.js', cmd: 'node /code/main.js < /code/input.txt' },
  cpp: { file: 'main.cpp', cmd: 'g++ -O2 -std=c++17 -o /code/a.out /code/main.cpp && /code/a.out < /code/input.txt' },
  c: { file: 'main.c', cmd: 'gcc -O2 -o /code/a.out /code/main.c && /code/a.out < /code/input.txt' },
  java: { file: 'Main.java', cmd: 'cd /code && javac Main.java && java Main < /code/input.txt' },
  go: { file: 'main.go', cmd: 'cd /code && go run main.go < /code/input.txt' },
  bash: { file: 'main.sh', cmd: 'bash /code/main.sh < /code/input.txt' },
  // SQLite session: the test's stdin (a seed script — CREATE TABLE + INSERTs) runs first, then
  // the submitted query, in ONE in-memory database. --bail turns a SQL error into a non-zero
  // exit so a broken query judges as failed instead of silently printing nothing.
  sql: { file: 'main.sql', cmd: 'cat /code/input.txt /code/main.sql | sqlite3 --batch --bail :memory:' },
};

export const supportedLanguages = Object.keys(LANGS);

function docker(args: string[], input?: string, timeoutMs = 20000): Promise<{ stdout: string; stderr: string; code: number; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = execFile('docker', args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err: any, stdout, stderr) => {
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code: err?.code ?? 0, timedOut: err?.killed === true || err?.signal === 'SIGTERM' });
    });
    if (input && child.stdin) { child.stdin.write(input); child.stdin.end(); }
  });
}

let imageReady = false;
export async function ensureRunnerImage(): Promise<void> {
  if (imageReady) return;
  const { stdout } = await docker(['images', '-q', RUNNER_IMAGE], undefined, 15000);
  if (!stdout.trim()) {
    await docker(['build', '-t', RUNNER_IMAGE, RUNNER_CTX], undefined, 600000);
  }
  imageReady = true;
}

export interface RunResult { stdout: string; stderr: string; timedOut: boolean; ok: boolean; }

/** Run code once with the given stdin, fully sandboxed (no network, dropped caps, quotas, TTL). */
export async function runCode(language: string, code: string, stdin = '', timeoutMs = 10000): Promise<RunResult> {
  const lang = LANGS[language];
  if (!lang) throw new Error(`Unsupported language: ${language}`);
  await ensureRunnerImage();
  const dir = await mkdtemp(join(tmpdir(), 'praxis-run-'));
  try {
    await writeFile(join(dir, lang.file), code);
    await writeFile(join(dir, 'input.txt'), stdin ?? '');
    const res = await docker([
      'run', '--rm', '-i',
      '--network', 'none',
      '--memory=256m', '--cpus=0.75', '--pids-limit=128',
      '--ulimit', 'fsize=67108864', // cap files written to /code at ~64 MB
      '--cap-drop=ALL', '--security-opt', 'no-new-privileges',
      '-v', `${dir}:/code`,
      RUNNER_IMAGE, 'sh', '-c', `timeout ${Math.ceil(timeoutMs / 1000)} sh -c ${shellQuote(lang.cmd)}`,
    ], undefined, timeoutMs + 8000);
    return { stdout: res.stdout, stderr: res.stderr, timedOut: res.timedOut, ok: res.code === 0 && !res.timedOut };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const norm = (s: string) => s.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();

export interface TestCase { stdin?: string; expected: string; }
export interface TestOutcome { passed: number; total: number; ok: boolean; results: { i: number; pass: boolean; got: string; timedOut: boolean }[]; }

/** Judge code against stdin/stdout test cases (trimmed comparison). */
export async function runAgainstTests(language: string, code: string, tests: TestCase[]): Promise<TestOutcome> {
  const results: TestOutcome['results'] = [];
  let passed = 0;
  for (let i = 0; i < tests.length; i++) {
    const t = tests[i];
    let got = '', timedOut = false;
    try {
      const r = await runCode(language, code, t.stdin ?? '', 10000);
      got = r.stdout; timedOut = r.timedOut;
      if (!r.ok && !r.stdout) got = r.stderr.slice(0, 500);
    } catch (e) { got = String(e); }
    const pass = norm(got) === norm(t.expected ?? '');
    if (pass) passed++;
    results.push({ i, pass, got: got.slice(0, 2000), timedOut });
  }
  return { passed, total: tests.length, ok: passed === tests.length && tests.length > 0, results };
}
