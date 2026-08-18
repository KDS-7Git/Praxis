// ── Figure forms ─────────────────────────────────────────────────────────────
// These guard the seam the whole figure pipeline now rests on: a model sends JSON, an
// emitter turns it into TikZ, and nobody looks at the result until a reader does.
//
// So the tests are about the two things that actually went wrong historically:
//  1. TEXT. Every label comes from a language model, i.e. it is untrusted LaTeX. A bare
//     `_` is a compile error and a bare `>` silently typesets as `¿` — that one shipped,
//     readers saw "Inside ¡script¿ Tag". A label is also a place to inject `\write18`.
//  2. UNDRAWABLE INPUT. `parse` must fail with a message the model can act on, never with
//     a TypeError from somewhere deep in an emitter, because a TypeError costs the figure
//     and tells nobody why.
//
// What these CANNOT check is whether the picture is any good. That is what
// `tsx src/figures/gallery.ts` is for, and every form here was signed off by looking at
// its rendered PNG. Compiling was never the bar — the figures this replaced all compiled.
import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { lintTikz } from '../src/ai/diagrams.js';
import { diagnose, sectionProse } from '../src/figures/audit.js';
import { FORMS, FORM_IDS, SpecError, draw, formBrief, formMenu, getForm } from '../src/figures/forms/index.js';
import { BBox, clamp, lineWidth, tex, texMath, wrap, wrapCapped } from '../src/figures/forms/kit.js';
import { clip, list, num, oneOf, optStr, str } from '../src/figures/forms/types.js';

/**
 * Net brace/bracket depth, honouring LaTeX escaping.
 *
 * A naive `(?<!\\)\{` gets this wrong in a way that looks like a real bug: `Leaf\\{\scriptsize…}`
 * is a line break followed by a genuine opening brace, and the lookbehind discards it because the
 * character before happens to be a backslash. What actually decides is PARITY — a brace is escaped
 * only when preceded by an odd run of backslashes.
 */
function balance(s: string): { brace: number; bracket: number } {
  let brace = 0, bracket = 0, slashes = 0;
  for (const c of s) {
    if (c === '\\') { slashes++; continue; }
    const escaped = slashes % 2 === 1;
    slashes = 0;
    if (escaped) continue;
    if (c === '{') brace++;
    else if (c === '}') brace--;
    else if (c === '[') bracket++;
    else if (c === ']') bracket--;
  }
  return { brace, bracket };
}

/**
 * How many times `\name` appears as a real COMMAND.
 *
 * Parity again, and it matters more here than anywhere: escaped text legitimately contains the
 * substring `\directlua` — inside `\\directlua`, which is a line break followed by the literal
 * word. A naive substring search calls that an injection and sends you hunting a hole that is
 * not there. A command is `\name` preceded by an EVEN run of backslashes.
 */
function commandCount(s: string, name: string): number {
  let count = 0;
  const re = new RegExp(`\\\\${name}\\b`, 'g');
  for (const m of s.matchAll(re)) {
    let slashes = 0;
    for (let i = m.index! - 1; i >= 0 && s[i] === '\\'; i--) slashes++;
    if (slashes % 2 === 0) count++;
  }
  return count;
}

/** Rewrite every leaf of a spec, so one mutation covers whatever shape a form happens to take. */
function mapLeaves(v: unknown, fn: (s: string) => string, listFn: (a: unknown[]) => unknown[]): unknown {
  if (typeof v === 'string') return fn(v);
  if (Array.isArray(v)) return listFn(v.map((x) => mapLeaves(x, fn, listFn)));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapLeaves(x, fn, listFn)]));
  }
  return v;
}

const STRESS: Record<string, (spec: unknown) => unknown> = {
  // Three times the text the author sized their layout against.
  'labels 3x longer than the example': (s) =>
    mapLeaves(s, (t) => `${t} ${t} plus a trailing clause nobody measured`, (a) => a),
  // More items than any cap. parse() must clamp, not overflow the canvas.
  'every list at three times the cap': (s) =>
    mapLeaves(s, (t) => t, (a) => (a.length ? [...a, ...a, ...a, ...a, ...a, ...a, ...a, ...a] : a)),
  // The degenerate end: one of everything.
  'every list cut to a single item': (s) => mapLeaves(s, (t) => t, (a) => a.slice(0, 1)),
};

