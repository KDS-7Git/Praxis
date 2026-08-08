/**
 * On-demand editorials and AI code review. Both prefer a real LLM (grounded in the problem +
 * reference solution / user code) and fall back to a useful heuristic template when the
 * provider is `heuristic`, so the features work offline.
 */
import { generate, getProvider } from './provider.js';
import { config } from '../config.js';

export interface EditorialInput { title: string; prompt: string; language?: string | null; solution?: string | null; }
export interface ReviewInput { prompt?: string | null; language: string; code: string; }

function heuristicEditorial(o: EditorialInput): string {
  return `## Idea
Read the input exactly as specified, compute the required result, and print it in the exact output format.

## Approach
Trace the examples by hand first, then translate the transformation into code. The reference solution below is one correct approach — read it for the *idea*, not to copy.

## Complexity
Target a solution that fits the constraints (commonly \`O(n)\` or \`O(n log n)\`); re-check nested loops against the input bounds.

## Pitfalls
- Boundary values: empty input, single element, maximum sizes.
- Output formatting: trailing spaces/newlines, integer vs. float precision.
- Integer overflow in languages with fixed-width ints.

${o.solution ? '## Reference solution\n```' + (o.language || '') + '\n' + o.solution + '\n```' : ''}

_A local AI model isn't configured, so this is a template editorial. Set \`AI_PROVIDER=ollama\` or \`anthropic\` for one tailored to this problem._`;
}

export async function generateEditorial(o: EditorialInput): Promise<{ editorial: string; provider: string }> {
  const sys = 'You write concise competitive-programming editorials. Output Markdown with sections ## Idea, ## Approach, ## Complexity, ## Pitfalls. Explain the reasoning; do not merely paste the solution. Keep it tight.';
  const user = `Problem: ${o.title}\n\n${o.prompt}\n\n${o.solution ? 'A reference solution (explain its idea, don\'t just repeat it):\n```\n' + String(o.solution).slice(0, 2000) + '\n```' : ''}`;
  try {
    // Interactive deadline, not the background-job one — the user is watching a spinner.
    const md = await generate(sys, user, { maxTokens: 700, temperature: 0.4, timeoutMs: config.ai.chatTimeoutMs });
    // The EFFECTIVE provider id (ollama / anthropic / …), as interview.ts and explain.ts report it.
    // The old constant 'ai' told the reader an AI wrote this but never which one, and left the two
    // graders disagreeing about the shape of the same field.
    return { editorial: String(md).trim(), provider: getProvider().id };
  } catch {
    return { editorial: heuristicEditorial(o), provider: 'heuristic' };
  }
}

function heuristicReview(o: ReviewInput): string {
  const code = o.code || '';
  const notes: string[] = [];
  notes.push(`- **Size:** ${code.split('\n').length} lines. ${/for\s|while\s|\.map\(|\.forEach\(/.test(code) ? 'Contains loops — verify their bounds and overall complexity against the constraints.' : 'No loops detected — confirm that matches the problem.'}`);
  if (/TODO|FIXME/i.test(code)) notes.push('- Contains `TODO`/`FIXME` — logic looks unfinished.');
  if (!/input|scanf|cin|readline|Scanner|stdin|read\(|gets|BufferedReader/i.test(code)) notes.push('- No obvious stdin read — the judge feeds input on **stdin**.');
  if (!/print|cout|println|System\.out|process\.stdout|fmt\.Print|puts|echo/i.test(code)) notes.push('- No obvious output statement — make sure you write to **stdout**.');
  if (/\bint\b/.test(code) && /\*|\+/.test(code)) notes.push('- Uses `int` arithmetic — watch for **overflow** on large inputs (use 64-bit where needed).');
  return `## Automated checks\n${notes.join('\n')}\n\n_A local AI model isn't configured, so this is a static heuristic review. Set \`AI_PROVIDER=ollama\` or \`anthropic\` for a real, reasoned review._`;
}

export async function reviewCode(o: ReviewInput): Promise<{ review: string; provider: string }> {
  const sys = 'You are a senior engineer giving a focused code review of a competitive-programming solution. Return concise Markdown bullets under ## Correctness, ## Complexity, ## Style, ## Edge cases. Be specific. Do NOT rewrite the whole solution; point at concrete lines/ideas.';
  const user = `${o.prompt ? 'Problem:\n' + String(o.prompt).slice(0, 1500) + '\n\n' : ''}Language: ${o.language}\nCode:\n\`\`\`\n${String(o.code).slice(0, 4000)}\n\`\`\``;
  try {
    const md = await generate(sys, user, { maxTokens: 600, temperature: 0.3, timeoutMs: config.ai.chatTimeoutMs });
    return { review: String(md).trim(), provider: getProvider().id };
  } catch {
    return { review: heuristicReview(o), provider: 'heuristic' };
  }
}
