// Local verification harness for gas/weekly_jobs.js - the weekly health
// report, issue-feedback and log-pruning jobs, and the monthly learning run. Runs the real files against one fake
// GitHub that keeps its files, issues and commits between runs, so a second
// run sees what the first one wrote.
//
// Usage: node scripts/dev-test-gas-weekly-jobs.mjs

import { loadGasGlobals } from './gas-test-harness.mjs';
import { makeFakeLogger, makeFakeSheet } from './gas-sheet-fakes.mjs';
import { judgeHubReport } from './watchdog.js';

let failures = 0;
function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}
function thrownBy(fn) {
  try { fn(); } catch (e) { return e.message; }
  return null;
}

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64').toString('utf8');
const NOW = new Date('2026-12-28T06:00:00Z');
const daysAgo = (n) => new Date(NOW.getTime() - n * 86400000).toISOString();
const LOG = 'ai_decision_log.json';

const SPOKES = [
  { tenantId: 't', owner: 'o', repo: 'a', status: 'active' },
  { tenantId: 't', owner: 'o', repo: 'b', status: 'active' }
];
const TENANTS = [{ tenantId: 't', status: 'active' }];

function httpError(status) {
  const e = new Error(`GitHub API failed: ${status}`);
  e.status = status;
  return e;
}

// files: { 'o/a:path': value } (a string is stored as is, anything else as
// JSON). issues: { 'o/a': [issue] }. failing: { 'o/a': status } fails every
// read of that repo. runs: { 'o/a:watchdog.yml': run }, its last scheduled
// one. workflowState and changedAt answer for every workflow. conflicts: how
// many writes (to conflictPath, if given) answer 409 first.
function makeGithub({ files = {}, issues = {}, failing = {}, runs = {}, workflowState = 'active', changedAt = daysAgo(300), conflicts = 0, conflictPath = '' } = {}) {
  const store = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const commits = [];
  const reads = [];
  const versions = {}; // per file, as GitHub's shas are
  const shaOf = (key) => (store[key] === undefined ? undefined : `${key}@${versions[key] || 0}`);
  const bump = (key) => { versions[key] = (versions[key] || 0) + 1; };
  const guard = (owner, repo) => {
    reads.push(`${owner}/${repo}`);
    if (failing[`${owner}/${repo}`]) throw httpError(failing[`${owner}/${repo}`]);
  };
  return {
    store, commits, reads, issuesByRepo: issues,
    log: (repo) => JSON.parse(store[`${repo}:${LOG}`]),
    repos: {
      getContent: ({ owner, repo, path }) => {
        guard(owner, repo);
        const key = `${owner}/${repo}:${path}`;
        const text = store[key];
        const inFolder = Object.keys(store).filter((k) => k.startsWith(`${key}/`));
        if (inFolder.length) return { data: inFolder.map((k) => ({ name: k.slice(key.length + 1) })) };
        if (text === undefined) throw httpError(404);
        return { data: { content: b64(text), sha: shaOf(key) } };
      },
      createOrUpdateFileContents: ({ owner, repo, path, message, content, sha }) => {
        const key = `${owner}/${repo}:${path}`;
        if (conflicts > 0 && path.endsWith(conflictPath)) { conflicts--; bump(key); throw httpError(409); }
        if (sha !== shaOf(key)) throw httpError(409);
        bump(key);
        store[key] = unb64(content);
        commits.push(message);
        return { data: {} };
      },
      listCommits: () => ({ data: [{ commit: { committer: { date: changedAt } } }] })
    },
    actions: {
      listWorkflowRuns: ({ owner, repo, workflow_id }) => {
        const run = runs[`${owner}/${repo}:${workflow_id}`];
        if (typeof run === 'number') throw httpError(run);
        return { data: { workflow_runs: run ? [run] : [] } };
      },
      getWorkflow: () => ({ data: { state: workflowState } })
    },
    issues: {
      listForRepo: ({ owner, repo, labels }) => {
        guard(owner, repo);
        return { data: (issues[`${owner}/${repo}`] || []).filter((i) => i.labels.includes(labels)) };
      },
      create: ({ owner, repo, title, body, labels }) => {
        const list = (issues[`${owner}/${repo}`] = issues[`${owner}/${repo}`] || []);
        const issue = { number: list.length + 1, title, body, labels, state: 'open', html_url: `https://x/${owner}/${repo}/${list.length + 1}` };
        list.push(issue);
        return { data: issue };
      },
      update: ({ owner, repo, issue_number, body, state }) => {
        const issue = issues[`${owner}/${repo}`].find((i) => i.number === issue_number);
        issue.body = body;
        if (state) issue.state = state;
        return { data: issue };
      }
    }
  };
}

