// The hub's scheduled jobs over every spoke: three weekly, one monthly. All
// were GitHub Actions workflows until December 2026, and most failed every
// run on a stale or missing secret. Here they use the hub's own
// GLOBAL_GITHUB_TOKEN Script Property, the one the spoke poller already
// depends on.
//
//   publishWeeklyHealthReport (Mondays): one pinned issue on the hub repo,
//     updated in place, with each spoke's issues filed and decisions logged
//     over the last 7 days, and whether its scheduled workflows still run.
//   collectIssueFeedback (Saturdays): copies a thumbs-down on a hub-filed
//     issue onto its ai_decision_log.json entry, where recursive_learning.js
//     reads it.
//   pruneDecisionLogs (Sundays): moves decisions older than 90 days from
//     ai_decision_log.json to ai_decision_log_archive.json.
//   runMonthlyLearning (the 1st): starts the Recursive Learning Loop
//     (recursive_learning.js) by queuing one prompt per tenant. The answers
//     are harvested, and turned into proposal PRs, like any other.
//
// A failed read is an error, never "no activity", "no feedback" or "nothing
// to prune". One spoke's failure doesn't stop the others, but the run then
// ends by throwing, so Apps Script reports it to the owner. Only a log that
// doesn't exist yet (404) reads as empty.
//
// Each job's last run is kept in WEEKLY_JOBS_STATUS (showWeeklyJobsStatus()).
// Any job can be run by hand from the editor at any time.

const HEALTH_REPORT_ISSUE_LABEL = 'mothership-health-report';
const HEALTH_REPORT_ISSUE_TITLE = 'Mothership Health Report';
// In every report this file writes. scripts/watchdog.js looks for it, to tell
// these from the reports made before the hub ran its own weekly jobs.
const HEALTH_REPORT_MARKER = '<!-- hub-weekly-report -->';
const HEALTH_REPORT_WINDOW_DAYS = 7;
const DECISION_LOG_ARCHIVE_PATH = 'ai_decision_log_archive.json';
const DECISION_LOG_RETENTION_DAYS = 90;
// All three are in HUB_LOG_COMMIT_PATTERNS, so the poller doesn't review them.
const FEEDBACK_COMMIT_MESSAGE = 'chore: record maintainer feedback on filed issues';
const ARCHIVE_COMMIT_MESSAGE = 'chore: archive old decision-log entries';
const PRUNE_COMMIT_MESSAGE = 'chore: prune archived entries from decision log';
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

// One spoke's scheduled workflows: how many there are, and each one that
// isn't running as it should. A repo without a workflows folder has none.
function checkSpokeSchedules_(github, base64Decode, { owner, repo }, now) {
  let files;
  try {
    files = github.repos.getContent({ owner, repo, path: '.github/workflows' }).data;
  } catch (e) {
    if (e && e.status === 404) return { count: 0, found: [], hasWatchdog: false };
    throw e;
  }
  const found = [];
  let count = 0;
  let hasWatchdog = false;
  files.map((f) => f.name).filter((name) => /\.ya?ml$/.test(name)).forEach((name) => {
    const path = `.github/workflows/${name}`;
    const content = base64Decode(github.repos.getContent({ owner, repo, path }).data.content);
    if (!hasScheduleTrigger_(content)) return;
    count++;
    if (/^watchdog\./.test(name)) hasWatchdog = true;
    const run = github.actions.listWorkflowRuns({ owner, repo, workflow_id: name, event: 'schedule', per_page: 1 }).data.workflow_runs[0] || null;
    let verdict = judgeScheduledWorkflow_(content, run, now);
    if (verdict.state === 'stopped') {
      const commit = github.repos.listCommits({ owner, repo, path, per_page: 1 }).data[0];
      const workflow = github.actions.getWorkflow({ owner, repo, workflow_id: name }).data;
      verdict = judgeScheduledWorkflow_(content, run, now, { changedAt: commit && commit.commit.committer.date, workflowState: workflow.state });
    }
    if (verdict.state !== 'ok') found.push({ name, state: verdict.state, text: verdict.text });
  });
  return { count, found, hasWatchdog };
}

// A failed check is shown as one, beside the numbers that could be read.
function trySpokeSchedules_(github, base64Decode, spoke, now) {
  try {
    return checkSpokeSchedules_(github, base64Decode, spoke, now);
  } catch (e) {
    return { error: `could not check its scheduled jobs: ${e.message}` };
  }
}

function describeSchedules_(s) {
  if (s.error) return s.error;
  if (!s.count) return 'none';
  const notes = s.found.map((f) => (f.state === 'stopped' ? `**${f.name} ${f.text}**` : `${f.name}: ${f.text}`));
  if (!s.hasWatchdog) notes.push('no watchdog');
  const running = `${s.count - s.found.length} of ${s.count} running and passing`;
  return [running, ...notes].join('<br>');
}

