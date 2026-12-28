// The hub's two weekly jobs over every spoke. Both were GitHub Actions
// workflows until 2026-12-28 and failed for months on a stale copy of the
// GitHub token. Here they use the hub's own GLOBAL_GITHUB_TOKEN Script
// Property, the one the spoke poller already depends on.
//
//   publishWeeklyHealthReport (Mondays): one pinned issue on the hub repo,
//     updated in place, with each spoke's issues filed and decisions logged
//     over the last 7 days.
//   collectIssueFeedback (Saturdays): copies a thumbs-down on a hub-filed
//     issue onto its ai_decision_log.json entry, where recursive_learning.js
//     reads it.
//
// A failed read is an error, never "no activity" or "no feedback". One
// spoke's failure doesn't stop the others, but the run then ends by
// throwing, so Apps Script reports it to the owner. Only a decision log
// that doesn't exist yet (404) reads as empty.
//
// Each job's last run is kept in WEEKLY_JOBS_STATUS (showWeeklyJobsStatus()).
// Either job can be run by hand from the editor at any time.

const HEALTH_REPORT_ISSUE_LABEL = 'mothership-health-report';
const HEALTH_REPORT_ISSUE_TITLE = 'Mothership Health Report';
const HEALTH_REPORT_WINDOW_DAYS = 7;
// Listed in HUB_LOG_COMMIT_PATTERNS, so the poller doesn't review it.
const FEEDBACK_COMMIT_MESSAGE = 'chore: record maintainer feedback on filed issues';
const WEEKLY_JOBS_STATUS_KEY = 'WEEKLY_JOBS_STATUS';

// Runs perSpoke(github, spoke) for each active spoke, with that spoke's own
// tenant credential. Returns one { owner, repo, ... } per spoke, carrying
// `inactive` or `error` where there is no result. Throws if either registry
// can't be read.
function forEachActiveSpoke_(deps, perSpoke) {
  const { githubFactory, hubGithub, base64Decode, config = {}, spokesOverride, tenantsOverride } = deps;
  const hubOwner = config.hubOwner || DEFAULT_HUB_OWNER;
  const hubRepo = config.hubRepo || DEFAULT_HUB_REPO;
  const spokes = spokesOverride || readJsonArrayFromHub_(hubGithub, base64Decode, hubOwner, hubRepo, SPOKES_REGISTRY_PATH);
  const tenants = tenantsOverride || readJsonArrayFromHub_(hubGithub, base64Decode, hubOwner, hubRepo, TENANTS_REGISTRY_PATH);

  return spokes.filter((s) => s && s.owner && s.repo).map((spoke) => {
    const { owner, repo } = spoke;
    if (spoke.status && spoke.status !== 'active') return { owner, repo, inactive: spoke.status };
    try {
      const { github } = resolveTenantAndGithub_(owner, repo, {
        githubFactory, hubGithub, base64Decode, config, hubOwner, hubRepo,
        spokesOverride: spokes, tenantsOverride: tenants
      });
      return Object.assign({ owner, repo }, perSpoke(github, spoke));
    } catch (e) {
      return { owner, repo, error: e.message };
    }
  });
}

// --- Health report -------------------------------------------------------

function countHubIssuesSince_(github, owner, repo, windowStart) {
  const { data } = github.issues.listForRepo({
    owner, repo, state: 'all', labels: HUB_ISSUE_LABEL, sort: 'created', direction: 'desc', per_page: 100
  });
  return data.filter((issue) => new Date(issue.created_at) >= windowStart).length;
}

// Live/dry-run is inferred from what the spoke's log shows, not from
// DRY_RUN_MODE: it says what happened, not what is configured.
function describeSpokeActivity_(total, byOutcome) {
  if (total === 0) return 'no decisions logged this window (no new commits, or reviews are not running)';
  if (byOutcome.created) return 'live (created at least one issue this window)';
  if (byOutcome.dry_run_would_create) return 'dry-run (reported findings, filed nothing)';
  return 'active, no real findings this window';
}

function buildSpokeHealth_(github, base64Decode, { owner, repo }, windowStart) {
  const issuesFiled = countHubIssuesSince_(github, owner, repo, windowStart);
  const { entries } = readJsonArrayLog_(github, base64Decode, owner, repo, DECISION_LOG_PATH);
  const recent = entries.filter((e) => e && e.timestamp && new Date(e.timestamp) >= windowStart);
  const byOutcome = {};
  recent.forEach((e) => {
    const outcome = e.outcome || 'unknown';
    byOutcome[outcome] = (byOutcome[outcome] || 0) + 1;
  });
  const total = recent.length;
  return {
    issuesFiled,
    entriesInWindow: total,
    byOutcome,
    skipRate: total > 0 ? 1 - (byOutcome.created || 0) / total : null,
    capabilityStatus: describeSpokeActivity_(total, byOutcome)
  };
}