function makeProps(initial = {}) {
  const store = { ...initial };
  return { getProperty: (k) => (store[k] !== undefined ? store[k] : null), setProperty: (k, v) => { store[k] = String(v); } };
}

const FILES = ['constants.js', 'github.js', 'review_queue.js', 'autonomous_agent.js', 'spoke_poller.js', 'recursive_learning.js', 'schedule_watch.js', 'weekly_jobs.js'];
const freshContext = (seed = {}) => loadGasGlobals(...FILES, { Logger: makeFakeLogger(), ...seed });

function deps(github, extra = {}) {
  return {
    githubFactory: () => github, hubGithub: github, base64Encode: b64, base64Decode: unb64,
    config: { hubOwner: 'hub', hubRepo: 'h', scriptProperties: makeProps() }, props: makeProps(),
    spokesOverride: SPOKES, tenantsOverride: TENANTS, now: NOW, ...extra
  };
}

const decision = (n, outcome) => ({ timestamp: daysAgo(n), mode: 'debug', commitSha: `c${n}`, outcome, issueUrl: null });
const filed = (n) => ({ labels: ['cto-hub-auto'], created_at: daysAgo(n), html_url: `https://x/f${n}` });
const reports = (g) => (g.issuesByRepo['hub/h'] || []).filter((i) => i.title === 'Mothership Health Report');

const ctx = freshContext();

console.log('health report: counts, window and status per spoke');
{
  const g = makeGithub({
    files: {
      [`o/a:${LOG}`]: [decision(1, 'created'), decision(2, 'no_findings'), decision(3, 'no_findings'), decision(30, 'created')],
      [`o/b:${LOG}`]: [decision(1, 'dry_run_would_create'), decision(2, 'no_findings')]
    },
    issues: { 'o/a': [filed(1), filed(3), filed(20)] }
  });
  const { results: [a, b] } = ctx.runHealthReport_(deps(g));
  check('only issues in the window are counted', a.issuesFiled === 2 && b.issuesFiled === 0);
  check('only decisions in the window are counted', a.entriesInWindow === 3 && a.byOutcome.created === 1 && a.byOutcome.no_findings === 2);
  check('skip rate is 2/3', Math.abs(a.skipRate - 2 / 3) < 1e-9);
  check('live and dry-run are told apart', /^live/.test(a.capabilityStatus) && /^dry-run/.test(b.capabilityStatus));
  check('the row is rendered', reports(g)[0].body.includes('| o/a | 2 | 3 | 67% | live'));
}

console.log('health report: a log that does not exist yet is no activity; an empty registry says so');
{
  const g = makeGithub();
  const { results: [a] } = ctx.runHealthReport_(deps(g));
  check('a 404 reads as an empty log', !a.error && a.entriesInWindow === 0 && a.skipRate === null && /no decisions logged/.test(a.capabilityStatus));
  const empty = makeGithub();
  ctx.runHealthReport_(deps(empty, { spokesOverride: [] }));
  check('no spokes registered', /No spokes registered/.test(reports(empty)[0].body));
}

console.log('health report: one issue, however often it runs');
{
  const g = makeGithub();
  const d = deps(g);
  const actions = [ctx.runHealthReport_(d), ctx.runHealthReport_(d)].map((r) => r.published.action);
  check('created, then updated in place', actions.join() === 'created,updated' && reports(g).length === 1);
  reports(g)[0].state = 'closed';
  check('a closed report is reopened', ctx.runHealthReport_(d).published.action === 'reopened' && reports(g)[0].state === 'open');
  check('it commits nothing', g.commits.length === 0);
}

