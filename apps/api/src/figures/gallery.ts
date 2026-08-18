/**
 * Dev tool: draw every form's worked example and prove it renders.
 *
 *   tsx src/figures/gallery.ts                  # every registered form
 *   tsx src/figures/gallery.ts bar budget       # just these
 *   tsx src/figures/gallery.ts --out /tmp/gal   # somewhere else
 *
 * Two checks, because they fail differently:
 *  - the PRODUCTION path (renderFigure: latex -> DVI -> dvisvgm) is what readers get,
 *    and it is stricter than pdflatex about a few constructs;
 *  - a PNG, because "it compiled" says nothing about whether two labels are sitting on
 *    top of each other. Every form in this directory was signed off by looking at its
 *    PNG, which is the only check that would have caught the figures this module
 *    replaced — they all compiled perfectly and were unreadable.
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Form } from './forms/types.js';
import { renderFigure } from './render.js';

const run = (bin: string, args: string[], cwd: string) => new Promise<{ code: number; out: string }>((res) => {
  const c = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  c.stdout.on('data', (d) => { out += d; });
  c.stderr.on('data', (d) => { out += d; });
  c.on('close', (code) => res({ code: code ?? -1, out }));
  c.on('error', () => res({ code: -1, out }));
});

const LIBS = 'arrows.meta,positioning,calc,shapes.geometric,patterns,decorations.pathreplacing,'
  + 'fit,backgrounds,matrix,chains,shapes.misc,shapes.symbols,decorations.pathmorphing,'
  + 'decorations.markings,plotmarks,intersections';

/** Compile a bare tikzpicture to PNG so a human can look at it. */
async function png(tikz: string, out: string): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), 'praxis-gal-'));
  try {
    await writeFile(join(dir, 'f.tex'),
      `\\documentclass[border=6pt]{standalone}\n\\usepackage{tikz}\n\\usetikzlibrary{${LIBS}}\n`
      + `\\begin{document}\n${tikz}\n\\end{document}\n`);
    const tex = await run('pdflatex', ['-interaction=nonstopmode', '-halt-on-error', '-file-line-error', 'f.tex'], dir);
    if (tex.code !== 0) {
      return tex.out.split('\n').filter((l) => /^(\.\/)?f\.tex:\d+:|^!/.test(l)).slice(0, 6).join(' | ') || 'pdflatex failed';
    }
    const conv = await run('pdftocairo', ['-png', '-r', '150', '-singlefile', 'f.pdf', out.replace(/\.png$/, '')], dir);
    return conv.code === 0 ? null : 'pdftocairo failed';
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/**
 * Load forms by scanning the directory rather than through the registry.
 *
 * Deliberate: this tool has to work while a form is being WRITTEN, and importing
 * `forms/index.js` fails as a whole if any one file in it is missing or mid-edit.
 * The registry is checked by the unit test instead, which is where a missing
 * registration should fail.
 */
async function discover(): Promise<Form<any>[]> {
  const dir = join(dirname(fileURLToPath(import.meta.url)), 'forms');
  const skip = new Set(['index', 'kit', 'types']);
  const files = (await readdir(dir))
    .filter((f) => /\.(ts|js)$/.test(f) && !f.endsWith('.d.ts'))
    .map((f) => f.replace(/\.(ts|js)$/, ''))
    .filter((base) => !skip.has(base))
    .sort();
  const forms: Form<any>[] = [];
  for (const base of files) {
    try {
      const mod = await import(join(dir, `${base}.js`));
      for (const v of Object.values(mod)) {
        const f = v as Form<any>;
        if (f && typeof f === 'object' && typeof f.id === 'string' && typeof f.emit === 'function') forms.push(f);
      }
    } catch (e) {
      console.log(`✗ ${base.padEnd(10)} will not import: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  return forms;
}

// ── Stress variants ──────────────────────────────────────────────────────────
// `--stress` also draws each form under the mutations that actually broke emitters
// during development. The unit tests apply the same three, but they stop at "is the
// output well-formed"; only a compile answers whether LaTeX accepts the result, and
// a stressed layout is exactly where an emitter emits a negative width or a node
// wider than the page.
function mapLeaves(v: unknown, fn: (s: string) => string, listFn: (a: unknown[]) => unknown[]): unknown {
  if (typeof v === 'string') return fn(v);
  if (Array.isArray(v)) return listFn(v.map((x) => mapLeaves(x, fn, listFn)));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapLeaves(x, fn, listFn)]));
  return v;
}
const STRESS: [string, (s: unknown) => unknown][] = [
  ['long', (s) => mapLeaves(s, (t) => `${t} ${t} plus a trailing clause nobody measured`, (a) => a)],
  ['many', (s) => mapLeaves(s, (t) => t, (a) => (a.length ? [...a, ...a, ...a, ...a, ...a, ...a, ...a, ...a] : a))],
  ['one', (s) => mapLeaves(s, (t) => t, (a) => a.slice(0, 1))],
];

async function main() {
  const args = process.argv.slice(2);
  const outAt = args.indexOf('--out');
  const outDir = outAt >= 0 ? args[outAt + 1] : join(tmpdir(), 'praxis-figure-gallery');
  const stress = args.includes('--stress');
  const want = args.filter((a, i) => !a.startsWith('--') && i !== outAt + 1);
  const all = await discover();
  const forms = want.length ? want.map((id) => {
    const f = all.find((x) => x.id === id);
    if (!f) throw new Error(`no form "${id}" — found: ${all.map((x) => x.id).join(', ')}`);
    return f;
  }) : all;

  await mkdir(outDir, { recursive: true });
  let bad = 0;
  for (const form of forms) {
    let tikz = '';
    try {
      const { spec, adjustments } = form.parse(form.example);
      tikz = form.emit(spec);
      if (adjustments.length) {
        console.log(`  ~ ${form.id}: example was adjusted — ${adjustments.map((a) => `${a.field}: ${a.note}`).join('; ')}`);
      }
    } catch (e) {
      console.log(`✗ ${form.id.padEnd(10)} example does not parse/emit: ${(e as Error).message}`);
      bad++; continue;
    }
    await writeFile(join(outDir, `${form.id}.tex`), `${tikz}\n`);

    const prod = await renderFigure({ kind: 'tikz', source: tikz });
    const imgErr = await png(tikz, join(outDir, `${form.id}.png`));
    const marks = [
      prod.ok ? 'svg' : `SVG FAILED (${(prod as { error: string }).error})`,
      imgErr ? `PNG FAILED (${imgErr})` : 'png',
      `${tikz.split('\n').length} lines`,
    ];
    const ok = prod.ok && !imgErr;
    if (!ok) bad++;
    console.log(`${ok ? '✓' : '✗'} ${form.id.padEnd(10)} ${marks.join('  ')}`);

    if (!stress) continue;
    for (const [name, mutate] of STRESS) {
      let out = '';
      try {
        const { spec } = form.parse(mutate(JSON.parse(JSON.stringify(form.example))));
        out = form.emit(spec);
      } catch (e) {
        // Refusing undrawable data is the designed answer; only a crash is a defect.
        const kind = (e as Error).name === 'SpecError' ? 'refused' : `CRASHED (${(e as Error).message})`;
        console.log(`    ${kind === 'refused' ? '·' : '✗'} ${name.padEnd(5)} ${kind}`);
        if (kind !== 'refused') bad++;
        continue;
      }
      const r = await renderFigure({ kind: 'tikz', source: out });
      if (!r.ok) { bad++; console.log(`    ✗ ${name.padEnd(5)} WILL NOT COMPILE — ${(r as { error: string }).error}`); continue; }
      await writeFile(join(outDir, `${form.id}--${name}.tex`), `${out}\n`);
      const err = await png(out, join(outDir, `${form.id}--${name}.png`));
      if (err) { bad++; console.log(`    ✗ ${name.padEnd(5)} PNG FAILED — ${err}`); } else console.log(`    ✓ ${name.padEnd(5)} draws`);
    }
  }
  console.log(`\n${forms.length - bad}/${forms.length} forms render.  Look at them:  ${outDir}`);
  if (bad) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
