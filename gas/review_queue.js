// The async hand-off layer between this Apps Script backend and a
// human-built Google Workspace Studio Flow doing the actual AI inference
// via its own native "Ask Gemini" step - no AI_API_KEY, no AI_BASE_URL, no
// GCP project required. Ported from the exact pattern already proven in
// this account's KOS repo (cas-ccps's Flow 2 redesign,
// cas-ccps/scripts/37_FlowInputBuilder.js) for a Workspace org where GCP
// access is disabled at the admin level and a developer-facing Gemini API
// key can't be issued at all - the same restriction this deployment is
// built for.
//
// Why this exists instead of a direct UrlFetchApp call to an AI endpoint:
// Apps Script has no way to invoke Google Workspace's own native Gemini
// inference programmatically - that's gated behind Workspace's own UI
// products (the Docs/Sheets side panel, the Studio/Flow builder), not an
// API surface a script can call. The only way code and native inference
// can talk to each other is a shared piece of durable state a human-built
// Flow can also read and write - a Google Sheet, since that's the one data
// source every native Studio/Flow step can target directly (confirmed the
// hard way in cas-ccps: Studio's "Get sheet contents" step only accepts a
// fixed picker, never a variable, so the sheet has to be the one, stable
// spreadsheet this Script Property points at).
//
// The hand-off, one row at a time:
//   1. processRequest_()/runRecursiveLearning_() build a prompt exactly as
//      before (same context-gathering, same skip logic, same quota gate),
//      then enqueueReviewRow_()/enqueueLearningRow_() write one flat row
//      and set its ReadyStatus to "READY" instead of calling an AI endpoint
//      synchronously.
//   2. A human builds a Workspace Flow, once, in the Workspace UI (see
//      README.md's "Deploy Without Vercel" section for the exact steps) -
//      watching this sheet for ReadyStatus = "READY", asking Gemini with
//      each row's PromptText via Flow's own native step, and writing the
//      raw response into GeminiFullOutput + ReadyStatus = "EVALUATED" on the
//      row with the same RequestId.
//      Nothing in this repo can build that Flow - Studio/Flow has no
//      deploy API, the same constraint cas-ccps hit.
//   3. harvestReviewResults_()/harvestLearningResults_(), installed on a
//      time-based trigger (installReviewQueueTriggers()), pick up
//      EVALUATED rows and run the exact same validation/dry-run/rate-cap/
//      decision-log/issue-or-PR logic processRequest_()/runRecursiveLearning_()
//      always had - finalizeReviewResult_()/finalizeLearningResult_() in
//      their own files, just moved to run once a real answer exists,
//      instead of inline in the same HTTP request that queued it.
//
// Where an API key is allowed, queue_answerer.js can take the Flow's place
// in step 2 (Script Property HUB_ANSWERS_QUEUE); steps 1 and 3 are the same.
//
// A caller's HTTP response is now "Queued", not a real review outcome -
// the actual result (an issue filed, a decision logged, a PR opened)
// surfaces later, once harvested. call-hub.yml's own run just shows
// "queued", not "found 2 issues" - a real, disclosed trade-off of choosing
// native inference over a synchronous API call, not a bug in this design.
//
// Studio also skips rows now and then, so each harvest run first asks again
// for rows that have waited too long (askAgain_).
//
// Studio's own run log shows "Run Completed" in green even when a step
// matched zero rows or a lookup failed silently - confirmed the hard way
// building cas-ccps's Flow 2 (see that repo's meta/FLOW_INVENTORY.md).
// checkReviewQueueLiveness_/checkLearningQueueLiveness_ below are this
// project's version of the same backstop cas-ccps's checkFlow2Liveness()
// provides: distinguishes "no Flow has ever answered" from "the Flow is
// slow" from "the Flow is erroring" - something a green Studio checkmark
// alone cannot. flow_monitor.js runs both every hour and emails the owner
// once when a Flow stops answering.

const QUEUE_TAB_REVIEW = 'ReviewQueue';
const QUEUE_TAB_LEARNING = 'LearningQueue';

// ReviewQueue columns (0-based) - one row per (owner, repo, mode, commit).
const RQ = {
  TIMESTAMP: 0,
  OWNER: 1,
  REPO: 2,
  MODE: 3,
  COMMIT_SHA: 4,
  READY_STATUS: 5,        // READY -> EVALUATED -> HARVESTED
                           // (or ERROR_EMPTY_OUTPUT / ERROR_HARVEST_FAILED; and
                           // RETRY_<n> / ERROR_NO_ANSWER from queue_answerer.js).
                           // Blank: not asked yet, or about to be asked again.
  PROMPT_TEXT: 6,          // the Flow's Ask Gemini step reads this and nothing else
  GEMINI_FULL_OUTPUT: 7,   // written by the Studio Flow's own Ask Gemini step
  REQUEST_ID: 8,           // unique; the Flow's update step finds its row by this
  ASKS: 9,                 // how many times ReadyStatus was set to READY
  ASKED_AT: 10,            // when it last was
  HARVESTED_AT: 11         // set once the answer was used, so it is never used twice
};
const RQ_HEADERS = ['Timestamp', 'Owner', 'Repo', 'Mode', 'CommitSha', 'ReadyStatus', 'PromptText', 'GeminiFullOutput',
  'RequestId', 'Asks', 'AskedAt', 'HarvestedAt'];

// LearningQueue columns (0-based) - one row per tenant pass, or the shared
// pool pass, per monthly runRecursiveLearning_() invocation. Kind
// distinguishes them since they use different prompts/evidence rules (see
// recursive_learning.js) even though both harvest the same way.
const LQ = {
  TIMESTAMP: 0,
  KIND: 1,                 // 'tenant' | 'shared_pool'
  TENANT_ID: 2,             // real tenantId for 'tenant' rows; 'shared_pool' literal otherwise
  READY_STATUS: 3,
  PROMPT_TEXT: 4,
  GEMINI_FULL_OUTPUT: 5,
  CONTEXT_JSON: 6,          // shared_pool rows only: JSON-stringified Contributor-N -> real
                             // {owner, repo, tenantId} label map, exactly as it was when the
                             // prompt was built. Load-bearing for the evidence-bar check and
                             // the PR body at harvest time, so it's persisted here rather than
                             // re-derived from spokes.json - which could have a different
                             // opt-in list by the time a Flow answers, silently changing what
                             // each "Contributor N" label means. Blank for 'tenant' rows.
  REQUEST_ID: 7,            // these four as in RQ
  ASKS: 8,
  ASKED_AT: 9,
  HARVESTED_AT: 10
};
const LQ_HEADERS = ['Timestamp', 'Kind', 'TenantId', 'ReadyStatus', 'PromptText', 'GeminiFullOutput', 'ContextJson',
  'RequestId', 'Asks', 'AskedAt', 'HarvestedAt'];

