// Apps Script port of api/autonomous_agent.js. Same decision logic, ported
// to run on a platform with no npm, no Node `fetch`, no filesystem, and no
// async I/O for UrlFetchApp (it blocks synchronously) - see the three
// platform differences called out inline below. Everything else is
// unchanged: same validation discipline, same dry-run/rate-cap rails, same
// decision-log dedup and memory, same multi-tenancy data model as the
// Vercel twin (see api/autonomous_agent.js's own header comment).
//
// Platform differences from api/autonomous_agent.js:
//   1. No @octokit/rest - `makeGithubClient` (see github.js) replaces
//      `octokit`/`octokitFactory` with the same method shapes, built on a
//      raw REST client instead of a library. `githubFactory(token)` here is
//      just `(token) => makeGithubClient(httpFetch, token)`.
//   2. No Node `fetch`/Promises - everything here is a plain synchronous
//      function, matching UrlFetchApp.fetch's real (blocking) execution
//      model.
//   3. No local filesystem - a Vercel deployment bundles this repo's own
//      universal_lessons.md/north_star_framework.md/hub_lessons.md AND
//      spokes.json/tenants.json alongside the function and reads them
//      straight off disk; an Apps Script project only contains script
//      files. All five are fetched from the hub repo itself via
//      `hubGithub.repos.getContent` instead - always the current committed
//      content, no redeploy needed to pick up an edit (an improvement, not
//      just a workaround).
//   4. No direct AI API call at all - unlike api/autonomous_agent.js (and
//      this file's own earlier version), the actual inference step is a
//      human-built Google Workspace Studio Flow using its own native "Ask
//      Gemini" step, not a `chat/completions` HTTP call. See
//      review_queue.js's header comment for the full why (this deployment
//      target has GCP disabled account-wide, so no AI API key can even be
//      issued) and the exact hand-off mechanics. processRequest_() below
//      does everything through the quota gate exactly as before, then
//      enqueues instead of calling an AI endpoint; finalizeReviewResult_()
//      is the rest of the original logic (validation, dry-run/rate-cap,
//      decision-log, issue creation), now run by harvestReviewResults_()
//      once a Flow has actually answered.

// The same helpers as api/autonomous_agent.js, kept identical by a test.
// --- fitting the prompt ---
// A model says "nothing found" just as calmly about code it was never shown,
// so the diff gets most of the prompt. The whole prompt stays under a sheet
// cell's documented 50,000 characters, because the queue keeps it in one.
const MAX_PROMPT_CHARS = 49000;
// The diff's share even if the hub's own standards files grow large.
const MIN_DIFF_CHARS = 12000;
// Below this, a file is named as left out instead of shown as a scrap.
const MIN_FILE_CHARS = 1500;
const MAX_LOCAL_LESSONS_CHARS = 8000;

const DOC_LIKE_EXTENSIONS = new Set(['.md', '.json', '.yml', '.yaml', '.txt']);

function isDocLikeFile(filename) {
  const idx = filename.lastIndexOf('.');
  return idx !== -1 && DOC_LIKE_EXTENSIONS.has(filename.slice(idx).toLowerCase());
}

// Cut at the end of a line: half a line reads as broken code, and was once
// reported as a bug ("return o" for "return out").
function cutAtLine(text, max) {
  const end = text.lastIndexOf('\n', max);
  return text.slice(0, end > 0 ? end : max);
}

// The diff text for `budget` characters. Code goes before docs and config. In
// each group small files go in whole and the rest share what is left equally,
// so one huge file can't push out the others. What is cut or left out is said.
function fitPatches(files, budget) {
  const NOTE_ROOM = 600;
  let left = budget - NOTE_ROOM;
  const shown = new Map();
  const code = files.filter((f) => !isDocLikeFile(f.filename));
  const docs = files.filter((f) => isDocLikeFile(f.filename));
  [code, docs].forEach((group) => {
    const bySize = group.slice().sort((a, b) => a.patch.length - b.patch.length);
    bySize.forEach((f, i) => {
      const head = `--- ${f.filename} (${f.status}) ---\n`;
      const sharing = Math.max(1, Math.min(bySize.length - i, Math.floor(left / MIN_FILE_CHARS)));
      const share = Math.floor(left / sharing) - 2; // the blank line between files
      let piece = head + f.patch;
      if (piece.length > share) {
        if (share < MIN_FILE_CHARS - 2) return;
        const note = `\n[... the rest of ${f.filename} is cut ...]`;
        piece = head + cutAtLine(f.patch, share - head.length - note.length) + note;
      }
      shown.set(f, piece);
      left -= piece.length + 2;
    });
  });
  const pieces = code.concat(docs).filter((f) => shown.has(f)).map((f) => shown.get(f));
  const omitted = files.filter((f) => !shown.has(f)).map((f) => f.filename);
  if (omitted.length) {
    const names = `${omitted.slice(0, 10).join(', ')}${omitted.length > 10 ? ', ...' : ''}`;
    pieces.push(`[... ${omitted.length} file(s) omitted for space: ${names.slice(0, NOTE_ROOM - 60)} ...]`);
  }
  return pieces.join('\n\n');
}

