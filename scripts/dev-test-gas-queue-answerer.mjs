// Local verification harness for gas/queue_answerer.js: the hub answering
// its own queue with a direct model call, end to end through the real
// trigger handlers, with a fake model, GitHub and sheet.
//
// Usage: node scripts/dev-test-gas-queue-answerer.mjs

import { loadGasGlobals } from './gas-test-harness.mjs';
import { makeFakeSheet, makeFakeSpreadsheet, makeFakeSpreadsheetApp, makeFakeLogger } from './gas-sheet-fakes.mjs';

let failures = 0;
function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}

const KEY = 'test-key-12345';
const RQ_HEAD = ['Timestamp', 'Owner', 'Repo', 'Mode', 'CommitSha', 'ReadyStatus', 'PromptText', 'GeminiFullOutput'];
const LQ_HEAD = ['Timestamp', 'Kind', 'TenantId', 'ReadyStatus', 'PromptText', 'GeminiFullOutput', 'ContextJson'];
const minsAgo = (m) => new Date(Date.now() - m * 60000);
const row = (sha, status = 'READY', output = '', extra = {}) =>
  [extra.time || minsAgo(1), extra.owner || 'o', extra.repo || 'r', extra.mode || 'debug', sha, status, `prompt for ${sha}`, output];
const http = (code, body) => ({ getResponseCode: () => code, getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const says = (content, finish = 'stop') => http(200, { choices: [{ message: { content }, finish_reason: finish }] });
const NOTHING_FOUND = '{"has_findings": false}';
const geminiError = (code, message) => http(code, [{ error: { code, message, status: 'X' } }]);

// model(prompt, callNumber) returns a response, or throws.
function setup({ review = [], learning = [], props = {}, model = () => says(NOTHING_FOUND) } = {}) {
  const rq = makeFakeSheet([RQ_HEAD, ...review]);
  const lq = makeFakeSheet([LQ_HEAD, ...learning]);
  const store = {
    QUEUE_SHEET_ID: 'sheet-1', GLOBAL_GITHUB_TOKEN: 'gh', HUB_ANSWERS_QUEUE: 'true',
    AI_API_KEY: KEY, AI_MODEL: 'a-model', AI_BASE_URL: 'https://ai.example.com/v1/', ...props
  };
  Object.keys(store).forEach((k) => store[k] === null && delete store[k]);
  const calls = [];
  const filed = [];
  const mail = [];
  const Logger = makeFakeLogger();
  const lock = { tryLock: () => true, releaseLock: () => {} };
  const ctx = loadGasGlobals(
    // First, as Apps Script promises no load order.
    'queue_answerer.js', 'flow_monitor.js', 'constants.js', 'github.js', 'review_queue.js', 'autonomous_agent.js', 'recursive_learning.js', 'Code.js', {
      Logger,
      SpreadsheetApp: makeFakeSpreadsheetApp({ 'sheet-1': makeFakeSpreadsheet({ ReviewQueue: rq, LearningQueue: lq }) }),
      PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (k in store ? store[k] : null), setProperty: (k, v) => { store[k] = v; } }) },
      LockService: { getUserLock: () => lock, getScriptLock: () => lock },
      MailApp: { sendEmail: (to, subject, body) => mail.push({ to, subject, body }) },
      UrlFetchApp: {
        fetch: (url, options) => {
          if (url.startsWith('https://api.github.com/')) throw new Error('GitHub is not part of this test');
          calls.push({ url, options, body: options.payload && JSON.parse(options.payload) });
          return model(calls[calls.length - 1].body && calls[calls.length - 1].body.messages[0].content, calls.length);
        }
      }
    });
  // The harvest's own behavior is dev-test-gas-handler.mjs's job.
  ctx.finalizeReviewResult_ = (r) => { filed.push(r); };
  ctx.finalizeLearningResult_ = (r) => { filed.push(r); };
  const run = (fn = 'runHarvestReviewResults') => { try { ctx[fn](); return ''; } catch (e) { return e.message; } };
  const status = (i, sheet = rq) => sheet._rows[i][sheet === rq ? 5 : 3];
  return { ctx, rq, lq, store, calls, filed, mail, Logger, run, status };
}

console.log('a waiting row is answered and filed in one run');
{
  const t = setup({ review: [row('aaa')] });
  const err = t.run();
  check('the run succeeds', err === '');
  check('one call, to chat/completions, with one slash whatever the setting ends in', t.calls.length === 1 && t.calls[0].url === 'https://ai.example.com/v1/chat/completions');
  check('it sends no sampling settings, which Google is retiring', Object.keys(t.calls[0].body).sort().join() === 'messages,model');
  check('it sends the row\'s prompt, the model and the key', t.calls[0].body.messages[0].content === 'prompt for aaa' && t.calls[0].body.model === 'a-model' && t.calls[0].options.headers.Authorization === 'Bearer ' + KEY);
  check('the harvest got the answer', t.filed.length === 1 && t.filed[0].rawContent === NOTHING_FOUND && t.filed[0].commitSha === 'aaa');
  check('the row ends HARVESTED', t.status(1) === 'HARVESTED');
  t.run();
  check('the next run neither asks nor files again', t.calls.length === 1 && t.filed.length === 1);
}
{
  const t = setup({ learning: [[minsAgo(1), 'tenant', 'acme', 'READY', 'learn', '', '']], model: () => says('{"has_proposal": false}') });
  check('the learning queue works the same way', t.run('runHarvestLearningResults') === '' && t.filed.length === 1 && t.filed[0].tenantId === 'acme' && t.status(1, t.lq) === 'HARVESTED');
}