// What code that works on either tab needs to know about it.
function queueLayout_(tab) {
  const review = tab === QUEUE_TAB_REVIEW;
  const c = review ? RQ : LQ;
  return {
    tab, headers: review ? RQ_HEADERS : LQ_HEADERS, rowKind: review ? reviewRowKind_ : learningRowKind_,
    timestampCol: c.TIMESTAMP, statusCol: c.READY_STATUS, promptCol: c.PROMPT_TEXT, outputCol: c.GEMINI_FULL_OUTPUT,
    requestIdCol: c.REQUEST_ID, asksCol: c.ASKS, askedAtCol: c.ASKED_AT, harvestedAtCol: c.HARVESTED_AT
  };
}

function ensureQueueTab_(ss, tabName, headers) {
  let sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    sheet = ss.insertSheet(tabName);
    sheet.appendRow(headers);
    return sheet;
  }
  // A tab made before the last columns existed gets their headers. Any other
  // difference is left for the binding check to report.
  const have = sheet.getRange(1, 1, 1, headers.length).getValues()[0].map((v) => String(v).trim());
  const known = have.indexOf('');
  if (known > 0 && have.every((v, i) => v === (i < known ? headers[i] : ''))) {
    headers.slice(known).forEach((h, i) => sheet.getRange(1, known + i + 1).setValue(h));
  }
  return sheet;
}

// config.queueSheetId is the QUEUE_SHEET_ID Script Property - one
// spreadsheet, both tabs, same "one Central Ledger" shape cas-ccps already
// uses. Auto-creates it on first use (see ensureQueueSpreadsheetCreated_)
// when unset and a real Script Properties handle is available to persist
// the new ID into; returns null only when there's truly no way to proceed
// (no config.scriptProperties, or the create-lock couldn't be acquired), so
// a genuinely broken deployment still fails a specific, loggable way rather
// than an opaque SpreadsheetApp error.
function openQueueSpreadsheet_(config) {
  const id = config && config.queueSheetId;
  if (id) return SpreadsheetApp.openById(id);
  return ensureQueueSpreadsheetCreated_(config);
}

// Removes the one manual "create a blank Sheet, copy its ID into
// QUEUE_SHEET_ID" setup step - the only genuinely manual step left after
// this is building the two Workspace Flows, since Studio/Flow itself has
// no deploy API (see this file's header comment).
//
// Locked (LockService.getScriptLock()) and re-checks Script Properties
// under the lock before creating - two concurrent requests both hitting
// doPost() before QUEUE_SHEET_ID exists yet must not create two
// spreadsheets. A human's Flow only ever gets built against one of them;
// a second, orphaned spreadsheet nobody's Flow is watching would silently
// swallow every request routed to it - exactly the invisible-failure class
// this account's own watchdog/liveness-check philosophy exists to catch,
// not a risk worth taking to save one lock acquisition. If the lock can't
// be acquired, this run skips cleanly (returns null, same as "not
// configured") rather than risking a duplicate - the next run tries again.
function ensureQueueSpreadsheetCreated_(config) {
  if (!config || !config.scriptProperties) return null; // no way to persist a new ID - fail safe, same as before

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    Logger.log('[ReviewQueue] Could not acquire the create-lock for the queue spreadsheet - another request is likely creating it right now. Skipping this run; the next one will find it.');
    return null;
  }
  try {
    // Re-check under the lock - another request may have already created
    // and persisted it while this one was waiting on tryLock.
    const existingId = config.scriptProperties.getProperty('QUEUE_SHEET_ID');
    if (existingId) return SpreadsheetApp.openById(existingId);

    const ss = SpreadsheetApp.create('Mothership Review Queue');
    config.scriptProperties.setProperty('QUEUE_SHEET_ID', ss.getId());
    Logger.log('[ReviewQueue] Created the queue spreadsheet: ' + ss.getUrl() + ' - build the two Workspace Flows against it next (see README.md\'s "Native Workspace Inference" section), or find this link again on the settings page.');
    return ss;
  } finally {
    lock.releaseLock();
  }
}

// --- Asking the Flow --------------------------------------------------------

