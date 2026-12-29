// Real, Mothership-native deploy-drift check - reacts to gas/'s
// self-reported version marker (delivered as a `repository_dispatch`
// payload, .github/workflows/deploy-drift.yml) by comparing it against
// what git currently expects (scripts/deploy-drift-expected-marker.js),
// then opening, updating, or closing a single pinned tracking issue - same
// "update in place, reopen if a human closed it" pattern
// scripts/watchdog.js's publishWatchdogReport already uses. Ported from
// KOS's own tools/deploy-drift/check.js, simplified for a single GAS
// project (no per-project registry needed) and switched to this repo's
// own Octokit convention instead of raw fetch.
//
// The job is red only when something is wrong: the live commit isn't on
// main, the merged code was never stamped, or the report is malformed.
// Merged code that waits for the next push is the usual state between
// pushes: the issue says so, and the job stays green. A daily red mark for
// it hides the ones that mean something.
//
// The payload driving this is UNTRUSTED input the moment gas/'s
// GLOBAL_GITHUB_TOKEN could ever leak (Script Properties are plaintext to
// anyone with editor access to that project - the same exposure
// review_queue.js's own comments already discuss for other Script
// Properties) - `sha` is validated against a strict 40-hex-char pattern
// before it's used for anything, including being written into an issue
// body.
//
// Usage (as the deploy-drift.yml workflow step): node scripts/deploy-drift.js
// Reads DEPLOY_DRIFT_SHA / DEPLOY_DRIFT_REPORTED_AT from the environment.

import { Octokit } from '@octokit/rest';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { expectedDeployMarker } from './deploy-drift-expected-marker.js';
import { MARKER_FILE, MARKER_CONSTANT } from './deploy-drift-stamp.js';
import { isMainModule } from './install-hub-triggers.mjs';

const HUB_OWNER = process.env.HUB_GITHUB_OWNER || 'adamberneche-afk';
const HUB_REPO = process.env.HUB_GITHUB_REPO || 'Mothership';
const DRIFT_ISSUE_LABEL = 'mothership-deploy-drift';
const DRIFT_ISSUE_TITLE = 'Deploy drift: gas/ Apps Script backend';
const SHA_RE = /^[0-9a-f]{40}$/;

// True when `inner` is `outer`, or an ancestor of it. False for a commit git
// doesn't know, or any other git error.
export function commitContains(inner, outer, cwd = process.cwd()) {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', inner, outer], { cwd, stdio: 'ignore' });
    return true;
  } catch (e) {
    return false;
  }
}

// The commit main's own marker file names: what the next push will report.
export function committedMarker(cwd = process.cwd()) {
  const m = new RegExp(`const ${MARKER_CONSTANT} = '([0-9a-f]{40})'`).exec(readFileSync(`${cwd}/${MARKER_FILE}`, 'utf8'));
  return m ? m[1] : '';
}

// Given a self-report and ways to ask git, decides what happened. Split out
// from main() so this is testable with fakes instead of the real git.
//
//   match     what is live holds gas/'s latest merged change
//   behind    what is live is an earlier commit on main: a push is waiting
//   unstamped behind, and main's marker names a commit without the latest
//             change, so the next push would still report the old commit. A
//             later commit is fine: the stamp script writes HEAD, which is
//             often a merge or one of the hub's own log commits
//   drift     what is live isn't a commit on main
export function evaluateReport({ reportedSha, reportedAt }, {
  expectedMarkerFn = expectedDeployMarker, containsFn = commitContains, committedMarkerFn = committedMarker
} = {}) {
  if (!reportedSha || !SHA_RE.test(reportedSha)) {
    return { status: 'invalid', reason: `reported sha "${reportedSha}" is not a 40-char hex commit SHA` };
  }

  // Untrusted text that ends up in an issue body: keep only a real time, so
  // it can't carry Markdown or @mentions.
  const at = Date.parse(reportedAt);
  reportedAt = Number.isNaN(at) ? 'an unreported time' : new Date(at).toISOString();

  const expected = expectedMarkerFn();
  if (!expected.sha) {
    return { status: 'invalid', reason: "git has no commit history for gas/'s tracked files" };
  }

  const status = expected.sha === reportedSha ? 'match'
    : !containsFn(reportedSha, 'HEAD') ? 'drift'
    : containsFn(expected.sha, reportedSha) ? 'match'
    : containsFn(expected.sha, committedMarkerFn()) ? 'behind' : 'unstamped';
  return { status, expected, reportedSha, reportedAt };
}

// Whether the job goes red. Merged code that waits for a push does not.
export function jobFails(result) {
  return result.status !== 'match' && result.status !== 'behind';
}