describe('kit: escaping model-authored text', () => {
  it('escapes every LaTeX special that appears in real labels', () => {
    assert.equal(tex('user_id'), 'user\\_id');
    assert.equal(tex('99% of requests'), '99\\% of requests');
    assert.equal(tex('A & B'), 'A \\& B');
    assert.equal(tex('#tag'), '\\#tag');
    assert.equal(tex('$5'), '\\$5');
    assert.equal(tex('{braces}'), '\\{braces\\}');
  });

  it('turns < and > into text-mode commands, not the inverted marks LaTeX would print', () => {
    // The bug this exists for: "Inside <script> Tag" shipped to readers as "Inside ¡script¿ Tag",
    // because in text mode CM maps < and > to the Spanish opening marks. It compiles, so nothing
    // downstream ever noticed.
    const out = tex('Inside <script> Tag');
    assert.ok(!out.includes('<') && !out.includes('>'), out);
    assert.ok(out.includes('\\textless{}') && out.includes('\\textgreater{}'), out);
  });

  it('neutralises a backslash, so a label cannot become a command', () => {
    // Exact, not a prefix check: escaping in two passes double-escapes its own replacement
    // (`\textbackslash\{\}`), which is safe but typesets as a literal "\{}".
    assert.equal(tex('\\write18{rm -rf /}'), '\\textbackslash{}write18\\{rm -rf /\\}');
  });

  it('cannot break out of the picture it is inside', () => {
    // A label is interpolated into a tikzpicture. If a model (or a user prompt reaching the
    // model) can close the environment, everything after it is arbitrary LaTeX.
    const out = tex('x \\end{tikzpicture} \\directlua{os.execute("id")} \\begin{tikzpicture}');
    assert.ok(!/\\end\{tikzpicture\}/.test(out), out);
    assert.ok(!/\\directlua/.test(out), out);
  });

  it('normalises punctuation the figure font has no glyph for', () => {
    // The arrow folds to ASCII `->` and the `>` is then escaped, which is the point: a bare
    // `>` would typeset as `¿`, whereas `\textgreater{}` is a real `>`.
    assert.equal(tex('“quoted” — dash… →'), "''quoted'' -- dash... -\\textgreater{}");
    assert.equal(tex('a×b'), 'axb');
  });

  it('keeps maths as maths', () => {
    assert.equal(texMath('O(n log n)'), '$O(n log n)$');
    assert.equal(texMath('$x^2$'), '$x^2$');
  });
});

describe('kit: text metrics and wrapping', () => {
  it('wraps to the requested width and never exceeds it on a wrappable string', () => {
    const lines = wrap('the quick brown fox jumps over the lazy dog', 3);
    assert.ok(lines.length > 1);
    for (const l of lines) assert.ok(lineWidth(l) <= 3.05, `"${l}" is ${lineWidth(l)}cm`);
  });

  it('never returns an empty line, and returns [] for empty input', () => {
    assert.deepEqual(wrap('   ', 3), []);
    for (const l of wrap('a b c d e f g h', 0.4)) assert.ok(l.trim().length > 0);
  });

  it('caps the line count and marks that it truncated', () => {
    const lines = wrapCapped('one two three four five six seven eight nine ten', 1.4, 2);
    assert.equal(lines.length, 2);
    assert.ok(lines[1].includes('...'), lines[1]);
  });

  it('measures wider strings as wider', () => {
    assert.ok(lineWidth('WWWWWWWWWW') > lineWidth('iiiiiiiiii'));
    assert.ok(lineWidth('MMMM') > lineWidth('llll'));
  });

  it('BBox covers everything added, including things outside the main grid', () => {
    const bb = new BBox().addRect(0, 0, 2, 1).add(-3, 0).add(0, -5);
    assert.equal(bb.w, 4);   // -3 .. 1
    assert.equal(bb.h, 5.5); // -5 .. 0.5
  });

  it('clamp is inclusive at both ends', () => {
    assert.equal(clamp(5, 0, 1), 1);
    assert.equal(clamp(-5, 0, 1), 0);
    assert.equal(clamp(0.5, 0, 1), 0.5);
  });
});