function renderHealthReport_({ generatedAt, windowDays, spokes }) {
  const lines = [
    `# ${HEALTH_REPORT_ISSUE_TITLE}`, '',
    `Generated: ${generatedAt} · Window: last ${windowDays} days`, ''
  ];
  if (spokes.length === 0) {
    lines.push('_No spokes registered in `spokes.json` yet - nothing to report on._');
    return lines.join('\n');
  }
  lines.push('| Spoke | Issues Filed | Decisions Logged | Skip Rate | Status |', '|---|---|---|---|---|');
  spokes.forEach((s) => {
    const name = `${s.owner}/${s.repo}`;
    if (s.error || s.inactive) {
      lines.push(`| ${name} | - | - | - | ${s.error ? `error: ${s.error}` : `${s.inactive} (not checked)`} |`);
      return;
    }
    const skipRate = s.skipRate === null ? 'n/a' : `${Math.round(s.skipRate * 100)}%`;
    lines.push(`| ${name} | ${s.issuesFiled} | ${s.entriesInWindow} | ${skipRate} | ${s.capabilityStatus} |`);
  });
  lines.push('', '<details><summary>Outcome breakdown per spoke</summary>', '');
  spokes.filter((s) => !s.error && !s.inactive)
    .forEach((s) => lines.push(`- **${s.owner}/${s.repo}**: ${JSON.stringify(s.byOutcome)}`));
  lines.push('', '</details>');
  return lines.join('\n');
}

// Updates the one report issue in place, never a new one per run. A closed
// report is reopened: otherwise later runs would rewrite it unseen.
function publishHealthReport_(hubGithub, hubOwner, hubRepo, body) {
  const { data } = hubGithub.issues.listForRepo({
    owner: hubOwner, repo: hubRepo, state: 'all', labels: HEALTH_REPORT_ISSUE_LABEL, per_page: 10
  });
  const existing = data.find((issue) => issue.title === HEALTH_REPORT_ISSUE_TITLE);
  if (!existing) {
    const created = hubGithub.issues.create({
      owner: hubOwner, repo: hubRepo, title: HEALTH_REPORT_ISSUE_TITLE, body, labels: [HEALTH_REPORT_ISSUE_LABEL]
    });
    return { action: 'created', issueUrl: created.data.html_url };
  }
  const params = { owner: hubOwner, repo: hubRepo, issue_number: existing.number, body };
  const wasClosed = existing.state === 'closed';
  if (wasClosed) params.state = 'open';
  hubGithub.issues.update(params);
  return { action: wasClosed ? 'reopened' : 'updated', issueUrl: existing.html_url };
}

