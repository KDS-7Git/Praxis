/**
 * Redraw the figures that already shipped.
 *
 *   tsx src/ai/refigure.ts --dry-run                 # what would change, nothing written
 *   tsx src/ai/refigure.ts --track devops-cloud      # one track
 *   tsx src/ai/refigure.ts --limit 20                # a taste first
 *   tsx src/ai/refigure.ts                           # the whole corpus, resumable
 *
 * The audit (src/figures/audit.ts) says which stored figures are broken; this replaces
 * each one by re-deriving it through the form pipeline from what the article actually
 * says — its caption, its section heading, and the paragraph the figure illustrates.
 *
 * Deliberately conservative in three ways, because this rewrites shipped content:
 *  · a figure is only replaced if the NEW one compiles. A failed redraw leaves the old
 *    picture alone — a bad figure still beats a broken fence;
 *  · captions are never touched. The prose refers to them;
 *  · every replacement is journalled to a state file, so an interrupted run resumes
 *    instead of re-billing the model for work it already did. On a local 7B that run is
 *    hours long, and it WILL be interrupted.
 *
 * Commit before running it. The tool writes content/tracks/*.json in place and git is
 * the only undo.
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditCorpus, type FigureVerdict } from '../figures/audit.js';
import { drawOneVerbose, type DrawOutcome } from './diagrams.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '../../../..');
const TRACKS = join(REPO, 'content', 'tracks');

/**
 * Somewhere the journal can actually be written.
 *
 * `data/` is the natural home and on this box it is owned by the docker volume, i.e.
 * root — so the obvious `writeFile(...).catch(() => {})` would have silently thrown away
 * every journal entry and the resume-after-interrupt promise would be a lie discovered
 * three hours into a run. Probed once, out loud.
 */
async function resolveJournal(preferred?: string): Promise<string> {
  const candidates = [preferred, join(REPO, 'data', 'refigure-journal.json'), join(tmpdir(), 'praxis-refigure-journal.json')]
    .filter(Boolean) as string[];
  for (const path of candidates) {
    try {
      const existing = await readFile(path, 'utf8').catch(() => null);
      await writeFile(path, existing ?? JSON.stringify({ done: {} }));
      if (path !== candidates[0]) console.warn(`[refigure] ${candidates[0]} is not writable — journalling to ${path}`);
      return path;
    } catch { /* next */ }
  }
  throw new Error(`no writable journal location (tried ${candidates.join(', ')})`);
}

interface Journal {
  /** figure key -> what happened, so a resumed run skips it. */
  done: Record<string, { form?: string; error?: string; at: string }>;
}

/**
 * Journal key for one figure.
 *
 * Keyed on the OLD source, not on where it sits: byte offsets shift the moment anything in
 * the body is rewritten, and a key that moves is a key that re-bills the whole corpus on
 * resume. Hashing the source also means a figure someone has since edited by hand is treated
 * as new work rather than skipped as already-done.
 */
const keyOf = (v: FigureVerdict) =>
  `${v.fig.track}/${v.fig.lesson}/${createHash('sha256').update(v.fig.tikz).digest('hex').slice(0, 16)}`;

async function loadJournal(path: string): Promise<Journal> {
  try { return JSON.parse(await readFile(path, 'utf8')) as Journal; } catch { return { done: {} }; }
}

/**
 * Replace one figure's TikZ inside a track file.
 *
 * Matched by the exact old source rather than by the byte offsets the audit recorded:
 * rewriting one figure shifts every offset after it in the same body, and a stale offset
 * would splice a picture into the middle of another one. The source is long and unique,
 * so an exact match is both safe and self-checking — if it is not found exactly once,
 * something else has changed the file and we stop rather than guess.
 */
