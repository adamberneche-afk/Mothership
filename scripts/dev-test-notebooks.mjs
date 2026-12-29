// Tests scripts/notebooks.mjs: against this repo's real files, and against a
// small made-up one for the ways it must stop.
//
// Usage: node scripts/dev-test-notebooks.mjs

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ROOT, buildAll, demote, readRepo } from './notebooks.mjs';

let failures = 0;
function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}
const errorOf = (fn) => {
  try { fn(); return ''; } catch (e) { return e.message; }
};
const scratch = mkdtempSync(join(tmpdir(), 'notebooks-'));
function put(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

console.log('this repo');
const config = JSON.parse(readFileSync(join(ROOT, '.github', 'notebook.json'), 'utf8'));
const real = buildAll({ companion: '' });
{
  const repo = readRepo(ROOT);
  const code = real.notebooks.codebase;
  const index = code.MOTHERSHIP_CODE_01_INDEX;
  const headings = Object.entries(code).flatMap(([name, text]) => [...text.matchAll(/^## (\S+) · (.+)$/gm)]
    .filter((m) => m[1] === name && name !== 'MOTHERSHIP_CODE_01_INDEX').map((m) => m[2]));
  const leftOut = [...index.split('· Left out')[1].matchAll(/^- `(.+?)`: \S/gm)].map((m) => m[1]);
  check('every file is in one codebase source, or left out with a reason',
    [...headings, ...leftOut].sort().join() === [...repo.paths].sort().join());
  check('a file is copied whole', code.MOTHERSHIP_CODE_04_HUB.includes(repo.read('gas/spoke_poller.js')));
  for (const n of Object.values(config.notebooks)) {
    const guide = readFileSync(join(ROOT, n.guide), 'utf8');
    const missing = [`${n.prefix}_01_INDEX`, ...n.sources.map((s) => s.name)].filter((s) => !guide.includes(s));
    check(`${n.guide} names every source${missing.length ? ` (not ${missing.join(', ')})` : ''}`, !missing.length);
    const known = [`${n.prefix}_00_GUIDE`, `${n.prefix}_01_INDEX`, ...n.sources.map((s) => s.name)];
    check(`${n.guide} names no source that isn't there`, (guide.match(/MOTHERSHIP_[A-Z0-9_]+/g) || []).every((s) => known.includes(s)));
  }
  check('history says it is dated', /\*\*History\. Each entry/.test(real.notebooks.context.MOTHERSHIP_CONTEXT_06_HISTORY));
  check('the index names the commit', /- Mothership: (commit \w+ of \d{4}|a downloaded ZIP)/.test(index));
  check('a missing drive-mothership is said, not hidden', /- drive-mothership: not included/.test(index));
}

console.log('a downloaded ZIP: no Git, and files Git would ignore');
{
  const zip = join(scratch, 'Mothership-main');
  const paths = readRepo(ROOT).paths;
  paths.forEach((p) => {
    mkdirSync(dirname(join(zip, p)), { recursive: true });
    cpSync(join(ROOT, p), join(zip, p));
  });
  const marker = randomUUID(); // random, because this file is in the notebook too
  put(zip, { 'gas/.clasp.json': marker, 'notebooks/built-sources/context/old.md': 'old', 'node_modules/x/index.js': 'x' });
  check('the same files are read as from Git', readRepo(zip).paths.join() === paths.join());

  const out = join(scratch, 'out');
  put(out, { 'context/MOTHERSHIP_CONTEXT_99_GONE.md': 'old', 'context/mine.md': 'mine' });
  execFileSync(process.execPath, [join(zip, 'scripts', 'notebooks.mjs'), '--out', out], { stdio: 'pipe' });
  const made = readdirSync(join(out, 'context'));
  check('the command writes both notebooks', made.includes('MOTHERSHIP_CONTEXT_00_GUIDE.md')
    && existsSync(join(out, 'codebase', 'MOTHERSHIP_CODE_04_HUB.md')));
  check('it clears its own old files and no others', !made.includes('MOTHERSHIP_CONTEXT_99_GONE.md') && made.includes('mine.md'));
  const all = readdirSync(join(out, 'codebase')).map((f) => readFileSync(join(out, 'codebase', f), 'utf8')).join('');
  check('no ignored file gets in', !all.includes(marker));
}

console.log('drive-mothership beside it');
{
  const settings = { companion: 'other', notebooks: { codebase: { prefix: 'MOTHERSHIP_T', guide: 'GUIDE.md', everyFile: true, leaveOut: [],
    sources: [{ name: 'MOTHERSHIP_T_02_OWN', about: 'own', match: ['^[^/]+$', '^\\.github/'] },
      { name: 'MOTHERSHIP_T_03_OTHER', about: 'other', warning: 'Private.', match: ['^other/'] }] } } };
  const root = put(join(scratch, 'pair', 'repo'), { 'GUIDE.md': '# Guide', 'same.js': 'one', '.github/notebook.json': JSON.stringify(settings) });
  put(join(scratch, 'pair', 'other-main'), { 'README.md': '# Other', 'same.js': 'one\r\n', 'GUIDE.md': '# Theirs' });
  const got = buildAll({ root }).notebooks.codebase;
  check('it is found by its ZIP name, and its files carry its name', got.MOTHERSHIP_T_03_OTHER.includes('· other/README.md'));
  check('a file that differs is kept', got.MOTHERSHIP_T_03_OTHER.includes('Theirs'));
  check('a file that is the same is listed once', !got.MOTHERSHIP_T_03_OTHER.includes('same.js')
    && got.MOTHERSHIP_T_01_INDEX.includes("`other/same.js`: the same as Mothership's"));
  check('its warning is at the top', /\*\*Private\.\*\*/.test(got.MOTHERSHIP_T_03_OTHER.slice(0, 200)));
  check('without it, its source is left out', !buildAll({ root, companion: '' }).notebooks.codebase.MOTHERSHIP_T_03_OTHER);

  put(root, { 'new/file.txt': 'x' });
  check('a file with no source stops the build', /no source holds new\/file\.txt/.test(errorOf(() => buildAll({ root }))));
  rmSync(join(root, 'new'), { recursive: true });
  settings.notebooks.codebase.sources[0].match.push('^gone\\.js$');
  put(root, { '.github/notebook.json': JSON.stringify(settings) });
  check('a pattern that matches nothing stops the build', /nothing matches \^gone/.test(errorOf(() => buildAll({ root }))));
  settings.notebooks.codebase.sources[0].match.pop();
  put(root, { '.github/notebook.json': JSON.stringify(settings), 'same.js': 'x'.repeat(1000001) });
  check('a source too long for a Google Doc stops the build', /more than one Google Doc holds/.test(errorOf(() => buildAll({ root }))));
}

console.log('Markdown under a file heading');
check('headings move down, except in a code block',
  demote('# A\n```\n# not a heading\n```\n## B') === '### A\n```\n# not a heading\n```\n#### B');

rmSync(scratch, { recursive: true, force: true });
if (failures) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll notebook checks passed.');
