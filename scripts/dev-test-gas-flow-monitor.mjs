// Local verification harness for gas/flow_monitor.js and the liveness counts
// it acts on (gas/review_queue.js): what counts as an answer, when a Flow
// counts as stopped, and one email per outage.
//
// Usage: node scripts/dev-test-gas-flow-monitor.mjs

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

const RQ_HEAD = ['Timestamp', 'Owner', 'Repo', 'Mode', 'CommitSha', 'ReadyStatus', 'PromptText', 'GeminiFullOutput'];
const LQ_HEAD = ['Timestamp', 'Kind', 'TenantId', 'ReadyStatus', 'PromptText', 'GeminiFullOutput', 'ContextJson'];
const minsAgo = (m) => new Date(Date.now() - m * 60000);
const row = (time, status, output = '', owner = 'o', repo = 'r', mode = 'debug') =>
  [time, owner, repo, mode, 'sha', status, 'prompt', output];

function setup({ review = [], learning = [], props = { QUEUE_SHEET_ID: 'sheet-1' }, sendFails = false } = {}) {
  const rq = makeFakeSheet([RQ_HEAD, ...review]);
  const lq = makeFakeSheet([LQ_HEAD, ...learning]);
  const mail = [];
  const state = { sendFails };
  const Logger = makeFakeLogger();
  // flow_monitor.js first: Apps Script doesn't promise a load order, so it
  // must not read review_queue.js's constants while loading.
  const ctx = loadGasGlobals('flow_monitor.js', 'constants.js', 'github.js', 'review_queue.js', {
    Logger,
    SpreadsheetApp: makeFakeSpreadsheetApp({ 'sheet-1': makeFakeSpreadsheet({ ReviewQueue: rq, LearningQueue: lq }) }),
    loadConfig_: () => ({ queueSheetId: props.QUEUE_SHEET_ID || null }),
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => (props[k] !== undefined ? props[k] : null), setProperty: (k, v) => { props[k] = v; } }) },
    MailApp: { sendEmail: (to, subject, body) => { if (state.sendFails) throw new Error('mail quota'); mail.push({ to, subject, body }); } }
  });
  return { ctx, rq, lq, mail, props, state, Logger, report: () => ctx.checkReviewQueueLiveness_({ queueSheetId: 'sheet-1' }) };
}

console.log('error, test and canary rows are not answers');
{
  const r = setup({ review: [
    row(minsAgo(300), 'ERROR_EMPTY_OUTPUT'),
    row(minsAgo(300), 'HARVESTED', 'x', 'hub', 'hub', 'canary'),
    row(minsAgo(300), 'ERROR_HARVEST_FAILED', 'x', '_fixture', '_fixture', 'fixture')
  ] }).report();
  check('none counts as answered', r.answered === 0 && r.everAnswered === false);
  check('the empty one is counted as empty, and overdue', r.emptyOutput === 1 && r.overdue === 1);
  check('the test row is counted apart', r.testAnswered === 1 && r.testWaiting === 0);
}
{
  const r = setup({ review: [row(minsAgo(300), 'ERROR_HARVEST_FAILED', 'x')] }).report();
  check('a failed harvest is not a usable answer, but shows the Flow is alive', r.answered === 0 && r.harvestFailed === 1 && r.everAnswered === true && r.overdue === 0);
}
{
  const l = setup({ learning: [
    [minsAgo(300), 'tenant', 'canary', 'HARVESTED', 'p', 'x', ''],
    [minsAgo(300), 'tenant', '_fixture', 'READY', 'p', '', '']
  ] }).ctx.checkLearningQueueLiveness_({ queueSheetId: 'sheet-1' });
  check('the learning queue leaves them out too', l.answered === 0 && l.overdue === 0 && l.testWaiting === 1);
}

