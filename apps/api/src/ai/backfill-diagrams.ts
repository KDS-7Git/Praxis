// ── Bulk diagram backfill over the authored curriculum ───────────────────────
// Draws compile-verified TikZ figures into every content/tracks/*.json lesson that
// does not have any yet, and mirrors each result into the database so the change is
// visible without a restart.
//
//   npm run diagrams:backfill                  # every track, 2 figures per lesson
//   npm run diagrams:backfill -- --track oop --figures 3
//   npm run diagrams:backfill -- --limit 5 --dry
//
// Written to be killed and restarted at will: the "has no ```tikz fence" test is the
// resume cursor, and each lesson's file is rewritten the moment its figures compile.
// Losing a run costs the lesson in flight and nothing else — which matters, because a
// full pass is 400+ lessons of local-model planning plus two LaTeX compiles apiece.
import { readdir, readFile, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, basename } from 'node:path';
import { generateDiagrams, insertDiagrams, figureCount } from './diagrams.js';
import { getProvider } from './provider.js';
import { query, closePool } from '../db.js';

const CONTENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../../../content/tracks');

interface Lesson { slug: string; title: string; body?: string }
interface TrackFile { slug: string; title: string; domain: string; lessons?: Lesson[] }

function arg(name: string): string | undefined {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes('--' + name);

async function main() {
  const only = arg('track');
  const figures = Math.max(1, Math.min(4, Number(arg('figures') ?? 2)));
  const limit = Number(arg('limit') ?? Infinity);
  const dry = flag('dry');

  if (getProvider().id === 'heuristic') {
    console.error('Backfill needs a real AI provider. Set AI_PROVIDER=ollama (or anthropic) and retry.');
    process.exit(2);
  }

  const files = (await readdir(CONTENT_DIR)).filter((f) => f.endsWith('.json')).sort();
  // One flat work list first, so the totals in the log are real totals and not a
  // guess that drifts as tracks are opened.
  const work: { path: string; track: TrackFile; lesson: Lesson }[] = [];
  for (const f of files) {
    const path = join(CONTENT_DIR, f);
    const track = JSON.parse(await readFile(path, 'utf8')) as TrackFile;
    if (only && track.slug !== only && basename(f, '.json') !== only) continue;
    for (const lesson of track.lessons ?? []) {
      if (!lesson.body || figureCount(lesson.body) > 0) continue;
      work.push({ path, track, lesson });
    }
  }
  const todo = work.slice(0, Number.isFinite(limit) ? limit : undefined);
  console.log(`[backfill] ${todo.length} lesson(s) without figures`
    + `${todo.length < work.length ? ` (of ${work.length}; --limit)` : ''}`
    + `, ${figures} figure(s) each, provider=${getProvider().id}${dry ? ' — DRY RUN' : ''}`);
  if (dry) { for (const w of todo) console.log(`  · ${w.track.slug}/${w.lesson.slug} — ${w.lesson.title}`); return; }

  let done = 0, drawn = 0, empty = 0, failed = 0;
  const started = Date.now();
  for (const { path, track, lesson } of todo) {
    const n = ++done;
    const tag = `[${n}/${todo.length}] ${track.slug}/${lesson.slug}`;
    const t0 = Date.now();
    try {
      const figs = await generateDiagrams(
        { title: lesson.title, body: lesson.body!, trackTitle: track.title, domain: track.domain },
        figures,
      );
      const secs = ((Date.now() - t0) / 1000).toFixed(0);
      if (!figs.length) { empty++; console.log(`${tag} — no figure compiled (${secs}s)`); continue; }
      const body = insertDiagrams(lesson.body!, figs);

      // Re-read the file before writing: this run holds a snapshot from startup, and a
      // reader using the in-app "add a diagram" button may have rewritten it since.
      const fresh = JSON.parse(await readFile(path, 'utf8')) as TrackFile;
      const target = (fresh.lessons ?? []).find((l) => l.slug === lesson.slug);
      if (!target) { failed++; console.log(`${tag} — lesson vanished from content file, skipped`); continue; }
      target.body = body;
      const tmp = path + '.tmp';
      await writeFile(tmp, JSON.stringify(fresh, null, 2), 'utf8');
      await rename(tmp, path);

      // Mirror to the DB so the running app shows the figures immediately. Keyed on the
      // natural key the seeder uses, so it lands on the same row seedContent() would.
      await query(
        `update lessons set body=$1 where slug=$2
           and track_id = (select id from tracks where slug=$3)`,
        [body, lesson.slug, track.slug],
      ).catch((e) => console.warn(`${tag} — DB mirror failed (content file is written): ${e.message}`));

      drawn += figs.length;
      const rep = figs.filter((f) => f.repaired).length;
      console.log(`${tag} — +${figs.length} figure(s)${rep ? ` (${rep} repaired)` : ''} in ${secs}s`
        + ` · ${figs.map((f) => f.caption).join(' | ')}`);
    } catch (e) {
      failed++;
      console.log(`${tag} — ERROR ${(e as Error).message}`);
    }
  }
  const mins = ((Date.now() - started) / 60000).toFixed(1);
  console.log(`[backfill] done in ${mins}min — ${drawn} figures across ${done - empty - failed} lesson(s);`
    + ` ${empty} produced nothing that compiled, ${failed} errored`);
}

main()
  .catch((e) => { console.error('[backfill] fatal:', e); process.exitCode = 1; })
  .finally(async () => { await closePool().catch(() => {}); });
