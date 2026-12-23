// A read that fails is reported, never read as empty data (KOS #569/#570's
// rule, ported). Three places in gas/ used to return [] on any failure:
//   - the decision log: a log that didn't parse read as empty, and the next
//     append wrote a one-entry array over the whole history (dedup reads it);
//   - the usage log: the same overwrite, and the quota gate counting zero;
//   - spokes.json/tenants.json: a poll that couldn't read the registry
//     "checked" zero spokes and recorded a clean run.
// Plus the harvest lock, so two overlapping harvests can't file a row twice.
//
// Usage: node scripts/dev-test-gas-failed-reads.mjs

import { loadGasGlobals } from './gas-test-harness.mjs';

let failures = 0;
function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64').toString('utf8');
const notFound = () => Object.assign(new Error('404 not found'), { status: 404 });
const serverError = () => Object.assign(new Error('GitHub API GET failed: 502'), { status: 502 });

function throwsMatching(fn, re) {
  try { fn(); return false; } catch (e) { return re.test(e.message); }
}

// A repo with one file per path; `files[path]` is the raw text, or a
// function returning the error its read throws.
function fakeGithub(files) {
  const writes = [];
  return {
    writes,
    repos: {
      getContent: ({ path }) => {
        const f = files[path];
        if (f === undefined) throw notFound();
        if (typeof f === 'function') throw f();
        return { data: { content: b64(f), sha: 'sha-' + path } };
      },
      createOrUpdateFileContents: (p) => { writes.push(p); return { data: {} }; }
    }
  };
}

function agent(extra = {}) {
  return loadGasGlobals('constants.js', 'github.js', 'review_queue.js', 'autonomous_agent.js', extra);
}

console.log('the decision log: missing is empty, unreadable is an error');
{
  const ctx = agent();
  const missing = ctx.readDecisionLog(fakeGithub({}), unb64, 'o', 'r');
  check('a log that does not exist yet (404) reads as empty, with no sha', missing.entries.length === 0 && missing.sha === null);
  check('a log that is not JSON throws, naming the file', throwsMatching(() => ctx.readDecisionLog(fakeGithub({ 'ai_decision_log.json': '{oops' }), unb64, 'o', 'r'), /ai_decision_log\.json is not valid JSON/));
  check('a log that is JSON but not an array throws', throwsMatching(() => ctx.readDecisionLog(fakeGithub({ 'ai_decision_log.json': '{"a":1}' }), unb64, 'o', 'r'), /not a JSON array/));
  check('a read that fails for another reason (502) throws, not empty', throwsMatching(() => ctx.readDecisionLog(fakeGithub({ 'ai_decision_log.json': serverError }), unb64, 'o', 'r'), /Could not read ai_decision_log\.json in o\/r/));
}

console.log('appending never overwrites a log it could not read, and says so');
{
  const ctx = agent();
  const gh = fakeGithub({ 'ai_decision_log.json': '[{"commitSha":"a"},' });
  check('the append throws', throwsMatching(() => ctx.appendDecisionLogEntry(gh, b64, unb64, 'o', 'r', { commitSha: 'b' }), /Could not write ai_decision_log\.json in o\/r after 3 attempts/));
  check('nothing was written over the corrupt log', gh.writes.length === 0);

  const ok = fakeGithub({ 'ai_decision_log.json': '[{"commitSha":"a"}]' });
  ctx.appendDecisionLogEntry(ok, b64, unb64, 'o', 'r', { commitSha: 'b' });
  const written = JSON.parse(unb64(ok.writes[0].content));
  check('a readable log keeps its history: the new entry is appended', written.length === 2 && written[0].commitSha === 'a' && written[1].commitSha === 'b');
}

