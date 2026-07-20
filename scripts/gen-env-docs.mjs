#!/usr/bin/env node
/**
 * Configuration documentation generator.
 *
 * `.env.example` is the single source of truth: it lists every variable, its
 * default, and the comment lines above it explain what to set. This script
 *
 *   1. CHECKS that `.env.example` and the code agree — every `process.env.X`
 *      read anywhere under apps/api/src must be documented, and nothing may be
 *      documented that the code never reads. Drift fails the build (exit 1),
 *      which is the whole point: docs that silently rot are worse than none.
 *   2. GENERATES docs/ENV_REFERENCE.md (the handbook section) and
 *      docs/report/praxis-env-reference.tex, then compiles the PDF if xelatex
 *      is present.
 *
 * Run: npm run docs:env          (regenerate + check)
 *      npm run docs:env -- --check   (check only, no writes — for hooks/CI)
 *
 * Because it derives everything from files that must change when the config
 * changes, keeping it wired into a pre-commit hook means the reference cannot
 * drift from reality without someone actively ignoring a failure.
 */
import { readFile, writeFile, readdir, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK_ONLY = process.argv.includes('--check');

// ── collect every variable the code actually reads ─────────────────────────
async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(p));
    else if (/\.(ts|js|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}
async function readCodeVars() {
  const files = await walk(join(ROOT, 'apps/api/src'));
  const found = new Map(); // name -> Set(relative file)
  for (const f of files) {
    const src = await readFile(f, 'utf8');
    for (const m of src.matchAll(/process\.env\.([A-Z0-9_]+)/g)) {
      const rel = f.slice(ROOT.length + 1);
      if (!found.has(m[1])) found.set(m[1], new Set());
      found.get(m[1]).add(rel);
    }
  }
  return found;
}

// ── parse .env.example into sections → variables, carrying doc comments ────
function parseExample(text) {
  const sections = [];
  let section = { title: 'General', blurb: [], vars: [] };
  let pending = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\s+$/, '');
    const head = /^#\s*[─-]{2,}\s*(.+?)\s*[─-]{2,}\s*$/.exec(line);
    if (head) {
      if (section.vars.length || section.blurb.length) sections.push(section);
      section = { title: head[1].trim(), blurb: [], vars: [] };
      pending = [];
      continue;
    }
    const kv = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (kv) {
      let [, name, rest] = kv;
      let inlineDoc = '';
      const inline = /^(.*?)\s{2,}#\s*(.+)$/.exec(rest);
      if (inline) { rest = inline[1]; inlineDoc = inline[2].trim(); }
      section.vars.push({
        name,
        def: rest.trim(),
        doc: [...pending, ...(inlineDoc ? [inlineDoc] : [])],
      });
      pending = [];
      continue;
    }
    if (/^#/.test(line)) {
      const c = line.replace(/^#\s?/, '');
      if (section.vars.length === 0 && !pending.length && c && sections.length === 0 && section.title === 'General') section.blurb.push(c);
      else if (c) pending.push(c);
      else pending = [];
      continue;
    }
    pending = [];
  }
  if (section.vars.length || section.blurb.length) sections.push(section);
  return sections;
}