// A lessons file grows at its end, so the newest entries are kept.
function newestLessons(text) {
  if (text.length <= MAX_LOCAL_LESSONS_CHARS) return text;
  const tail = text.slice(-MAX_LOCAL_LESSONS_CHARS);
  return '[... older entries left out ...]\n' + tail.slice(tail.indexOf('\n') + 1);
}
// --- end of fitting the prompt ---

const BOT_AUTHOR_LOGINS = new Set(['github-actions[bot]', 'dependabot[bot]']);
const EXCLUDED_DIFF_PATH_PREFIXES = ['exports/'];

const HUB_ISSUE_LABEL = 'cto-hub-auto';
const DECISION_LOG_PATH = 'ai_decision_log.json';
const DECISION_LOG_MAX_ENTRIES = 500;
const PRIOR_DECISIONS_CONTEXT_COUNT = 5;
const USAGE_LOG_MAX_ENTRIES = 5000;

// DEFAULT_HUB_OWNER/DEFAULT_HUB_REPO/SPOKES_REGISTRY_PATH/
// TENANTS_REGISTRY_PATH/DEFAULT_TENANT_ID all live in constants.js, shared
// with recursive_learning.js - Apps Script has one global scope per
// project, so declaring the same const in two files here would be a real
// SyntaxError, not just an unused duplicate.

const MODE_INSTRUCTIONS = {
  debug: 'Review the RECENT CODE CHANGES below for bugs, unsafe patterns, and code quality issues actually present in this diff. Only report something you can point to directly in the diff text.',
  hunt: "Review the RECENT CODE CHANGES below for silent logic errors - places where the code runs without crashing but produces a wrong result. You cannot execute code or run tests; base findings only on what's visible in the diff text.",
  refactor: 'Review the RECENT CODE CHANGES below for opportunities to simplify complex logic, remove redundancy, or improve maintainability. Only report something you can point to directly in the diff text.'
};

// --- Multi-tenancy: data model + credential resolution -----------------
// Same design/rationale as api/autonomous_agent.js's own header comment -
// architecture/data-model only this pass, no real secrets store, no real
// payment processor. Ported here so the same tenant isolation guarantee
// holds regardless of which backend a given deployment uses.

// A registry the hub can't read is an error, never an empty list: an empty
// spokes.json would make a poll check no spoke at all and record a clean
// run, and an empty tenants.json would resolve every spoke to no tenant.
function readJsonArrayFromHub_(hubGithub, base64Decode, hubOwner, hubRepo, path) {
  let data;
  try {
    ({ data } = hubGithub.repos.getContent({ owner: hubOwner, repo: hubRepo, path }));
  } catch (e) {
    throw new Error(`Could not read ${path} from ${hubOwner}/${hubRepo}: ${e.message}`);
  }
  return parseJsonArray_(base64Decode(data.content), `${hubOwner}/${hubRepo}/${path}`);
}

// The text of a JSON file that must hold an array, or an error naming it.
function parseJsonArray_(text, where) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error(`${where} is not valid JSON (${e.message}); refusing to read it as empty`);
  }
  if (!Array.isArray(parsed)) throw new Error(`${where} is not a JSON array; refusing to read it as empty`);
  return parsed;
}

// A JSON-array log in a repo: a file that doesn't exist yet (404) is an
// empty log; any other failure, or a file that doesn't parse, is an error,
// so an append never writes a fresh one-entry array over a log it couldn't
// read.
function readJsonArrayLog_(github, base64Decode, owner, repo, path) {
  let data;
  try {
    ({ data } = github.repos.getContent({ owner, repo, path }));
  } catch (e) {
    if (e && e.status === 404) return { entries: [], sha: null };
    throw new Error(`Could not read ${path} in ${owner}/${repo}: ${e.message}`);
  }
  return { entries: parseJsonArray_(base64Decode(data.content), `${owner}/${repo}/${path}`), sha: data.sha };
}