console.log('health report: a spoke that cannot be read is an error, and the report still goes out');
{
  const g = makeGithub({ failing: { 'o/a': 401 }, files: { [`o/b:${LOG}`]: 'not json' } });
  const d = deps(g);
  const message = thrownBy(() => ctx.runWeeklyJob_('healthReport', ctx.runHealthReport_, d));
  check('the run fails, naming both spokes', /o\/a: .*401/.test(message) && /o\/b: .*not valid JSON/.test(message));
  check('the report shows the errors, not zeros', /\| o\/a \| - \| - \| - \| error:/.test(reports(g)[0].body) && /\| o\/b \| - \| - \| - \| error:/.test(reports(g)[0].body));
  check('the status record says why', /401/.test(JSON.parse(d.props.getProperty('WEEKLY_JOBS_STATUS')).healthReport.error));
}

console.log("health report: the hub watches every spoke's scheduled workflows, their watchdogs included");
{
  const weekly = "on:\n  schedule:\n    - cron: '0 6 * * 2'\n";
  const at = (n, conclusion = 'success') => ({ created_at: daysAgo(n), conclusion, html_url: 'https://x/run' });
  const files = {
    'o/a:.github/workflows/watchdog.yml': weekly, 'o/a:.github/workflows/codeql.yml': weekly, 'o/a:.github/workflows/ci.yml': 'on:\n  push:\n', 'o/a:.github/workflows/notes.md': weekly,
    'o/b:.github/workflows/report.yml': weekly
  };
  const run = (options) => {
    const g = makeGithub({ files, ...options });
    const error = thrownBy(() => ctx.runWeeklyJob_('healthReport', ctx.runHealthReport_, deps(g)));
    return { error, body: reports(g)[0].body };
  };
  const good = { 'o/a:watchdog.yml': at(6), 'o/a:codeql.yml': at(6), 'o/b:report.yml': at(6) };

  const fine = run({ runs: good });
  check('all on time: no alarm, and the scheduled ones are counted', fine.error === null && fine.body.includes('| 2 of 2 running and passing |'));
  check('a spoke with scheduled jobs and no watchdog says so', fine.body.includes('1 of 1 running and passing<br>no watchdog'));
  check("the report carries what this repo's watchdog looks for", judgeHubReport(fine.body, NOW).state === 'ok');

  const stopped = run({ runs: { ...good, 'o/a:watchdog.yml': at(20) } });
  check('a watchdog that stopped fails the run by name', /o\/a: watchdog\.yml has stopped running: .*2026-12-08/.test(stopped.error || ''));
  check('and is in the report', /1 of 2 running and passing<br>\*\*watchdog\.yml has stopped/.test(stopped.body));

  const failed = run({ runs: { ...good, 'o/a:codeql.yml': at(1, 'failure') } });
  check('one that ran and failed is in the report, without failing this run', failed.error === null && /codeql\.yml: last scheduled run concluded 'failure'/.test(failed.body));

  const fresh = run({ runs: { ...good, 'o/a:codeql.yml': undefined }, changedAt: daysAgo(0) });
  check('a schedule added today is no alarm', fresh.error === null && /codeql\.yml: its schedule is new/.test(fresh.body));
  check('one switched off by hand is no alarm', run({ runs: { ...good, 'o/a:codeql.yml': at(90) }, workflowState: 'disabled_manually' }).error === null);

  const unread = run({ runs: { ...good, 'o/a:codeql.yml': 403 } });
  check('runs it may not read are an error, and the other numbers stay', /o\/a: could not check its scheduled jobs: .*403/.test(unread.error || '') && /\| o\/a \| 0 \| 0 \| n\/a \|.*could not check/.test(unread.body));
  check('no workflows folder is no alarm', run({ files: {} }).error === null);
}

console.log('all jobs: an unreadable registry fails the run, and an inactive spoke is left alone');
{
  for (const [name, job] of [['healthReport', ctx.runHealthReport_], ['issueFeedback', ctx.runIssueFeedback_], ['pruneLogs', ctx.runPruneLogs_]]) {
    const down = makeGithub({ failing: { 'hub/h': 401 } });
    check(`${name}: registry unreadable`, /spokes\.json.*401/.test(thrownBy(() => ctx.runWeeklyJob_(name, job, deps(down, { spokesOverride: undefined })))));
    const g = makeGithub();
    const { results } = job(deps(g, { spokesOverride: [{ ...SPOKES[0], status: 'archived' }] }));
    check(`${name}: an archived spoke is never read`, results[0].inactive === 'archived' && !g.reads.includes('o/a'));
  }
}