function buildSpokeHealth_(github, base64Decode, { owner, repo }, windowStart, now) {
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
    capabilityStatus: describeSpokeActivity_(total, byOutcome),
    schedules: trySpokeSchedules_(github, base64Decode, { owner, repo }, now)
  };
}

function renderHealthReport_({ generatedAt, windowDays, spokes }) {
  const lines = [
    `# ${HEALTH_REPORT_ISSUE_TITLE}`, '',
    `Generated: ${generatedAt} · Window: last ${windowDays} days`, HEALTH_REPORT_MARKER, ''
  ];
  if (spokes.length === 0) {
    lines.push('_No spokes registered in `spokes.json` yet - nothing to report on._');
    return lines.join('\n');
  }
  lines.push('| Spoke | Issues Filed | Decisions Logged | Skip Rate | Status | Scheduled jobs |', '|---|---|---|---|---|---|');
  spokes.forEach((s) => {
    const name = `${s.owner}/${s.repo}`;
    if (s.error || s.inactive) {
      lines.push(`| ${name} | - | - | - | ${s.error ? `error: ${s.error}` : `${s.inactive} (not checked)`} | - |`);
      return;
    }
    const skipRate = s.skipRate === null ? 'n/a' : `${Math.round(s.skipRate * 100)}%`;
    lines.push(`| ${name} | ${s.issuesFiled} | ${s.entriesInWindow} | ${skipRate} | ${s.capabilityStatus} | ${describeSchedules_(s.schedules)} |`);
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
  const results = forEachActiveSpoke_(deps, (github, spoke) => buildSpokeHealth_(github, base64Decode, spoke, windowStart, now));
  const body = renderHealthReport_({ generatedAt: now.toISOString(), windowDays: HEALTH_REPORT_WINDOW_DAYS, spokes: results });
  const published = publishHealthReport_(hubGithub, config.hubOwner || DEFAULT_HUB_OWNER, config.hubRepo || DEFAULT_HUB_REPO, body);
  // The issue is edited in place, which notifies nobody, so a workflow that
  // has stopped also fails this run. One that ran and failed only shows in
  // the report: GitHub has already emailed about it.
  const problems = [];
  results.filter((r) => r.schedules).forEach(({ owner, repo, schedules }) => {
    if (schedules.error) problems.push({ owner, repo, error: schedules.error });
    else schedules.found.filter((f) => f.state === 'stopped').forEach((f) => problems.push({ owner, repo, error: `${f.name} ${f.text}` }));
  });
  return { published, results: results.concat(problems) };
}

// --- Rewriting a decision log --------------------------------------------

function writeJsonLog_(github, base64Encode, { owner, repo }, path, entries, sha, message) {
  const params = { owner, repo, path, message, content: base64Encode(JSON.stringify(entries, null, 2)) };
  if (sha) params.sha = sha;
  github.repos.createOrUpdateFileContents(params);
}

// Reads the log, asks plan(entries) what to change (null for nothing), and
// has write(change, sha) make it. A write that loses a race with a review
// logging a decision starts over from a fresh read, so that decision isn't
// lost; a failed read of the log doesn't retry, it fails the spoke. Returns
// the change made, or null.
function rewriteDecisionLog_(github, base64Decode, { owner, repo }, plan, write) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { entries, sha } = readJsonArrayLog_(github, base64Decode, owner, repo, DECISION_LOG_PATH);
    const change = plan(entries);
    if (!change) return null;
    try {
      write(change, sha);
      return change;
    } catch (e) {
      lastError = e;
    }
  }
  throw new Error(`Could not rewrite ${DECISION_LOG_PATH} in ${owner}/${repo} after 3 attempts: ${lastError.message}`);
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

// Writes only when a count changed.
function collectSpokeFeedback_(github, { base64Encode, base64Decode, now = new Date() }, spoke) {
  const { owner, repo } = spoke;
  const { data: issues } = github.issues.listForRepo({ owner, repo, state: 'all', labels: HUB_ISSUE_LABEL, per_page: 100 });
  const issuesByUrl = {};
  issues.forEach((issue) => { issuesByUrl[issue.html_url] = issue; });

  const change = rewriteDecisionLog_(github, base64Decode, spoke, (entries) => {
    const updated = entries.map((entry) => withFeedback_(entry, issuesByUrl, now));
    const count = updated.filter((entry, i) => entry !== entries[i]).length;
    return count ? { updated, count } : null;
  }, ({ updated }, sha) => writeJsonLog_(github, base64Encode, spoke, DECISION_LOG_PATH, updated, sha, FEEDBACK_COMMIT_MESSAGE));
  return { updated: change ? change.count : 0 };
}

function runIssueFeedback_(deps) {
  return { results: forEachActiveSpoke_(deps, (github, spoke) => collectSpokeFeedback_(github, deps, spoke)) };
}

// --- Pruning -------------------------------------------------------------

function decisionKey_(entry) {
  return `${entry && entry.timestamp}|${entry && entry.commitSha}|${entry && entry.mode}`;
}

// The archive is written before the log is cut, so a failure in between
// leaves an entry in both files, never in neither. Entries already archived
// are skipped, so the retry or next run that finishes the job doesn't
// archive them twice. An entry with no readable date is kept.
function pruneSpokeLog_(github, { base64Encode, base64Decode, now = new Date(), dryRun = false }, spoke) {
  const cutoff = now.getTime() - DECISION_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const isOld = (entry) => !!(entry && entry.timestamp) && new Date(entry.timestamp).getTime() < cutoff;
  const change = rewriteDecisionLog_(github, base64Decode, spoke, (entries) => {
    const old = entries.filter(isOld);
    return old.length ? { old, recent: entries.filter((entry) => !isOld(entry)) } : null;
  }, ({ old, recent }, sha) => {
    if (dryRun) return;
    const archive = readJsonArrayLog_(github, base64Decode, spoke.owner, spoke.repo, DECISION_LOG_ARCHIVE_PATH);
    const archived = new Set(archive.entries.map(decisionKey_));
    const missing = old.filter((entry) => !archived.has(decisionKey_(entry)));
    if (missing.length) {
      writeJsonLog_(github, base64Encode, spoke, DECISION_LOG_ARCHIVE_PATH, archive.entries.concat(missing), archive.sha, ARCHIVE_COMMIT_MESSAGE);
    }
    writeJsonLog_(github, base64Encode, spoke, DECISION_LOG_PATH, recent, sha, PRUNE_COMMIT_MESSAGE);
  });
  return { moved: change ? change.old.length : 0 };
}

function runPruneLogs_(deps) {
  return { results: forEachActiveSpoke_(deps, (github, spoke) => pruneSpokeLog_(github, deps, spoke)) };
}

// --- Monthly learning ----------------------------------------------------

// Queues the learning prompts for the active spokes. A spoke that can't be
// read is left out of its prompt and reported as an error. Running it again
// queues every tenant again.
function runLearning_(deps) {
  const { hubGithub, base64Decode, config = {}, spokesOverride } = deps;
  const hubOwner = config.hubOwner || DEFAULT_HUB_OWNER;
  const hubRepo = config.hubRepo || DEFAULT_HUB_REPO;
  const spokes = (spokesOverride || readJsonArrayFromHub_(hubGithub, base64Decode, hubOwner, hubRepo, SPOKES_REGISTRY_PATH))
    .filter((s) => s && s.owner && s.repo && (!s.status || s.status === 'active'));
  if (!spokes.length) return { results: [] };

  const { body } = runRecursiveLearning_({}, Object.assign({}, deps, { spokesOverride: spokes }));
  if (body.status === 'Skipped') throw new Error(body.reason);
  const results = body.results.map((r) => (r.status === 'Queued' ? { tenantId: r.tenantId, queued: true } : { tenantId: r.tenantId, error: r.reason }))
    // Read for its tenant and again for the shared pool, but named once.
    .concat(body.unread.filter((u, i, all) => all.findIndex((v) => v.owner === u.owner && v.repo === u.repo) === i));
  return { results, sharedPool: body.sharedPoolResult.status };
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
    if (failed.length) record.error = failed.map((r) => `${r.tenantId || `${r.owner}/${r.repo}`}: ${r.error}`).join('; ');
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
// of the decision logs, and a harvest skipped here runs again in 30 minutes.
// Not the script lock, which would make a poll skip for 6 hours. A busy
// lock is an error, because the next run is at least a week away.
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
function pruneDecisionLogs(e) { requireTriggerOrOwner_(e); return runWeeklyJobLocked_('pruneLogs', runPruneLogs_); }
function runMonthlyLearning(e) { requireTriggerOrOwner_(e); return runWeeklyJobLocked_('learning', runLearning_); }

// How many entries pruning would move per spoke. Writes nothing.
function previewPruneDecisionLogs() {
  requireOwner_();
  const { results } = runPruneLogs_(Object.assign(buildHubDeps_(), { dryRun: true }));
  Logger.log(`[WeeklyJobs] Pruning would move: ${JSON.stringify(results)}`);
  return results;
}

// What each job's last run did - run from the editor's function picker.
function showWeeklyJobsStatus() {
  requireOwner_();
  const status = readWeeklyJobsStatus_(PropertiesService.getScriptProperties());
  Logger.log(Object.keys(status).length ? JSON.stringify(status) : '[WeeklyJobs] No job has run yet.');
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
  if (existing.indexOf('pruneDecisionLogs') === -1) {
    ScriptApp.newTrigger('pruneDecisionLogs').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(6).create();
    installed.push('pruneDecisionLogs (Sundays, 06:00)');
  }
  if (existing.indexOf('runMonthlyLearning') === -1) {
    ScriptApp.newTrigger('runMonthlyLearning').timeBased().onMonthDay(1).atHour(4).create();
    installed.push('runMonthlyLearning (the 1st, 04:00)');
  }
  Logger.log(installed.length ? `[WeeklyJobs] Installed: ${installed.join(', ')}.` : '[WeeklyJobs] All four triggers already installed.');
  return installed;
}
