import { readFile } from 'node:fs/promises';
import { runCode, ensureRunnerImage } from './src/code/runner.js';

const file = '/home/kds-hacker/Documents/Projects/CP_Command_Centre/Ultimate_Dashboard/content/code/cpp.json';

async function main() {
  const list = JSON.parse(await readFile(file, 'utf8'));
  await ensureRunnerImage();
  const jobs: Promise<string>[] = [];
  for (const ex of list) {
    for (let i = 0; i < ex.inputs.length; i++) {
      const inp = ex.inputs[i];
      jobs.push((async () => {
        const r = await runCode('cpp', ex.solution, inp, 20000);
        return `${ex.slug} [${i}] in=${JSON.stringify(inp)} out=${JSON.stringify(r.stdout)}${r.ok ? '' : ' !!NOTOK ' + r.stderr.slice(0, 200)}`;
      })());
    }
  }
  for (const line of await Promise.all(jobs)) console.log(line);
}
main();