console.log("all jobs: each spoke is read with its own tenant's credential");
{
  for (const job of [ctx.runHealthReport_, ctx.runIssueFeedback_, ctx.runPruneLogs_]) {
    const tokens = [];
    const spoke = makeGithub();
    const hub = makeGithub();
    job(deps(hub, {
      githubFactory: (token) => { tokens.push(token); return spoke; },
      spokesOverride: [SPOKES[0]],
      tenantsOverride: [{ tenantId: 't', status: 'active', githubCredentialRef: 'env:ACME_TOKEN' }],
      config: { hubOwner: 'hub', hubRepo: 'h', globalGithubToken: 'hub-token', scriptProperties: makeProps({ ACME_TOKEN: 'acme-token' }) }
    }));
    check('the tenant token was used, never the hub one', tokens.join() === 'acme-token' && spoke.reads.includes('o/a') && !hub.reads.includes('o/a'));
  }
}

const URL1 = 'https://x/o/a/1';
const reacted = (down, up = 0) => ({ labels: ['cto-hub-auto'], html_url: URL1, created_at: daysAgo(1), reactions: { '+1': up, '-1': down } });
const created = (extra = {}) => ({ ...decision(1, 'created'), issueUrl: URL1, ...extra });

console.log('feedback: a thumbs-down is recorded once, and a second run writes nothing');
{
  const g = makeGithub({ files: { [`o/a:${LOG}`]: [created(), decision(2, 'no_findings')] }, issues: { 'o/a': [reacted(2, 1)] } });
  const first = ctx.runIssueFeedback_(deps(g)).results;
  const [entry, other] = g.log('o/a');
  check('one entry updated', first[0].updated === 1 && first[1].updated === 0);
  check('the counts and time are on the entry', entry.feedback.thumbsDown === 2 && entry.feedback.thumbsUp === 1 && entry.feedback.checkedAt === NOW.toISOString());
  check('an entry with no issue is untouched', other.feedback === undefined);
  const second = ctx.runIssueFeedback_(deps(g)).results;
  check('the second run changes nothing', second[0].updated === 0 && g.commits.length === 1);
  g.issuesByRepo['o/a'][0].reactions['-1'] = 3;
  check('a new thumbs-down is picked up', ctx.runIssueFeedback_(deps(g)).results[0].updated === 1 && g.log('o/a')[0].feedback.thumbsDown === 3);

  // The commit itself must not become something for the hub to review.
  const history = [...g.commits.map((message, i) => ({ sha: `f${i}`, commit: { message } })), { sha: 'real', commit: { message: 'Real change' } }];
  const repo = { repos: { listCommits: () => ({ data: history }) } };
  check("the poller passes over the job's own commit", ctx.findNewestRealCommitSha_(repo, 'o', 'a') === 'real');
}

console.log('feedback: a thumbs-up alone is not recorded');
{
  const g = makeGithub({ files: { [`o/a:${LOG}`]: [created()] }, issues: { 'o/a': [reacted(0, 3)] } });
  check('no write', ctx.runIssueFeedback_(deps(g)).results[0].updated === 0 && g.commits.length === 0);
}

console.log('feedback: a write conflict is retried from a fresh read, up to three times');
{
  const files = { [`o/a:${LOG}`]: [created()] };
  const once = makeGithub({ files, issues: { 'o/a': [reacted(1)] }, conflicts: 1 });
  check('succeeds on the second attempt', ctx.runIssueFeedback_(deps(once)).results[0].updated === 1 && once.log('o/a')[0].feedback.thumbsDown === 1);
  const always = makeGithub({ files, issues: { 'o/a': [reacted(1)] }, conflicts: 99 });
  check('then fails the run', /after 3 attempts/.test(thrownBy(() => ctx.runWeeklyJob_('issueFeedback', ctx.runIssueFeedback_, deps(always)))));
}