console.log('a write that keeps failing is reported, not swallowed');
{
  const ctx = agent();
  const gh = fakeGithub({ 'ai_decision_log.json': '[]' });
  let attempts = 0;
  gh.repos.createOrUpdateFileContents = () => { attempts++; throw Object.assign(new Error('409 conflict'), { status: 409 }); };
  check('the append throws after its retries', throwsMatching(() => ctx.appendDecisionLogEntry(gh, b64, unb64, 'o', 'r', { commitSha: 'b' }), /after 3 attempts: 409 conflict/));
  check('it tried three times', attempts === 3);
}

console.log('the usage log: never overwritten when unreadable; metering stays best-effort but says so');
{
  const errors = [];
  const ctx = agent({ console: { ...console, error: (m) => errors.push(m) } });
  const hub = fakeGithub({ 'usage/default.json': 'not json' });
  ctx.recordUsageEvent(hub, b64, unb64, 'hub', 'repo', { tenantId: 'default', eventType: 'review_run', timestamp: new Date().toISOString() });
  check('nothing was written over the corrupt usage log', hub.writes.length === 0);
  check('the failure was reported', errors.some((m) => /Could not record review_run for tenant default/.test(m)));
  check('the quota count throws rather than counting zero', throwsMatching(() => ctx.countReviewsThisMonth(hub, unb64, 'hub', 'repo', 'default', new Date()), /not valid JSON/));
  const fresh = fakeGithub({});
  check('a tenant with no usage log yet counts zero', ctx.countReviewsThisMonth(fresh, unb64, 'hub', 'repo', 'new-tenant', new Date()) === 0);
}

console.log('a poll that cannot read the registry fails, records why, and moves no watermark');
{
  const ctx = loadGasGlobals('constants.js', 'github.js', 'review_queue.js', 'autonomous_agent.js', 'spoke_poller.js');
  const store = { 'SPOKE_POLL_LAST_o/r:debug': 'old-sha' };
  const props = { getProperty: (k) => (k in store ? store[k] : null), setProperty: (k, v) => { store[k] = v; } };
  const hubGithub = fakeGithub({ 'spokes.json': serverError });
  let called = false;
  const deps = { githubFactory: () => hubGithub, hubGithub, base64Decode: unb64, base64Encode: b64, config: {}, props, processRequestImpl: () => { called = true; } };
  check('the poll throws, naming spokes.json', throwsMatching(() => ctx.pollSpokes_('debug', deps), /Could not read spokes\.json/));
  const status = JSON.parse(store.SPOKE_POLL_STATUS || '{}');
  check('the status record holds the error and no results', /spokes\.json/.test(status.error || '') && status.results.length === 0);
  check('the watermark is untouched', store['SPOKE_POLL_LAST_o/r:debug'] === 'old-sha');
  check('no review was requested', called === false);
  check('a spokes.json that is not an array also fails', throwsMatching(() => ctx.pollSpokes_('debug', { ...deps, hubGithub: fakeGithub({ 'spokes.json': '{}' }) }), /not a JSON array/));
}

console.log('one harvest at a time');
{
  const logs = [];
  const busy = { getUserLock: () => ({ tryLock: () => false, releaseLock: () => {} }) };
  const ctx = loadGasGlobals('constants.js', 'review_queue.js', { LockService: busy, Logger: { log: (m) => logs.push(m) } });
  let ran = false;
  const r = ctx.withHarvestLock_('[ReviewQueue]', () => { ran = true; return 'done'; });
  check('a busy lock skips the harvest', ran === false && r === null);
  check('and says so', logs.some((m) => /another harvest is still running/i.test(m)));

  let released = 0;
  const free = { getUserLock: () => ({ tryLock: () => true, releaseLock: () => { released++; } }) };
  const ctx2 = loadGasGlobals('constants.js', 'review_queue.js', { LockService: free, Logger: { log: () => {} } });
  check('a free lock runs it and returns its result', ctx2.withHarvestLock_('[ReviewQueue]', () => 'done') === 'done');
  check('the lock is released', released === 1);
  check('released even when the harvest throws', throwsMatching(() => ctx2.withHarvestLock_('[ReviewQueue]', () => { throw new Error('boom'); }), /boom/) && released === 2);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed.');