// Returns null, not DEFAULT_TENANT_ID, for an owner/repo that isn't one of
// this hub's registered spokes. Used to fall back to the "default" tenant
// for ANYTHING unmatched - a deliberate backward-compatibility choice from
// before this hub had a live, publicly-reachable deployment, not a security
// feature. Once the gas/ deployment went live with "Anyone" access, that
// same fallback meant any caller on the internet could name an arbitrary
// owner/repo and have this hub fetch it with GLOBAL_GITHUB_TOKEN - see
// processRequest_()'s own tenant-resolution comment for the caller-facing
// half of this fix. Returning null here lets processRequest_() reject an
// unmatched spoke outright instead of silently treating it as "default".
function resolveTenantIdForSpoke(owner, repo, spokes) {
  const match = spokes.find(s => s && s.owner === owner && s.repo === repo);
  return match ? match.tenantId : null;
}

function findTenant(tenantId, tenants) {
  return tenants.find(t => t && t.tenantId === tenantId) || null;
}

// Same env:/kv: scheme as api/autonomous_agent.js's resolveSecretRef -
// env: reads a Script Property (Apps Script's equivalent of an env var);
// kv: is a real dynamic-secrets-store pointer that doesn't exist yet - see
// that file's TODO, which applies here identically.
function resolveSecretRef(ref, scriptProperties) {
  if (!ref || typeof ref !== 'string') return null;
  if (ref.startsWith('env:')) return scriptProperties.getProperty(ref.slice(4)) || null;
  if (ref.startsWith('kv:')) return null; // TODO: wire to a real secrets store
  return null;
}

// The hub commits its own logs (appendDecisionLogEntry, recordUsageEvent,
// the weekly jobs in gas/weekly_jobs.js)
// with the owner's token, so they carry no bot author. Reviewing one writes
// another, and it hides the real commit beneath it. These are exactly the
// messages those functions write; anything else, such as the same words
// with a "(#12)" or a body, is a real commit.
const HUB_LOG_COMMIT_PATTERNS = [
  /^chore: log [a-z]+ decision \([a-z_]+\)$/,
  /^chore: record [a-z_]+ usage for tenant [\w-]+$/,
  /^chore: record maintainer feedback on filed issues$/,
  /^chore: (archive old decision-log entries|prune archived entries from decision log)$/
];
// Every review adds a commit to the hub's repo, so a quiet month can bury
// its last real commit under hundreds of them.
const COMMIT_SEARCH_PAGE_SIZE = 100;
const COMMIT_SEARCH_MAX_PAGES = 30;

function isHubLogCommit_(commit) {
  const message = commit && commit.commit && commit.commit.message;
  return typeof message === 'string' && HUB_LOG_COMMIT_PATTERNS.some(p => p.test(message));
}

// The sha of the newest commit the hub didn't write itself, or null when the
// repo has none. Throws rather than guess if the search limit is reached.
function findNewestRealCommitSha_(github, owner, repo) {
  for (let page = 1; page <= COMMIT_SEARCH_MAX_PAGES; page++) {
    const { data: commits } = github.repos.listCommits({ owner, repo, per_page: COMMIT_SEARCH_PAGE_SIZE, page });
    const real = commits.find(c => !isHubLogCommit_(c));
    if (real) return real.sha;
    if (commits.length < COMMIT_SEARCH_PAGE_SIZE) return null;
  }
  throw new Error(`No commit but the hub's own logs in the last ${COMMIT_SEARCH_MAX_PAGES * COMMIT_SEARCH_PAGE_SIZE} of ${owner}/${repo}`);
}

function countHubIssuesCreatedTodayUTC(github, owner, repo) {
  const { data } = github.issues.listForRepo({
    owner, repo, state: 'all', labels: HUB_ISSUE_LABEL,
    sort: 'created', direction: 'desc', per_page: 100
  });
  const startOfDayUTC = new Date();
  startOfDayUTC.setUTCHours(0, 0, 0, 0);
  let count = 0;
  for (const issue of data) {
    if (new Date(issue.created_at) < startOfDayUTC) break;
    count++;
  }
  return count;
}

function readDecisionLog(github, base64Decode, owner, repo) {
  return readJsonArrayLog_(github, base64Decode, owner, repo, DECISION_LOG_PATH);
}

function appendDecisionLogEntry(github, base64Encode, base64Decode, owner, repo, entry) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { entries, sha } = readDecisionLog(github, base64Decode, owner, repo);
      const updated = [...entries, entry].slice(-DECISION_LOG_MAX_ENTRIES);
      const content = base64Encode(JSON.stringify(updated, null, 2));
      const params = {
        owner, repo, path: DECISION_LOG_PATH,
        message: `chore: log ${entry.mode} decision (${entry.outcome})`,
        content
      };
      if (sha) params.sha = sha;
      github.repos.createOrUpdateFileContents(params);
      return;
    } catch (e) {
      // Retry with a fresh sha on the next attempt (a 409 from a write that
      // raced another); after the last one, say so. The log is what dedup
      // reads, so a lost entry has to be visible, not swallowed.
      lastError = e;
    }
  }
  throw new Error(`Could not write ${DECISION_LOG_PATH} in ${owner}/${repo} after 3 attempts: ${lastError && lastError.message}`);
}