console.log('feedback: a log that cannot be read is an error and is never overwritten');
{
  const g = makeGithub({ files: { [`o/a:${LOG}`]: '[{"cut off', [`o/b:${LOG}`]: [created()] }, issues: { 'o/a': [reacted(1)], 'o/b': [reacted(1)] } });
  const d = deps(g);
  const message = thrownBy(() => ctx.runWeeklyJob_('issueFeedback', ctx.runIssueFeedback_, d));
  check('the run fails, naming the spoke', /o\/a: .*not valid JSON/.test(message));
  check('the damaged log is untouched', g.store[`o/a:${LOG}`] === '[{"cut off');
  check('the other spoke was still done', g.log('o/b')[0].feedback.thumbsDown === 1);
}

const ARCHIVE = 'ai_decision_log_archive.json';
const archive = (g, repo = 'o/a') => (g.store[`${repo}:${ARCHIVE}`] ? JSON.parse(g.store[`${repo}:${ARCHIVE}`]) : null);
const shas = (entries) => entries.map((e) => e.commitSha).join();
const mixed = () => [decision(200, 'created'), decision(91, 'no_findings'), decision(89, 'no_findings'), decision(1, 'created')];

console.log('prune: entries past 90 days move to the archive, and a second run writes nothing');
{
  const undated = { commitSha: 'undated', mode: 'debug' };
  const g = makeGithub({ files: { [`o/a:${LOG}`]: [...mixed(), undated], [`o/a:${ARCHIVE}`]: [decision(300, 'created')], [`o/b:${LOG}`]: [decision(1, 'created')] } });
  const preview = ctx.runPruneLogs_(deps(g, { dryRun: true })).results;
  check('a preview counts them and writes nothing', preview[0].moved === 2 && preview[1].moved === 0 && g.commits.length === 0);
  const first = ctx.runPruneLogs_(deps(g)).results;
  check('two moved from one spoke, none from the other', first[0].moved === 2 && first[1].moved === 0);
  check('the log keeps the recent and the undated', shas(g.log('o/a')) === 'c89,c1,undated');
  check('the archive gains them after what it had', shas(archive(g)) === 'c300,c200,c91');
  check('the archive is written first', /archive old/.test(g.commits[0]) && /prune archived/.test(g.commits[1]) && g.commits.length === 2);
  ctx.runPruneLogs_(deps(g));
  check('the second run changes nothing', g.commits.length === 2);
  const history = [...g.commits].map((message, i) => ({ sha: `p${i}`, commit: { message } })).concat({ sha: 'real', commit: { message: 'Real change' } });
  check("the poller passes over the job's own commits", ctx.findNewestRealCommitSha_({ repos: { listCommits: () => ({ data: history }) } }, 'o', 'a') === 'real');
}

console.log('prune: a failure between the two writes loses nothing and archives nothing twice');
{
  const files = { [`o/a:${LOG}`]: mixed() };
  const once = makeGithub({ files, conflicts: 1, conflictPath: LOG });
  check('the retry finishes the job', ctx.runPruneLogs_(deps(once)).results[0].moved === 2 && shas(once.log('o/a')) === 'c89,c1' && shas(archive(once)) === 'c200,c91');
  const stuck = makeGithub({ files, conflicts: 3, conflictPath: LOG });
  check('three failures fail the run', /after 3 attempts/.test(thrownBy(() => ctx.runWeeklyJob_('pruneLogs', ctx.runPruneLogs_, deps(stuck)))));
  check('the log is still whole', stuck.log('o/a').length === 4 && archive(stuck).length === 2);
  ctx.runPruneLogs_(deps(stuck));
  check('the next run finishes, with no duplicates', stuck.log('o/a').length === 2 && archive(stuck).length === 2);
}

console.log('prune: a log or archive that cannot be read fails the run and changes nothing');
{
  const g = makeGithub({ files: { [`o/a:${LOG}`]: mixed(), [`o/a:${ARCHIVE}`]: '[{"cut off' }, failing: { 'o/b': 401 } });
  const message = thrownBy(() => ctx.runWeeklyJob_('pruneLogs', ctx.runPruneLogs_, deps(g)));
  check('the run fails, naming both', /o\/a: .*archive.*not valid JSON/.test(message) && /o\/b: .*401/.test(message));
  check('nothing was written', g.commits.length === 0 && g.log('o/a').length === 4);
}

