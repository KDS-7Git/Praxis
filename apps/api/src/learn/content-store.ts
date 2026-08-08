// ── Writing back to the authored content files ───────────────────────────────
// content/tracks/*.json is the source of truth for every seeded lesson: seedContent()
// runs on each boot and assigns `body=values(body)`, so a lesson body edited only in
// the database is silently reverted the next time the API starts.
//
// That is fine for AI-authored lessons (they have no content file), but not for a
// figure a reader just added to a seeded article — it would vanish on restart, which
// reads as data loss. So anything that augments a seeded body persists here too.
import { readdir, readFile, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONTENT_DIR = join(__dirname, '../../../../content/tracks');

/** Same shape seedContent() reads, kept deliberately loose — we only touch one field. */
interface TrackFile { slug: string; lessons?: { slug: string; body?: string }[] }

/** Files are matched by their `slug` field, not their name; cached because it never changes. */
let fileBySlug: Map<string, string> | null = null;
async function trackFiles(): Promise<Map<string, string>> {
  if (fileBySlug) return fileBySlug;
  const m = new Map<string, string>();
  let names: string[] = [];
  try { names = (await readdir(CONTENT_DIR)).filter((f) => f.endsWith('.json')); } catch { return (fileBySlug = m); }
  for (const n of names) {
    try {
      const t = JSON.parse(await readFile(join(CONTENT_DIR, n), 'utf8')) as TrackFile;
      if (t?.slug) m.set(t.slug, join(CONTENT_DIR, n));
    } catch { /* a malformed content file is the seeder's problem to report, not ours */ }
  }
  return (fileBySlug = m);
}

/**
 * Replace one lesson's body inside its content file, preserving the file's exact
 * 2-space formatting so the diff shows only the body that changed.
 *
 * Returns false — never throws — when this lesson has no content file (an AI-authored
 * lesson, the common case for Studio output). The caller has already written the DB;
 * a missing content file means there is nothing to keep in sync, not a failure.
 */
export async function writeLessonBody(trackSlug: string, lessonSlug: string, body: string): Promise<boolean> {
  try {
    const path = (await trackFiles()).get(trackSlug);
    if (!path) return false;
    const track = JSON.parse(await readFile(path, 'utf8')) as TrackFile;
    const lesson = (track.lessons ?? []).find((l) => l.slug === lessonSlug);
    if (!lesson) return false;
    lesson.body = body;
    // Write-then-rename: a crash mid-write would otherwise leave a truncated content
    // file, and the next boot would seed a whole track of empty lessons from it.
    const tmp = path + '.tmp';
    await writeFile(tmp, JSON.stringify(track, null, 2), 'utf8');
    await rename(tmp, path);
    return true;
  } catch (e) {
    console.warn('[content] could not write back lesson body:', (e as Error).message);
    return false;
  }
}