function makeLogEntry({ mode, commitSha, outcome, issueUrl = null, summary = null }) {
  return { timestamp: new Date().toISOString(), mode, commitSha, outcome, issueUrl, summary };
}

function safeGetHubFile(hubGithub, base64Decode, hubOwner, hubRepo, path) {
  try {
    const { data } = hubGithub.repos.getContent({ owner: hubOwner, repo: hubRepo, path });
    return base64Decode(data.content);
  } catch (e) {
    return '';
  }
}

// --- Usage metering (hooks only) - see api/autonomous_agent.js's own
// header comment for the full rationale; same shape, ported.
function usageLogPath(tenantId) {
  return `usage/${tenantId}.json`;
}

// Same rule as the decision log: missing is empty, unreadable is an error.
// It matters twice here: the quota gate counts this log, so an unreadable
// one read as empty would lift the quota, and an append would overwrite it.
function readUsageLog(hubGithub, base64Decode, hubOwner, hubRepo, tenantId) {
  return readJsonArrayLog_(hubGithub, base64Decode, hubOwner, hubRepo, usageLogPath(tenantId));
}

function recordUsageEvent(hubGithub, base64Encode, base64Decode, hubOwner, hubRepo, event) {
  if (!hubGithub) return;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { entries, sha } = readUsageLog(hubGithub, base64Decode, hubOwner, hubRepo, event.tenantId);
      const updated = [...entries, event].slice(-USAGE_LOG_MAX_ENTRIES);
      const content = base64Encode(JSON.stringify(updated, null, 2));
      const params = {
        owner: hubOwner, repo: hubRepo, path: usageLogPath(event.tenantId),
        message: `chore: record ${event.eventType} usage for tenant ${event.tenantId}`,
        content
      };
      if (sha) params.sha = sha;
      hubGithub.repos.createOrUpdateFileContents(params);
      return;
    } catch (e) {
      lastError = e;
    }
  }
  // Metering stays best-effort: a review that ran is not undone because its
  // usage record couldn't be written. But the failure is reported, and an
  // unreadable log is never overwritten (readUsageLog throws first).
  console.error(`[Usage] Could not record ${event.eventType} for tenant ${event.tenantId} after 3 attempts: ${lastError && lastError.message}`);
}

function countReviewsThisMonth(hubGithub, base64Decode, hubOwner, hubRepo, tenantId, now) {
  const { entries } = readUsageLog(hubGithub, base64Decode, hubOwner, hubRepo, tenantId);
  const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return entries.filter(e => e && e.eventType === 'review_run' && new Date(e.timestamp) >= monthStart).length;
}

// Shared by both halves of the split this file now has: processRequest_()
// (enqueue time - needs a github client scoped to the right tenant/spoke
// credential to fetch context/diff) and finalizeReviewResult_() (harvest
// time - needs the SAME resolution again, re-derived fresh rather than
// persisted, so a tenant/credential/DRY_RUN_MODE change between enqueue
// and harvest is honored using current config, not a stale snapshot from
// whenever the row was queued - and so a resolved credential is never
// written into the queue spreadsheet at all).
function resolveTenantAndGithub_(owner, repo, {
  githubFactory, hubGithub, base64Decode, config, hubOwner, hubRepo,
  spokesOverride, tenantsOverride, dryRunOverride
}) {
  const spokes = spokesOverride || readJsonArrayFromHub_(hubGithub, base64Decode, hubOwner, hubRepo, SPOKES_REGISTRY_PATH);
  const tenants = tenantsOverride || readJsonArrayFromHub_(hubGithub, base64Decode, hubOwner, hubRepo, TENANTS_REGISTRY_PATH);
  const tenantId = resolveTenantIdForSpoke(owner, repo, spokes);
  const tenant = findTenant(tenantId, tenants);

  const spokeToken = (tenant && resolveSecretRef(tenant.githubCredentialRef, config.scriptProperties)) || config.globalGithubToken;
  const github = githubFactory(spokeToken);

  const dryRun = dryRunOverride !== undefined
    ? dryRunOverride
    : config.dryRunMode !== 'false';

  return { github, tenantId, tenant, dryRun };
}

