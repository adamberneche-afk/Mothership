// Real, Mothership-native scheduled-job watchdog — closes the gap this
// project's own lessons.md documents as its founding incident:
// GLOBAL_GITHUB_TOKEN went invalid and health-report.yml failed silently
// for five straight scheduled runs before anyone noticed. Nothing before
// this checked whether a scheduled workflow's last run actually succeeded,
// or whether a workflow file was even valid in the first place — the
// second, more dangerous failure mode a companion audit (The Pivot
// Ledger's "an invalid workflow file is a more dangerous silence than a
// failing one") documents from a different repo: an unparseable workflow
// file produces no run at all, not even a failing one, so there's no red X
// to eventually notice.
//
// Three checks, one pinned issue (same "update in place, never spam a new
// issue" pattern as publishHealthReport_ in gas/weekly_jobs.js):
//   1. actionlint against every .github/workflows/*.yml file — catches
//      both plain YAML syntax errors and GitHub-Actions-expression-context
//      errors (e.g. a bare secrets.X inside an if:) a generic YAML parser
//      would miss, and is the same tool KOS's own gas-lint.yml already
//      uses for this exact purpose.
//   2. For every workflow file with an `on.schedule` trigger, its most
//      recent scheduled run via the Actions API — flagged if that run's
//      conclusion isn't 'success', or if it is older than the workflow's
//      own schedule allows. A job that stops running leaves its last green
//      run in place forever, so the conclusion alone can't show it.
//   3. That the hub's weekly health report still comes. The hub runs on
//      Google and watches every repo's scheduled workflows, this one too, so
//      each side notices when the other stops.
//
// Usage: node scripts/watchdog.js

import { Octokit } from '@octokit/rest';
import { execFileSync } from 'child_process';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import vm from 'vm';

const HUB_OWNER = process.env.HUB_GITHUB_OWNER || 'adamberneche-afk';
const HUB_REPO = process.env.HUB_GITHUB_REPO || 'Mothership';
const WATCHDOG_ISSUE_LABEL = 'mothership-watchdog';
const WATCHDOG_ISSUE_TITLE = 'Mothership Scheduled-Job Watchdog';
const WORKFLOWS_DIR = '.github/workflows';
// The hub's weekly report, as gas/weekly_jobs.js writes it.
const HEALTH_REPORT_ISSUE_LABEL = 'mothership-health-report';
const HEALTH_REPORT_ISSUE_TITLE = 'Mothership Health Report';
const HEALTH_REPORT_MARKER = '<!-- hub-weekly-report -->';
const HEALTH_REPORT_MAX_AGE_DAYS = 9; // weekly, and two days' grace

export function listWorkflowFiles(dir = WORKFLOWS_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml')).sort();
}

// The rules for a scheduled workflow, shared with the hub, which applies them
// to every spoke. Run as text because this package is ES modules and the hub's
// files are plain scripts.
const rules = {};
vm.runInThisContext(`((module) => {${readFileSync(new URL('../gas/schedule_watch.js', import.meta.url), 'utf8')}\n})`, { filename: 'gas/schedule_watch.js' })(rules);
const { hasScheduleTrigger_, longestScheduleGapDays_, judgeScheduledWorkflow_ } = rules.exports;
export { hasScheduleTrigger_ as hasScheduleTrigger, longestScheduleGapDays_ as longestScheduleGapDays };

