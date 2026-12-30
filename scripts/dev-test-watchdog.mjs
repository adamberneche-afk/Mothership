// Local verification harness for scripts/watchdog.js.
//
// Same rationale as the other dev-test-*.mjs harnesses: no live GitHub
// writes, no real actionlint binary required — everything runs against a
// hand-rolled fake octokit and an injected fake execFn.
//
// Usage: node scripts/dev-test-watchdog.mjs

import {
  listWorkflowFiles,
  hasScheduleTrigger,
  longestScheduleGapDays,
  runActionlint,
  checkScheduledWorkflowRuns,
  checkHubReport,
  hubReportIsAProblem,
  buildWatchdogReport,
  publishWatchdogReport
} from './watchdog.js';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

let failures = 0;

function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}

// --- Fakes -------------------------------------------------------------------

// A real temp directory with real workflow files — hasScheduleTrigger and
// the file-reading half of checkScheduledWorkflowRuns need actual files on
// disk, not a mocked fs.
function makeWorkflowsDir(files) {
  const dir = mkdtempSync(join(tmpdir(), 'watchdog-test-'));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

// changedAt and state answer for every workflow: when its file last changed,
// and whether GitHub has it switched on.
function makeFakeOctokitForRuns(runsByWorkflow, { changedAt = '2026-01-01T00:00:00Z', state = 'active' } = {}) {
  const calls = [];
  return {
    calls,
    actions: {
      listWorkflowRuns: async ({ owner, repo, workflow_id, event }) => {
        calls.push({ owner, repo, workflow_id, event });
        const runs = runsByWorkflow[workflow_id];
        if (runs === undefined) throw new Error(`unexpected workflow_id: ${workflow_id}`);
        return { data: { workflow_runs: runs } };
      },
      getWorkflow: async () => ({ data: { state } })
    },
    repos: { listCommits: async () => ({ data: [{ commit: { committer: { date: changedAt } } }] }) }
  };
}

function makeFakeOctokitForIssues({ existingIssue = null } = {}) {
  const calls = { listForRepo: [], create: [], update: [] };
  let issue = existingIssue;
  return {
    calls,
    getIssue: () => issue,
    issues: {
      listForRepo: async (params) => {
        calls.listForRepo.push(params);
        return { data: issue ? [issue] : [] };
      },
      create: async (params) => {
        calls.create.push(params);
        issue = { number: 1, html_url: 'https://github.com/fake/fake/issues/1', state: 'open', title: params.title };
        return { data: issue };
      },
      update: async (params) => {
        calls.update.push(params);
        if (issue) {
          issue = { ...issue, body: params.body, state: params.state || issue.state };
        }
        return { data: issue };
      }
    }
  };
}

const NOW = new Date('2026-12-29T15:00:00Z');
const scheduledFor = (...crons) => `on:\n  schedule:\n${crons.map((c) => `    - cron: '${c}'\n`).join('')}`;
const SIMPLE_WORKFLOW = 'name: Simple\non:\n  push:\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: []\n';
const SCHEDULED_WORKFLOW = "name: Scheduled\non:\n  schedule:\n    - cron: '0 6 * * 1'\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps: []\n";

// --- listWorkflowFiles / hasScheduleTrigger ---------------------------------

function testListWorkflowFilesFindsYmlAndYamlSorted() {
  console.log('listWorkflowFiles finds .yml/.yaml files, sorted, ignores everything else');
  const dir = makeWorkflowsDir({ 'z.yml': SIMPLE_WORKFLOW, 'a.yaml': SIMPLE_WORKFLOW, 'notes.txt': 'x' });
  const files = listWorkflowFiles(dir);
  check('finds both workflow files, sorted', JSON.stringify(files) === JSON.stringify(['a.yaml', 'z.yml']));
  rmSync(dir, { recursive: true, force: true });
}

function testListWorkflowFilesReturnsEmptyForMissingDir() {
  console.log('listWorkflowFiles returns [] rather than throwing when the dir does not exist');
  check('empty array for a nonexistent dir', JSON.stringify(listWorkflowFiles('/no/such/dir')) === '[]');
}

function testHasScheduleTriggerDetectsScheduleBlock() {
  console.log('hasScheduleTrigger detects a real schedule: block, not a false positive on the word elsewhere');
  check('detects a real schedule trigger', hasScheduleTrigger(SCHEDULED_WORKFLOW) === true);
  check('does not flag a workflow with no schedule trigger', hasScheduleTrigger(SIMPLE_WORKFLOW) === false);
  check('does not false-positive on "schedule" appearing mid-line', hasScheduleTrigger('# a schedule change\non:\n  push:\n') === false);
}

// --- runActionlint (injected execFn, no real binary needed) -----------------

function testRunActionlintReturnsAllCleanOnZeroExit() {
  console.log('runActionlint: every file reports clean when actionlint exits 0');
  const dir = makeWorkflowsDir({ 'a.yml': SIMPLE_WORKFLOW, 'b.yml': SIMPLE_WORKFLOW });
  const fakeExec = () => ''; // exits 0, no throw
  const results = runActionlint(dir, { execFn: fakeExec });
  check('both files present with empty finding arrays', results['a.yml'].length === 0 && results['b.yml'].length === 0);
  rmSync(dir, { recursive: true, force: true });
}

function testRunActionlintAttributesFindingsToTheRightFile() {
  console.log('runActionlint: findings are attributed to the specific file actionlint named, not every file');
  const dir = makeWorkflowsDir({ 'good.yml': SIMPLE_WORKFLOW, 'bad.yml': SIMPLE_WORKFLOW });
  const fakeExec = () => {
    const err = new Error('exit 1');
    err.stdout = '.github/workflows/bad.yml:3:5: unexpected key "foo"\n';
    err.stderr = '';
    throw err;
  };
  const results = runActionlint(dir, { execFn: fakeExec });
  check('bad.yml has the finding', results['bad.yml'].length === 1 && results['bad.yml'][0].includes('unexpected key'));
  check('good.yml stays clean', results['good.yml'].length === 0);
  rmSync(dir, { recursive: true, force: true });
}

function testRunActionlintSurfacesASpawnFailureInsteadOfReportingClean() {
  console.log('runActionlint: a spawn failure (actionlint missing/ENOENT) is surfaced as a finding, never silently "clean"');
  const dir = makeWorkflowsDir({ 'a.yml': SIMPLE_WORKFLOW, 'b.yml': SIMPLE_WORKFLOW });
  const fakeExec = () => {
    const err = new Error('spawn actionlint ENOENT');
    err.code = 'ENOENT';
    throw err;
  };
  const results = runActionlint(dir, { execFn: fakeExec });
  check('every file gets a finding, not silence', results['a.yml'].length === 1 && results['b.yml'].length === 1);
  check('the finding explains the spawn failure, not a workflow error', results['a.yml'][0].includes('could not run actionlint'));
  rmSync(dir, { recursive: true, force: true });
}

// --- checkScheduledWorkflowRuns ---------------------------------------------

async function testChecksOnlyScheduledWorkflowsNotEveryFile() {
  console.log('checkScheduledWorkflowRuns only queries workflows that actually declare a schedule trigger');
  const dir = makeWorkflowsDir({ 'push-only.yml': SIMPLE_WORKFLOW, 'scheduled.yml': SCHEDULED_WORKFLOW });
  const octokit = makeFakeOctokitForRuns({ 'scheduled.yml': [{ conclusion: 'success', html_url: 'https://x/1', created_at: '2026-12-28T10:00:00Z' }] });
  const findings = await checkScheduledWorkflowRuns(octokit, 'o', 'r', { dir, now: NOW });
  check('only the scheduled workflow was queried', octokit.calls.length === 1 && octokit.calls[0].workflow_id === 'scheduled.yml');
  check('a successful last run produces no finding', findings.length === 0);
  rmSync(dir, { recursive: true, force: true });
}

async function testFlagsAFailedLastScheduledRun() {
  console.log('checkScheduledWorkflowRuns flags a scheduled workflow whose last run concluded failure');
  const dir = makeWorkflowsDir({ 'scheduled.yml': SCHEDULED_WORKFLOW });
  const octokit = makeFakeOctokitForRuns({ 'scheduled.yml': [{ conclusion: 'failure', html_url: 'https://x/2', created_at: '2026-12-29T08:00:00Z' }] });
  const findings = await checkScheduledWorkflowRuns(octokit, 'o', 'r', { dir, now: NOW });
  check('exactly one finding', findings.length === 1);
  check('finding names the file and the real run URL', findings[0].file === 'scheduled.yml' && findings[0].issue.includes('https://x/2'));
}

async function testFlagsAScheduledWorkflowWithNoRunHistoryAtAll() {
  console.log('checkScheduledWorkflowRuns flags a schedule trigger with zero recorded runs, rather than treating "no data" as success');
  const dir = makeWorkflowsDir({ 'scheduled.yml': SCHEDULED_WORKFLOW });
  const octokit = makeFakeOctokitForRuns({ 'scheduled.yml': [] });
  const findings = await checkScheduledWorkflowRuns(octokit, 'o', 'r', { dir, now: NOW });
  check('flags the missing run history', findings.length === 1 && /never had a scheduled run/.test(findings[0].issue));
  rmSync(dir, { recursive: true, force: true });
}

function testScheduleGapIsReadFromTheCronLine() {
  console.log("longestScheduleGapDays reads the longest wait a workflow's own schedule allows");
  const cases = [
    [['*/10 * * * *'], 1], [['0 6 * * *'], 1], [['0 7 * * 2'], 7], [['0 7 * * TUE'], 7], [['0 7 * * 7'], 7],
    [['0 7 * * 1-5'], 3], [['0 7 * * 1,4'], 4], [['0 4 1 * *'], 31], [['0 4 1,15 * *'], 17], [['0 4 1 */3 *'], 92],
    [['0 4 1 JAN *'], 366], [['0 4 1 * 1'], 7], [['0 7 * * 1', '0 7 * * 4'], 4]
  ];
  for (const [crons, days] of cases) check(`${crons.join(' and ')} is ${days}`, longestScheduleGapDays(scheduledFor(...crons)) === days);
  check('an unquoted line with a comment', longestScheduleGapDays('on:\n  schedule:\n    - cron: 0 7 * * 2  # Weekly\n') === 7);
}

async function testFlagsAScheduledWorkflowThatStoppedRunning() {
  console.log('checkScheduledWorkflowRuns flags a green last run that is older than its own schedule allows, and nothing earlier');
  const issueFor = async (workflow, createdAt, lookUp) => {
    const dir = makeWorkflowsDir({ 'w.yml': workflow });
    const octokit = makeFakeOctokitForRuns({ 'w.yml': [{ conclusion: 'success', html_url: 'https://x/3', created_at: createdAt }].slice(createdAt === null ? 1 : 0) }, lookUp);
    const findings = await checkScheduledWorkflowRuns(octokit, 'o', 'r', { dir, now: NOW });
    rmSync(dir, { recursive: true, force: true });
    return findings.length ? `${findings[0].note ? 'NOTE ' : ''}${findings[0].issue}` : null;
  };
  const weekly = scheduledFor('0 7 * * 2');
  const monthly = scheduledFor('0 4 1 * *');
  check('a weekly run 8 days old is only late', await issueFor(weekly, '2026-12-21T15:00:00Z') === null);
  const stopped = await issueFor(weekly, '2026-12-15T07:00:00Z');
  check('a weekly run 14 days old has stopped, with the date and the link', /stopped running.*2026-12-15.*https:\/\/x\/3.*every 7 day/.test(stopped));
  check('a monthly run 28 days old is fine', await issueFor(monthly, '2026-12-01T04:00:00Z') === null);
  check('a monthly run 58 days old has stopped', /stopped running/.test(await issueFor(monthly, '2026-11-01T04:00:00Z')));
  check('a schedule added two hours ago has not come round yet', await issueFor(weekly, null, { changedAt: '2026-12-29T13:00:00Z' }) === null);
  check('one added two weeks ago that never ran has stopped', /never had/.test(await issueFor(weekly, null, { changedAt: '2026-12-15T13:00:00Z' })));
  check('one switched off by hand is shown as a note', /^NOTE switched off by hand/.test(await issueFor(weekly, '2026-11-01T07:00:00Z', { state: 'disabled_manually' })));
  check('one GitHub switched off says so', /quiet for 60 days/.test(await issueFor(weekly, '2026-11-01T07:00:00Z', { state: 'disabled_inactivity' })));
  check('a run with no date is flagged, not passed', /stopped running/.test(await issueFor(weekly, undefined)));
  check('a schedule it cannot read is flagged, not passed', /could not check its scheduled runs.*cron/.test(await issueFor('on:\n  schedule:\n    - cron: \'soon\'\n', '2026-12-29T07:00:00Z')));
}

async function testHubReport() {
  console.log("checkHubReport notices when the hub's weekly report stops, and waits for the first one");
  const report = (body) => checkHubReport({ issues: { listForRepo: async () => ({ data: body === null ? [] : [{ title: 'Mothership Health Report', body }] }) } }, 'o', 'r', { now: NOW });
  const body = (at) => `# Mothership Health Report\n\nGenerated: ${at} · Window: last 7 days\n<!-- hub-weekly-report -->\n`;
  check('8 days old is fine', (await report(body('2026-12-21T15:00:00.000Z'))).state === 'ok');
  const old = await report(body('2026-12-14T06:00:00.000Z'));
  check('15 days old has stopped, with the date', old.state === 'stopped' && old.text.includes('2026-12-14') && hubReportIsAProblem(old));
  check('no readable date is a problem, not a pass', (await report('<!-- hub-weekly-report -->')).state === 'stopped');
  for (const [what, b] of [['no report yet', null], ["the old workflow's report", 'Generated: 2026-08-13T12:38:45.323Z · Window: last 7 days']]) {
    const r = await report(b);
    check(`${what} is waited for, not a problem`, r.state === 'not-started' && !hubReportIsAProblem(r));
  }
  const down = await checkHubReport({ issues: { listForRepo: async () => { throw new Error('502'); } } }, 'o', 'r', { now: NOW });
  check('a failed read is a problem', down.state === 'unknown' && hubReportIsAProblem(down) && down.text.includes('502'));
}

function testRunActionlintCrashIsNotClean() {
  console.log('runActionlint: a crash that names no file is a finding on every file, not clean');
  const dir = makeWorkflowsDir({ 'a.yml': 'on: push', 'b.yml': 'on: push' });
  const results = runActionlint(dir, { execFn: () => { throw Object.assign(new Error('exit 2'), { status: 2, stderr: 'panic: runtime error' }); } });
  rmSync(dir, { recursive: true, force: true });
  check('both files are flagged, with the reason', ['a.yml', 'b.yml'].every((f) => /without naming a file: panic/.test(results[f][0])));
}

// --- buildWatchdogReport -----------------------------------------------------

function testReportShowsAllCleanWhenNothingFailed() {
  console.log('buildWatchdogReport reports both sections clean when there is nothing to flag');
  const body = buildWatchdogReport({ yamlFindings: { 'a.yml': [] }, runFindings: [], hubReport: { state: 'ok', text: 'It came.' }, checkedAt: '2026-01-01T00:00:00.000Z' });
  check('yaml section says clean', body.includes('Every `.github/workflows/*.yml` file is valid'));
  check('run section says clean', body.includes("Every scheduled workflow has run on time"));
}

function testReportListsBothKindsOfFindingWhenPresent() {
  console.log('buildWatchdogReport lists a specific bad file and a specific bad run when both are present');
  const body = buildWatchdogReport({
    yamlFindings: { 'bad.yml': ['bad.yml:1: some error'], 'good.yml': [] },
    runFindings: [{ file: 'sched.yml', issue: "last scheduled run concluded 'failure'" }],
    hubReport: { state: 'stopped', text: 'It stopped.' },
    checkedAt: '2026-01-01T00:00:00.000Z'
  });
  check('names the bad yaml file', body.includes('bad.yml') && body.includes('some error'));
  check('does not mention the clean file as a finding', !body.includes('good.yml'));
  check('shows the hub report has stopped', body.includes('❌ It stopped.'));
  check('names the failed scheduled run', body.includes('sched.yml') && body.includes('failure'));
}

// --- publishWatchdogReport (pinned-issue update-in-place) -------------------

async function testCreatesTheIssueWhenNoneExistsYet() {
  console.log('publishWatchdogReport creates the pinned issue on the very first run');
  const octokit = makeFakeOctokitForIssues();
  const result = await publishWatchdogReport(octokit, 'body v1');
  check('action is created', result.action === 'created');
  check('created with the watchdog label', octokit.calls.create[0].labels.includes('mothership-watchdog'));
}

async function testUpdatesTheSameIssueInPlaceOnASubsequentRun() {
  console.log('publishWatchdogReport updates the same pinned issue in place, never creating a second one');
  const octokit = makeFakeOctokitForIssues({
    existingIssue: { number: 7, html_url: 'https://github.com/fake/fake/issues/7', state: 'open', title: 'Mothership Scheduled-Job Watchdog' }
  });
  const result = await publishWatchdogReport(octokit, 'body v2');
  check('action is updated, not created', result.action === 'updated');
  check('no new issue was created', octokit.calls.create.length === 0);
  check('the update targets issue 7', octokit.calls.update[0].issue_number === 7);
}

async function testReopensTheIssueIfAHumanClosedIt() {
  console.log('publishWatchdogReport reopens the pinned issue if a human closed it, rather than silently rewriting a closed issue');
  const octokit = makeFakeOctokitForIssues({
    existingIssue: { number: 9, html_url: 'https://github.com/fake/fake/issues/9', state: 'closed', title: 'Mothership Scheduled-Job Watchdog' }
  });
  const result = await publishWatchdogReport(octokit, 'body v3');
  check('action is reopened', result.action === 'reopened');
  check('the update explicitly sets state to open', octokit.calls.update[0].state === 'open');
}

async function main() {
  testListWorkflowFilesFindsYmlAndYamlSorted();
  testListWorkflowFilesReturnsEmptyForMissingDir();
  testHasScheduleTriggerDetectsScheduleBlock();
  testRunActionlintReturnsAllCleanOnZeroExit();
  testRunActionlintAttributesFindingsToTheRightFile();
  testRunActionlintSurfacesASpawnFailureInsteadOfReportingClean();
  await testChecksOnlyScheduledWorkflowsNotEveryFile();
  await testFlagsAFailedLastScheduledRun();
  await testFlagsAScheduledWorkflowWithNoRunHistoryAtAll();
  testScheduleGapIsReadFromTheCronLine();
  await testFlagsAScheduledWorkflowThatStoppedRunning();
  await testHubReport();
  testRunActionlintCrashIsNotClean();
  testReportShowsAllCleanWhenNothingFailed();
  testReportListsBothKindsOfFindingWhenPresent();
  await testCreatesTheIssueWhenNoneExistsYet();
  await testUpdatesTheSameIssueInPlaceOnASubsequentRun();
  await testReopensTheIssueIfAHumanClosedIt();

  console.log('');
  if (failures > 0) {
    console.error(`${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('All checks passed.');
}

main();
