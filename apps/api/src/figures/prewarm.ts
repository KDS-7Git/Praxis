import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { renderFigure, probeToolchain, type FigureKind } from './render.js';

const tracksDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../content/tracks');

/** ```tikz … ``` and ```math … ``` fences inside lesson bodies. */
const FENCE = /```(tikz|math)\r?\n([\s\S]*?)```/g;

interface Fence { kind: FigureKind; source: string; }

/** Pull every tikz/math fence out of a track JSON's lesson bodies. */
export function scanFences(json: string): Fence[] {
  let doc: any;
  try { doc = JSON.parse(json); } catch { return []; }
  const bodies: string[] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(walk); return; }
    if (typeof n.body === 'string') bodies.push(n.body);
    for (const v of Object.values(n)) walk(v);
  };
  walk(doc);
  const out: Fence[] = [];
  for (const body of bodies) {
    for (const m of body.matchAll(FENCE)) {
      const source = m[2].trim();
      if (source) out.push({ kind: m[1] as FigureKind, source });
    }
  }
  return out;
}

/**
 * Opt-in (FIGURES_PREWARM=1) warm pass so the first lesson view is instant. Runs fully in
 * the background off the boot path, serially, and stops on the first sign the toolchain is
 * missing. Cache hits cost a stat() and no process.
 */
export async function prewarmFigures(log: (m: string) => void): Promise<{ rendered: number; cached: number; failed: number }> {
  const stats = { rendered: 0, cached: 0, failed: 0 };
  const tc = await probeToolchain();
  if (!tc.available) { log('prewarm skipped — no LaTeX toolchain'); return stats; }

  const files = await readdir(tracksDir).then((f) => f.filter((n) => n.endsWith('.json'))).catch(() => []);
  const seen = new Set<string>();
  for (const file of files) {
    const json = await readFile(join(tracksDir, file), 'utf8').catch(() => '');
    for (const f of scanFences(json)) {
      const key = `${f.kind}\0${f.source}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const r = await renderFigure(f);
      if (!r.ok) stats.failed++;
      else if (r.cached) stats.cached++;
      else stats.rendered++;
    }
  }
  log(`prewarm done — ${stats.rendered} rendered, ${stats.cached} already cached, ${stats.failed} failed`);
  return stats;
}