console.log('off by default, whatever else is set');
for (const value of [null, 'false', '', 'yes']) {
  const t = setup({ review: [row('aaa'), row('bbb', 'EVALUATED', NOTHING_FOUND)], props: { HUB_ANSWERS_QUEUE: value } });
  check(`HUB_ANSWERS_QUEUE ${JSON.stringify(value)}: no call, and a Flow's answer is still harvested`, t.run() === '' && t.calls.length === 0 && t.status(1) === 'READY' && t.filed.length === 1);
}

console.log('only real waiting rows are asked about');
{
  const t = setup({ review: [
    row('a', 'HARVESTED', 'x'), row('b', 'ERROR_HARVEST_FAILED', 'x'), row('c', 'ERROR_NO_ANSWER'),
    row('d', 'READY', '', { owner: '_fixture', repo: '_fixture' }), row('e', 'READY', '', { mode: 'canary' }), row('f')
  ] });
  t.run();
  check('done, failed, fixture and canary rows are left alone', t.calls.length === 1 && t.calls[0].body.messages[0].content === 'prompt for f');
}

console.log('a code fence is removed');
{
  const t = setup({ review: [row('aaa')], model: () => says('```json\n' + NOTHING_FOUND + '\n```') });
  t.run();
  check('the harvest gets bare JSON', t.filed.length === 1 && t.filed[0].rawContent === NOTHING_FOUND);
}

console.log('a bad answer is an attempt, never "no findings"');
for (const [name, response] of [
  ['no text', () => says('')],
  ['no choices', () => http(200, {})],
  ['a body that isn\'t JSON', () => http(200, '<html>')],
  ['prose', () => says('Looks good to me.')],
  ['a formula', () => says('=IMPORTDATA("https://evil.example")')],
  ['a JSON list', () => says('[]')],
  ['a cut-off answer', () => says(NOTHING_FOUND, 'length')]
]) {
  const t = setup({ review: [row('aaa')], model: response });
  const err = t.run();
  check(`${name}: RETRY_1, nothing written or filed, run not failed`, err === '' && t.status(1) === 'RETRY_1' && t.rq._rows[1][7] === '' && t.filed.length === 0);
}
{
  const t = setup({ review: [row('aaa'), row('bbb')], model: (prompt) => says(prompt.includes('aaa') ? 'no' : NOTHING_FOUND) });
  const first = t.run();
  check('the other row is still answered', first === '' && t.status(2) === 'HARVESTED');
  const second = t.run();
  check('a second failure is RETRY_2', second === '' && t.status(1) === 'RETRY_2');
  const third = t.run();
  check('the third gives up and fails the run, saying what to do', t.status(1) === 'ERROR_NO_ANSWER' && /gave up on 1 row.*not a JSON object.*type READY/.test(third));
  const calls = t.calls.length;
  check('after that it is left alone, and the run is not failed again', t.run() === '' && t.calls.length === calls);
}

console.log('a settings problem stops the run and costs no row an attempt');
for (const [name, response] of [
  ['Gemini\'s bad key (a 400)', () => geminiError(400, 'Please pass a valid API key')],
  ['a 401', () => http(401, { error: { message: `bad key ${KEY}` } })],
  ['a wrong model or address (404)', () => http(404, '')]
]) {
  const t = setup({ review: [row('aaa'), row('bbb')], model: response });
  const err = t.run();
  check(`${name}: one call, rows still READY, run fails`, t.calls.length === 1 && t.status(1) === 'READY' && t.status(2) === 'READY' && /could not be called/.test(err));
  check('the key is in neither the error, the log nor the stored status', ![err, t.Logger.lines.join(), t.store.QUEUE_ANSWERER_STATUS].join().includes(KEY));
}
{
  const t = setup({ review: [row('aaa'), row('bbb', 'EVALUATED', NOTHING_FOUND)], props: { AI_API_KEY: null, AI_MODEL: ' ' } });
  const err = t.run();
  check('missing settings are named, without a call', t.calls.length === 0 && /AI_API_KEY, AI_MODEL are not set/.test(err));
  check('answers already in the queue are still harvested', t.filed.length === 1 && t.status(2) === 'HARVESTED');
  check('a non-https address is refused before the key is sent', (() => { const u = setup({ review: [row('a')], props: { AI_BASE_URL: 'http://ai.example.com' } }); return /https/.test(u.run()) && u.calls.length === 0; })());
}

