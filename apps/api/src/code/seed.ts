import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { query } from '../db.js';
import { upsertNothing } from '../dialect.js';
import { runCode, LANGS } from './runner.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CODE_DIR = join(__dirname, '../../../../content/code');

interface SeedExercise {
  slug: string; title: string; language: string; difficulty?: string;
  prompt: string; starter?: string; inputs: string[]; solution: string;
}

/**
 * Seed authored coding exercises. Expected outputs are DERIVED by running each
 * reference solution — so a seeded exercise is correct by construction. Bounded and
 * idempotent (skips slugs already present); intended to run in the background at boot.
 */
export async function seedCodeExercises(log: (m: string) => void = () => {}): Promise<void> {
  let files: string[] = [];
  try { files = (await readdir(CODE_DIR)).filter((f) => f.endsWith('.json')); } catch { return; }
  let added = 0, skipped = 0, failed = 0;
  for (const f of files) {
    let list: SeedExercise[];
    try { list = JSON.parse(await readFile(join(CODE_DIR, f), 'utf8')); } catch { continue; }
    for (const ex of Array.isArray(list) ? list : []) {
      if (!ex.slug || !ex.solution || !Array.isArray(ex.inputs) || !LANGS[ex.language]) continue;
      const exists = await query('select 1 from code_exercises where slug=$1', [ex.slug]);
      if (exists.rows.length) { skipped++; continue; }
      try {
        const tests: { stdin: string; expected: string }[] = [];
        for (const stdin of ex.inputs.slice(0, 6)) {
          const r = await runCode(ex.language, ex.solution, String(stdin), 10000);
          if (!r.ok) throw new Error('reference solution failed to run');
          tests.push({ stdin: String(stdin), expected: r.stdout });
        }
        if (!tests.length) continue;
        await query(
          `insert into code_exercises (slug, title, language, difficulty, prompt, starter, tests, solution, source, order_index)
           values ($1,$2,$3,$4,$5,$6,$7,$8,'seed',0) ${upsertNothing('slug', 'title')}`,
          [ex.slug, ex.title, ex.language, ex.difficulty ?? 'beginner', ex.prompt, ex.starter ?? '', JSON.stringify(tests), ex.solution]);
        added++;
      } catch { failed++; }
    }
  }
  if (added || failed) log(`seeded ${added} code exercise(s) (${skipped} existing, ${failed} failed validation)`);
}