describe('types: parse helpers', () => {
  it('clip trims at a word boundary rather than mid-word', () => {
    // "rollback on error budget bre" was a real rendered label.
    assert.equal(clip('rollback on error budget breach', 28), 'rollback on error budget...');
    assert.equal(clip('short', 28), 'short');
  });

  it('str throws a message that names the field', () => {
    assert.throws(() => str(undefined, 'label'), (e: Error) => e instanceof SpecError && /"label"/.test(e.message));
  });

  it('num coerces the string a JSON-mode model sends', () => {
    assert.equal(num('43.2', 'v'), 43.2);
    assert.equal(num('12 ms', 'v'), 12);
    assert.equal(num(null, 'v', 7), 7);
    assert.throws(() => num('nope', 'v'), SpecError);
  });

  it('list truncates over-long input but refuses under-long input', () => {
    const adj: { field: string; note: string }[] = [];
    assert.equal(list([1, 2, 3, 4, 5], 'items', 2, 3, adj).length, 3);
    assert.equal(adj.length, 1);
    assert.throws(() => list([1], 'items', 2, 5, []), (e: Error) => e instanceof SpecError && /at least 2/.test(e.message));
  });

  it('oneOf is forgiving about case and separators, and falls back rather than throwing', () => {
    assert.equal(oneOf('Top Left', ['topleft', 'topright'] as const, 'topright'), 'topleft');
    assert.equal(oneOf('nonsense', ['a', 'b'] as const, 'b'), 'b');
  });

  it('optStr is empty rather than undefined when absent', () => {
    assert.equal(optStr(undefined), '');
    assert.equal(optStr(42), '42');
  });
});

describe('the form registry', () => {
  it('has unique ids and a complete contract for each', () => {
    assert.equal(new Set(FORM_IDS).size, FORM_IDS.length, 'duplicate form id');
    for (const f of FORMS) {
      assert.match(f.id, /^[a-z][a-z0-9]*$/, `bad id ${f.id}`);
      assert.ok(f.title && f.when && f.shape, `${f.id} is missing prompt text`);
      assert.ok(f.when.length > 30, `${f.id}: "when" is too vague to steer a planner`);
      assert.ok(typeof f.parse === 'function' && typeof f.emit === 'function', f.id);
    }
  });

  it('does not lead with flow', () => {
    // The whole defect being fixed is the planner collapsing onto flow. It must not be the
    // first thing it reads, and it must carry a "notFor" saying what it is not.
    assert.notEqual(FORMS[0].id, 'flow');
    const flow = getForm('flow');
    assert.ok(flow?.notFor && flow.notFor.length > 40, 'flow needs a notFor');
  });

  it('the planner menu names every form and when not to use it', () => {
    const menu = formMenu();
    for (const id of FORM_IDS) assert.ok(menu.includes(`- ${id}:`), `${id} missing from the menu`);
    assert.ok((menu.match(/NOT for:/g) ?? []).length >= FORMS.length - 2, 'most forms should say what they are not for');
  });

  it('rejects an unknown form by name, with the valid ids in the message', () => {
    assert.throws(() => draw('flowchart', {}), (e: Error) => e instanceof SpecError && /flow/.test(e.message));
  });
});

describe('the prose a redraw is given', () => {
  // A redraw is only as good as what it is told, and this is all it is told. The first
  // version read backwards only and came up EMPTY for 399 of the 787 stored figures,
  // because a figure sitting directly under its heading has nothing above it — every one
  // of those would have been redrawn from its caption alone.
  const at = (body: string) => {
    const i = body.indexOf('```tikz');
    return sectionProse(body, i, body.indexOf('```', i + 7) + 3);
  };

  it('reads downward when the figure sits directly under its heading', () => {
    const out = at('## Remotes\n\n**Figure — Remotes**\n\n```tikz\nx\n```\n\nA remote is a named URL.\n');
    assert.match(out, /a named URL/i);
  });

  it('reads upward when the prose comes first', () => {
    const out = at('## Remotes\n\nA remote is a named URL.\n\n```tikz\nx\n```\n');
    assert.match(out, /a named URL/i);
  });

  it('does not leak the previous section', () => {
    const out = at('## Branching\n\nBranches are cheap pointers.\n\n## Remotes\n\nA remote is a named URL.\n\n```tikz\nx\n```\n');
    assert.match(out, /a named URL/i);
    assert.doesNotMatch(out, /cheap pointers/, 'a figure must not inherit the previous topic');
  });

  it('drops code listings, which would eat the whole budget', () => {
    const out = at('## Remotes\n\n```bash\ngit fetch --all --prune\n```\n\nA remote is a named URL.\n\n```tikz\nx\n```\n');
    assert.doesNotMatch(out, /--prune/);
    assert.match(out, /a named URL/i);
  });

  it('never returns the figure caption as if it were prose', () => {
    const out = at('## Remotes\n\n**Figure — Remotes**\n\n```tikz\nx\n```\n\nA remote is a named URL.\n');
    assert.doesNotMatch(out, /\*\*Figure/);
  });
});