async function spliceFigure(track: string, lessonSlug: string, oldTikz: string, newTikz: string): Promise<'ok' | 'not-found'> {
  const path = join(TRACKS, `${track}.json`);
  const raw = await readFile(path, 'utf8');
  const doc = JSON.parse(raw);
  const lesson = (doc.lessons ?? []).find((l: { slug: string }) => l.slug === lessonSlug);
  if (!lesson?.body) return 'not-found';
  if (!lesson.body.includes(oldTikz)) return 'not-found';
  // First occurrence only, which is what `String.replace` with a string needle does anyway.
  // A lesson can legitimately carry the same TikZ twice (the same picture under two headings,
  // which is itself usually a sign the second one wanted to be a different picture). Each copy
  // is audited separately with its own surrounding prose, so each gets its own redraw — and
  // after this one lands, the remaining copy is the only match left for the next pass.
  lesson.body = lesson.body.replace(oldTikz, newTikz);
  // Match the file's existing trailing-newline convention. These files are 200-300 KB of
  // generated content and the diff is how a human reviews a redraw — one gratuitous byte at
  // the end of every track turns a two-line diff into "43 files changed" and hides the work.
  await writeFile(path, JSON.stringify(doc, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
  return 'ok';
}

async function main() {
  const argv = process.argv.slice(2);
  const has = (f: string) => argv.includes(`--${f}`);
  const val = (f: string) => { const i = argv.indexOf(`--${f}`); return i >= 0 ? argv[i + 1] : undefined; };

  const dryRun = has('dry-run');
  const track = val('track');
  const limit = Number(val('limit') ?? Infinity);
  const journalPath = await resolveJournal(val('state'));
  const journal = await loadJournal(journalPath);

  console.log('auditing the stored corpus...');
  const verdicts = await auditCorpus({ track });
  const targets = (has('all') ? verdicts : verdicts.filter((v) => v.broken))
    .filter((v) => !journal.done[keyOf(v)])
    .slice(0, limit);

  console.log(`${verdicts.length} figures audited · ${verdicts.filter((v) => v.broken).length} broken · `
    + `${Object.keys(journal.done).length} already done · ${targets.length} to redraw now`
    + `${dryRun ? '  (DRY RUN — nothing will be written)' : ''}\n`);

  let ok = 0, failed = 0, skipped = 0;
  for (const [i, v] of targets.entries()) {
    const { fig } = v;
    const tag = `[${i + 1}/${targets.length}] ${fig.track}/${fig.lesson}`;
    // The brief is what the ARTICLE says, not what the old picture drew. Re-deriving from
    // the old TikZ would inherit the mistake — several of these figures are wrong precisely
    // because they were four boxes captioned as something else.
    const plan = {
      caption: fig.caption || fig.heading || fig.lessonTitle,
      concept: [
        fig.heading ? `It belongs under the section "${fig.heading}".` : '',
        fig.lead ? `The paragraph it illustrates says: ${fig.lead}` : '',
        `Draw exactly what the caption promises: "${fig.caption || fig.heading}".`,
      ].filter(Boolean).join('\n'),
      anchor: fig.heading,
      form: v.suggest || '',
    };

    if (dryRun) {
      console.log(`${tag}  "${plan.caption}"  ->  ${v.suggest || '(pick a form)'}`
        + `\n      because: ${v.lint ? v.lint.replace(/\s+/g, ' ').slice(0, 120) : v.suspicion.slice(0, 120)}`);
      skipped++;
      continue;
    }

    const r: DrawOutcome = await drawOneVerbose({ title: fig.lessonTitle, domain: fig.domain }, plan)
      .catch((e) => ({ diagram: null, error: String((e as Error).message) }));
    if (r.unavailable) { console.error('LaTeX is not available — stopping.'); break; }
    if (!r.diagram) {
      failed++;
      journal.done[keyOf(v)] = { error: r.error ?? 'unknown', at: new Date().toISOString() };
      console.log(`${tag}  ✗ "${plan.caption}" — ${String(r.error).slice(0, 140)}`);
    } else {
      const spliced = await spliceFigure(fig.track, fig.lesson, fig.tikz, r.diagram.tikz);
      if (spliced !== 'ok') {
        failed++;
        console.log(`${tag}  ✗ "${plan.caption}" — drew it, but could not splice it back (${spliced})`);
      } else {
        ok++;
        journal.done[keyOf(v)] = { form: r.diagram.form, at: new Date().toISOString() };
        console.log(`${tag}  ✓ "${plan.caption}"  as ${r.diagram.form}`);
      }
    }
    // Journalled after every figure, not at the end: this run gets killed. A failure here
    // is fatal on purpose — carrying on would re-bill every figure on the next attempt.
    await writeFile(journalPath, JSON.stringify(journal, null, 2));
  }

  console.log(`\nredrawn ${ok} · failed ${failed}${skipped ? ` · listed ${skipped}` : ''}`);
  if (!dryRun && ok) console.log(`journal: ${journalPath}\nreview with: git diff --stat content/tracks`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