console.log('learning: one prompt per tenant, from active spokes only');
{
  const g = makeGithub({ files: { 'o/a:lessons.md': 'Lesson from a', 'o/b:lessons.md': 'Lesson from b', 'o/old:lessons.md': 'Lesson from old' } });
  const sheet = makeFakeSheet();
  const spokes = [...SPOKES, { tenantId: 't', owner: 'o', repo: 'old', status: 'archived' }];
  const d = deps(g, { learningQueueSheet: sheet, spokesOverride: spokes });
  const record = ctx.runWeeklyJob_('learning', ctx.runLearning_, d);
  check('one row is queued for the tenant', sheet._rows.length === 1 && sheet._rows[0][2] === 't' && sheet._rows[0][3] === 'READY');
  check('it carries both active spokes and not the archived one', /Lesson from a/.test(sheet._rows[0][4]) && /Lesson from b/.test(sheet._rows[0][4]) && !/Lesson from old/.test(sheet._rows[0][4]));
  check('the run is recorded', record.results[0].queued && record.sharedPool === 'Skipped' && !!JSON.parse(d.props.getProperty('WEEKLY_JOBS_STATUS')).learning.at);
  check('nothing is written to GitHub', g.commits.length === 0);
}

console.log('learning: a run that queued nothing is an error, not a quiet skip');
{
  const run = (d) => thrownBy(() => ctx.runWeeklyJob_('learning', ctx.runLearning_, d));
  const sheet = makeFakeSheet();
  const unread = makeGithub({ failing: { 'hub/h': 401 } });
  check('an unreadable registry', /spokes\.json.*401/.test(run(deps(unread, { learningQueueSheet: sheet, spokesOverride: undefined }))));
  check('a tenant whose credential does not resolve, by name', /failed: t: Could not resolve/.test(run(deps(makeGithub(), { learningQueueSheet: sheet, tenantsOverride: [{ tenantId: 't', githubCredentialRef: 'env:MISSING' }] }))));
  check('no queue Sheet', /No queue spreadsheet/.test(run(deps(makeGithub(), { config: { hubOwner: 'hub', hubRepo: 'h' } }))));
  check('none of them queued a row', sheet._rows.length === 0);
  check('a hub with no active spokes is not an error', run(deps(makeGithub(), { learningQueueSheet: sheet, spokesOverride: [] })) === null);
}

console.log('learning: a spoke that cannot be read is left out and named, never read as empty');
{
  const files = { 'o/a:lessons.md': 'Lesson from a', 'o/b:lessons.md': 'Lesson from b' };
  const run = (d) => thrownBy(() => ctx.runWeeklyJob_('learning', ctx.runLearning_, d));
  const sheet = makeFakeSheet();
  const error = run(deps(makeGithub({ files, failing: { 'o/b': 500 } }), { learningQueueSheet: sheet }));
  check('the run fails and names the spoke, the file and the reason', /learning failed: o\/b: Could not read lessons\.md in o\/b: .*500/.test(error || ''));
  check('the other spoke is still queued, without a "No lessons.md found" for this one', sheet._rows.length === 1 && /Lesson from a/.test(sheet._rows[0][4]) && !/o\/b ---|No lessons\.md found/.test(sheet._rows[0][4]));

  const broken = makeFakeSheet();
  const brokenError = run(deps(makeGithub({ files: { ...files, 'o/b:ai_decision_log.json': '{not json' } }), { learningQueueSheet: broken }));
  check('a decision log that does not parse is the same', /o\/b.*not valid JSON/.test(brokenError || '') && broken._rows.length === 1);

  const none = makeFakeSheet();
  const noneError = run(deps(makeGithub({ files, failing: { 'o/a': 500, 'o/b': 500 } }), { learningQueueSheet: none }));
  check('with no spoke left, nothing is queued', /t: None of its spokes could be read/.test(noneError || '') && none._rows.length === 0);

  const pool = [...SPOKES, { tenantId: 't2', owner: 'o', repo: 'c', status: 'active' }].map((s) => ({ ...s, shareLearnings: true }));
  const shared = makeFakeSheet();
  const sharedError = run(deps(makeGithub({ files, failing: { 'o/c': 500 } }), { learningQueueSheet: shared, spokesOverride: pool }));
  check('the shared pool is not queued once too few spokes are left', !shared._rows.some((r) => r[1] === 'shared_pool'));
  check('a spoke read twice is named once', sharedError.split('Could not read').length === 2);

  const standards = makeGithub({ files });
  const getContent = standards.repos.getContent;
  standards.repos.getContent = (params) => {
    if (params.path === 'universal_lessons.md') throw Object.assign(new Error('boom'), { status: 502 });
    return getContent(params);
  };
  const noStandards = makeFakeSheet();
  check('standards that cannot be read stop the run, since a proposal replaces the whole file', /universal_lessons\.md/.test(run(deps(standards, { learningQueueSheet: noStandards })) || '') && noStandards._rows.length === 0);
}

