// Holds the rule in gas/owner_guard.js's header: the web app runs as its
// owner and is open to anyone, and google.script.run lets any visitor call
// every top-level function in gas/ whose name doesn't end in `_`. So each
// public function must be one of:
//   - an entry point that checks its own caller (ENTRY_POINTS below),
//   - token-gated (TOKEN_GATED below; the body must call the token check),
//   - owner-only: its first statement is requireOwner_() or
//     requireTriggerOrOwner_(e), the latter required for every trigger
//     handler named in ScriptApp.newTrigger('...'),
//   - or pure: it reaches no Apps Script service, directly or through any
//     function it calls.
// Then the two guards themselves, run against fake callers.
//
// Usage: node scripts/dev-test-gas-webapp-guards.mjs

import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { loadGasGlobals } from './gas-test-harness.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const GAS_DIR = join(__dirname, '..', 'gas');

let failures = 0;
function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}

// Each with why it may stay public.
const ENTRY_POINTS = {
  doGet: 'the web app GET entry; serves only the inert health/landing pages and the token-gated settings page',
  doPost: 'the web app POST entry; each endpoint checks its caller (ADMIN_SETTINGS_TOKEN, or the tenant caller key in processRequest_)'
};
const TOKEN_GATED = ['saveSettings', 'checkConfig', 'installHubTriggers'];

// Apps Script globals that read or change something real (ContentService
// and Logger only format output, so they don't count). A function that
// names one of these, or calls a function that does, is not pure.
const SERVICES = /\b(PropertiesService|UrlFetchApp|SpreadsheetApp|ScriptApp|DriveApp|DocumentApp|MailApp|GmailApp|LockService|CacheService|HtmlService|Session)\b/;

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

// Top-level functions: Apps Script files here declare them at column 0, so
// a body runs from one declaration to the next.
function readFunctions() {
  const fns = {};
  for (const file of readdirSync(GAS_DIR).filter((f) => f.endsWith('.js'))) {
    const raw = readFileSync(join(GAS_DIR, file), 'utf8');
    const src = stripComments(raw);
    const re = /^(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(([^)]*)\)/gm;
    const starts = [];
    let m;
    while ((m = re.exec(src))) starts.push({ name: m[1], params: m[2], index: m.index });
    starts.forEach((s, k) => {
      const end = k + 1 < starts.length ? starts[k + 1].index : src.length;
      const text = src.slice(s.index, end);
      const open = text.indexOf('{');
      fns[s.name] = { file, params: s.params.trim(), text, body: text.slice(open + 1) };
    });
  }
  return fns;
}

