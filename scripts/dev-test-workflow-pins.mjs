// Every action a workflow uses is pinned to a commit, with its version in a
// comment (ported from KOS #651): a tag can be moved to other code, a commit
// can't, and some of these jobs run next to real credentials. Dependabot
// (.github/dependabot.yml) proposes the updates and keeps the comment in
// step. Also: actionlint is downloaded at one pinned version everywhere, and
// a failed download fails its step.
//
// Usage: node scripts/dev-test-workflow-pins.mjs

import { readFileSync, readdirSync } from 'fs';

const GITHUB_DIR = new URL('../.github/', import.meta.url);
const WORKFLOWS = new URL('workflows/', GITHUB_DIR);

let failures = 0;
function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}

// The `uses:` lines not pinned to a 40-character commit with a version
// comment. Local actions (./...) and commented-out examples are left alone.
function findUnpinned(file, text) {
  const bad = [];
  let seen = 0;
  text.split('\n').forEach((line, i) => {
    const m = /^\s*(?:-\s*)?uses:\s*(\S+)(.*)$/.exec(line);
    if (!m || m[1].startsWith('./')) return;
    seen++;
    if (!/@[0-9a-f]{40}$/.test(m[1]) || !/^\s+#\s*v\d/.test(m[2])) bad.push(`${file}:${i + 1} ${line.trim()}`);
  });
  return { bad, seen };
}

const files = readdirSync(WORKFLOWS)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((name) => ({ name, text: readFileSync(new URL(name, WORKFLOWS), 'utf8') }));

console.log('the check itself tells a pin from a tag');
{
  const sha = 'a'.repeat(40);
  check('a tag is flagged', findUnpinned('x.yml', '      - uses: actions/checkout@v7').bad.length === 1);
  check('a commit with no version comment is flagged', findUnpinned('x.yml', `      - uses: actions/checkout@${sha}`).bad.length === 1);
  check('a commit with its version passes', findUnpinned('x.yml', `        uses: actions/checkout@${sha} # v7.0.1`).bad.length === 0);
  check('a local action and a commented example are skipped', findUnpinned('x.yml', '      - uses: ./local\n    #   uses: a/b@v1').seen === 0);
}

console.log('every uses: in .github/workflows is pinned to a commit');
{
  const results = files.map((f) => findUnpinned(f.name, f.text));
  const bad = results.flatMap((r) => r.bad);
  bad.forEach((b) => console.error(`    ${b}`));
  check('found the workflows\' actions', results.reduce((n, r) => n + r.seen, 0) > 0);
  check('none is on a tag or missing its version comment', bad.length === 0);
}

console.log('Dependabot proposes the updates');
check('dependabot.yml covers github-actions', /package-ecosystem:\s*"github-actions"/.test(readFileSync(new URL('dependabot.yml', GITHUB_DIR), 'utf8')));

console.log('actionlint is pinned to one version wherever it is downloaded');
{
  const lines = files.flatMap((f) => f.text.split('\n').filter((l) => l.includes('download-actionlint.bash')));
  const versions = lines.map((l) => {
    const m = /curl -sSfL \S+\/actionlint\/v(\d+\.\d+\.\d+)\/scripts\/download-actionlint\.bash\) (\d+\.\d+\.\d+)\s*$/.exec(l);
    return m && m[1] === m[2] ? m[1] : null;
  });
  check('ci.yml and watchdog.yml both download it', lines.length >= 2);
  check('each pins the script and the binary to the same version, and fails on a failed download (-f)', versions.every(Boolean));
  check('all use the same version', new Set(versions).size === 1);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed.');
