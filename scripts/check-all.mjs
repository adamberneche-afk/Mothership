// `npm run check`: the checks CI runs on a pull request, from one command.
// `npm run check:fast` leaves out the test suite.
//
// Every step runs to the end even when another fails, so one run shows
// everything; exit 1 if any failed. A step this machine can't run (no
// actionlint, no bash) prints SKIPPED with why, and is never counted as
// passed. CI remains the gate.
//
// CI_STEPS maps every pull-request step in .github/workflows/ to the step
// here that covers it, or says why only CI runs it.
// scripts/dev-test-check-all.mjs fails when a workflow step is missing from
// it, so a check added to CI can't be forgotten here.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export const CI_STEPS = {
  'ci.yml: Install dependencies': { ciOnly: 'setup; run npm ci yourself' },
  'ci.yml: Lint gas/ as the one program it becomes': { step: 'lint' },
  'ci.yml: Run local mock-harness test suite': { step: 'tests' },
  'ci.yml: Verify the installer scripts still compile': { step: 'installer scripts compile' },
  "ci.yml: Verify the installer-copy sync tool's escaping round-trips": { step: 'installer sync self-test' },
  "ci.yml: Verify setup_hub.py's generated files match the real repo files": { step: 'installer copies' },
  "ci.yml: Lint this repo's workflow files": { step: 'actionlint' },
  'ci.yml: Require README updates alongside new capability files': { step: 'docs-check' },
  'doc-currency.yml: Check docs for stale file and function citations': { step: 'doc-currency' },
  "coverage-gaps.yml: Check every scheduled job's script has real, CI-reachable test coverage": { step: 'coverage-gaps' },
  'secrets-doctor.yml: Verify the generated block still matches the workflows': { step: 'secrets-doctor' },
  'secrets-doctor.yml: Check every secret the workflows reference is configured': { ciOnly: 'needs the repo\'s secrets; dispatch only' },
  'doc-placeholder-check.yml: Grep for unedited template/placeholder markers': { step: 'doc-placeholder-check' },
  'doc-link-check.yml: Read exclude paths from the floor config': { ciOnly: 'setup for the link check' },
  'doc-link-check.yml: Check for broken relative links in Markdown': { ciOnly: 'doc-link-check needs lychee, which CI downloads' },
  'owner-scripts-windows.yml: Install dependencies': { ciOnly: 'setup; run npm ci yourself' },
  'owner-scripts-windows.yml: Test the scripts the owner runs': { step: 'tests' },
  'codeql.yml: Initialize CodeQL': { ciOnly: 'CodeQL runs on GitHub' },
  'codeql.yml: Run manual build steps': { ciOnly: 'unused CodeQL template step' },
  'codeql.yml: Perform CodeQL Analysis': { ciOnly: 'CodeQL runs on GitHub' }
};

// The named steps of one workflow: { name, uses, run }. Reads the block
// layout these files use, not YAML in general.
export function readWorkflowSteps(text) {
  const steps = [];
  const lines = text.split('\n');
  let step = null;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(- )?(name|uses|run):\s*(.*)$/.exec(lines[i]);
    if (/^\s*- /.test(lines[i])) step = null;
    if (!m) continue;
    const [, indent, dash, key, value] = m;
    if (dash) {
      step = { col: indent.length + 2 };
      steps.push(step);
    }
    if (!step || indent.length + (dash ? 2 : 0) !== step.col) continue;
    if (key === 'run' && /^[|>]/.test(value)) {
      const body = [];
      while (i + 1 < lines.length && (lines[i + 1].trim() === '' || /^\s*/.exec(lines[i + 1])[0].length > step.col)) body.push(lines[++i]);
      const cut = Math.min(...body.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length));
      step.run = body.map((l) => l.slice(cut)).join('\n');
    } else {
      step[key] = value;
    }
  }
  return steps.filter((s) => s.name).map(({ name, uses, run }) => ({ name, uses, run }));
}

export function workflowRunBlock(file, stepName) {
  const step = readWorkflowSteps(readFileSync(join(ROOT, '.github', 'workflows', file), 'utf8')).find((s) => s.name === stepName);
  if (!step || !step.run) throw new Error(`${file} has no "${stepName}" step with a run block`);
  return step.run;
}

const works = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
const git = (...args) => {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : '';
};

function python() {
  const found = [['python3'], ['python'], ['py', '-3']].find(([cmd, ...pre]) => works(cmd, [...pre, '--version']));
  return found || null;
}

// A check written as bash in a workflow is run from the workflow itself, so
// there is no second copy of its rule to keep in step.
function bashStep(name, file, stepName, { needs = [], env = {} } = {}) {
  if (process.platform === 'win32') return { name, skip: 'a bash check; CI runs it' };
  const missing = ['bash', ...needs].find((c) => !works(c, ['--version']));
  if (missing) return { name, skip: `${missing} is not installed` };
  return { name, cmd: ['bash', '-c', workflowRunBlock(file, stepName)], env };
}