export function buildDriftIssueBody({ status, expected, reportedSha, reportedAt }) {
  const latest = `\`${expected.sha}\` (${expected.subject}, ${expected.committedAt})`;
  const live = `- Live deployment reported: \`${reportedSha}\` as of ${reportedAt}`;
  const checked = `_Last checked: ${new Date().toISOString()}_`;
  if (status === 'behind') {
    return [
      '**gas/** has merged changes that wait for a push. Nothing is wrong with what is live: it is an earlier commit on main.',
      '', `- Latest merged change: ${latest}`, live, '',
      "The next push carries it, and this closes itself on gas/'s next daily report.",
      '', checked
    ].join('\n');
  }
  if (status === 'unstamped') {
    return [
      `**gas/** has merged changes, but \`${MARKER_FILE}\` on main names a commit from before the latest one, so a push would still report an older commit.`,
      '', `- Latest merged change: ${latest}`, live, '',
      'Run `node scripts/deploy-drift-stamp.js`, commit only that file, merge it, then push.',
      '', checked
    ].join('\n');
  }
  return [
    "**gas/** self-reported a version that isn't a commit on main.",
    '',
    `- Git expects: ${latest}`,
    live,
    '',
    'This usually means code was pushed from a branch that was never merged, or from an ' +
      'edited copy. Push main again and promote it (`clasp deploy -i <id> -V <n>` ' +
      '- see README.md\'s "Alternative: Deploy Without Vercel" section); ' +
      "this then closes itself on gas/'s next daily report.",
    '',
    checked
  ].join('\n');
}

async function findExistingDriftIssue(octokit) {
  const { data } = await octokit.issues.listForRepo({
    owner: HUB_OWNER, repo: HUB_REPO, state: 'all', labels: DRIFT_ISSUE_LABEL, per_page: 10
  });
  return data.find((issue) => issue.title === DRIFT_ISSUE_TITLE) || null;
}

// Opens/updates the pinned issue unless the report is clean; then closes it (with a resolution
// comment) if it's currently open and this report is clean. Never creates
// an issue for a clean report - gas/ having never drifted should never
// have a tracking issue at all.
export async function publishDriftStatus(octokit, result) {
  const existing = await findExistingDriftIssue(octokit);

  if (result.status !== 'match') {
    const body = buildDriftIssueBody(result);
    if (existing) {
      const wasClosed = existing.state === 'closed';
      const updateParams = { owner: HUB_OWNER, repo: HUB_REPO, issue_number: existing.number, body };
      if (wasClosed) updateParams.state = 'open';
      await octokit.issues.update(updateParams);
      return { action: wasClosed ? 'reopened' : 'updated', issueUrl: existing.html_url };
    }
    const created = await octokit.issues.create({
      owner: HUB_OWNER, repo: HUB_REPO, title: DRIFT_ISSUE_TITLE, body, labels: [DRIFT_ISSUE_LABEL]
    });
    return { action: 'created', issueUrl: created.data.html_url };
  }

  // Clean report - only act if there's an OPEN issue to close.
  if (existing && existing.state === 'open') {
    const commentBody = `Resolved: \`${result.expected.sha}\` reported as live as of ${result.reportedAt}.`;
    await octokit.issues.createComment({ owner: HUB_OWNER, repo: HUB_REPO, issue_number: existing.number, body: commentBody });
    await octokit.issues.update({ owner: HUB_OWNER, repo: HUB_REPO, issue_number: existing.number, state: 'closed' });
    return { action: 'closed', issueUrl: existing.html_url };
  }
  return { action: 'none', issueUrl: existing ? existing.html_url : null };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const report = {
    reportedSha: process.env.DEPLOY_DRIFT_SHA || '',
    reportedAt: process.env.DEPLOY_DRIFT_REPORTED_AT || new Date().toISOString()
  };
  const result = evaluateReport(report);
  console.log(JSON.stringify(result, null, 2));

  if (result.status === 'invalid') {
    console.error(`Rejected report: ${result.reason}`);
    process.exitCode = 1;
  } else {
    const octokit = new Octokit({ auth: process.env.GITHUB_TOKEN || process.env.GLOBAL_GITHUB_TOKEN });
    publishDriftStatus(octokit, result)
      .then((publishResult) => {
        console.log(`Issue ${publishResult.action}${publishResult.issueUrl ? ': ' + publishResult.issueUrl : ''}`);
        process.exitCode = jobFails(result) ? 1 : 0;
      })
      .catch((err) => {
        console.error('deploy-drift check failed:', err);
        process.exitCode = 1;
      });
  }
}
