import { planDiagrams, cleanTikz } from './src/ai/diagrams.js';
import { generate } from './src/ai/provider.js';
import { renderFigure } from './src/figures/render.js';
import { query } from './src/db.js';
const rows = await query<any>(`select l.title, l.body, t.domain from lessons l join tracks t on t.id=l.track_id
  where l.body is not null and l.body not like '%\`\`\`tikz%' order by l.id limit 3`);
for (const l of rows.rows) {
  const plans = await planDiagrams({ title: l.title, body: l.body, domain: l.domain }, 1);
  if (!plans.length) { console.log('NO PLAN for', l.title); continue; }
  const src = cleanTikz(await generate(
    `You write TikZ figures for a programming curriculum. You output raw TikZ and nothing else.`,
    `Draw: ${plans[0].caption} — ${plans[0].concept}\nOutput the tikzpicture only.`,
    { maxTokens: 1600, temperature: 0.3 }));
  const r = await renderFigure({ kind: 'tikz', source: src });
  console.log(`\n### ${l.title.slice(0,50)} :: ok=${r.ok}`);
  if (!r.ok) console.log('ERR:', r.error, '\nLOG:', (r.log ?? []).slice(0,6).join(' | '));
}
process.exit(0);