// The actual decision logic, factored out of the Apps Script entry point
// (Code.js) so it can be driven by a local test harness with fakes instead
// of hitting GitHub and the AI API for real - same testability the Vercel
// version had via { octokitFactory, hubOctokit, fetchImpl }.
//
// Plain global function, not an ES module export - see github.js's header
// comment for why. `githubFactory(token)` replaces a single injected
// `github` client (decision #1: each tenant's own credential, not one
// shared token) - real call site: `(token) => makeGithubClient(UrlFetchApp.fetch, token)`.
// `hubGithub` is a SEPARATE, already-constructed client scoped to the hub's
// own repo/token - see api/autonomous_agent.js's header comment for why a
// tenant's own credential can't be reused for usage-log/registry reads.
function processRequest_(reqBody, {
  githubFactory,
  hubGithub,
  base64Encode,
  base64Decode,
  config = {},
  dryRunOverride,
  now,
  spokesOverride,
  tenantsOverride,
  reviewQueueSheet,
  latestCommitShaOverride // the poller's, so both review the commit it found
} = {}) {
  const { owner, repo, mode, callerKey } = reqBody || {};

  if (!owner || !repo || !mode) {
    return { httpStatus: 400, body: { error: 'owner, repo, and mode are required' } };
  }

  const taskInstruction = MODE_INSTRUCTIONS[mode];
  if (!taskInstruction) {
    return { httpStatus: 400, body: { error: `Unknown mode: ${mode}` } };
  }

  const hubOwner = config.hubOwner || DEFAULT_HUB_OWNER;
  const hubRepo = config.hubRepo || DEFAULT_HUB_REPO;
  const effectiveNow = now || new Date();

  // TENANT RESOLUTION + CALLER AUTHENTICATION - same rules/rationale as
  // api/autonomous_agent.js's identical block. spokesOverride/tenantsOverride
  // let tests inject a registry instead of a real hub fetch. Caller-key
  // auth happens once, here, at enqueue time - a queued row was already
  // authenticated when it was written, so finalizeReviewResult_() at
  // harvest time never re-checks it (see resolveTenantAndGithub_'s own
  // comment for what IS re-derived at harvest time, and why).
  const { github, tenantId, tenant, dryRun } = resolveTenantAndGithub_(owner, repo, {
    githubFactory, hubGithub, base64Decode, config, hubOwner, hubRepo,
    spokesOverride, tenantsOverride, dryRunOverride
  });

  // Reject an owner/repo that isn't a registered spoke outright, before any
  // GitHub call runs with GLOBAL_GITHUB_TOKEN under it. Real fix, not
  // defense-in-depth theater: owner/repo is caller-supplied and trivially
  // spoofable, so this alone wouldn't stop someone claiming to BE a
  // registered spoke - the requiredCallerKey check right below is what
  // actually gates that. What this specifically closes is the blast radius
  // of a leaked/guessed caller key: even with it, a caller can only target
  // this hub's own registered spokes, never an arbitrary repo on GitHub
  // that GLOBAL_GITHUB_TOKEN happens to be able to read.
  if (!tenant) {
    return { httpStatus: 403, body: { error: 'owner/repo is not a registered spoke of this hub' } };
  }

  // CALLER-KEY AUTH runs before the tenant-status gate below, not after -
  // same rules/rationale as api/autonomous_agent.js's identical block: an
  // unauthenticated caller must not be able to learn anything about a
  // tenant (e.g. that it's suspended) from a request it never proved it
  // was allowed to make.
  //
  // FAIL CLOSED: a tenant with no callerKeyRef, or a ref that resolves to
  // nothing (an unset Script Property), is refused with a 401 naming the
  // missing setting - never served. It used to be opt-in per tenant, which
  // left the live hub open to any caller while DEFAULT_TENANT_CALLER_KEY
  // was unset. The comparison is constant-time (secretsEqual_, constants.js).
  if (!tenant.callerKeyRef) {
    return { httpStatus: 401, body: { error: `caller auth is not configured for tenant '${tenantId}': add a callerKeyRef to its tenants.json entry; refusing until it has one` } };
  }
  const requiredCallerKey = config.scriptProperties ? resolveSecretRef(tenant.callerKeyRef, config.scriptProperties) : null;
  if (!requiredCallerKey) {
    return { httpStatus: 401, body: { error: `caller auth is not configured for tenant '${tenantId}': ${describeSecretRef_(tenant.callerKeyRef)} is not set; refusing until it is` } };
  }
  if (!secretsEqual_(callerKey, requiredCallerKey)) {
    return { httpStatus: 401, body: { error: 'invalid or missing caller key for this tenant' } };
  }

  // TENANT STATUS GATE - same rules/rationale as api/autonomous_agent.js's
  // identical block: an explicitly non-'active' tenant is skipped before
  // any GitHub call, `status` optional for backward compat. `tenant` is
  // guaranteed non-null past the reject above.
  if (tenant.status && tenant.status !== 'active') {
    return { httpStatus: 200, body: { status: 'Skipped', reason: `Tenant status is '${tenant.status}', not 'active'`, dryRun } };
  }

  // Credential hard-skip - same rules/rationale as api/autonomous_agent.js's
  // identical block: a tenant with no githubCredentialRef configured at all
  // (e.g. the seeded "default"/test tenants) falls back to
  // config.globalGithubToken via resolveTenantAndGithub_ above, same as
  // before real per-tenant credentials existed. A tenant that DID configure
  // one but whose ref fails to resolve must never silently fall back to
  // that broader token instead - `github` above (built by
  // resolveTenantAndGithub_ using this same ref) is simply never used in
  // that case.
  if (tenant.githubCredentialRef && !resolveSecretRef(tenant.githubCredentialRef, config.scriptProperties)) {
    return { httpStatus: 200, body: { status: 'Skipped', reason: `Could not resolve GitHub credential for tenant '${tenantId}'`, dryRun } };
  }

  const universalLessons = safeGetHubFile(hubGithub, base64Decode, hubOwner, hubRepo, 'universal_lessons.md');
  const globalNorthStar = safeGetHubFile(hubGithub, base64Decode, hubOwner, hubRepo, 'north_star_framework.md');
  const hubLessons = safeGetHubFile(hubGithub, base64Decode, hubOwner, hubRepo, 'hub_lessons.md');

  // lessons.md and NORTH_STAR.md are fetched independently (issue #35) - a
  // spoke whose NORTH_STAR.md has moved off-root must not also lose an
  // otherwise-valid lessons.md just because they used to share one try/catch.
  const fetchOptionalRepoFile = (path) => {
    try {
      const { data } = github.repos.getContent({ owner, repo, path });
      return base64Decode(data.content);
    } catch (e) {
      return null;
    }
  };
  const localLessons = fetchOptionalRepoFile('lessons.md');
  const localNorthStar = fetchOptionalRepoFile('NORTH_STAR.md');
  const localContext = (localLessons !== null || localNorthStar !== null)
    ? `
      LOCAL LESSONS: ${localLessons !== null ? newestLessons(localLessons) : '(none found)'}
      LOCAL NORTH STAR: ${localNorthStar !== null ? localNorthStar : '(none found)'}
    `
    : 'No local context found.';

  let latestCommitSha = null;
  try {
    latestCommitSha = latestCommitShaOverride || findNewestRealCommitSha_(github, owner, repo);
  } catch (e) {
    latestCommitSha = null;
  }

  const { entries: decisionLog } = readDecisionLog(github, base64Decode, owner, repo);
  if (latestCommitSha) {
    const priorEntry = decisionLog.find(
      e => e.commitSha === latestCommitSha && e.mode === mode && e.outcome !== 'ai_error'
    );
    if (priorEntry) {
      const body = {
        status: 'Skipped',
        reason: `Already decided for this commit in ${mode} mode (${priorEntry.outcome})`,
        dryRun,
        priorDecision: priorEntry
      };
      if (priorEntry.issueUrl) body.issueUrl = priorEntry.issueUrl;
      return { httpStatus: 200, body };
    }
  }

  const logOutcome = (outcome, extra = {}) => {
    if (!latestCommitSha) return;
    appendDecisionLogEntry(github, base64Encode, base64Decode, owner, repo, makeLogEntry({ mode, commitSha: latestCommitSha, outcome, ...extra }));
  };

  let patchableFiles = [];
  let botOrGeneratedCommitSkip = false;
  if (latestCommitSha) {
    try {
      const { data: commitDetail } = github.repos.getCommit({ owner, repo, ref: latestCommitSha });
      const changedFiles = commitDetail.files || [];

      // Skip bot-authored / generated-data-only commits before spending an
      // AI call on them (issue #35).
      const commitAuthorLogin = commitDetail.author && commitDetail.author.login;
      const allFilesExcluded = changedFiles.length > 0 && changedFiles.every(
        f => EXCLUDED_DIFF_PATH_PREFIXES.some(prefix => f.filename.startsWith(prefix))
      );
      if (BOT_AUTHOR_LOGINS.has(commitAuthorLogin) || allFilesExcluded) {
        botOrGeneratedCommitSkip = true;
      } else {
        patchableFiles = changedFiles.filter(f => typeof f.patch === 'string' && f.patch.length > 0);
      }
    } catch (e) {
      patchableFiles = [];
    }
  }

  if (botOrGeneratedCommitSkip) {
    logOutcome('bot_or_generated_commit_skip');
    return {
      httpStatus: 200,
      body: { status: 'Skipped', reason: 'Latest commit is bot-authored or touches only excluded paths', dryRun }
    };
  }

  if (patchableFiles.length === 0) {
    logOutcome('no_diff_skip');
    return { httpStatus: 200, body: { status: 'Skipped', reason: 'No usable code diff found for the latest commit', dryRun } };
  }

  // BILLING/QUOTA GATE, tenant-scoped - same placement/rationale as
  // api/autonomous_agent.js: before the AI call, since that's the actual
  // cost-incurring event being metered. `reviewsPerMonth: null` means
  // unlimited (never checked).
  const monthlyQuota = tenant && tenant.quota && tenant.quota.reviewsPerMonth;
  if (typeof monthlyQuota === 'number') {
    const usedThisMonth = countReviewsThisMonth(hubGithub, base64Decode, hubOwner, hubRepo, tenantId, effectiveNow);
    if (usedThisMonth >= monthlyQuota) {
      logOutcome('quota_exceeded');
      return {
        httpStatus: 200,
        body: { status: 'Skipped', reason: `Monthly review quota reached (${usedThisMonth}/${monthlyQuota} reviews this month)`, dryRun }
      };
    }
  }

  const priorDecisionsContext = decisionLog.length > 0
    ? decisionLog
        .slice(-PRIOR_DECISIONS_CONTEXT_COUNT)
        .map(e => `- [${e.timestamp}] mode=${e.mode} outcome=${e.outcome}${e.summary ? `: ${e.summary}` : ''}`)
        .join('\n')
    : 'None yet.';

  const reviewId = reviewId_(mode, latestCommitSha);
  const buildPrompt = (codeDiff) => `
    ROLE: Senior AI CTO. MODE: ${mode.toUpperCase()}.
    GLOBAL STANDARDS: ${universalLessons}
    GLOBAL NORTH STAR: ${globalNorthStar}
    HUB LESSONS: ${hubLessons}
    LOCAL CONTEXT: ${localContext}

    PRIOR DECISIONS (most recent ${PRIOR_DECISIONS_CONTEXT_COUNT} for this repo - do not re-report
    something already logged here as decided unless the diff below clearly
    shows something new):
    ${priorDecisionsContext}

    RECENT CODE CHANGES (diff of the latest commit):
    ${codeDiff}

    TASK: ${taskInstruction}
    If you find nothing worth reporting, set "has_findings" to false and
    leave "code_patch" and "value_impact.reasoning" as empty strings - do
    not invent an issue just to have something to say.
    A "[... cut ...]" or "[... omitted ...]" line marks code you were not
    shown: never report something as missing, unfinished or undefined because
    of one.
    Respond with ONLY valid JSON, exactly this shape:
    {
      "has_findings": boolean,
      "action_summary": string,
      "code_patch": string,
      "value_impact": { "reasoning": string },
      "review_id": "${reviewId}"
    }
    Copy "review_id" exactly as given.
  `;
  const prompt = buildPrompt(fitPatches(patchableFiles, Math.max(MIN_DIFF_CHARS, MAX_PROMPT_CHARS - buildPrompt('').length)));

  // No direct AI call here (see review_queue.js's header comment for why:
  // this deployment target has GCP disabled account-wide, so an AI API key
  // can't even be issued). Queue this prompt for a human-built Google
  // Workspace Studio Flow's own native inference step to answer, and
  // respond immediately - the real outcome (an issue filed, a decision
  // logged) surfaces later via finalizeReviewResult_(), once
  // harvestReviewResults_() picks up this row's answer.
  const sheet = reviewQueueSheet || (() => {
    const ss = openQueueSpreadsheet_(config);
    return ss ? ensureQueueTab_(ss, QUEUE_TAB_REVIEW, RQ_HEADERS) : null;
  })();

  if (!sheet) {
    return {
      httpStatus: 200,
      body: { status: 'Skipped', reason: 'No queue spreadsheet available (QUEUE_SHEET_ID unset and no scriptProperties to auto-create/persist one into, or the create-lock was briefly contended) - nothing to queue this review into', dryRun }
    };
  }

  const queued = enqueueReviewRow_(sheet, { owner, repo, mode, commitSha: latestCommitSha, promptText: prompt });

  return {
    httpStatus: 200,
    body: {
      status: 'Queued',
      reason: queued.alreadyQueued
        ? 'Already queued, waiting for an answer'
        : 'Queued for an answer; harvestReviewResults_() files the decision once one exists',
      dryRun
    }
  };
}