console.log('overdue means unanswered since the last answer; earlier gaps are missed');
{
  const r = setup({ review: [row(minsAgo(600), 'READY'), row(minsAgo(500), 'HARVESTED', 'x'), row(minsAgo(121), 'READY'), row(minsAgo(5), 'READY')] }).report();
  check('one overdue, one missed, the recent one neither', r.overdue === 1 && r.missed === 1 && r.ready === 3);
  check('a stuck answer goes overdue too', setup({ review: [row(minsAgo(200), 'READY', 'x')] }).report().overdue === 1);
  check('so does one whose status is misspelled', setup({ review: [row(minsAgo(200), 'Evaluated', 'x')] }).report().overdue === 1);
  const bad = setup({ review: [row('not a date', 'READY'), row('', 'READY')] }).report();
  check('an unreadable or blank Timestamp is counted, not dropped', bad.unreadableTime === 2 && bad.overdue === 2);
  check('blank sheet rows are ignored', setup({ review: [['', '', '', '', '', '', '', '']] }).report().overdue === 0);
}

console.log('one email per outage');
{
  const t = setup({ review: [row(minsAgo(500), 'HARVESTED', 'x'), row(minsAgo(90), 'READY')] });
  t.ctx.checkFlowsAnswering();
  check('nothing overdue: no email', t.mail.length === 0);
  t.rq._rows[2][0] = minsAgo(130);
  t.ctx.checkFlowsAnswering();
  check('overdue: one email, to the script owner', t.mail.length === 1 && t.mail[0].to === 'owner@example.com');
  check('it names the queue, says the Flow stopped, and links the sheet', /ReviewQueue/.test(t.mail[0].subject) && /has stopped answering: 1 row/.test(t.mail[0].body) && t.mail[0].body.includes('/d/sheet-1/'));
  check('it carries no repo or prompt text', !/prompt|\bo\/r\b/.test(t.mail[0].body));
  t.ctx.checkFlowsAnswering(); t.ctx.checkFlowsAnswering();
  check('later checks of the same outage send nothing', t.mail.length === 1);
  t.rq.appendRow(row(minsAgo(1), 'HARVESTED', 'x'));
  t.ctx.checkFlowsAnswering();
  check('an answer clears it without an email', t.mail.length === 1 && t.props.FLOW_MONITOR_STATE === '{}');
  t.rq.appendRow(row(minsAgo(200), 'READY'));
  t.ctx.checkFlowsAnswering();
  check('a second outage sends a second email', t.mail.length === 2);
}

console.log('each queue is its own outage');
{
  const t = setup({ review: [row(minsAgo(200), 'READY')], learning: [[minsAgo(200), 'tenant', 'a', 'READY', 'p', '', '']] });
  t.ctx.checkFlowsAnswering();
  check('one email each', t.mail.length === 2 && /ReviewQueue/.test(t.mail[0].subject) && /LearningQueue/.test(t.mail[1].subject));
  check('a Flow that never answered is described that way', /No Flow has answered yet/.test(t.mail[1].body));
}

console.log('failures are loud and retried');
{
  const t = setup({ review: [row(minsAgo(200), 'READY')], sendFails: true });
  let err = null;
  try { t.ctx.checkFlowsAnswering(); } catch (e) { err = e; }
  check('a failed send fails the run', err && /ReviewQueue: mail quota/.test(err.message));
  check('and is not recorded as sent', !t.props.FLOW_MONITOR_STATE);
  t.state.sendFails = false;
  t.ctx.checkFlowsAnswering();
  check('so the next run sends it', t.mail.length === 1);

  const corrupt = setup({ review: [row(minsAgo(200), 'READY')], props: { QUEUE_SHEET_ID: 'sheet-1', FLOW_MONITOR_STATE: '{broken' } });
  corrupt.ctx.checkFlowsAnswering();
  check('an unreadable state sends rather than staying silent', corrupt.mail.length === 1);
}

console.log('with no queue spreadsheet it does nothing, and creates none');
{
  const t = setup({ props: {} });
  t.ctx.checkFlowsAnswering();
  check('no email and no new property', t.mail.length === 0 && Object.keys(t.props).length === 0);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed.');
