// Tests how the hub asks a Workspace Studio Flow for answers
// (gas/review_queue.js): the edit that starts the Flow, asking again for a row
// it skipped, using each answer once, and the Flow test an owner runs.
//
// The stand-in Flow below behaves the way KOS found Studio to: it looks at the
// sheet when the script flushes, and starts on a row whose ReadyStatus has
// changed to READY since it last looked, never on a row that arrived READY.
//
// Usage: node scripts/dev-test-gas-flow-asks.mjs

import { loadGasGlobals } from './gas-test-harness.mjs';
import { makeFakeSheet, makeFakeSpreadsheet, makeFakeSpreadsheetApp, makeFakeLogger } from './gas-sheet-fakes.mjs';

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}${detail === undefined ? '' : `: ${JSON.stringify(detail)}`}`);
    failures++;
  }
}

const OLD_RQ_HEAD = ['Timestamp', 'Owner', 'Repo', 'Mode', 'CommitSha', 'ReadyStatus', 'PromptText', 'GeminiFullOutput'];
const OLD_LQ_HEAD = ['Timestamp', 'Kind', 'TenantId', 'ReadyStatus', 'PromptText', 'GeminiFullOutput', 'ContextJson'];
const REVIEW = { tab: 'ReviewQueue', status: 5, prompt: 6, output: 7, id: 8, asks: 9, askedAt: 10, harvestedAt: 11 };
const LEARNING = { tab: 'LearningQueue', status: 3, prompt: 4, output: 5, id: 7, asks: 8, askedAt: 9, harvestedAt: 10 };
const minsAgo = (m) => new Date(Date.now() - m * 60000);
const NOTHING_FOUND = '{"has_findings": false}';

function setup({ review, learning, hubAnswersQueue = false } = {}) {
  const sheets = {};
  if (review) sheets.ReviewQueue = makeFakeSheet(review);
  if (learning) sheets.LearningQueue = makeFakeSheet(learning);
  const spreadsheet = makeFakeSpreadsheet(sheets);
  const flows = [REVIEW, LEARNING].map((c) => ({ c, seen: [], started: [] }));
  const look = () => flows.forEach((f) => {
    const sheet = spreadsheet.getSheetByName(f.c.tab);
    if (!sheet) return;
    sheet._rows.forEach((row, i) => {
      if (i in f.seen && f.seen[i] !== 'READY' && row[f.c.status] === 'READY') f.started.push(i);
      f.seen[i] = row[f.c.status];
    });
  });
  look();
  const Logger = makeFakeLogger();
  const ctx = loadGasGlobals('queue_answerer.js', 'constants.js', 'github.js', 'review_queue.js', 'autonomous_agent.js', 'recursive_learning.js', {
    Logger, SpreadsheetApp: { ...makeFakeSpreadsheetApp({ 'sheet-1': spreadsheet }), flush: look }
  });
  const filed = [];
  ctx.finalizeReviewResult_ = (r) => { filed.push(r); };
  ctx.finalizeLearningResult_ = (r) => { filed.push(r); };
  const config = { queueSheetId: 'sheet-1', hubAnswersQueue };
  const sheetOf = (c) => ctx.ensureQueueTab_(spreadsheet, c.tab, ctx.queueLayout_(c.tab).headers);

  // Answers the rows the Flow started on. answer(rows, row) is what Gemini
  // returns; write(row, text) is the Flow's update step.
  const runFlow = (c, answer, write = (row, text) => { row[c.output] = text; row[c.status] = 'EVALUATED'; }) => {
    const f = flows.find((x) => x.c === c);
    const rows = f.started.splice(0).map((i) => spreadsheet.getSheetByName(c.tab)._rows[i]);
    rows.forEach((row) => write(row, answer(rows, row)));
    look();
    return rows.length;
  };
  return {
    ctx, filed, config, Logger, runFlow, sheetOf,
    started: (c) => flows.find((x) => x.c === c).started.length,
    harvest: () => ctx.harvestReviewResults_({ config }),
    harvestLearning: () => ctx.harvestLearningResults_({ config })
  };
}

const queueReview = (t, sha = 'aaa') => {
  const sheet = t.sheetOf(REVIEW);
  t.ctx.enqueueReviewRow_(sheet, { owner: 'o', repo: 'r', mode: 'debug', commitSha: sha, promptText: 'prompt ' + sha });
  return sheet._rows[sheet._rows.length - 1];
};
// Makes a row look asked `mins` ago.
const age = (c, row, mins) => { row[c.askedAt] = minsAgo(mins); };

console.log('a queued row starts the Flow, which a row that arrives READY would not');
{
  const t = setup();
  const row = queueReview(t);
  check('the Flow started once', t.started(REVIEW) === 1);
  check('the row is READY, asked once, with an id', row[REVIEW.status] === 'READY' && row[REVIEW.asks] === 1 && /^review-[a-z0-9]+-[a-z0-9]+$/.test(row[REVIEW.id]), row);
  const other = queueReview(t, 'bbb');
  check('every row has its own id', other[REVIEW.id] !== row[REVIEW.id]);
  const edits = t.sheetOf(REVIEW)._edits;
  check('READY is the last edit, so nothing starts the Flow twice', edits[edits.length - 1].value === 'READY');

  const naive = setup({ review: [OLD_RQ_HEAD] });
  naive.sheetOf(REVIEW).appendRow([new Date(), 'o', 'r', 'debug', 'x', 'READY', 'p', '']);
  naive.ctx.SpreadsheetApp.flush();
  check('(the stand-in does miss a row that arrives READY)', naive.started(REVIEW) === 0);
}

console.log('a row the Flow skipped is asked for again, over two runs');
{
  const t = setup();
  const row = queueReview(t);
  t.runFlow(REVIEW, () => '', () => {}); // skipped: started, wrote nothing
  t.harvest();
  check('not straight away', row[REVIEW.status] === 'READY' && row[REVIEW.asks] === 1 && t.started(REVIEW) === 0);
  age(REVIEW, row, 26);
  t.harvest();
  check('the first run clears READY', row[REVIEW.status] === '' && t.started(REVIEW) === 0);
  const liveness = t.ctx.checkReviewQueueLiveness_(t.config);
  check('meanwhile the row still counts as waiting', liveness.ready === 1);
  check('and is not queued a second time', (queueReview(t), t.sheetOf(REVIEW)._rows.length === 2));
  t.harvest();
  check('the next run sets it, which starts the Flow', row[REVIEW.status] === 'READY' && row[REVIEW.asks] === 2 && t.started(REVIEW) === 1);
  t.runFlow(REVIEW, () => NOTHING_FOUND);
  t.harvest();
  check('and its answer is used', t.filed.length === 1 && row[REVIEW.status] === 'HARVESTED');
}

console.log('it is asked five times at most: twice soon, then a day apart');
{
  const t = setup();
  const row = queueReview(t);
  for (const [asks, tooSoon, due] of [[1, 20, 26], [2, 20, 26], [3, 600, 1441], [4, 600, 1441]]) {
    age(REVIEW, row, tooSoon); t.harvest();
    check(`ask ${asks}: left alone after ${tooSoon} minutes`, row[REVIEW.status] === 'READY' && row[REVIEW.asks] === asks);
    age(REVIEW, row, due); t.harvest(); t.harvest();
    check(`ask ${asks}: repeated after ${due}`, row[REVIEW.status] === 'READY' && row[REVIEW.asks] === asks + 1);
  }
  age(REVIEW, row, 99999); t.harvest();
  check('then no more', row[REVIEW.status] === 'READY' && row[REVIEW.asks] === 5);
}

console.log('every answer is used once');
{
  const t = setup();
  const row = queueReview(t);
  age(REVIEW, row, 26);
  t.harvest();
  row[REVIEW.output] = NOTHING_FOUND; // the slow first run answers a cleared row, without the status
  t.harvest();
  check('one that lands on a cleared row counts, and the row is not asked for again', t.filed.length === 1 && row[REVIEW.asks] === 1);
  row[REVIEW.output] = NOTHING_FOUND; row[REVIEW.status] = 'EVALUATED';
  t.harvest();
  check('a second one for the same row is not filed again', t.filed.length === 1 && row[REVIEW.status] === 'HARVESTED');
}
{
  const t = setup();
  const row = queueReview(t);
  age(REVIEW, row, 26);
  const sheet = t.sheetOf(REVIEW);
  const real = sheet.getDataRange;
  let reads = 0;
  sheet.getDataRange = () => { const values = real().getValues(); if (++reads === 1) { row[REVIEW.output] = NOTHING_FOUND; row[REVIEW.status] = 'EVALUATED'; } return { getValues: () => values }; };
  t.harvest();
  check('an answer that arrives while the harvest is looking is not wiped', t.filed.length === 1 && row[REVIEW.status] === 'HARVESTED', row);
}

console.log('what asking again leaves alone');
{
  const t = setup({ hubAnswersQueue: true });
  const row = queueReview(t);
  age(REVIEW, row, 999);
  t.harvest();
  check('rows the hub answers itself', row[REVIEW.status] === 'READY' && row[REVIEW.asks] === 1);
}
{
  const t = setup();
  const row = queueReview(t);
  row[REVIEW.status] = ''; row[REVIEW.asks] = '';
  t.harvest();
  check('a row still being queued', row[REVIEW.status] === '');
  row[0] = minsAgo(6);
  t.harvest();
  check('but one whose queuing was cut off is finished', row[REVIEW.status] === 'READY' && row[REVIEW.asks] === 1);
}
{
  const t = setup();
  const rows = Array.from({ length: 13 }, (_, i) => queueReview(t, 'sha' + i));
  rows.forEach((r) => age(REVIEW, r, 30));
  t.harvest();
  check('more than ten rows in one run', rows.filter((r) => r[REVIEW.status] === '').length === 10);
}

console.log('a sheet from before the new columns');
{
  const old = [minsAgo(60), 'o', 'r', 'debug', 'aaa', 'READY', 'prompt', ''];
  const t = setup({ review: [OLD_RQ_HEAD, old] });
  t.harvest();
  const sheet = t.sheetOf(REVIEW);
  check('gets their headers', t.ctx.checkReviewQueueBinding_(t.config).ok === true, sheet._rows[0]);
  t.harvest();
  check('and its unanswered row is asked for again', sheet._rows[1][REVIEW.status] === 'READY' && sheet._rows[1][REVIEW.asks] === 2);
  const wrong = setup({ review: [[...OLD_RQ_HEAD.slice(0, 7), 'Renamed'], old] });
  wrong.harvest();
  check('a tab with a different header is left as it is', wrong.sheetOf(REVIEW)._rows[0].length === 8);
}

console.log('a learning answer is checked like a review answer');
{
  const queueLearning = (t) => {
    const sheet = t.sheetOf(LEARNING);
    const requestId = t.ctx.newRequestId_('learn');
    t.ctx.enqueueLearningRow_(sheet, { kind: 'tenant', tenantId: 'acme', promptText: `copy "request_id": "${requestId}"`, requestId });
    return sheet._rows[sheet._rows.length - 1];
  };
  const good = (row) => JSON.stringify({ has_proposal: false, request_id: row[LEARNING.id] });
  for (const [what, answer] of [
    ['broken JSON', () => 'not json'], ['another request\'s answer', () => '{"has_proposal": false, "request_id": "learn-x"}'],
    ['no verdict', (row) => JSON.stringify({ request_id: row[LEARNING.id] })],
    ['a proposal with nothing in it', (row) => JSON.stringify({ has_proposal: true, reasoning: 'r', request_id: row[LEARNING.id] })]
  ]) {
    const t = setup();
    const row = queueLearning(t);
    t.runFlow(LEARNING, (_, r) => answer(r));
    t.harvestLearning();
    check(`${what}: asked for again`, t.filed.length === 0 && row[LEARNING.status] === 'READY' && row[LEARNING.output] === '' && row[LEARNING.asks] === 2);
    t.runFlow(LEARNING, (_, r) => answer(r));
    row[0] = minsAgo(100);
    let error = '';
    try { t.harvestLearning(); } catch (e) { error = e.message; }
    check(`${what}, too late: marked, and the run fails so the owner hears`, row[LEARNING.status] === 'ERROR_UNUSABLE_ANSWER' && /no usable answer for row 2/.test(error), error);
    check(`${what}: it still shows the Flow is alive`, t.ctx.checkLearningQueueLiveness_(t.config).everAnswered === true);
  }
  const t = setup();
  const row = queueLearning(t);
  t.runFlow(LEARNING, (_, r) => good(r));
  t.harvestLearning();
  check('its own answer is used once', t.filed.length === 1 && row[LEARNING.status] === 'HARVESTED' && !!row[LEARNING.harvestedAt]);
  const old = setup({ learning: [OLD_LQ_HEAD, [minsAgo(5), 'tenant', 'acme', 'EVALUATED', 'an old prompt', '{"has_proposal": false}', '']] });
  old.harvestLearning();
  check('a row queued before prompts carried an id still counts', old.filed.length === 1);
  const link = 'https://www.google.com/url?q=https://teams.googleplex.com/checkout&sa=E&source=workflows';
  const read = t.ctx.readLearningAnswer_(JSON.stringify({ has_proposal: true, reasoning: 'r', universal_lessons_patch: `use ${link}v4`, north_star_patch: '' }), 'tenant', '');
  check('a link Workspace made out of "name@" is undone', read.result && read.result.universal_lessons_patch === 'use checkout@v4', read);
  const uncited = { has_proposal: true, reasoning: 'r', universal_lessons_patch: 'x' };
  check('a shared-pool proposal must cite someone', !!t.ctx.readLearningAnswer_(JSON.stringify(uncited), 'shared_pool', '').problem && !!t.ctx.readLearningAnswer_(JSON.stringify(uncited), 'tenant', '').result);
}

console.log('the Flow test names what is wrong');
for (const [c, install, check_] of [
  [REVIEW, 'installReviewQueueFixture_', 'checkReviewQueueLiveness_'],
  [LEARNING, 'installLearningQueueFixture_', 'checkLearningQueueLiveness_']
]) {
  const idIn = (row) => /^Test id: (\S+)/.exec(row[c.prompt])[1];
  const echo = (_, row) => JSON.stringify({ test_id: idIn(row) });
  const fullList = (rows) => JSON.stringify({ test_id: rows.map(idIn).join(', ') });
  const firstOnly = (rows) => JSON.stringify({ test_id: idIn(rows[0]) });
  const late = (t) => t.sheetOf(c)._rows.slice(1).forEach((r) => { r[0] = minsAgo(11); });
  const verdict = (answer, write, { afterwards } = {}) => {
    const t = setup();
    t.ctx[install](t.config);
    if (answer) t.runFlow(c, answer, write);
    if (afterwards) afterwards(t);
    return t.ctx[check_](t.config).test;
  };
  const is = (name, got, state, text) => check(`${c.tab}: ${name}`, got.state === state && text.test(got.message), got);

  is('a correct Flow passes', verdict(echo), 'passed', /Both test rows got their own answer/);
  is('it still passes after a harvest', verdict(echo, undefined, { afterwards: (t) => (c === REVIEW ? t.harvest() : t.harvestLearning()) }), 'passed', /works/);
  is('one answer for a Full list', verdict(fullList), 'failed', /Repeat for each/);
  is('the first row\'s answer in every row', verdict(firstOnly), 'failed', /Repeat for each/);
  is('a typed variable name', verdict(() => 'What would you like to know about PromptText?'), 'failed', /variable picker/);
  is('no status set', verdict(echo, (row, text) => { row[c.output] = text; }), 'failed', /EVALUATED/);
  is('a misspelled status', verdict(echo, (row, text) => { row[c.output] = text; row[c.status] = 'Evaluated'; }), 'failed', /capitals/);
  is('no output', verdict(echo, (row) => { row[c.status] = 'EVALUATED'; }), 'failed', /left GeminiFullOutput empty/);
  is('nothing yet', verdict(null), 'waiting', /0 of 2/);
  is('nothing after ten minutes', verdict(null, null, { afterwards: late }), 'failed', new RegExp(`watches the ${c.tab} tab`));
  let n = 0;
  is('only one row', verdict(echo, (row, text) => { if (n++ === 0) { row[c.output] = text; row[c.status] = 'EVALUATED'; } }, { afterwards: late }), 'failed', /only one of the two/);

  const t = setup();
  check(`${c.tab}: no test, no verdict`, (t.sheetOf(c), t.ctx[check_](t.config).test === null));
  t.ctx[install](t.config);
  t.ctx[install](t.config);
  const rows = t.sheetOf(c)._rows.slice(1);
  check(`${c.tab}: a new test closes the last one`, rows.length === 4 && rows.slice(0, 2).every((r) => r[c.status] === 'SKIPPED' && r[c.prompt] === '') && rows.slice(2).every((r) => r[c.status] === 'READY'));
  check(`${c.tab}: a test is as long as a real prompt and fits a cell`, rows[2][c.prompt].length > 47000 && rows[2][c.prompt].length < 50000);
  t.runFlow(c, () => '{"has_findings": true, "has_proposal": true}');
  t.harvest(); t.harvestLearning();
  check(`${c.tab}: whatever a test answers, nothing is filed`, t.filed.length === 0);
}

console.log('the canary never starts the Flow');
{
  const t = setup();
  t.ctx.runReviewQueueCanary_({ config: t.config });
  t.ctx.runLearningQueueCanary_({ config: t.config });
  t.harvest(); t.harvestLearning();
  check('neither one', t.started(REVIEW) === 0 && t.started(LEARNING) === 0 && t.filed.length === 2);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed.');