// Names one review. The prompt asks for it back, so an answer written into
// another review's row is recognised (seen live 2026-12-28: a Flow wrote one
// repo's finding into four repos' rows).
function reviewId_(mode, commitSha) {
  return `${mode}-${String(commitSha).slice(0, 12)}`;
}

// Workspace turns "name@" in a Flow's output into a link. In a patch that hits
// the "n@" of "\\n@@", which left every finding with a patch as broken JSON.
function undoFlowLinks_(text) {
  return text.replace(/https:\/\/www\.google\.com\/url\?q=https:\/\/teams\.googleplex\.com\/([\w.+-]+)&sa=E&source=workflows/g, '$1@');
}

// The model's answer as { result }, or { problem } saying why it can't be
// used. Pass an empty reviewId for a row whose prompt didn't ask for one.
function readReviewAnswer_(rawContent, reviewId) {
  let result;
  try {
    result = JSON.parse(undoFlowLinks_(rawContent));
  } catch (parseError) {
    result = null;
  }
  if (!result || typeof result !== 'object') return { problem: 'AI did not return valid JSON' };
  if (reviewId && result.review_id !== reviewId) return { problem: 'The answer belongs to another review' };
  const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
  const isValidShape = result.has_findings === false || (
    result.has_findings === true &&
    isNonEmptyString(result.action_summary) &&
    isNonEmptyString(result.code_patch) &&
    result.value_impact &&
    typeof result.value_impact === 'object' &&
    isNonEmptyString(result.value_impact.reasoning));
  return isValidShape ? { result } : { problem: 'AI response did not match the required shape' };
}