function runHealthReport_(deps) {
  const { hubGithub, base64Decode, config = {}, now = new Date() } = deps;
  const windowStart = new Date(now.getTime() - HEALTH_REPORT_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const results = forEachActiveSpoke_(deps, (github, spoke) => buildSpokeHealth_(github, base64Decode, spoke, windowStart));
  const body = renderHealthReport_({ generatedAt: now.toISOString(), windowDays: HEALTH_REPORT_WINDOW_DAYS, spokes: results });
  const published = publishHealthReport_(hubGithub, config.hubOwner || DEFAULT_HUB_OWNER, config.hubRepo || DEFAULT_HUB_REPO, body);
  return { published, results };
}

// --- Issue feedback ------------------------------------------------------

// The entry with its issue's reaction counts, or the same object if there
// is nothing new. Only a thumbs-down is recorded: a thumbs-up alone is
// nothing the system has to act on.
function withFeedback_(entry, issuesByUrl, now) {
  const issue = entry && entry.issueUrl ? issuesByUrl[entry.issueUrl] : null;
  if (!issue) return entry;
  const reactions = issue.reactions || {};
  const thumbsUp = reactions['+1'] || 0;
  const thumbsDown = reactions['-1'] || 0;
  if (thumbsDown === 0) return entry;
  const seen = entry.feedback;
  if (seen && seen.thumbsUp === thumbsUp && seen.thumbsDown === thumbsDown) return entry;
  return Object.assign({}, entry, { feedback: { thumbsUp, thumbsDown, checkedAt: now.toISOString() } });
}

// Writes only when a count changed. A write that loses a race with a review
// logging a decision starts over from a fresh read; a failed read doesn't
// retry, it fails the spoke.
function collectSpokeFeedback_(github, { base64Encode, base64Decode, now = new Date() }, { owner, repo }) {
  const { data: issues } = github.issues.listForRepo({ owner, repo, state: 'all', labels: HUB_ISSUE_LABEL, per_page: 100 });
  const issuesByUrl = {};
  issues.forEach((issue) => { issuesByUrl[issue.html_url] = issue; });

  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { entries, sha } = readJsonArrayLog_(github, base64Decode, owner, repo, DECISION_LOG_PATH);
    const updated = entries.map((entry) => withFeedback_(entry, issuesByUrl, now));
    const changed = updated.filter((entry, i) => entry !== entries[i]).length;
    if (changed === 0) return { updated: 0 };
    try {
      github.repos.createOrUpdateFileContents({
        owner, repo, path: DECISION_LOG_PATH, message: FEEDBACK_COMMIT_MESSAGE,
        content: base64Encode(JSON.stringify(updated, null, 2)), sha
      });
      return { updated: changed };
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`Could not write ${DECISION_LOG_PATH} in ${owner}/${repo} after 3 attempts: ${lastError.message}`);
}

function runIssueFeedback_(deps) {
  return { results: forEachActiveSpoke_(deps, (github, spoke) => collectSpokeFeedback_(github, deps, spoke)) };
}

// --- Running them --------------------------------------------------------

// An unreadable value counts as no earlier runs; it is only a display.
function readWeeklyJobsStatus_(props) {
  try {
    return JSON.parse(props.getProperty(WEEKLY_JOBS_STATUS_KEY)) || {};
  } catch (e) {
    return {};
  }
}

// Records what the job did, then throws if any part of it failed.
function runWeeklyJob_(name, job, deps) {
  const record = { at: (deps.now || new Date()).toISOString() };
  try {
    Object.assign(record, job(deps));
    const failed = record.results.filter((r) => r.error);
    if (failed.length) record.error = failed.map((r) => `${r.owner}/${r.repo}: ${r.error}`).join('; ');
  } catch (e) {
    record.error = e.message;
  }
  const status = readWeeklyJobsStatus_(deps.props);
  status[name] = record;
  deps.props.setProperty(WEEKLY_JOBS_STATUS_KEY, JSON.stringify(status));
  Logger.log(`[WeeklyJobs] ${name}: ${JSON.stringify(record)}`);
  if (record.error) throw new Error(`${name} failed: ${record.error}`);
  return record;
}

// The user lock, which harvesting also takes: harvest is the other writer
// of the decision logs, and a harvest skipped here runs again in 5 minutes.
// Not the script lock, which would make a poll skip for 6 hours. A busy
// lock is an error, because the next run is a week away.
function runWeeklyJobLocked_(name, job) {
  const lock = LockService.getUserLock();
  if (!lock.tryLock(120000)) throw new Error(`${name} did not run: another hub job held the lock for 2 minutes. Run it again from the editor.`);
  try {
    return runWeeklyJob_(name, job, buildHubDeps_());
  } finally {
    lock.releaseLock();
  }
}

function publishWeeklyHealthReport(e) { requireTriggerOrOwner_(e); return runWeeklyJobLocked_('healthReport', runHealthReport_); }
function collectIssueFeedback(e) { requireTriggerOrOwner_(e); return runWeeklyJobLocked_('issueFeedback', runIssueFeedback_); }

// What each job's last run did - run from the editor's function picker.
function showWeeklyJobsStatus() {
  requireOwner_();
  const status = readWeeklyJobsStatus_(PropertiesService.getScriptProperties());
  Logger.log(Object.keys(status).length ? JSON.stringify(status) : '[WeeklyJobs] Neither job has run yet.');
  return status;
}

// Run once from the editor, or let a deploy's install-triggers call do it.
// Idempotent by handler name, like the other installers. Times are in the
// script's time zone.
function installWeeklyJobTriggers() {
  requireOwner_();
  return installWeeklyJobTriggers_();
}

function installWeeklyJobTriggers_() {
  const existing = ScriptApp.getProjectTriggers().map((t) => t.getHandlerFunction());
  const installed = [];
  if (existing.indexOf('publishWeeklyHealthReport') === -1) {
    ScriptApp.newTrigger('publishWeeklyHealthReport').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY).atHour(6).create();
    installed.push('publishWeeklyHealthReport (Mondays, 06:00)');
  }
  if (existing.indexOf('collectIssueFeedback') === -1) {
    ScriptApp.newTrigger('collectIssueFeedback').timeBased().onWeekDay(ScriptApp.WeekDay.SATURDAY).atHour(6).create();
    installed.push('collectIssueFeedback (Saturdays, 06:00)');
  }
  Logger.log(installed.length ? `[WeeklyJobs] Installed: ${installed.join(', ')}.` : '[WeeklyJobs] Both triggers already installed.');
  return installed;
}
