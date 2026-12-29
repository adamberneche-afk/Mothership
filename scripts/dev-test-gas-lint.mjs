// Local verification harness for eslint.config.js (`npm run lint`): it
// catches the two mistakes one shared Apps Script scope hides, and knows the
// names gas/ files share. Lints text only; writes nothing.
//
// Usage: node scripts/dev-test-gas-lint.mjs

import { ESLint } from 'eslint';
import config, { gasConfig } from '../eslint.config.js';

let failures = 0;
function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}

const eslint = new ESLint({ overrideConfigFile: true, overrideConfig: [gasConfig('**/*.js', ['sharedHelper_'])] });
const rulesHit = async (code) => (await eslint.lintText(code, { filePath: 'planted.js' }))[0].messages.map((m) => m.ruleId);

console.log('planted mistakes are caught');
check('a call to a function no file declares', (await rulesHit('function a() { return noSuchThing_(); }')).includes('no-undef'));
check('a name another file already declares', (await rulesHit('function sharedHelper_() {}')).includes('no-redeclare'));
check('a local nobody reads', (await rulesHit('function a() { const b = 1; }')).includes('no-unused-vars'));

console.log('ordinary code passes');
check('another file\'s function, Apps Script services, and a top-level function', (await rulesHit('function a() { Logger.log(sharedHelper_()); }')).length === 0);

console.log('the real config covers gas/');
check('one entry per file, each knowing the others\' names', config.length > 10
  && config.find((c) => c.files[0] === 'gas/Code.js').languageOptions.globals.processRequest_ === 'readonly'
  && !('loadConfig_' in config.find((c) => c.files[0] === 'gas/Code.js').languageOptions.globals));

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll checks passed.');