// These compare `file://${argv[1]}` with their own URL, which never matches on
// Windows: they would exit 0 having checked nothing. They are copied into
// every spoke unchanged, so the fix has to go to all of them together.
function floorStep(name, ...args) {
  if (process.platform === 'win32') return { name, skip: 'does nothing on Windows yet; CI runs it' };
  return { name, cmd: ['node', ...args] };
}

function docsCheckStep() {
  const base = git('merge-base', 'origin/main', 'HEAD');
  if (!base) return { name: 'docs-check', skip: 'no origin/main to compare with' };
  // Compares commits, as CI does: uncommitted files are not seen.
  return bashStep('docs-check', 'ci.yml', 'Require README updates alongside new capability files',
    { env: { BASE_SHA: base, HEAD_SHA: git('rev-parse', 'HEAD'), PR_TITLE: '', PR_BODY: '' } });
}

export function buildSteps({ fast = false } = {}) {
  const py = python();
  const pyStep = (name, ...args) => (py ? { name, cmd: [...py, ...args] } : { name, skip: 'Python 3 is not installed' });
  const actionlint = ['actionlint', './actionlint'].find((c) => works(join(c.startsWith('.') ? ROOT : '', c), ['-version']));
  const eslint = join('node_modules', 'eslint', 'bin', 'eslint.js');
  const steps = [
    floorStep('doc-currency', 'scripts/doc-currency.mjs'),
    floorStep('coverage-gaps', 'scripts/coverage-gaps.mjs'),
    floorStep('secrets-doctor', 'scripts/secrets-doctor.mjs', '--check'),
    existsSync(join(ROOT, eslint)) ? { name: 'lint', cmd: ['node', eslint, 'gas'] } : { name: 'lint', skip: 'ESLint is not installed; run npm ci' },
    bashStep('doc-placeholder-check', 'doc-placeholder-check.yml', 'Grep for unedited template/placeholder markers', { needs: ['jq'] }),
    docsCheckStep(),
    actionlint ? { name: 'actionlint', cmd: [actionlint] } : { name: 'actionlint', skip: 'not installed; CI downloads it' },
    pyStep('installer scripts compile', '-m', 'py_compile', 'setup_hub.py', 'setup_spoke.py'),
    pyStep('installer sync self-test', 'scripts/sync-installer-copies.py', '--self-test'),
    pyStep('installer copies', 'scripts/sync-installer-copies.py', '--check')
  ];
  if (fast) return steps;
  // The files `npm test` loops over, each its own process, so they can run
  // side by side.
  const tests = readdirSync(join(ROOT, 'scripts')).filter((f) => /^dev-test-.*\.mjs$/.test(f));
  return [...steps, ...tests.map((f) => ({ name: `test ${f}`, group: 'tests', cmd: ['node', `scripts/${f}`] }))];
}

function runStep(step) {
  if (step.skip) return Promise.resolve({ ...step, state: 'skipped' });
  return new Promise((done) => {
    let out = '';
    const cmd = step.cmd[0] === 'node' ? process.execPath : step.cmd[0];
    const child = spawn(cmd, step.cmd.slice(1), { cwd: ROOT, env: { ...process.env, ...step.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (e) => done({ ...step, state: 'failed', out: e.message }));
    child.on('close', (code) => done({ ...step, state: code === 0 ? 'ok' : 'failed', out }));
  });
}

export async function runAll(steps, { log = console.log, jobs = Math.min(availableParallelism(), 6) } = {}) {
  const results = new Array(steps.length);
  let next = 0;
  await Promise.all(Array.from({ length: jobs }, async () => {
    while (next < steps.length) {
      const i = next++;
      results[i] = await runStep(steps[i]);
    }
  }));

  results.filter((r) => r.state === 'failed').forEach((r) => {
    log(`\n-- ${r.name} failed --`);
    log(r.out.trim().split('\n').slice(-40).join('\n'));
  });
  log('');
  results.filter((r) => !r.group).forEach((r) => {
    log(r.state === 'skipped' ? `SKIPPED  ${r.name}: ${r.skip}` : `${r.state === 'ok' ? 'ok      ' : 'FAIL    '} ${r.name}`);
  });
  const tests = results.filter((r) => r.group);
  if (tests.length) {
    const bad = tests.filter((r) => r.state === 'failed');
    log(`${bad.length ? 'FAIL    ' : 'ok      '} tests (${tests.length - bad.length} of ${tests.length} files passed)`);
    bad.forEach((r) => log(`           ${r.name.slice(5)}`));
  }
  const count = (s) => results.filter((r) => r.state === s).length;
  const failed = count('failed');
  const skipped = count('skipped');
  log(failed ? `\n${failed} check(s) failed.` : `\nNothing failed${skipped ? `, but ${skipped} check(s) were skipped` : ''}.`);
  return failed ? 1 : 0;
}

async function main() {
  const fast = process.argv.includes('--fast');
  if (!fast && !existsSync(join(ROOT, 'node_modules'))) {
    console.error('node_modules is missing: run `npm ci` first, or `npm run check:fast` to leave out the tests.');
    process.exit(1);
  }
  const code = await runAll(buildSteps({ fast }));
  if (fast) console.log('Fast run: the tests were left out.');
  console.log('Only CI runs CodeQL and the Markdown link check.');
  process.exit(code);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) await main();