// Runs actionlint against every workflow file in one pass. Returns a map
// of filename -> array of finding strings (empty array = clean). actionlint
// itself reports across every file in one non-zero-exit run, so this
// parses its output rather than invoking it once per file.
//
// `execFn` is injectable (same dependency-injection convention as
// octokitFactory/fetchImpl elsewhere in this project) so tests can supply a
// fake instead of requiring the real actionlint binary on the test runner's
// PATH — the CI workflow that actually runs this installs the real one.
export function runActionlint(dir = WORKFLOWS_DIR, { actionlintBin = 'actionlint', execFn = execFileSync } = {}) {
  const results = {};
  for (const f of listWorkflowFiles(dir)) results[f] = [];
  try {
    execFn(actionlintBin, [], { cwd: process.cwd(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return results; // exit 0 — every file clean
  } catch (e) {
    const output = `${e.stdout || ''}${e.stderr || ''}`;
    // A failure to even spawn actionlint (binary missing from PATH, no exec
    // permission, etc) has no stdout/stderr in actionlint's own
    // "file:line: message" shape - treating that silence as "every file is
    // clean" would be a false negative exactly as dangerous as the
    // invalid-workflow-file gap this tool exists to catch. Surface it as a
    // finding on every file instead of swallowing it. (The same gap was
    // found and fixed in this account's KOS/TSO/Argoloth copies of this
    // same watchdog before this one; ported here last.)
    if (e.code === 'ENOENT' || (!e.stdout && !e.stderr)) {
      const reason = `could not run actionlint (${e.code || e.message}) - is it installed and on PATH?`;
      for (const f of Object.keys(results)) results[f].push(reason);
      return results;
    }
    let named = 0;
    for (const line of output.split('\n')) {
      const m = line.match(/^\.github\/workflows\/([^:]+):/);
      if (m && results[m[1]] !== undefined) { results[m[1]].push(line.trim()); named++; }
    }
    // It failed without naming a file (a crash, a bad config), so nothing
    // was checked.
    if (!named) {
      const reason = `actionlint failed without naming a file: ${output.trim().split('\n')[0]}`;
      for (const f of Object.keys(results)) results[f].push(reason);
    }
    return results;
  }
}

export async function checkScheduledWorkflowRuns(octokit, owner, repo, { dir = WORKFLOWS_DIR, now = new Date() } = {}) {
  const findings = [];
  for (const f of listWorkflowFiles(dir)) {
    const content = readFileSync(join(dir, f), 'utf8');
    if (!hasScheduleTrigger_(content)) continue;
    try {
      const { data } = await octokit.actions.listWorkflowRuns({
        owner, repo, workflow_id: f, event: 'schedule', per_page: 1
      });
      const run = data.workflow_runs[0] || null;
      let verdict = judgeScheduledWorkflow_(content, run, now);
      if (verdict.state === 'stopped') {
        const { data: commits } = await octokit.repos.listCommits({ owner, repo, path: `${WORKFLOWS_DIR}/${f}`, per_page: 1 });
        const { data: workflow } = await octokit.actions.getWorkflow({ owner, repo, workflow_id: f });
        verdict = judgeScheduledWorkflow_(content, run, now, { changedAt: commits[0] && commits[0].commit.committer.date, workflowState: workflow.state });
      }
      if (verdict.state === 'failed' || verdict.state === 'stopped') findings.push({ file: f, issue: verdict.text });
      if (verdict.state === 'off') findings.push({ file: f, issue: verdict.text, note: true });
    } catch (e) {
      findings.push({ file: f, issue: `could not check its scheduled runs: ${e.message}` });
    }
  }
  return findings;
}

// Whether the hub's weekly report still comes, from its issue's text (null for
// no issue): 'ok', 'stopped', or 'not-started' before the hub's first one.
export function judgeHubReport(issueBody, now) {
  if (!issueBody || !issueBody.includes(HEALTH_REPORT_MARKER)) {
    return { state: 'not-started', text: 'The hub has not published a weekly report of its own yet, so there is nothing to check.' };
  }
  const at = (issueBody.match(/Generated: (\S+)/) || [])[1];
  if ((now - new Date(at)) / 86400000 <= HEALTH_REPORT_MAX_AGE_DAYS) return { state: 'ok', text: `The hub's weekly report came on ${at.slice(0, 10)}.` };
  return { state: 'stopped', text: `The hub's weekly report has stopped: the last one is from ${String(at).slice(0, 10)}. In the hub's editor, run showWeeklyJobsStatus() and look at its triggers.` };
}

export async function checkHubReport(octokit, owner, repo, { now = new Date() } = {}) {
  try {
    const { data } = await octokit.issues.listForRepo({ owner, repo, state: 'all', labels: HEALTH_REPORT_ISSUE_LABEL, per_page: 10 });
    const issue = data.find((i) => i.title === HEALTH_REPORT_ISSUE_TITLE);
    return judgeHubReport(issue ? issue.body : null, now);
  } catch (e) {
    return { state: 'unknown', text: `Could not check the hub's weekly report: ${e.message}` };
  }
}

export const hubReportIsAProblem = ({ state }) => state === 'stopped' || state === 'unknown';

export function buildWatchdogReport({ yamlFindings, runFindings, hubReport, checkedAt }) {
  const lines = [];
  lines.push(`_Last checked: ${checkedAt}_`, '');

  const yamlBad = Object.entries(yamlFindings).filter(([, errs]) => errs.length > 0);
  lines.push('## Workflow file validity (actionlint)');
  if (yamlBad.length === 0) {
    lines.push('✅ Every `.github/workflows/*.yml` file is valid.');
  } else {
    for (const [file, errs] of yamlBad) {
      lines.push(`- ❌ **${file}**`);
      for (const e of errs) lines.push(`  - \`${e}\``);
    }
  }
  lines.push('');

  lines.push('## Scheduled-run status');
  if (runFindings.length === 0) {
    lines.push("✅ Every scheduled workflow has run on time, and its most recent run concluded successfully.");
  } else {
    for (const f of runFindings) lines.push(`- ${f.note ? '⏸️' : '❌'} **${f.file}** — ${f.issue}`);
  }
  lines.push('', "## The hub's weekly report");
  lines.push(`${hubReportIsAProblem(hubReport) ? '❌' : hubReport.state === 'ok' ? '✅' : '⏳'} ${hubReport.text}`);

  return lines.join('\n');
}

async function findExistingWatchdogIssue(octokit) {
  const { data } = await octokit.issues.listForRepo({
    owner: HUB_OWNER, repo: HUB_REPO, state: 'all', labels: WATCHDOG_ISSUE_LABEL, per_page: 10
  });
  return data.find((issue) => issue.title === WATCHDOG_ISSUE_TITLE) || null;
}

// Same update-in-place pattern as publishHealthReport_ in gas/weekly_jobs.js — one
// pinned issue, reopened if a human closed it, never a fresh issue per run.
export async function publishWatchdogReport(octokit, body) {
  const existing = await findExistingWatchdogIssue(octokit);
  if (existing) {
    const updateParams = { owner: HUB_OWNER, repo: HUB_REPO, issue_number: existing.number, body };
    const wasClosed = existing.state === 'closed';
    if (wasClosed) updateParams.state = 'open';
    await octokit.issues.update(updateParams);
    return { action: wasClosed ? 'reopened' : 'updated', issueUrl: existing.html_url };
  }
  const created = await octokit.issues.create({
    owner: HUB_OWNER, repo: HUB_REPO, title: WATCHDOG_ISSUE_TITLE, body, labels: [WATCHDOG_ISSUE_LABEL]
  });
  return { action: 'created', issueUrl: created.data.html_url };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const octokit = new Octokit({ auth: process.env.GITHUB_TOKEN || process.env.GLOBAL_GITHUB_TOKEN });
  const yamlFindings = runActionlint();
  Promise.all([checkScheduledWorkflowRuns(octokit, HUB_OWNER, HUB_REPO), checkHubReport(octokit, HUB_OWNER, HUB_REPO)])
    .then(async ([runFindings, hubReport]) => {
      const body = buildWatchdogReport({ yamlFindings, runFindings, hubReport, checkedAt: new Date().toISOString() });
      const result = await publishWatchdogReport(octokit, body);
      console.log(`Watchdog report ${result.action}: ${result.issueUrl}`);
      const hasFailures = Object.values(yamlFindings).some((e) => e.length > 0) || runFindings.some((f) => !f.note) || hubReportIsAProblem(hubReport);
      process.exitCode = hasFailures ? 1 : 0;
    })
    .catch((err) => {
      console.error('Watchdog run failed:', err);
      process.exitCode = 1;
    });
}
