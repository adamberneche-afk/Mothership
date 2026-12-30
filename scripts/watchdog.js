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
// Two checks, one pinned issue (same "update in place, never spam a new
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
//
// Usage: node scripts/watchdog.js

import { Octokit } from '@octokit/rest';
import { execFileSync } from 'child_process';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const HUB_OWNER = process.env.HUB_GITHUB_OWNER || 'adamberneche-afk';
const HUB_REPO = process.env.HUB_GITHUB_REPO || 'Mothership';
const WATCHDOG_ISSUE_LABEL = 'mothership-watchdog';
const WATCHDOG_ISSUE_TITLE = 'Mothership Scheduled-Job Watchdog';
const WORKFLOWS_DIR = '.github/workflows';

export function listWorkflowFiles(dir = WORKFLOWS_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml')).sort();
}

// True if the file's own `on:` block declares a `schedule:` trigger — a
// plain string check, not a YAML parse, deliberately: this needs to keep
// working even for a workflow file actionlint has already flagged as
// invalid, so an already-broken file isn't silently skipped by the
// run-conclusion check too (it just won't have a run history to report on).
export function hasScheduleTrigger(fileContent) {
  return /^\s*schedule:\s*$/m.test(fileContent);
}

// The numbers one cron field allows ('1-5', '*/2', '1,15'), or null for '*'.
function cronFieldValues(field, max, names) {
  if (field === '*') return null;
  const number = (v) => (/^\d+$/.test(v) ? Number(v) : names.indexOf(v.toLowerCase()));
  const values = new Set();
  for (const part of field.split(',')) {
    const [range, step = '1'] = part.split('/');
    const [from, to = part.includes('/') ? String(max) : from] = range === '*' ? ['0', String(max)] : range.split('-');
    if (!(number(from) >= 0) || !(number(to) >= 0) || !(Number(step) > 0)) throw new Error(`unreadable cron field '${field}'`);
    for (let v = number(from); v <= number(to); v += Number(step)) values.add(v);
  }
  return values;
}

const MONTHS = ['', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_MS = 24 * 60 * 60 * 1000;

// The longest a workflow's own schedule goes between two runs, in whole
// days (1 for anything that runs daily or more often). Counted by walking
// four years of dates, so lists, ranges and short months need no rules.
export function longestScheduleGapDays(fileContent) {
  const crons = [...fileContent.matchAll(/^\s*-\s*cron:\s*(['"]?)([^'"#\n]+)\1/gm)].map((m) => m[2].trim().split(/\s+/));
  if (!crons.length || crons.some((c) => c.length !== 5)) throw new Error('could not read its cron schedule');
  const schedules = crons.map(([, , day, month, weekday]) => ({
    days: cronFieldValues(day, 31, []),
    months: cronFieldValues(month, 12, MONTHS),
    weekdays: cronFieldValues(weekday, 7, WEEKDAYS)
  }));
  const runsOn = (date) => schedules.some(({ days, months, weekdays }) => {
    if (months && !months.has(date.getUTCMonth() + 1)) return false;
    const onDay = days && days.has(date.getUTCDate());
    const onWeekday = weekdays && (weekdays.has(date.getUTCDay()) || (date.getUTCDay() === 0 && weekdays.has(7)));
    // Cron runs on either when both are given.
    return days && weekdays ? onDay || onWeekday : days ? onDay : weekdays ? onWeekday : true;
  });
  let longest = 0;
  let last = null;
  for (let n = 0; n <= 4 * 366; n++) {
    if (!runsOn(new Date(Date.UTC(2024, 0, 1) + n * DAY_MS))) continue;
    if (last !== null) longest = Math.max(longest, n - last);
    last = n;
  }
  if (!longest) throw new Error('its cron schedule never comes round');
  return longest;
}

// GitHub starts scheduled runs late: up to 20 hours for this repo's own.
const LATE_START_DAYS = 2;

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
    for (const line of output.split('\n')) {
      const m = line.match(/^\.github\/workflows\/([^:]+):/);
      if (m && results[m[1]] !== undefined) results[m[1]].push(line.trim());
    }
    return results;
  }
}

export async function checkScheduledWorkflowRuns(octokit, owner, repo, { dir = WORKFLOWS_DIR, now = new Date() } = {}) {
  const findings = [];
  for (const f of listWorkflowFiles(dir)) {
    const content = readFileSync(join(dir, f), 'utf8');
    if (!hasScheduleTrigger(content)) continue;
    try {
      const { data } = await octokit.actions.listWorkflowRuns({
        owner, repo, workflow_id: f, event: 'schedule', per_page: 1
      });
      const run = data.workflow_runs[0];
      if (!run) {
        findings.push({ file: f, issue: 'has a schedule trigger but has never had a scheduled run recorded' });
      } else if (run.conclusion && run.conclusion !== 'success') {
        findings.push({ file: f, issue: `last scheduled run concluded '${run.conclusion}' (${run.html_url})` });
      } else {
        const gapDays = longestScheduleGapDays(content);
        const ageDays = (now - new Date(run.created_at)) / DAY_MS;
        // Written so that a missing or unreadable date is a finding too.
        if (!(ageDays <= gapDays + LATE_START_DAYS)) {
          findings.push({ file: f, issue: `has stopped running: its last scheduled run was on ${String(run.created_at).slice(0, 10)}, and it should run at least every ${gapDays} day(s) (${run.html_url})` });
        }
      }
    } catch (e) {
      findings.push({ file: f, issue: `could not check its scheduled runs: ${e.message}` });
    }
  }
  return findings;
}

export function buildWatchdogReport({ yamlFindings, runFindings, checkedAt }) {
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
    for (const f of runFindings) lines.push(`- ❌ **${f.file}** — ${f.issue}`);
  }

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
  checkScheduledWorkflowRuns(octokit, HUB_OWNER, HUB_REPO)
    .then(async (runFindings) => {
      const body = buildWatchdogReport({ yamlFindings, runFindings, checkedAt: new Date().toISOString() });
      const result = await publishWatchdogReport(octokit, body);
      console.log(`Watchdog report ${result.action}: ${result.issueUrl}`);
      const hasFailures = Object.values(yamlFindings).some((e) => e.length > 0) || runFindings.length > 0;
      process.exitCode = hasFailures ? 1 : 0;
    })
    .catch((err) => {
      console.error('Watchdog run failed:', err);
      process.exitCode = 1;
    });
}