// Letters, digits and hyphens only: a Flow compares it as text.
function newRequestId_(kind) {
  return `${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function rowOfRequest_(sheet, queue, requestId) {
  const data = sheet.getDataRange().getValues();
  for (let i = data.length - 1; i >= 0; i--) {
    if (data[i][queue.requestIdCol] === requestId) return i + 1;
  }
  return -1;
}

// READY goes in last: it is the edit that starts the Flow, and one more edit
// after it could start the Flow twice. The caller flushes.
function askRow_(sheet, queue, rowNum, asks) {
  sheet.getRange(rowNum, queue.asksCol + 1).setValue(asks);
  sheet.getRange(rowNum, queue.askedAtCol + 1).setValue(new Date());
  sheet.getRange(rowNum, queue.statusCol + 1).setValue('READY');
}

// Appends rows with a blank status, then sets each READY as an edit of a row
// that is already there. A Flow that starts "when a sheet changes" can miss a
// row that arrives READY: one of KOS's did for 40 days, and ran at once when
// the cell was edited. If this stops in between, askAgain_ finishes the job.
function appendAndAsk_(sheet, queue, rows) {
  rows.forEach((row) => sheet.appendRow(row));
  SpreadsheetApp.flush();
  rows.forEach((row) => {
    const rowNum = rowOfRequest_(sheet, queue, row[queue.requestIdCol]);
    if (rowNum !== -1) askRow_(sheet, queue, rowNum, 1);
  });
  SpreadsheetApp.flush();
}

// How long to wait for an answer before asking again: after the first ask,
// the second, and so on, then no more. Studio skips a row now and then, which
// the short waits cover. The day-long ones pick rows up again by themselves
// once a longer outage, such as Studio's daily limit, is over. Just under the
// harvest's 30 minutes, so a run that starts a little early still counts.
const ASK_AGAIN_MINS = [25, 25, 24 * 60, 24 * 60];
// Studio drops runs when many rows change at once (KOS lost 38 of 81).
const ASK_AGAIN_ROWS_PER_RUN = 10;
// A blank row younger than this is still being queued by appendAndAsk_.
const QUEUING_MINS = 5;

function minutesSince_(value) {
  return (Date.now() - new Date(value).getTime()) / 60000;
}

// Starts each harvest run. Asking again takes two runs: this one clears a
// waiting row's READY, and the next sets it again, because Studio can see both
// edits in one run as no change at all. When the hub answers its own queue
// (queue_answerer.js) nothing is cleared: that code retries by itself.
function askAgain_(sheet, queue, hubAnswersQueue) {
  const data = sheet.getDataRange().getValues();
  let touched = 0;
  for (let i = 1; i < data.length && touched < ASK_AGAIN_ROWS_PER_RUN; i++) {
    const row = data[i];
    const rowNum = i + 1;
    const kind = queue.rowKind(row);
    const status = String(row[queue.statusCol] || '').trim();
    const hasOutput = String(row[queue.outputCol] || '').trim() !== '';
    if (kind === 'canary' || !String(row[queue.promptCol] || '').trim()) continue;

    if (status === '') {
      const asks = Number(row[queue.asksCol]) || 0;
      if (asks === 0 && minutesSince_(row[queue.timestampCol]) < QUEUING_MINS) continue;
      // An answer that arrived after the row was cleared still counts.
      if (hasOutput) sheet.getRange(rowNum, queue.statusCol + 1).setValue('EVALUATED');
      else askRow_(sheet, queue, rowNum, asks + 1);
      touched++;
      continue;
    }

    if (hubAnswersQueue || kind !== 'real' || status !== 'READY' || hasOutput) continue;
    const waitMins = ASK_AGAIN_MINS[(Number(row[queue.asksCol]) || 1) - 1];
    if (!(minutesSince_(row[queue.askedAtCol] || row[queue.timestampCol]) >= waitMins)) continue;
    // Read again: the Flow may have answered since.
    const fresh = sheet.getRange(rowNum, 1, 1, queue.headers.length).getValues()[0];
    if (String(fresh[queue.statusCol]).trim() !== 'READY' || String(fresh[queue.outputCol]).trim()) continue;
    // Counted now, for a row queued before the Asks column existed.
    if (!row[queue.asksCol]) sheet.getRange(rowNum, queue.asksCol + 1).setValue(1);
    sheet.getRange(rowNum, queue.statusCol + 1).setValue('');
    touched++;
  }
  if (touched) {
    SpreadsheetApp.flush();
    Logger.log(`[${queue.tab}] ${touched} unanswered row(s) are being asked for again.`);
  }
  return touched;
}

// What harvest does with an answer it can't use while the row is young.
function askForBetterAnswer_(sheet, queue, rowNum, row) {
  sheet.getRange(rowNum, queue.outputCol + 1).setValue('');
  askRow_(sheet, queue, rowNum, (Number(row[queue.asksCol]) || 1) + 1);
}

// True when harvest is done with an EVALUATED row without using its answer:
// a test row only proves the Flow works, and an answer already used can
// arrive a second time when a slow Flow run and a repeat ask overlap.
function settleWithoutUse_(sheet, queue, rowNum, row) {
  if (queue.rowKind(row) !== 'fixture' && !row[queue.harvestedAtCol]) return false;
  sheet.getRange(rowNum, queue.statusCol + 1).setValue('HARVESTED');
  return true;
}

function markHarvested_(sheet, queue, rowNum) {
  sheet.getRange(rowNum, queue.harvestedAtCol + 1).setValue(new Date());
  sheet.getRange(rowNum, queue.statusCol + 1).setValue('HARVESTED');
}

// enqueueReviewRow_ - dedup on Owner+Repo+Mode+CommitSha among rows not yet
// HARVESTED, the same key shape the decision-log dedup this replaces the
// synchronous half of already used. A retried/duplicate call-hub.yml POST
// for the same commit+mode must never queue a second row while the first
// is still waiting on a Flow answer.
//
// hold: append the row but don't ask the Flow (the canary answers its own).
function enqueueReviewRow_(sheet, { owner, repo, mode, commitSha, promptText, hold }) {
  const data = sheet.getDataRange().getValues();
  const key = `${owner}|${repo}|${mode}|${commitSha}`;
  // Starts at row 0, not 1 - deliberately does not assume a header row is
  // present (a caller-supplied `reviewQueueSheet` override, e.g. in tests,
  // may not have one; ensureQueueTab_'s own header row never coincidentally
  // matches a real owner/repo/mode/commitSha key, so scanning it too is
  // harmless on the real, header-carrying path).
  for (let i = 0; i < data.length; i++) {
    if (String(data[i][RQ.READY_STATUS]).trim() === 'HARVESTED') continue;
    const rowKey = `${data[i][RQ.OWNER]}|${data[i][RQ.REPO]}|${data[i][RQ.MODE]}|${data[i][RQ.COMMIT_SHA]}`;
    if (rowKey === key) return { alreadyQueued: true };
  }
  const requestId = newRequestId_('review');
  const row = [new Date(), owner, repo, mode, commitSha, '', promptText, '', requestId, '', '', ''];
  if (hold) sheet.appendRow(row);
  else appendAndAsk_(sheet, queueLayout_(QUEUE_TAB_REVIEW), [row]);
  return { alreadyQueued: false, requestId };
}

// No dedup here, unlike enqueueReviewRow_ - runRecursiveLearning_() only
// ever enqueues once per tenant/pool per invocation (it's the caller's own
// loop, not a retried external POST), so a duplicate-suppression key would
// just be dead code guarding against a case that can't happen this way.
// The caller makes the requestId, because the prompt asks for it back.
function enqueueLearningRow_(sheet, { kind, tenantId, promptText, contextJson, requestId, hold }) {
  const row = [new Date(), kind, tenantId, '', promptText, '', contextJson || '', requestId, '', '', ''];
  if (hold) sheet.appendRow(row);
  else appendAndAsk_(sheet, queueLayout_(QUEUE_TAB_LEARNING), [row]);
}

// How long after queuing an unusable answer is asked for again instead of
// logged. Short of FLOW_OVERDUE_MINS, so a retry never looks like an outage.
const ANSWER_RETRY_MINS = 90;

// harvestReviewResults_ - the DI-testable core. Real Apps Script triggers
// call zero-argument functions, so this is wrapped by runHarvestReviewResults()
// below (Code.js's own doPost/deps-construction convention) for the actual
// installed trigger handler.
function harvestReviewResults_(deps) {
  const ss = openQueueSpreadsheet_(deps.config);
  if (!ss) {
    Logger.log('[ReviewQueue] QUEUE_SHEET_ID not configured - nothing to harvest.');
    return { harvested: 0 };
  }
  const sheet = ensureQueueTab_(ss, QUEUE_TAB_REVIEW, RQ_HEADERS);
  const queue = queueLayout_(QUEUE_TAB_REVIEW);
  askAgain_(sheet, queue, deps.config.hubAnswersQueue);
  const data = sheet.getDataRange().getValues();
  let harvested = 0;
  let retried = 0;

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][RQ.READY_STATUS]).trim() !== 'EVALUATED') continue;
    const rowNum = i + 1;
    const row = data[i];
    if (settleWithoutUse_(sheet, queue, rowNum, row)) continue;
    const rawContent = String(row[RQ.GEMINI_FULL_OUTPUT] || '');

    if (!rawContent.trim()) {
      Logger.log('[ReviewQueue] Row ' + rowNum + ' marked EVALUATED with no output - leaving for manual review.');
      sheet.getRange(rowNum, RQ.READY_STATUS + 1).setValue('ERROR_EMPTY_OUTPUT');
      continue;
    }

    // A row queued before prompts carried an id has none to check.
    const id = reviewId_(row[RQ.MODE], row[RQ.COMMIT_SHA]);
    const reviewId = String(row[RQ.PROMPT_TEXT] || '').indexOf(id) !== -1 ? id : '';
    const { problem } = readReviewAnswer_(rawContent, reviewId);
    const ageMins = (Date.now() - new Date(row[RQ.TIMESTAMP]).getTime()) / 60000;
    if (problem && ageMins < ANSWER_RETRY_MINS) {
      Logger.log('[ReviewQueue] Row ' + rowNum + ': ' + problem + '. Asking again.');
      askForBetterAnswer_(sheet, queue, rowNum, row);
      retried++;
      continue;
    }

    try {
      finalizeReviewResult_({
        owner: row[RQ.OWNER], repo: row[RQ.REPO], mode: row[RQ.MODE], commitSha: row[RQ.COMMIT_SHA],
        rawContent, reviewId
      }, deps);
      markHarvested_(sheet, queue, rowNum);
      harvested++;
    } catch (err) {
      Logger.log('[ReviewQueue] Harvest failed for row ' + rowNum + ': ' + err.message);
      sheet.getRange(rowNum, RQ.READY_STATUS + 1).setValue('ERROR_HARVEST_FAILED');
    }
  }

  if (harvested + retried > 0) SpreadsheetApp.flush();
  return { harvested, retried };
}

function harvestLearningResults_(deps) {
  const ss = openQueueSpreadsheet_(deps.config);
  if (!ss) {
    Logger.log('[LearningQueue] QUEUE_SHEET_ID not configured - nothing to harvest.');
    return { harvested: 0 };
  }
  const sheet = ensureQueueTab_(ss, QUEUE_TAB_LEARNING, LQ_HEADERS);
  const queue = queueLayout_(QUEUE_TAB_LEARNING);
  askAgain_(sheet, queue, deps.config.hubAnswersQueue);
  const data = sheet.getDataRange().getValues();
  let harvested = 0;
  let retried = 0;
  const unusable = [];
  const failed = [];

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][LQ.READY_STATUS]).trim() !== 'EVALUATED') continue;
    const rowNum = i + 1;
    const row = data[i];
    if (settleWithoutUse_(sheet, queue, rowNum, row)) continue;
    const rawContent = String(row[LQ.GEMINI_FULL_OUTPUT] || '');

    if (!rawContent.trim()) {
      Logger.log('[LearningQueue] Row ' + rowNum + ' marked EVALUATED with no output - leaving for manual review.');
      sheet.getRange(rowNum, LQ.READY_STATUS + 1).setValue('ERROR_EMPTY_OUTPUT');
      continue;
    }

    // A row queued before prompts carried an id has none to check.
    const id = String(row[LQ.REQUEST_ID] || '');
    const requestId = id && String(row[LQ.PROMPT_TEXT] || '').indexOf(id) !== -1 ? id : '';
    const { problem } = readLearningAnswer_(rawContent, row[LQ.KIND], requestId);
    if (problem && minutesSince_(row[LQ.TIMESTAMP]) < ANSWER_RETRY_MINS) {
      Logger.log('[LearningQueue] Row ' + rowNum + ': ' + problem + '. Asking again.');
      askForBetterAnswer_(sheet, queue, rowNum, row);
      retried++;
      continue;
    }
    if (problem) {
      sheet.getRange(rowNum, LQ.READY_STATUS + 1).setValue('ERROR_UNUSABLE_ANSWER');
      unusable.push('row ' + rowNum + ': ' + problem);
      continue;
    }

    try {
      finalizeLearningResult_({
        kind: row[LQ.KIND], tenantId: row[LQ.TENANT_ID], rawContent,
        contextJson: row[LQ.CONTEXT_JSON] || '', requestId
      }, deps);
      markHarvested_(sheet, queue, rowNum);
      harvested++;
    } catch (err) {
      Logger.log('[LearningQueue] Harvest failed for row ' + rowNum + ': ' + err.message);
      sheet.getRange(rowNum, LQ.READY_STATUS + 1).setValue('ERROR_HARVEST_FAILED');
      failed.push('row ' + rowNum + ': ' + err.message);
    }
  }

  if (harvested + retried + unusable.length + failed.length > 0) SpreadsheetApp.flush();
  // Fails the run, so Google tells the owner: a learning run is monthly, and
  // unlike a review it has no log that would show the lost answer.
  const problems = [];
  if (unusable.length) problems.push('no usable answer for ' + unusable.join('; ') + '. Marked ERROR_UNUSABLE_ANSWER; type READY there to ask again.');
  if (failed.length) problems.push('could not finish ' + failed.join('; ') + '. Marked ERROR_HARVEST_FAILED; type EVALUATED there to try again.');
  if (problems.length) throw new Error('LearningQueue: ' + problems.join(' '));
  return { harvested, retried };
}

// A row this long without an answer is overdue. The Flow normally answers in
// minutes; two hours leaves room for a slow stretch without crying wolf.
const FLOW_OVERDUE_MINS = 120;

function emptyLivenessReport_() {
  return {
    ready: 0,            // waiting for an answer
    answered: 0,         // answered and usable
    everAnswered: false, // the Flow has written at least one answer the hub picked up
    oldestReadyMins: 0,
    stuckAtReady: 0,     // has an answer, but ReadyStatus never reached EVALUATED
    emptyOutput: 0,      // marked done with nothing in the output column
    gaveUp: 0,           // the hub's own attempts ran out (ERROR_NO_ANSWER, queue_answerer.js)
    harvestFailed: 0,    // answered, but the hub couldn't use it (ERROR_HARVEST_FAILED, ERROR_UNUSABLE_ANSWER)
    unreadableTime: 0,   // unanswered rows whose Timestamp isn't a date
    overdue: 0,          // unanswered past FLOW_OVERDUE_MINS, with no answer to any later row
    missed: 0,           // the same, but the Flow has answered a later row since
    test: null           // the last Flow test, { state, message, at }; its rows are in none of the counts above
  };
}

// 'canary' (the hub answers those rows itself), 'fixture', or 'real'.
function reviewRowKind_(row) {
  if (row[RQ.MODE] === 'canary') return 'canary';
  return row[RQ.OWNER] === FIXTURE_MARKER && row[RQ.REPO] === FIXTURE_MARKER ? 'fixture' : 'real';
}

function learningRowKind_(row) {
  if (row[LQ.TENANT_ID] === 'canary') return 'canary';
  return row[LQ.TENANT_ID] === FIXTURE_MARKER ? 'fixture' : 'real';
}

// What one row says about the Flow. Harvest only picks up the literal
// EVALUATED, so an answer under any other unfinished status is stuck: the
// Flow's update step wrote the output and not the status.
//
// A blank status is a row about to be asked (askAgain_), so it is waiting too.
// The caller has already left out rows with no prompt.
function livenessRowState_(status, hasOutput) {
  if (status === 'ERROR_HARVEST_FAILED' || status === 'ERROR_UNUSABLE_ANSWER') return 'harvestFailed';
  if (status === 'ERROR_EMPTY_OUTPUT') return 'emptyOutput';
  if (status === 'ERROR_NO_ANSWER') return 'gaveUp';
  if (status === 'HARVESTED') return 'answered';
  if (status === 'EVALUATED') return hasOutput ? 'answered' : 'emptyOutput';
  if (hasOutput) return 'stuckAtReady';
  return status === '' || status === 'READY' || /^RETRY_\d+$/.test(status) ? 'ready' : 'ignored';
}

// Rows are appended, so sheet order is queue order: a row below another was
// queued after it. Only the hub's enqueue time is recorded, never when an
// answer landed, which is why "since the last answer" is read off row order.
function checkQueueLiveness_(sheet, queue) {
  const { statusCol, outputCol, timestampCol, promptCol, rowKind } = queue;
  const data = sheet.getDataRange().getValues();
  const report = emptyLivenessReport_();
  const nowMs = Date.now();
  report.test = judgeFlowTest_(data, queue);
  for (let i = 1; i < data.length; i++) {
    const row = data[i];
    if (rowKind(row) !== 'real' || !String(row[promptCol] || '').trim()) continue;
    const hasOutput = String(row[outputCol] || '').trim() !== '';
    const state = livenessRowState_(String(row[statusCol] || '').trim(), hasOutput);
    if (state === 'ignored') continue;
    report[state]++;
    if (state === 'answered' || state === 'harvestFailed') {
      report.everAnswered = true;
      report.missed += report.overdue;
      report.overdue = 0;
      continue;
    }
    // Unanswered. An unreadable time can't show the row is recent, so it
    // counts as overdue instead of dropping out of the check.
    const queuedMs = new Date(row[timestampCol]).getTime();
    if (isNaN(queuedMs)) {
      report.unreadableTime++;
      report.overdue++;
      continue;
    }
    const ageMins = Math.round((nowMs - queuedMs) / 60000);
    if (state === 'ready' && ageMins > report.oldestReadyMins) report.oldestReadyMins = ageMins;
    if (ageMins >= FLOW_OVERDUE_MINS) report.overdue++;
  }
  return report;
}

function checkReviewQueueLiveness_(config) {
  const ss = openQueueSpreadsheet_(config);
  if (!ss) return emptyLivenessReport_();
  const sheet = ensureQueueTab_(ss, QUEUE_TAB_REVIEW, RQ_HEADERS);
  return checkQueueLiveness_(sheet, queueLayout_(QUEUE_TAB_REVIEW));
}

function checkLearningQueueLiveness_(config) {
  const ss = openQueueSpreadsheet_(config);
  if (!ss) return emptyLivenessReport_();
  const sheet = ensureQueueTab_(ss, QUEUE_TAB_LEARNING, LQ_HEADERS);
  return checkQueueLiveness_(sheet, queueLayout_(QUEUE_TAB_LEARNING));
}

// checkQueueBinding_ - compares a tab's actual header row (row 1) against
// the one canonical column map this file's own RQ_HEADERS/LQ_HEADERS
// declare. Same purpose as KOS's own column-map-agreement check in
// tools/gas-lint/check.js, simpler here since Mothership only has one
// canonical map per tab (RQ/LQ above), not several files each independently
// declaring an overlapping one - there's nothing to cross-reference against,
// only the live sheet to check against this file's own source of truth.
// Catches a human accidentally reordering, renaming, or deleting a header
// cell while building a Flow's Extract/Update-row step against this sheet
// by hand - a Flow step bound to the wrong column silently reads or writes
// the wrong data, no error, no red Studio run.
function checkQueueBinding_(sheet, expectedHeaders) {
  const data = sheet.getDataRange().getValues();
  const actual = (data[0] || []).map((v) => String(v || '').trim());

  const missing = [];
  const mismatched = [];
  for (let i = 0; i < expectedHeaders.length; i++) {
    const got = actual[i] || '';
    if (!got) missing.push(expectedHeaders[i]);
    else if (got !== expectedHeaders[i]) mismatched.push({ index: i, expected: expectedHeaders[i], got });
  }
  const extra = actual.slice(expectedHeaders.length).filter((v) => v !== '');

  return { ok: missing.length === 0 && mismatched.length === 0 && extra.length === 0, missing, mismatched, extra };
}

function checkReviewQueueBinding_(config) {
  const ss = openQueueSpreadsheet_(config);
  if (!ss) return { ok: false, missing: RQ_HEADERS.slice(), mismatched: [], extra: [], reason: 'No queue spreadsheet configured' };
  const sheet = ensureQueueTab_(ss, QUEUE_TAB_REVIEW, RQ_HEADERS);
  return checkQueueBinding_(sheet, RQ_HEADERS);
}

function checkLearningQueueBinding_(config) {
  const ss = openQueueSpreadsheet_(config);
  if (!ss) return { ok: false, missing: LQ_HEADERS.slice(), mismatched: [], extra: [], reason: 'No queue spreadsheet configured' };
  const sheet = ensureQueueTab_(ss, QUEUE_TAB_LEARNING, LQ_HEADERS);
  return checkQueueBinding_(sheet, LQ_HEADERS);
}

// --- Testing a Flow ---------------------------------------------------------
// installReviewQueueFixtureNow/installLearningQueueFixtureNow put two test
// rows in the queue, and ...LivenessNow says what came back. Two rows,
// because Studio can hand one run several and a Flow without a "Repeat for
// each" then gives them all one answer. Each is as long as a real prompt, has
// its own id on the first line and asks for that id at the very end, so a
// right answer shows the whole prompt was read and the right row was updated.
//
// Run it as often as you like: earlier test rows are closed first. A row that
// was READY before the Flow was turned on never starts it, so a new Flow
// always needs a new test. Harvest never acts on a test row's answer.

const FIXTURE_MARKER = '_fixture'; // Owner and Repo, or TenantId, of a test row
const FLOW_TEST_CHARS = 48000;
const FLOW_TEST_GIVE_UP_MINS = 10;

function flowTestPrompt_(id) {
  const start = `Test id: ${id}\n\n`;
  const end = '\nThis tests a Flow; it is not a real request. Respond with ONLY this JSON, ' +
    'with the test id from the first line in place of the dots: {"test_id": "..."}';
  const line = 'This line only makes the test as long as a real request. Ignore it.\n';
  return start + line.repeat(Math.floor((FLOW_TEST_CHARS - start.length - end.length) / line.length)) + end;
}

function installFlowTest_(config, tab, makeRow) {
  const ss = openQueueSpreadsheet_(config);
  if (!ss) return { ok: false, reason: 'No queue spreadsheet available' };
  const queue = queueLayout_(tab);
  const sheet = ensureQueueTab_(ss, tab, queue.headers);

  sheet.getDataRange().getValues().forEach((row, i) => {
    if (queue.rowKind(row) !== 'fixture' || !row[queue.promptCol]) return;
    sheet.getRange(i + 1, queue.statusCol + 1).setValue('SKIPPED');
    sheet.getRange(i + 1, queue.promptCol + 1).setValue('');
  });

  const testId = newRequestId_('test');
  appendAndAsk_(sheet, queue, [1, 2].map((n) => makeRow(`${testId}-${n}`)));
  return { ok: true, testId };
}

function installReviewQueueFixture_(config) {
  return installFlowTest_(config, QUEUE_TAB_REVIEW, (id) =>
    [new Date(), FIXTURE_MARKER, FIXTURE_MARKER, 'fixture', FIXTURE_MARKER, '', flowTestPrompt_(id), '', id, '', '', '']);
}

function installLearningQueueFixture_(config) {
  return installFlowTest_(config, QUEUE_TAB_LEARNING, (id) =>
    [new Date(), 'tenant', FIXTURE_MARKER, '', flowTestPrompt_(id), '', '', id, '', '', '']);
}

// The newest test's result, or null if there was none:
// { state: 'waiting' | 'passed' | 'failed', message, at }.
function judgeFlowTest_(data, queue) {
  const tests = data.filter((row) => queue.rowKind(row) === 'fixture' && /^test-.+-[12]$/.test(String(row[queue.requestIdCol] || '')));
  if (!tests.length) return null;
  const testId = String(tests[tests.length - 1][queue.requestIdCol]).slice(0, -2);
  const rows = tests.map((row) => ({
    id: String(row[queue.requestIdCol]),
    status: String(row[queue.statusCol] || '').trim(),
    output: String(row[queue.outputCol] || '').trim(),
    queuedAt: new Date(row[queue.timestampCol])
  })).filter((r) => r.id.slice(0, -2) === testId);

  const at = isNaN(rows[0].queuedAt) ? 'an unknown time' : rows[0].queuedAt.toISOString();
  const result = (state, message) => ({ state, message, at });
  const answered = rows.filter((r) => r.output);
  const hasId = (r, id) => r.output.indexOf(id) !== -1;

  if (rows.some((r) => !r.output && r.status !== 'READY' && r.status !== '')) {
    return result('failed', 'the Flow ran but left GeminiFullOutput empty. In its update step, put the Ask Gemini result there.');
  }
  if (answered.some((r) => rows.some((other) => other !== r && hasId(r, other.id)))) {
    return result('failed', 'a row got the other row\'s answer. Put Ask Gemini and the update step inside a "Repeat for each", ' +
      'pick every variable from its current row (never "Full list"), and update the row whose RequestId equals the current row\'s.');
  }
  if (answered.some((r) => !hasId(r, r.id))) {
    return result('failed', 'Gemini answered but did not see the whole prompt. In Ask Gemini, insert PromptText from the variable ' +
      'picker (a typed name looks the same and does nothing) and use nothing else.');
  }
  if (answered.length < rows.length) {
    if (minutesSince_(rows[0].queuedAt) < FLOW_TEST_GIVE_UP_MINS) {
      return result('waiting', `waiting for the Flow, ${answered.length} of ${rows.length} test rows answered.`);
    }
    if (!answered.length) {
      return result('failed', `no answer after ${FLOW_TEST_GIVE_UP_MINS} minutes. In Studio, check that the Flow is on, watches the ${queue.tab} tab, ` +
        'and starts when ReadyStatus is READY. If it was turned on after the test was sent, send a new test.');
    }
    return result('failed', 'only one of the two test rows was answered. Check that Ask Gemini and the update step are inside the ' +
      '"Repeat for each". If they are, Studio skipped a row: send a new test.');
  }
  if (rows.some((r) => r.status !== 'EVALUATED' && r.status !== 'HARVESTED')) {
    return result('failed', 'the answers are right, but ReadyStatus was not set to EVALUATED. Set it in the update step, in capitals.');
  }
  return result('passed', 'the Flow works. Both test rows got their own answer.');
}

// runReviewQueueCanary_/runLearningQueueCanary_ - proves the queue -> harvest
// -> finalize wiring works end to end WITHOUT a live Flow, the same purpose
// cas-ccps's own canary role serves in KOS's Flow Doctrine (see this file's
// header comment). Writes a synthetic row, then simulates the one step only
// a human-built Flow normally performs (writing GeminiFullOutput +
// ReadyStatus = EVALUATED), then runs the exact real harvest/finalize code
// against it - so a canary run genuinely exercises the same code path a
// real Flow answer would, not a separate, unverified stand-in for it.
//
// Safe-target resolution: the review canary targets THIS hub's own repo
// (hubOwner/hubRepo) with a synthetic commitSha ("CANARY-<timestamp>-
// <random>"), never a real commit sha - a real one could collide with the
// decision-log dedup key finalizeReviewResult_'s own logOutcome() uses
// (commitSha + mode), silently poisoning it for a real future review of
// that same commit. The learning canary similarly uses a synthetic
// tenantId ("canary"). Neither is ever set READY, so a live Flow doesn't
// spend a run on it.
//
// Both canaries always answer with the SAFEST possible response
// (has_findings: false / has_proposal: false), regardless of this
// deployment's real DRY_RUN_MODE - an operator may deliberately run a
// canary against an already-live deployment specifically to verify it, and
// the canary itself must never be the thing that files a real issue or
// opens a real PR. That answer shape stops finalizeReviewResult_/
// finalizeTenantLearning_ at their own first "nothing to do" check, before
// either ever reaches a dry-run branch or a write beyond a decision-log/
// usage-log line (review) or nothing at all (learning - see
// finalizeTenantLearning_'s own early return above; it writes nothing until
// past the has_proposal check).
function runReviewQueueCanary_(deps) {
  const config = deps.config || {};
  const hubOwner = config.hubOwner || DEFAULT_HUB_OWNER;
  const hubRepo = config.hubRepo || DEFAULT_HUB_REPO;

  const ss = openQueueSpreadsheet_(config);
  if (!ss) return { ok: false, reason: 'No queue spreadsheet available (QUEUE_SHEET_ID unset and no scriptProperties to auto-create one into)' };
  const sheet = ensureQueueTab_(ss, QUEUE_TAB_REVIEW, RQ_HEADERS);

  const commitSha = 'CANARY-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const promptText = '[Canary probe] This row exists only to prove the ReviewQueue -> harvest -> decision-log ' +
    'pipeline is wired end to end. It is written and answered entirely by runReviewQueueCanary_() itself, never a ' +
    'real Flow - safe to ignore in a Flow you are building against this sheet.';
  const queue = queueLayout_(QUEUE_TAB_REVIEW);
  const { requestId } = enqueueReviewRow_(sheet, { owner: hubOwner, repo: hubRepo, mode: 'canary', commitSha, promptText, hold: true });

  const rowNum = rowOfRequest_(sheet, queue, requestId);
  if (rowNum === -1) return { ok: false, reason: 'Row vanished immediately after being enqueued - something else is writing to this sheet concurrently' };

  // Simulate the one step only a human-built Flow normally performs.
  const safeAnswer = JSON.stringify({ has_findings: false });
  sheet.getRange(rowNum, RQ.GEMINI_FULL_OUTPUT + 1).setValue(safeAnswer);
  sheet.getRange(rowNum, RQ.READY_STATUS + 1).setValue('EVALUATED');

  try {
    finalizeReviewResult_({ owner: hubOwner, repo: hubRepo, mode: 'canary', commitSha, rawContent: safeAnswer }, deps);
    markHarvested_(sheet, queue, rowNum);
    return { ok: true, commitSha, message: 'Canary row enqueued, answered, and harvested end to end - the decision log should show one no_findings entry for mode=canary.' };
  } catch (err) {
    sheet.getRange(rowNum, RQ.READY_STATUS + 1).setValue('ERROR_HARVEST_FAILED');
    return { ok: false, reason: 'Harvest step threw: ' + err.message };
  }
}

function runLearningQueueCanary_(deps) {
  const config = deps.config || {};
  const ss = openQueueSpreadsheet_(config);
  if (!ss) return { ok: false, reason: 'No queue spreadsheet available (QUEUE_SHEET_ID unset and no scriptProperties to auto-create one into)' };
  const sheet = ensureQueueTab_(ss, QUEUE_TAB_LEARNING, LQ_HEADERS);

  const stamp = 'CANARY-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const promptText = '[Canary probe ' + stamp + '] This row exists only to prove the LearningQueue -> harvest ' +
    'pipeline is wired end to end. It is written and answered entirely by runLearningQueueCanary_() itself, never a ' +
    'real Flow - safe to ignore in a Flow you are building against this sheet.';
  const queue = queueLayout_(QUEUE_TAB_LEARNING);
  enqueueLearningRow_(sheet, { kind: 'tenant', tenantId: 'canary', promptText, contextJson: '', requestId: stamp, hold: true });

  const rowNum = rowOfRequest_(sheet, queue, stamp);
  if (rowNum === -1) return { ok: false, reason: 'Row vanished immediately after being enqueued - something else is writing to this sheet concurrently' };

  const safeAnswer = JSON.stringify({ has_proposal: false });
  sheet.getRange(rowNum, LQ.GEMINI_FULL_OUTPUT + 1).setValue(safeAnswer);
  sheet.getRange(rowNum, LQ.READY_STATUS + 1).setValue('EVALUATED');

  try {
    finalizeLearningResult_({ kind: 'tenant', tenantId: 'canary', rawContent: safeAnswer, contextJson: '' }, deps);
    markHarvested_(sheet, queue, rowNum);
    return { ok: true, stamp, message: 'Canary row enqueued, answered, and harvested end to end - finalizeTenantLearning_ should have returned "no cross-spoke pattern" with zero writes.' };
  } catch (err) {
    sheet.getRange(rowNum, LQ.READY_STATUS + 1).setValue('ERROR_HARVEST_FAILED');
    return { ok: false, reason: 'Harvest step threw: ' + err.message };
  }
}

// --- Real (zero-argument) trigger entry points --------------------------
// ScriptApp calls an installed time-trigger's handler with no custom
// arguments - these build real deps the same way Code.js's doPost() does
// and delegate to the DI-testable core functions above. Installed by
// installReviewQueueTriggers() below, by handler NAME (these two), not the
// DI-taking functions themselves.

// One harvest at a time. A harvest reads the EVALUATED rows, files each
// one's issue or PR, then marks the row; two overlapping runs (the
// trigger and a run from the editor) would both read a row before either
// marked it, and file it twice. It takes the user lock, not the script lock
// the poller holds: every trigger and editor run here is the owner, so the
// user lock serializes harvests against each other, while a long harvest
// can't make a weekly poll skip its only run of the week.
function withHarvestLock_(tag, fn) {
  const lock = LockService.getUserLock();
  if (!lock.tryLock(30000)) {
    Logger.log(tag + ' Another harvest is still running; skipped this run.');
    return null;
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function runHarvestReviewResults(e) {
  requireTriggerOrOwner_(e);
  const config = loadConfig_();
  config.scriptProperties = PropertiesService.getScriptProperties();
  const githubFactory = (token) => makeGithubClient(UrlFetchApp.fetch, token);
  const hubGithub = makeGithubClient(UrlFetchApp.fetch, config.globalGithubToken);
  withHarvestLock_('[ReviewQueue]', () => answerThenHarvest_(QUEUE_TAB_REVIEW, config,
    () => harvestReviewResults_({ githubFactory, hubGithub, base64Encode, base64Decode, config })));
}

function runHarvestLearningResults(e) {
  requireTriggerOrOwner_(e);
  const config = loadConfig_();
  config.scriptProperties = PropertiesService.getScriptProperties();
  const githubFactory = (token) => makeGithubClient(UrlFetchApp.fetch, token);
  const hubGithub = makeGithubClient(UrlFetchApp.fetch, config.globalGithubToken);
  withHarvestLock_('[LearningQueue]', () => answerThenHarvest_(QUEUE_TAB_LEARNING, config,
    () => harvestLearningResults_({ githubFactory, hubGithub, base64Encode, base64Decode, config })));
}

// Manual admin actions - run once from the Apps Script IDE's function
// picker (select one of these, click Run, check the Executions log for the
// returned result) whenever you want to check this deployment's wiring
// without waiting on a real Flow or real traffic. Never installed on a
// trigger - these are on-demand checks, not part of the running pipeline.
function runReviewQueueCanaryNow() {
  requireOwner_();
  const config = loadConfig_();
  config.scriptProperties = PropertiesService.getScriptProperties();
  const githubFactory = (token) => makeGithubClient(UrlFetchApp.fetch, token);
  const hubGithub = makeGithubClient(UrlFetchApp.fetch, config.globalGithubToken);
  const result = runReviewQueueCanary_({ githubFactory, hubGithub, base64Encode, base64Decode, config });
  Logger.log('[ReviewQueue] Canary result: ' + JSON.stringify(result));
  return result;
}

function runLearningQueueCanaryNow() {
  requireOwner_();
  const config = loadConfig_();
  config.scriptProperties = PropertiesService.getScriptProperties();
  const githubFactory = (token) => makeGithubClient(UrlFetchApp.fetch, token);
  const hubGithub = makeGithubClient(UrlFetchApp.fetch, config.globalGithubToken);
  const result = runLearningQueueCanary_({ githubFactory, hubGithub, base64Encode, base64Decode, config });
  Logger.log('[LearningQueue] Canary result: ' + JSON.stringify(result));
  return result;
}

// The liveness checks take `config` because doPost-style callers already
// have one. Run from the editor's function picker they get none, open no
// spreadsheet and log nothing - the owner's first check of a newly built Flow
// (2026-11-02) came back as an empty execution log for exactly that reason.
// These wrappers load the config the way the binding check does and log a
// sentence a person can act on, not just the raw counts.
// hubAnswers: the hub answers the queue itself (queue_answerer.js), so there
// is no Flow to name.
function describeLiveness_(report, queueConfigured, hubAnswers) {
  if (!queueConfigured) return 'No queue spreadsheet: QUEUE_SHEET_ID is not set, so there is nothing to check yet.';
  const waiting = report.ready + ' waiting' + (report.ready ? ' (oldest ' + report.oldestReadyMins + ' min)' : '');
  const parts = [];
  if (report.overdue > 0 && report.everAnswered) {
    parts.push((hubAnswers ? 'The hub' : 'The Flow') + ' has stopped answering: ' + report.overdue + ' row(s) queued since its last answer are overdue; ' + waiting + '.');
  } else if (report.everAnswered) {
    parts.push((hubAnswers ? 'The queue is being answered: ' : 'A Flow has answered: ') + report.answered + ' answered row(s), ' + waiting + '.');
  } else if (report.ready > 0) {
    parts.push((hubAnswers ? 'Nothing has been answered yet: ' : 'No Flow has answered yet: ') + report.ready + ' row(s) waiting, oldest ' + report.oldestReadyMins + ' min.');
  } else if (report.stuckAtReady + report.emptyOutput + report.gaveUp === 0) {
    parts.push('The queue is empty: nothing waiting and nothing answered.');
  }
  if (report.stuckAtReady > 0) parts.push(report.stuckAtReady + ' row(s) have an answer but ReadyStatus is not EVALUATED - the Flow\'s update step must set both on the same row.');
  if (report.emptyOutput > 0) parts.push(report.emptyOutput + ' row(s) were marked done with no answer in GeminiFullOutput.');
  if (report.gaveUp > 0) parts.push(report.gaveUp + ' row(s) got no usable answer in ' + ANSWER_MAX_ATTEMPTS + ' attempts (ERROR_NO_ANSWER); type READY there to try again.');
  if (report.harvestFailed > 0) parts.push(report.harvestFailed + ' answer(s) could not be processed by the hub (ERROR_HARVEST_FAILED or ERROR_UNUSABLE_ANSWER); see the harvest run\'s log.');
  if (report.missed > 0) parts.push(report.missed + ' older row(s) were never answered, though later ones were.');
  if (report.unreadableTime > 0) parts.push(report.unreadableTime + ' unanswered row(s) have an unreadable Timestamp and count as overdue or missed.');
  if (report.test) parts.push('Flow test of ' + report.test.at + ': ' + report.test.message);
  return parts.join(' ');
}

function runReviewQueueLivenessNow() {
  requireOwner_();
  const config = loadConfig_();
  config.scriptProperties = PropertiesService.getScriptProperties();
  // Checked here rather than left to openQueueSpreadsheet_, which would
  // create a new spreadsheet: a check should not change what it checks.
  const report = config.queueSheetId ? checkReviewQueueLiveness_(config) : emptyLivenessReport_();
  Logger.log('[ReviewQueue] Liveness: ' + describeLiveness_(report, !!config.queueSheetId, config.hubAnswersQueue) + ' ' + JSON.stringify(report));
  return report;
}

function runLearningQueueLivenessNow() {
  requireOwner_();
  const config = loadConfig_();
  config.scriptProperties = PropertiesService.getScriptProperties();
  // Checked here rather than left to openQueueSpreadsheet_, which would
  // create a new spreadsheet: a check should not change what it checks.
  const report = config.queueSheetId ? checkLearningQueueLiveness_(config) : emptyLivenessReport_();
  Logger.log('[LearningQueue] Liveness: ' + describeLiveness_(report, !!config.queueSheetId, config.hubAnswersQueue) + ' ' + JSON.stringify(report));
  return report;
}

function runReviewQueueBindingCheckNow() {
  requireOwner_();
  const config = loadConfig_();
  config.scriptProperties = PropertiesService.getScriptProperties();
  const result = checkReviewQueueBinding_(config);
  Logger.log('[ReviewQueue] Binding check: ' + JSON.stringify(result));
  return result;
}

function runLearningQueueBindingCheckNow() {
  requireOwner_();
  const config = loadConfig_();
  config.scriptProperties = PropertiesService.getScriptProperties();
  const result = checkLearningQueueBinding_(config);
  Logger.log('[LearningQueue] Binding check: ' + JSON.stringify(result));
  return result;
}

function installReviewQueueFixtureNow() {
  requireOwner_();
  const config = loadConfig_();
  config.scriptProperties = PropertiesService.getScriptProperties();
  const result = installReviewQueueFixture_(config);
  Logger.log('[ReviewQueue] Fixture install: ' + JSON.stringify(result));
  return result;
}

function installLearningQueueFixtureNow() {
  requireOwner_();
  const config = loadConfig_();
  config.scriptProperties = PropertiesService.getScriptProperties();
  const result = installLearningQueueFixture_(config);
  Logger.log('[LearningQueue] Fixture install: ' + JSON.stringify(result));
  return result;
}

// One-time admin action - run once from the Apps Script IDE's function
// picker (select installReviewQueueTriggers, click Run), or via
// `clasp run installReviewQueueTriggers` - see README.md. Same
// idempotent-by-handler-name convention as cas-ccps's
// installFlowInputTriggers(): safe to re-run, never installs a duplicate.
// ScriptApp's time-based trigger API only accepts
// everyMinutes(1|5|10|15|30) - confirmed the hard way there too
// (everyMinutes(2) throws "The value you passed to everyMinutes was
// invalid" on a real account).
function installReviewQueueTriggers() {
  requireOwner_();
  return installReviewQueueTriggers_();
}

function installReviewQueueTriggers_() {
  const existing = ScriptApp.getProjectTriggers().map((t) => t.getHandlerFunction());
  if (existing.indexOf('runHarvestReviewResults') === -1) {
    // Nobody waits on a review, and a consumer Google account is reported to
    // get about 90 minutes of trigger time a day, so not more often. A
    // trigger that already exists keeps its own schedule.
    ScriptApp.newTrigger('runHarvestReviewResults').timeBased().everyMinutes(30).create();
    Logger.log('[ReviewQueue] Installed runHarvestReviewResults - every 30 minutes.');
  }
  if (existing.indexOf('runHarvestLearningResults') === -1) {
    ScriptApp.newTrigger('runHarvestLearningResults').timeBased().everyMinutes(30).create();
    Logger.log('[ReviewQueue] Installed runHarvestLearningResults - every 30 minutes.');
  }
}