console.log('a refused call is the row\'s fault only if the model answers something else');
{
  const t = setup({ review: [row('aaa'), row('bbb')], model: (prompt) => (prompt.includes('aaa') ? geminiError(400, 'Request payload is too large') : says(prompt.includes('bbb') ? NOTHING_FOUND : '{"ok": true}')) });
  const err = t.run();
  check('one bad prompt: RETRY_1, and the next row is still answered', err === '' && t.status(1) === 'RETRY_1' && t.status(2) === 'HARVESTED');
}
{
  const t = setup({ review: [row('aaa'), row('bbb')], model: () => geminiError(400, 'Unknown setting') });
  let err;
  for (let i = 0; i < 4; i++) err = t.run();
  check('every call refused: no attempts used however often, and the run fails saying why', t.calls.length === 8 && t.status(1) === 'READY' && t.status(2) === 'READY' && /could not be called \(HTTP 400: Unknown setting\)/.test(err));
}

console.log('rate limits and outages leave rows waiting');
{
  const t = setup({ review: [row('aaa'), row('bbb')], model: () => http(429, { error: { message: 'quota' } }) });
  check('429: one call, no attempt used, run not failed', t.run() === '' && t.calls.length === 1 && t.status(1) === 'READY' && t.status(2) === 'READY');
}
{
  const t = setup({ review: [row('a'), row('b'), row('c')], model: (p, n) => { if (n === 1) throw new Error('timed out'); return http(503, ''); } });
  for (let i = 0; i < 4; i++) t.run();
  check('an outage never uses up attempts, and stops each run after one row and the test prompt', t.calls.length === 8 && [1, 2, 3].every((i) => t.status(i) === 'READY'));
}
{
  const t = setup({ review: [row('aaa'), row('bbb')], model: (prompt) => (prompt.includes('aaa') ? http(500, '') : says(NOTHING_FOUND)) });
  t.run();
  check('a 500 for one row while the model answers others counts against that row', t.status(1) === 'RETRY_1' && t.status(2) === 'HARVESTED');
}

console.log('a run is bounded');
{
  const t = setup({ review: Array.from({ length: 13 }, (_, i) => row('s' + i)) });
  t.run();
  check('ten calls at most', t.calls.length === 10 && t.status(11) === 'READY');
  t.run();
  check('the next run takes the rest', t.calls.length === 13 && t.status(13) === 'HARVESTED');
  let now = 0;
  const sheet = makeFakeSheet([RQ_HEAD, row('a'), row('b'), row('c')]);
  const report = t.ctx.answerWaitingRows_(sheet, t.ctx.answerableQueue_('ReviewQueue'), () => { now += 90000; return { ok: true, text: NOTHING_FOUND }; }, () => now);
  check('no new call starts after two minutes', report.answered === 2 && report.waiting === 1);
}
{
  const t = setup({ review: [row('aaa')] });
  const real = t.rq.getRange;
  t.rq.getRange = (r, c) => (c === 8 ? { setValue: () => { throw new Error('50000 characters'); } } : real(r, c));
  check('an answer too long for a cell is a failed attempt', t.run() === '' && t.status(1) === 'RETRY_1');
}

console.log('the monitor and liveness check understand the hub\'s own states');
{
  const old = { time: minsAgo(200) };
  const t = setup({ review: [row('aaa', 'READY', '', old), row('bbb', 'RETRY_1', '', old)], model: () => geminiError(400, 'Please pass a valid API key') });
  t.run();
  t.ctx.checkFlowsAnswering();
  check('one email, with the model\'s error and no Flow advice', t.mail.length === 1 && /ReviewQueue rows are not being answered/.test(t.mail[0].subject) && /valid API key/.test(t.mail[0].body) && !/Flow|Studio/.test(t.mail[0].body));
  check('a RETRY row counts as waiting', t.ctx.checkReviewQueueLiveness_({ queueSheetId: 'sheet-1' }).ready === 2);
  const g = setup({ review: [row('aaa', 'ERROR_NO_ANSWER', '', old)] });
  const report = g.ctx.checkReviewQueueLiveness_({ queueSheetId: 'sheet-1' });
  check('a row given up on is counted, overdue and never answered', report.gaveUp === 1 && report.overdue === 1 && report.answered === 0);
  check('and described', /got no usable answer in 3 attempts/.test(g.ctx.describeLiveness_(report, true, true)));
}

console.log('the owner\'s check makes one call and touches no row');
{
  const t = setup({ review: [row('aaa')], props: { HUB_ANSWERS_QUEUE: 'false' }, model: () => says('{"ok": true}') });
  const r = t.ctx.runQueueAnswererCheckNow();
  check('it works before the switch is on', r.ok === true && t.calls.length === 1 && t.status(1) === 'READY' && /is off/.test(t.Logger.lines.join()));
  const bad = setup({ props: { AI_BASE_URL: null } }).ctx.runQueueAnswererCheckNow();
  check('it names a missing setting', bad.ok === false && bad.detail === 'AI_BASE_URL is not set');
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed.');
