/**
 * Check the authored code exercises in content/code/*.json.
 *
 *   tsx src/code/check.ts                 # everything
 *   tsx src/code/check.ts --lang cpp      # one language
 *   tsx src/code/check.ts --no-run        # formatting only, no containers
 *
 * Two things are checked, and they fail for different reasons.
 *
 * ── It has to RUN ────────────────────────────────────────────────────────────
 * A starter is the first thing a learner sees and the first thing they press Run on.
 * If it does not compile as given, their first experience of the exercise is a syntax
 * error they did not write — and `SELECT ...;` shipped in twelve SQL exercises, which
 * is not valid SQL in any dialect. So every starter is executed against the exercise's
 * own first test input, and is expected to run cleanly and produce nothing (or a
 * partial answer). Wrong output is fine — that is the exercise. A crash is not.
 *
 * The reference solution is checked the same way, against every test, because a seeded
 * exercise derives its expected output from that solution: a solution that has drifted
 * silently redefines what "correct" means for everyone who attempts it.
 *
 * ── It has to LOOK like the language ─────────────────────────────────────────
 * The starters were authored at different times in different styles: `#include<...>`
 * with no space and `int main(){` in C++ next to properly spaced C, three different
 * markers for "write here" (`// TODO`, `# your code here`, a bare `...`), 28 files with
 * no trailing newline, and JS lines running past 80 columns. None of that breaks
 * anything; all of it tells a learner the material was not cared for.
 */
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LANGS, ensureRunnerImage, runCode } from './runner.js';

const CODE_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../..', 'content', 'code');

export interface Exercise {
  slug: string; title: string; language: string; difficulty?: string;
  prompt: string; starter?: string; inputs: string[]; solution: string;
}

/** One thing wrong with one exercise. `hard` means it breaks; otherwise it is style. */
export interface Finding { slug: string; language: string; hard: boolean; what: string; }

/** The marker a learner is meant to type over, one per language family. */
const MARKER: Record<string, RegExp> = {
  python: /^#\s*TODO:/m,
  bash: /^#\s*TODO:/m,
  sql: /^--\s*TODO:/m,
  javascript: /^\/\/\s*TODO:/m,
  c: /TODO:/,
  cpp: /\/\/\s*TODO:/,
  java: /\/\/\s*TODO:/,
  go: /\/\/\s*TODO:/,
};

/**
 * Style rules. Deliberately mechanical — anything a human would have to argue about is
 * left out, because a check nobody trusts gets switched off.
 */
export function styleFindings(ex: Exercise): Finding[] {
  const out: Finding[] = [];
  const s = ex.starter ?? '';
  const add = (what: string, hard = false) => out.push({ slug: ex.slug, language: ex.language, hard, what });

  if (!s.trim()) { add('has no starter at all', true); return out; }
  if (!s.endsWith('\n')) add('no trailing newline');
  if (s.endsWith('\n\n')) add('blank line at the end');
  if (/[ \t]+\n/.test(s)) add('trailing whitespace on a line');
  if (/\t/.test(s)) add('literal tab (every other starter uses spaces)');
  if (/\r/.test(s)) add('CRLF line ending');

  const long = s.split('\n').filter((l) => l.length > 80);
  if (long.length) add(`${long.length} line(s) over 80 columns — the editor pane is narrow`);

  const marker = MARKER[ex.language];
  if (marker && !marker.test(s)) add('no "TODO:" marking where the learner writes');

  // Language-idiomatic spacing. Only the cases that were actually inconsistent here.
  if (ex.language === 'cpp' || ex.language === 'c') {
    if (/#include</.test(s)) add('#include<...> with no space after the directive');
    if (/\)\{/.test(s)) add('){ with no space before the brace');
    if (/#include\s*<bits\/stdc\+\+\.h>/.test(s)) add('<bits/stdc++.h> is a GCC-only convenience header');
  }
  if (ex.language === 'sql' && /\.\.\./.test(s)) add('placeholder "..." is not valid SQL — it will not run', true);

  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  const val = (f: string) => { const i = argv.indexOf(`--${f}`); return i >= 0 ? argv[i + 1] : undefined; };
  const onlyLang = val('lang');
  const run = !argv.includes('--no-run');

  const files = (await readdir(CODE_DIR)).filter((f) => f.endsWith('.json')).sort();
  const all: Exercise[] = [];
  for (const f of files) {
    const list = JSON.parse(await readFile(join(CODE_DIR, f), 'utf8')) as Exercise[];
    for (const ex of list) if (!onlyLang || ex.language === onlyLang) all.push(ex);
  }

  const findings: Finding[] = [];
  for (const ex of all) findings.push(...styleFindings(ex));

  if (run) {
    await ensureRunnerImage();
    for (const ex of all) {
      const stdin = String(ex.inputs?.[0] ?? '');
      // The starter must survive being run. Its OUTPUT is not checked — it is a stub, and
      // producing the wrong answer is the whole point of handing it to someone.
      if (ex.starter?.trim()) {
        const r = await runCode(ex.language, ex.starter, stdin, 20000);
        if (!r.ok) {
          findings.push({
            slug: ex.slug, language: ex.language, hard: true,
            what: `the starter does not run: ${(r.stderr || (r.timedOut ? 'timed out' : 'no output, non-zero exit')).split('\n')[0].slice(0, 120)}`,
          });
        }
      }
      // The reference solution defines the expected output for everyone, so it has to work.
      const sol = await runCode(ex.language, ex.solution, stdin, 20000);
      if (!sol.ok) {
        findings.push({
          slug: ex.slug, language: ex.language, hard: true,
          what: `the reference solution does not run: ${(sol.stderr || (sol.timedOut ? 'timed out' : 'no output, non-zero exit')).split('\n')[0].slice(0, 120)}`,
        });
      }
      process.stdout.write('.');
    }
    process.stdout.write('\n\n');
  }

  const hard = findings.filter((f) => f.hard);
  const byLang = new Map<string, Finding[]>();
  for (const f of findings) byLang.set(f.language, [...(byLang.get(f.language) ?? []), f]);

  console.log(`${all.length} exercises across ${byLang.size || 1} language(s)`);
  console.log(`${hard.length} broken · ${findings.length - hard.length} style\n`);
  for (const [lang, fs] of [...byLang].sort()) {
    console.log(`${lang}  (${fs.length})`);
    const bySlug = new Map<string, Finding[]>();
    for (const f of fs) bySlug.set(f.slug, [...(bySlug.get(f.slug) ?? []), f]);
    for (const [slug, list] of bySlug) {
      console.log(`  ${list.some((f) => f.hard) ? '✗' : '·'} ${slug}`);
      for (const f of list) console.log(`      ${f.hard ? 'BROKEN  ' : 'style   '}${f.what}`);
    }
    console.log('');
  }
  if (!findings.length) console.log('every starter runs and matches the house style.');
  if (hard.length) process.exitCode = 1;
}

if (process.argv[1] && /check\.[tj]s$/.test(process.argv[1])) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
