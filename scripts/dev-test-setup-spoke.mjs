// Runs the real setup_spoke.py in an empty folder, as a person would.
//
// Usage: node scripts/dev-test-setup-spoke.mjs

import { execFileSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'setup_spoke.py');
const CALL_HUB = '.github/workflows/call-hub.yml';
let failures = 0;

function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}

function inFolder(files, args, inspect) {
  const dir = mkdtempSync(join(tmpdir(), 'setup-spoke-'));
  try {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const output = execFileSync('python3', [SCRIPT, ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    inspect({ output, has: (f) => existsSync(join(dir, f)), read: (f) => readFileSync(join(dir, f), 'utf8') });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('a new spoke gets three files, no workflow, and no question');
inFolder({}, [], ({ output, has, read }) => {
  check('the three files are written', has('NORTH_STAR.md') && has('lessons.md') && read('ai_decision_log.json') === '[]');
  check('no call-hub.yml', !has(CALL_HUB));
  check('it says the spokes.json entry is required, and asks for no secret', /Required/.test(output) && /spokes\.json/.test(output) && !/VERCEL_URL|TENANT_CALLER_KEY/.test(output));
});

console.log('a file that is already there is kept');
inFolder({ 'lessons.md': 'my own lessons' }, [], ({ output, has, read }) => {
  check('its text is untouched', read('lessons.md') === 'my own lessons' && /Kept: +lessons\.md/.test(output));
  check('the missing ones are still written', has('NORTH_STAR.md'));
});

console.log('a Vercel hub, named with --hub-url, still gets its hand-run workflow');
inFolder({}, ['--hub-url', 'https://hub.example.com'], ({ output, has, read }) => {
  check('it is written, with no schedule', has(CALL_HUB) && /workflow_dispatch/.test(read(CALL_HUB)) && !/^\s*schedule:/m.test(read(CALL_HUB)));
  check('the address is printed, not written into the file', output.includes('VERCEL_URL: https://hub.example.com') && !/https?:/.test(read(CALL_HUB)) && /VERCEL_URL: \$\{\{ secrets\.VERCEL_URL \}\}/.test(read(CALL_HUB)));
});

console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All checks passed.');
