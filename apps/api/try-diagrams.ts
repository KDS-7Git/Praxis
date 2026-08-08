import { generateDiagrams, insertDiagrams, figureCount } from './src/ai/diagrams.js';
import { query } from './src/db.js';

const rows = await query<{ id: number; title: string; body: string; tt: string; domain: string }>(
  `select l.id, l.title, l.body, t.title as tt, t.domain
     from lessons l join tracks t on t.id = l.track_id
    where l.body is not null and l.body not like '%\`\`\`tikz%'
    order by l.id limit 1`);
const l = rows.rows[0];
if (!l) { console.log('no lesson'); process.exit(1); }
console.log(`LESSON #${l.id} "${l.title}" (${l.tt} / ${l.domain}) — ${figureCount(l.body)} existing figures`);
const t0 = Date.now();
const ds = await generateDiagrams({ title: l.title, body: l.body, trackTitle: l.tt, domain: l.domain }, 2);
console.log(`\n=> ${ds.length} compiled figures in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
for (const d of ds) {
  console.log(`\n--- "${d.caption}" anchor=${JSON.stringify(d.anchor)} repaired=${d.repaired}\n${d.url}`);
  console.log(d.tikz.split('\n').slice(0, 6).join('\n'));
}
const merged = insertDiagrams(l.body, ds);
console.log(`\nbody ${l.body.length} -> ${merged.length} chars, fences ${figureCount(l.body)} -> ${figureCount(merged)}`);
process.exit(0);