// ── defaults, straight from config.ts, so docs cannot claim a stale default ─
async function readDefaults() {
  const src = await readFile(join(ROOT, 'apps/api/src/config.ts'), 'utf8');
  const out = new Map();
  for (const m of src.matchAll(/process\.env\.([A-Z0-9_]+)\s*(?:\?\?|\|\|)\s*([^,\n)]+)/g)) {
    let d = m[2].trim();
    // A chained fallback (`A ?? B ?? 'lit'`) — report the chain, and strip the
    // quotes off the final literal so it does not render with a stray quote.
    if (d.startsWith('process.env.')) {
      const chain = d.replace(/process\.env\./g, '').replace(/\s*\?\?\s*/g, ' → ').replace(/['"`]/g, '');
      out.set(m[1], `(falls back to ${chain})`);
      continue;
    }
    d = d.replace(/^['"`]|['"`]$/g, '');
    // Evaluate a pure-arithmetic default (`20 * 1024`) rather than printing the
    // expression — the reader wants the number they would type.
    if (/^[\d\s*+\-/().]+$/.test(d)) {
      try { const v = Function(`"use strict";return (${d})`)(); if (Number.isFinite(v)) d = String(v); } catch { /* leave as written */ }
    }
    // A default that is a computed expression (e.g. `join(repoRoot, 'data')`)
    // gets truncated by this regex at the first comma, which would publish a
    // nonsense default like "join(repoRoot". Skip those and let the value in
    // .env.example stand instead — it is written for humans anyway.
    const balanced = (d.match(/\(/g) || []).length === (d.match(/\)/g) || []).length;
    if (!balanced || /^[A-Za-z_$][\w$]*\s*\(/.test(d)) continue;
    // An empty `??` default usually means the real one arrives via a trailing
    // `|| 'x'` (e.g. `(process.env.DB_SETUP ?? '').trim() || 'docker'`).
    // Publishing "" would claim there is no default when there is.
    if (d === '') continue;
    out.set(m[1], d);
  }
  for (const m of src.matchAll(/bool\(process\.env\.([A-Z0-9_]+),\s*(true|false)\)/g)) out.set(m[1], m[2]);
  return out;
}

const esc = (s) => String(s)
  .replace(/\\/g, '\\textbackslash{}')
  .replace(/([&%$#_{}])/g, '\\$1')
  .replace(/~/g, '\\textasciitilde{}')
  .replace(/\^/g, '\\textasciicircum{}');

function toMarkdown(sections, defaults) {
  const L = [];
  L.push('# Configuration reference', '');
  L.push('> Generated by `scripts/gen-env-docs.mjs` from `.env.example` and');
  L.push('> `apps/api/src/config.ts`. Do not edit by hand — edit `.env.example`');
  L.push('> and run `npm run docs:env`.', '');
  L.push('Copy `.env.example` to `apps/api/.env` and fill it in. `.env` is git-ignored.');
  L.push('Booleans accept `true`/`1`; anything else is false. An unset variable falls');
  L.push('back to the default shown.', '');
  L.push('**Precedence** — highest wins:', '');
  L.push('1. A real environment variable (`DATABASE_URL=… npm start`)');
  L.push('2. The value in `apps/api/.env` (loaded by `dotenv`, which does *not*');
  L.push('   override an already-set variable)');
  L.push('3. The hardcoded default in `config.ts`', '');
  for (const s of sections) {
    if (!s.vars.length) continue;
    L.push(`## ${s.title}`, '');
    L.push('| Variable | Default | What to set |');
    L.push('|---|---|---|');
    for (const v of s.vars) {
      const def = defaults.get(v.name) ?? v.def ?? '';
      const doc = v.doc.join(' ').replace(/\|/g, '\\|') || '—';
      L.push(`| \`${v.name}\` | ${def ? `\`${def}\`` : '*(empty)*'} | ${doc} |`);
    }
    L.push('');
  }
  return L.join('\n');
}

function toLatex(sections, defaults) {
  const L = [];
  L.push('% Generated by scripts/gen-env-docs.mjs — do not edit by hand.');
  L.push('\\documentclass[11pt,a4paper]{article}');
  L.push('\\usepackage{fontspec}');
  L.push('\\IfFontExistsTF{Inter}{\\setmainfont{Inter}}{}');
  L.push('\\IfFontExistsTF{JetBrains Mono}{\\setmonofont{JetBrains Mono}[Scale=0.85]}{\\setmonofont{DejaVu Sans Mono}[Scale=0.82]}');
  L.push('\\usepackage[margin=2cm]{geometry}\\usepackage{longtable}\\usepackage{booktabs}');
  L.push('\\usepackage{xcolor}\\usepackage[hidelinks]{hyperref}\\usepackage{ragged2e}');
  L.push('\\definecolor{acc}{HTML}{0F9D63}');
  L.push('\\setlength{\\parindent}{0pt}\\setlength{\\parskip}{6pt}');
  L.push('\\title{\\textbf{Praxis — Configuration Reference}}');
  L.push('\\author{Generated from \\texttt{.env.example} and \\texttt{config.ts}}');
  L.push('\\date{\\today}');
  L.push('\\begin{document}\\maketitle');
  L.push('\\section*{How configuration is resolved}');
  L.push('Copy \\texttt{.env.example} to \\texttt{apps/api/.env} and fill it in; \\texttt{.env} is git-ignored. Booleans accept \\texttt{true}/\\texttt{1}; anything else is false. An unset variable falls back to the default shown.');
  L.push('\\textbf{Precedence, highest first:}');
  L.push('\\begin{enumerate}\\itemsep2pt');
  L.push('\\item A real environment variable, e.g. \\texttt{DATABASE\\_URL=\\ldots\\ npm start}.');
  L.push('\\item The value in \\texttt{apps/api/.env}. \\texttt{dotenv} does \\emph{not} override a variable that is already set, so item 1 always wins.');
  L.push('\\item The hardcoded default in \\texttt{apps/api/src/config.ts}.');
  L.push('\\end{enumerate}');
  L.push('\\textcolor{acc}{\\textbf{Consequence worth knowing:}} running \\texttt{npm start} with no explicit variable uses whatever \\texttt{.env} says. If that points at a different database than you expect, the app starts cleanly against the wrong data.');
  for (const s of sections) {
    if (!s.vars.length) continue;
    L.push(`\\section*{${esc(s.title)}}`);
    L.push('\\begin{longtable}{@{}p{0.28\\textwidth}p{0.20\\textwidth}p{0.46\\textwidth}@{}}');
    L.push('\\toprule \\textbf{Variable} & \\textbf{Default} & \\textbf{What to set} \\\\ \\midrule \\endhead');
    for (const v of s.vars) {
      const def = defaults.get(v.name) ?? v.def ?? '';
      const doc = v.doc.join(' ') || '---';
      L.push(`\\texttt{\\small ${esc(v.name)}} & \\texttt{\\scriptsize ${def ? esc(def) : '(empty)'}} & \\RaggedRight\\small ${esc(doc)} \\\\`);
      L.push('\\addlinespace[2pt]');
    }
    L.push('\\bottomrule\\end{longtable}');
  }
  L.push('\\end{document}');
  return L.join('\n');
}

// ── main ───────────────────────────────────────────────────────────────────
const exampleText = await readFile(join(ROOT, '.env.example'), 'utf8');
const sections = parseExample(exampleText);
const documented = new Set(sections.flatMap((s) => s.vars.map((v) => v.name)));
const codeVars = await readCodeVars();
const defaults = await readDefaults();

const missing = [...codeVars.keys()].filter((v) => !documented.has(v)).sort();
const stale = [...documented].filter((v) => !codeVars.has(v)).sort();

if (missing.length || stale.length) {
  console.error('Configuration documentation is out of date.\n');
  for (const v of missing) console.error(`  MISSING from .env.example: ${v}  (read in ${[...codeVars.get(v)].join(', ')})`);
  for (const v of stale) console.error(`  STALE in .env.example:     ${v}  (no longer read by any code)`);
  console.error('\nEdit .env.example, then re-run: npm run docs:env');
  process.exit(1);
}
console.log(`config docs: ${documented.size} variables, in sync with the code`);
if (CHECK_ONLY) process.exit(0);

await mkdir(join(ROOT, 'docs/report'), { recursive: true });
const mdPath = join(ROOT, 'docs/ENV_REFERENCE.md');
const texPath = join(ROOT, 'docs/report/praxis-env-reference.tex');
await writeFile(mdPath, toMarkdown(sections, defaults));
await writeFile(texPath, toLatex(sections, defaults));
console.log(`wrote ${mdPath.slice(ROOT.length + 1)} and ${texPath.slice(ROOT.length + 1)}`);

// PDF is best-effort: a machine without TeX should not fail the docs build.
try {
  await run('xelatex', ['-interaction=nonstopmode', '-halt-on-error', 'praxis-env-reference.tex'],
    { cwd: join(ROOT, 'docs/report'), timeout: 120000 });
  await run('xelatex', ['-interaction=nonstopmode', '-halt-on-error', 'praxis-env-reference.tex'],
    { cwd: join(ROOT, 'docs/report'), timeout: 120000 });   // second pass settles longtable widths
  console.log('wrote docs/report/praxis-env-reference.pdf');
} catch (e) {
  const why = existsSync('/usr/bin/xelatex') ? (e.stdout || e.message || '').slice(-800) : 'xelatex not installed';
  console.warn(`PDF not built (${String(why).split('\n').slice(-6).join(' ').trim()})`);
}