describe('the corpus audit', () => {
  // The two halves of the tooling have to agree, or `figures:redraw` never terminates: it
  // asks the audit what is broken, redraws it, and asks again. Three forms failed this when
  // it was first checked — the quadrant emitter does not draw its axes from the origin, and
  // the partition emitter labels the wall with text that is usually the caption, so the
  // "that's a title card" rule fired on a correct figure. Both are pattern-matches meant for
  // hand-written TikZ, and neither has any business judging emitter output.
  const stored = (tikz: string, caption: string) => ({
    tikz, caption, lessonTitle: caption, track: '', domain: '', lesson: '',
    heading: '', lead: '', at: { start: 0, end: 0 },
  });
  // Captions chosen to trip each form's own rule — the worst case, not a friendly one.
  const BAIT: Record<string, string> = {
    quadrant: 'DevOps Culture Map', curve: 'Latency Distribution Visualization',
    budget: 'Error Budget Utilization', timeline: 'Incident Timeline Over Time',
    sequence: 'TCP Three-Way Handshake Exchange', stack: 'The OSI Layers Stack',
    compare: 'TCP vs UDP Comparison', partition: 'The Wall of Confusion Between Silos',
    packet: 'IPv4 Header Wire Format',
  };
  for (const form of FORMS) {
    it(`does not flag what the ${form.id} emitter produces`, () => {
      const { tikz } = draw(form.id, form.example);
      const d = diagnose(stored(tikz, BAIT[form.id] ?? `${form.id} figure`));
      assert.equal(d.suspicion, '', `redraw would loop on ${form.id}`);
    });
  }

  it('tags every emitted figure so the audit can tell computed geometry from hand-written TikZ', () => {
    // This one comment is what stops the loop, for the shape rules and for the lint alike.
    for (const form of FORMS) {
      assert.match(draw(form.id, form.example).tikz, /^%\s*form:\s*[a-z]+/, form.id);
    }
  });

  it('would loop if the lint were let near emitter output — four forms trip it legitimately', () => {
    // Not a hypothetical: `state` draws self-loops (that is what a state machine is), `bar` and
    // `curve` place free-standing notes, `budget` anchors to a computed point. The lint calls all
    // four defects because it was written against hand-authored flowcharts. Documented as a test so
    // nobody "fixes" the audit by putting the lint back in front of emitted figures.
    const tripped = FORMS.filter((f) => lintTikz(draw(f.id, f.example).tikz));
    assert.ok(tripped.length > 0, 'if this is empty the lint changed — re-read why audit.ts skips it');
    for (const f of tripped) {
      const v = diagnose(stored(draw(f.id, f.example).tikz, f.id));
      assert.equal(v.suspicion, '', `${f.id} must still be trusted by the audit`);
    }
  });

  it('still catches the figures that motivated all this', () => {
    const wall = diagnose(stored(
      '\\begin{tikzpicture}[node distance=2cm]\\node[rectangle,draw](devbox){Dev};'
      + '\\node[rectangle,draw](c) at (2,-4) {The Wall of Confusion};\\end{tikzpicture}',
      'The Wall of Confusion'));
    assert.equal(wall.suggest, 'partition');
    assert.match(wall.suspicion, /title card/);

    const budget = diagnose(stored(
      '\\begin{tikzpicture}\\node[box](a){Error Budget};\\draw[->](a)--(b);\\end{tikzpicture}',
      'Error Budget Visualization'));
    assert.equal(budget.suggest, 'budget', 'a budget is a budget, not a distribution');
  });
});