console.log('status: each job keeps its own last run, and a good run clears the error');
{
  const d = deps(makeGithub({ failing: { 'o/a': 500 } }));
  thrownBy(() => ctx.runWeeklyJob_('healthReport', ctx.runHealthReport_, d));
  const ok = makeGithub();
  ctx.runWeeklyJob_('issueFeedback', ctx.runIssueFeedback_, { ...d, githubFactory: () => ok, hubGithub: ok });
  let status = JSON.parse(d.props.getProperty('WEEKLY_JOBS_STATUS'));
  check('both are recorded', /500/.test(status.healthReport.error) && !status.issueFeedback.error);
  ctx.runWeeklyJob_('healthReport', ctx.runHealthReport_, { ...d, githubFactory: () => ok, hubGithub: ok });
  status = JSON.parse(d.props.getProperty('WEEKLY_JOBS_STATUS'));
  check('the error is gone after a good run', !status.healthReport.error);
}

console.log('the trigger handlers: real wiring, locked, and closed to visitors');
{
  const http = [];
  const seed = (over = {}) => ({
    PropertiesService: { getScriptProperties: () => makeProps({ GLOBAL_GITHUB_TOKEN: 'hub-token' }) },
    UrlFetchApp: { fetch: (url, options) => { http.push({ url, options }); return { getResponseCode: () => 401, getContentText: () => '{}' }; } },
    Utilities: {},
    LockService: { getUserLock: () => ({ tryLock: () => true, releaseLock: () => { released++; } }) },
    ...over
  });
  let released = 0;
  const load = (over) => loadGasGlobals('Code.js', ...FILES, { Logger: makeFakeLogger(), ...seed(over) });
  const handlers = ['publishWeeklyHealthReport', 'collectIssueFeedback', 'pruneDecisionLogs', 'runMonthlyLearning'];

  for (const h of handlers) {
    const before = released;
    check(`${h}: a rejected token fails the run`, /spokes\.json.*401/.test(thrownBy(() => load()[h]())));
    check(`${h}: the lock is released after a failure`, released === before + 1);
  }
  check("the hub's own token is sent", http.length > 0 && http.every((c) => c.options.headers.Authorization === 'token hub-token'));

  const calls = http.length;
  const busy = load({ LockService: { getUserLock: () => ({ tryLock: () => false, releaseLock: () => {} }) } });
  for (const h of handlers) check(`${h}: a busy lock is an error, not a silent skip`, /did not run/.test(thrownBy(() => busy[h]())));

  const visitor = load({
    Session: { getActiveUser: () => ({ getEmail: () => '' }), getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }) },
    ScriptApp: { getProjectTriggers: () => [{ getUniqueId: () => 'real' }] }
  });
  for (const h of [...handlers, 'showWeeklyJobsStatus', 'installWeeklyJobTriggers', 'previewPruneDecisionLogs']) {
    check(`${h}: a visitor is refused`, /^Unauthorized/.test(thrownBy(() => visitor[h]({ triggerUid: 'made-up' }))));
  }
  check('none of those reached GitHub', http.length === calls);
}

console.log('');
if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All checks passed.');
