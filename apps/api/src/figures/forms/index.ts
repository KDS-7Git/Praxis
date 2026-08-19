// ── The form registry ────────────────────────────────────────────────────────
//
// Adding a form is adding one file and one line here. Everything else — the planner's
// menu, the style picker in the UI, the JSON the drawing pass asks for, the tests —
// reads off this registry, so a form cannot exist and be unreachable.
import { arrayForm } from './array.js';
import { barForm } from './bar.js';
import { budgetForm } from './budget.js';
import { classesForm } from './classes.js';
import { compareForm } from './compare.js';
import { curveForm } from './curve.js';
import { cycleForm } from './cycle.js';
import { flowForm } from './flow.js';
import { matrixForm } from './matrix.js';
import { networkForm } from './network.js';
import { packetForm } from './packet.js';
import { partitionForm } from './partition.js';
import { quadrantForm } from './quadrant.js';
import { sequenceForm } from './sequence.js';
import { stackForm } from './stack.js';
import { syntaxForm } from './syntax.js';
import { stateForm } from './state.js';
import { timelineForm } from './timeline.js';
import { treeForm } from './tree.js';
import { vennForm } from './venn.js';
import { SpecError, type Adjustment, type Form } from './types.js';

/** Every form, in the order the planner sees them. Flow is NOT first, on purpose. */
export const FORMS: Form<any>[] = [
  sequenceForm,
  timelineForm,
  flowForm,
  cycleForm,
  stateForm,
  treeForm,
  classesForm,
  stackForm,
  partitionForm,
  quadrantForm,
  compareForm,
  matrixForm,
  barForm,
  budgetForm,
  curveForm,
  arrayForm,
  packetForm,
  syntaxForm,
  networkForm,
  vennForm,
];

export const FORM_IDS = FORMS.map((f) => f.id);
const BY_ID = new Map(FORMS.map((f) => [f.id, f]));
export const getForm = (id: string): Form<any> | undefined => BY_ID.get(String(id ?? '').trim().toLowerCase());

export { SpecError } from './types.js';
export type { Adjustment, Form, ParseResult } from './types.js';

/**
 * The menu handed to the planner: which forms exist and when each is right.
 *
 * `notFor` is not padding. Without it the planner picked `flow` for a latency
 * distribution, a 2x2 culture map and an error budget alike — the measured
 * behaviour was 8 out of 8 concepts drawn as the same four boxes in a row.
 */
export function formMenu(): string {
  return FORMS.map((f) => `- ${f.id}: ${f.when}${f.notFor ? `\n    NOT for: ${f.notFor}` : ''}`).join('\n');
}

/** The JSON shape plus a worked example for one form, as prompt text. */
export function formBrief(form: Form<any>): string {
  return `Form "${form.id}" (${form.title}) takes this JSON:\n${form.shape}\n\n`
    + `A complete example:\n${JSON.stringify(form.example, null, 2)}`;
}

export interface DrawResult {
  tikz: string;
  form: string;
  adjustments: Adjustment[];
}

/**
 * Validate a model-supplied spec and draw it.
 *
 * Throws SpecError with a message aimed at the model when the data is undrawable;
 * everything recoverable comes back in `adjustments` so the caller can log what was
 * silently corrected rather than wondering why the picture has five bars not seven.
 */
export function draw(formId: string, spec: unknown): DrawResult {
  const form = getForm(formId);
  if (!form) throw new SpecError(`Unknown form "${formId}". Choose one of: ${FORM_IDS.join(', ')}.`);
  const { spec: parsed, adjustments } = form.parse(spec);
  return { tikz: form.emit(parsed), form: form.id, adjustments };
}