const fns = readFunctions();
const names = Object.keys(fns);
const callRes = Object.fromEntries(names.map((n) => [n, new RegExp('\\b' + n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\(')]));
const callees = (n) => names.filter((o) => o !== n && callRes[o].test(fns[n].body));
const reachMemo = {};
function reachesService(n) {
  if (n in reachMemo) return reachMemo[n];
  reachMemo[n] = false; // a cycle adds nothing new
  reachMemo[n] = SERVICES.test(fns[n].body) || callees(n).some(reachesService);
  return reachMemo[n];
}
const firstStatement = (n) => fns[n].body.trim().split(/;|\n/)[0].trim();

const triggerHandlers = new Set();
for (const file of readdirSync(GAS_DIR).filter((f) => f.endsWith('.js'))) {
  const src = stripComments(readFileSync(join(GAS_DIR, file), 'utf8'));
  for (const m of src.matchAll(/newTrigger\(\s*['"]([A-Za-z0-9_$]+)['"]/g)) triggerHandlers.add(m[1]);
}

console.log('every public function in gas/ is an entry point, token-gated, owner-only or pure');
{
  const offenders = [];
  for (const n of names.filter((x) => !x.endsWith('_'))) {
    if (ENTRY_POINTS[n]) continue;
    if (TOKEN_GATED.includes(n)) {
      if (!/\b(requireAdminToken_|secretsEqual_)\s*\(/.test(fns[n].body)) offenders.push(`${n} (${fns[n].file}): listed as token-gated but checks no token`);
      continue;
    }
    const first = firstStatement(n);
    if (/^requireOwner_\(\)$/.test(first) || /^requireTriggerOrOwner_\(e\)$/.test(first)) continue;
    if (reachesService(n)) offenders.push(`${n} (${fns[n].file}): reaches an Apps Script service with no guard; start it with requireOwner_(), or end its name in _`);
  }
  offenders.forEach((o) => console.error('    ' + o));
  check('no unguarded public function reaches a service', offenders.length === 0);
  check('the check saw the hub\'s functions (sanity: more than 40 found)', names.length > 40);
}

console.log('every trigger handler accepts its event and starts with requireTriggerOrOwner_(e)');
{
  check('the check found the six trigger handlers', triggerHandlers.size >= 6);
  for (const h of triggerHandlers) {
    check(`${h} exists, is public, takes (e) and starts with requireTriggerOrOwner_(e)`,
      !!fns[h] && !h.endsWith('_') && fns[h].params === 'e' && firstStatement(h) === 'requireTriggerOrOwner_(e)');
  }
}

console.log('the allow lists name real functions');
for (const n of [...Object.keys(ENTRY_POINTS), ...TOKEN_GATED]) check(`${n} exists`, !!fns[n]);

console.log('nothing that hands out config is public');
for (const n of ['loadConfig', 'processRequest', 'runRecursiveLearning', 'harvestReviewResults', 'harvestLearningResults']) {
  check(`${n} is not a public function`, !fns[n]);
}

// --- The guards, against fake callers -------------------------------------

function session(active, effective) {
  return {
    getActiveUser: () => ({ getEmail: () => active }),
    getEffectiveUser: () => ({ getEmail: () => effective })
  };
}
const scriptApp = { getProjectTriggers: () => [{ getUniqueId: () => 'real-uid' }] };
function guards(sess) {
  return loadGasGlobals({ Session: sess, ScriptApp: scriptApp });
}
function refused(fn) {
  try { fn(); return false; } catch (e) { return /^Unauthorized/.test(e.message); }
}

console.log('requireOwner_ lets the owner through and refuses everyone else');
check('the owner (editor run) passes', !refused(() => guards(session('Owner@x.com', 'owner@x.com')).requireOwner_()));
check('a blank caller (anonymous web visitor) is refused', refused(() => guards(session('', 'owner@x.com')).requireOwner_()));
check('another account is refused', refused(() => guards(session('someone@y.com', 'owner@x.com')).requireOwner_()));
check('a blank effective user is refused', refused(() => guards(session('owner@x.com', '')).requireOwner_()));
check('a Session that throws counts as blank, and is refused', refused(() => guards({
  getActiveUser: () => { throw new Error('no scope'); },
  getEffectiveUser: () => ({ getEmail: () => 'owner@x.com' })
}).requireOwner_()));

console.log('requireTriggerOrOwner_ accepts this project\'s own trigger, or the owner');
check('a real trigger event passes with a blank caller', !refused(() => guards(session('', 'owner@x.com')).requireTriggerOrOwner_({ triggerUid: 'real-uid' })));
check('a made-up triggerUid from a visitor is refused', refused(() => guards(session('', 'owner@x.com')).requireTriggerOrOwner_({ triggerUid: 'guessed' })));
check('no event and a blank caller is refused', refused(() => guards(session('', 'owner@x.com')).requireTriggerOrOwner_()));
check('no event from the owner (editor run) passes', !refused(() => guards(session('owner@x.com', 'owner@x.com')).requireTriggerOrOwner_()));

console.log('a guarded handler refuses a visitor before doing anything');
{
  let propsRead = false;
  const g = loadGasGlobals('constants.js', 'Code.js', 'spoke_poller.js', {
    Session: session('', 'owner@x.com'),
    ScriptApp: scriptApp,
    PropertiesService: { getScriptProperties: () => { propsRead = true; return { getProperty: () => null }; } }
  });
  check('pollSpokesDebug() from a visitor is refused', refused(() => g.pollSpokesDebug()));
  check('showSpokePollStatus() from a visitor is refused', refused(() => g.showSpokePollStatus()));
  check('no Script Property was read', propsRead === false);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed.');