// finalizeReviewResult_ - the back half of the original inline processRequest_()
// logic, run once a Studio Flow has actually answered (harvestReviewResults_(),
// review_queue.js). Re-resolves the tenant/github client fresh from
// {owner, repo} (resolveTenantAndGithub_'s own comment explains why) rather
// than trusting anything persisted at enqueue time. Same validation
// discipline, same dry-run/rate-cap rails, same decision-log write as the
// original inline version - nothing about the decision logic changed, only
// when it runs and where its input comes from (a queue row's
// GeminiFullOutput, not a synchronous aiFetch response).
function finalizeReviewResult_({ owner, repo, mode, commitSha, rawContent, reviewId = '' }, {
  githubFactory, hubGithub, base64Encode, base64Decode, config = {},
  dryRunOverride, spokesOverride, tenantsOverride
}) {
  const hubOwner = config.hubOwner || DEFAULT_HUB_OWNER;
  const hubRepo = config.hubRepo || DEFAULT_HUB_REPO;

  const { github, tenantId, dryRun } = resolveTenantAndGithub_(owner, repo, {
    githubFactory, hubGithub, base64Decode, config, hubOwner, hubRepo,
    spokesOverride, tenantsOverride, dryRunOverride
  });

  const logOutcome = (outcome, extra = {}) =>
    appendDecisionLogEntry(github, base64Encode, base64Decode, owner, repo, makeLogEntry({ mode, commitSha, outcome, ...extra }));
  const recordUsage = (eventType, extra = {}) =>
    recordUsageEvent(hubGithub, base64Encode, base64Decode, hubOwner, hubRepo, { tenantId, timestamp: new Date().toISOString(), eventType, mode, owner, repo, ...extra });

  // The actual cost-incurring event the quota gate (processRequest_(),
  // enqueue time) protects against overrunning - recorded now that a real
  // answer exists. No `usage` field, unlike the old inline chat/completions
  // call - a native Workspace Flow step hands back only the text it wrote
  // into GeminiFullOutput, no token-usage figures.
  recordUsage('review_run');

  const { result, problem } = readReviewAnswer_(rawContent, reviewId);
  if (problem) {
    logOutcome('invalid_ai_response', { summary: problem });
    return { status: 'Skipped', reason: problem, raw: rawContent.slice(0, 500), dryRun };
  }

  if (!result.has_findings) {
    logOutcome('no_findings');
    return { status: 'Skipped', reason: 'AI reported no findings', dryRun };
  }

  const issueTitle = `CTO HUB: ${mode.toUpperCase()} Action`;
  const issueBody = `### Value Impact\n${result.value_impact.reasoning}\n\n### Patch\n\`\`\`\n${result.code_patch}\n\`\`\``;
  const summary = result.action_summary.slice(0, 200);

  if (dryRun) {
    logOutcome('dry_run_would_create', { summary });
    return { status: 'DryRunFinding', dryRun: true, wouldCreate: { title: issueTitle, body: issueBody } };
  }

  const cap = Number(config.rateCapPerRepoPerDay || 3);
  const countToday = countHubIssuesCreatedTodayUTC(github, owner, repo);
  if (countToday >= cap) {
    logOutcome('rate_capped', { summary });
    return { status: 'Skipped', reason: `Rate cap reached (${countToday}/${cap} issues filed today)`, dryRun };
  }

  const created = github.issues.create({
    owner, repo,
    title: issueTitle,
    body: issueBody,
    labels: [HUB_ISSUE_LABEL]
  });

  logOutcome('created', { issueUrl: created.data.html_url, summary });
  recordUsage('issue_created', { issueUrl: created.data.html_url });

  return { status: 'Success', dryRun, issueUrl: created.data.html_url };
}
