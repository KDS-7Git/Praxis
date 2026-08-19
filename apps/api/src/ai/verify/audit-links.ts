/**
 * Audit every stored resource link.
 *
 * `npm run links:audit` — reports which of the library's resource URLs still resolve, and
 * `npm run links:audit -- --fix` marks the dead ones so they stop being offered as reading.
 *
 * Worth having as a standing tool rather than a one-off: link rot is silent. A curated resource
 * that 404s looks exactly like one that works until somebody clicks it, and the library ships 265
 * of them alongside however many AI Studio has since added.
 */
import { query } from '../../db.js';
import { verifyLinks, summariseLinks } from './links.js';

async function main() {
  const fix = process.argv.includes('--fix');
  const rows = (await query<{ id: number; title: string; url: string; source: string }>(
    `select id, title, url, source from resources where url is not null and url <> '' order by id`)).rows;
  if (!rows.length) { console.log('No resource links stored.'); return; }

  console.log(`Checking ${rows.length} resource links…\n`);
  const results = await verifyLinks(rows.map((r) => r.url), 8);

  const dead: typeof rows = [];
  results.forEach((res, i) => {
    const r = rows[i];
    if (res.status === 'ok') return;
    if (res.status === 'dead') dead.push(r);
    console.log(`  ${res.status.padEnd(8)} ${res.reason.padEnd(22)} [${r.source}] ${r.title.slice(0, 46)}`);
    console.log(`           ${r.url.slice(0, 100)}`);
  });

  console.log(`\n${summariseLinks(results)}`);
  const bySource = new Map<string, { ok: number; dead: number }>();
  results.forEach((res, i) => {
    const s = rows[i].source || 'unknown';
    const c = bySource.get(s) ?? { ok: 0, dead: 0 };
    if (res.status === 'ok') c.ok++; else if (res.status === 'dead') c.dead++;
    bySource.set(s, c);
  });
  for (const [s, c] of bySource) console.log(`  ${s}: ${c.ok} reachable, ${c.dead} dead`);

  if (!dead.length) { console.log('\nNothing to fix.'); return; }
  if (!fix) { console.log(`\n${dead.length} dead link(s). Re-run with --fix to mark them.`); return; }

  // Marked, not deleted. A dead link on a hand-curated row is usually a MOVED page, and throwing
  // the row away loses the recommendation along with the URL — the title and the note are still
  // worth something to a reader who can search for it.
  for (const d of dead) {
    await query(`update resources set note = concat(coalesce(note,''), ' [link unreachable — verify before use]') where id=$1 and note not like '%link unreachable%'`, [d.id])
      .catch(() => query(`update resources set note = coalesce(note,'') || ' [link unreachable — verify before use]' where id=$1 and note not like '%link unreachable%'`, [d.id]).catch(() => {}));
  }
  console.log(`\nMarked ${dead.length} resource(s).`);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