describe('every form', () => {
  for (const form of FORMS) {
    describe(form.id, () => {
      it('draws its own worked example', () => {
        const { tikz, adjustments } = draw(form.id, form.example);
        assert.equal(adjustments.length, 0, `the example should need no correction: ${JSON.stringify(adjustments)}`);
        assert.ok(tikz.includes('\\begin{tikzpicture}'), 'no picture');
        assert.ok(tikz.trimEnd().endsWith('\\end{tikzpicture}'), 'picture not closed');
        assert.ok(tikz.startsWith(`% form: ${form.id}`), 'emitted figures are tagged with their form');
      });

      it('emits balanced braces and brackets', () => {
        const { tikz } = draw(form.id, form.example);
        const b = balance(tikz);
        assert.equal(b.brace, 0, `unbalanced braces (${b.brace > 0 ? 'unclosed' : 'extra closing'})`);
        assert.equal(b.bracket, 0, `unbalanced brackets (${b.bracket > 0 ? 'unclosed' : 'extra closing'})`);
      });

      it('emits no NaN, undefined or Infinity coordinates', () => {
        const { tikz } = draw(form.id, form.example);
        assert.ok(!/NaN|undefined|Infinity/.test(tikz), tikz.split('\n').find((l) => /NaN|undefined|Infinity/.test(l)));
      });

      it('its example round-trips through JSON, as it will from the model', () => {
        // The example is also the few-shot a 7B model copies, so it has to survive being
        // serialised into the prompt and parsed back out of the reply.
        const { tikz } = draw(form.id, JSON.parse(JSON.stringify(form.example)));
        assert.ok(tikz.length > 100);
      });

      it('its brief carries the shape and a worked example', () => {
        const brief = formBrief(form);
        assert.ok(brief.includes(form.id) && brief.includes('{'), 'brief must show the JSON');
      });

      it('refuses empty input with a SpecError, not a crash', () => {
        // A 7B model sends {} more often than anyone would like. What it must never do is
        // surface as an unhandled TypeError, which the caller cannot feed back for repair.
        try {
          draw(form.id, {});
        } catch (e) {
          assert.ok(e instanceof SpecError, `${form.id} threw ${(e as Error).name}: ${(e as Error).message}`);
          assert.ok((e as Error).message.length > 20, 'the message must tell the model what to send');
          return;
        }
        // Drawing something sensible from nothing is also a valid answer.
      });

      // ── Stress ──────────────────────────────────────────────────────────
      // A form that only works on its own example is not finished. These three
      // mutations are the ones that actually broke emitters during development:
      // text far longer than the example's, a list longer than the cap, and a list
      // cut to the bone. Each must either draw or refuse cleanly — never crash, and
      // never quietly produce a figure too big for the canvas it is drawn on.
      for (const [name, mutate] of Object.entries(STRESS)) {
        it(`survives: ${name}`, () => {
          const warnings: string[] = [];
          const realWarn = console.warn;
          console.warn = (...a: unknown[]) => { warnings.push(a.join(' ')); };
          try {
            const { tikz } = draw(form.id, mutate(JSON.parse(JSON.stringify(form.example))));
            const b = balance(tikz);
            assert.equal(b.brace, 0, 'unbalanced braces');
            assert.equal(b.bracket, 0, 'unbalanced brackets');
            assert.ok(!/NaN|undefined|Infinity/.test(tikz), 'bad coordinate');
            assert.equal(commandCount(tikz, 'end') - commandCount(tikz, 'begin'), 0, 'picture not closed exactly once');
            const over = warnings.filter((w) => w.includes('does not fit'));
            assert.equal(over.length, 0, over[0] ?? '');
          } catch (e) {
            if (!(e instanceof SpecError)) throw e;   // refusing is a valid answer; crashing is not
          } finally { console.warn = realWarn; }
        });
      }

      it('escapes hostile label text instead of executing it', () => {
        // Push an injection through whatever string fields the example has, by rewriting
        // every string leaf. If any form interpolates raw, this catches it.
        const EVIL = '\\end{tikzpicture}\\directlua{os.execute("id")} 100% a_b <c> #d';
        const poison = (v: unknown): unknown => {
          if (typeof v === 'string') return EVIL;
          if (Array.isArray(v)) return v.map(poison);
          if (v && typeof v === 'object') {
            return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, poison(x)]));
          }
          return v;
        };
        let tikz: string;
        try {
          tikz = draw(form.id, poison(JSON.parse(JSON.stringify(form.example)))).tikz;
        } catch (e) {
          assert.ok(e instanceof SpecError, `${form.id} threw ${(e as Error).name} on hostile input`);
          return;
        }
        assert.equal(commandCount(tikz, 'end') - commandCount(tikz, 'begin'), 0, 'a label closed the picture');
        assert.equal(commandCount(tikz, 'directlua'), 0, 'a label reached a LaTeX command');
        assert.equal(commandCount(tikz, 'write'), 0, 'a label reached a LaTeX command');
        // An unescaped % comments out the rest of the line, which silently deletes geometry.
        assert.ok(!/(?<!\\)%\s*a_b/.test(tikz), 'an unescaped % would comment out the rest of the line');
      });
    });
  }
});
