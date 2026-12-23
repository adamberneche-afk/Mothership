// Local verification harness for scripts/check-all.mjs (`npm run check`):
// it covers every pull-request step CI has, reports failures and skips
// honestly, and keeps going after a failure.
//
// Usage: node scripts/dev-test-check-all.mjs

import { readFileSync, readdirSync } from 'node:fs';
import { CI_STEPS, buildSteps, readWorkflowSteps, runAll, workflowRunBlock } from './check-all.mjs';

let failures = 0;
function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}

const WORKFLOWS = new URL('../.github/workflows/', import.meta.url);

console.log('every pull-request step in CI is covered here, or says why not');
{
  const found = [];
  for (const file of readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))) {
    const text = readFileSync(new URL(file, WORKFLOWS), 'utf8');
    if (!/^  pull_request:/m.test(text)) continue;
    for (const s of readWorkflowSteps(text)) {
      if (/^actions\/(checkout|setup-)/.test(s.uses || '')) continue;
      found.push(`${file}: ${s.name}`);
    }
  }
  const missing = found.filter((k) => !CI_STEPS[k]);
  const stale = Object.keys(CI_STEPS).filter((k) => !found.includes(k));
  missing.forEach((k) => console.error(`    not in CI_STEPS: ${k}`));
  stale.forEach((k) => console.error(`    no longer in CI: ${k}`));
  check('no CI step is missing from CI_STEPS', found.length > 10 && missing.length === 0);
  check('CI_STEPS names no step CI no longer has', stale.length === 0);

  const names = new Set(buildSteps().map((s) => s.group || s.name));
  const covered = Object.values(CI_STEPS).filter((v) => v.step);
  check('every step it points at is one this runs', covered.every((v) => names.has(v.step)));
  check('the rest give a reason', Object.values(CI_STEPS).every((v) => v.step || v.ciOnly));
}

console.log('the test files are the ones npm test runs, and fast leaves them out');
{
  const files = readdirSync(new URL('./', import.meta.url)).filter((f) => f.startsWith('dev-test-') && f.endsWith('.mjs'));
  check('all of them', buildSteps().filter((s) => s.group === 'tests').length === files.length);
  check('none with fast', !buildSteps({ fast: true }).some((s) => s.group === 'tests'));
}

console.log('a bash check runs the workflow\'s own text');
{
  const block = workflowRunBlock('doc-placeholder-check.yml', 'Grep for unedited template/placeholder markers');
  check('the whole block, dedented', block.startsWith('set -euo pipefail') && block.includes('No placeholder markers found.'));
  let threw = false;
  try { workflowRunBlock('ci.yml', 'No such step'); } catch (e) { threw = true; }
  check('a renamed step is an error, not a silent pass', threw);
}

console.log('failures and skips are reported, and nothing stops the rest');
{
  const lines = [];
  const node = (code) => ['node', '-e', code];
  const code = await runAll([
    { name: 'first', cmd: node('console.log("why it broke"); process.exit(3)') },
    { name: 'gone', cmd: ['no-such-command-here'] },
    { name: 'absent', skip: 'not installed' },
    { name: 'last', cmd: node('') }
  ], { log: (l) => lines.push(l), jobs: 1 });
  const out = lines.join('\n');
  check('exit code 1', code === 1);
  check('the failing output is shown', /-- first failed --\nwhy it broke/.test(out));
  check('a command that can\'t start is a failure', /FAIL\s+gone/.test(out));
  check('a skip is named with its reason', /SKIPPED\s+absent: not installed/.test(out));
  check('the last step still ran', /ok\s+last/.test(out));

  lines.length = 0;
  const clean = await runAll([{ name: 'a', cmd: node('') }, { name: 'b', skip: 'x' }], { log: (l) => lines.push(l) });
  check('a run with only skips passes but says so', clean === 0 && /Nothing failed, but 1 check\(s\) were skipped/.test(lines.join('\n')));
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed.');
