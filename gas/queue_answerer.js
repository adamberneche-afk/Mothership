// Answers the queue's waiting rows by calling an AI model directly, in place
// of the Workspace Studio Flow (review_queue.js). For an account where a
// Gemini API key is allowed.
//
// Switched on by Script Property HUB_ANSWERS_QUEUE = "true", with AI_API_KEY,
// AI_MODEL and AI_BASE_URL (any OpenAI-compatible chat/completions API). It
// is its own switch, not "a key is set", because a leftover key must never
// make the hub and a Flow answer the same row. Turn the Flows off first.
//
// It runs inside the two harvest triggers, under the harvest lock, just
// before the harvest: take a waiting row, send its PromptText, write the
// answer to GeminiFullOutput, set ReadyStatus to EVALUATED. Validation,
// dry-run, the rate cap and filing all stay in the harvest.
//
// A failure is never an answer. What it does to the row depends on whose
// fault it is:
//   setup  (bad key, wrong model or address): no row's fault. The run stops,
//          the rows wait, and the execution fails so the owner is told.
//   limit  (429): the run stops and the rows wait for the next one.
//   outage (5xx, no connection) or refused (any other 4xx): could be either,
//          so one tiny prompt is sent to find out. If the model answers it,
//          the trouble is this row's: one attempt. If not, the run stops
//          and the rows wait, as for a limit (outage) or for setup (refused).
//   row    (empty, cut-off or non-JSON answer): one attempt.
// Attempts are kept in ReadyStatus: READY, RETRY_1, RETRY_2, then
// ERROR_NO_ANSWER, which fails the execution once. Typing READY there tries
// again. flow_monitor.js emails the owner if rows go overdue.

const ANSWER_MAX_ATTEMPTS = 3;
// Apps Script stops a run at 6 minutes, and the harvest needs its share.
const ANSWER_MAX_ROWS_PER_RUN = 10;
const ANSWER_START_BUDGET_MS = 2 * 60 * 1000;
const MODEL_CHECK_PROMPT = 'Respond with ONLY this JSON: {"ok": true}';
const QUEUE_ANSWERER_STATUS_KEY = 'QUEUE_ANSWERER_STATUS';

// Functions, not consts: the column maps live in review_queue.js, which
// Apps Script may load after this file.
function answerableQueue_(tab) {
  if (tab === QUEUE_TAB_REVIEW) {
    return { headers: RQ_HEADERS, statusCol: RQ.READY_STATUS, promptCol: RQ.PROMPT_TEXT, outputCol: RQ.GEMINI_FULL_OUTPUT, rowKind: reviewRowKind_ };
  }
  return { headers: LQ_HEADERS, statusCol: LQ.READY_STATUS, promptCol: LQ.PROMPT_TEXT, outputCol: LQ.GEMINI_FULL_OUTPUT, rowKind: learningRowKind_ };
}

// How many attempts a waiting row has had; null for a row not waiting.
function answerAttempts_(status) {
  if (status === 'READY') return 0;
  const m = /^RETRY_(\d+)$/.exec(status);
  return m ? Number(m[1]) : null;
}

// What is missing or unusable in the settings, or '' when they're complete.
function modelSettingsProblem_(config) {
  const missing = [['AI_API_KEY', config.aiApiKey], ['AI_MODEL', config.aiModel], ['AI_BASE_URL', config.aiBaseUrl]]
    .filter(([, value]) => !String(value || '').trim()).map(([name]) => name);
  if (missing.length) return `HUB_ANSWERS_QUEUE is true but ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not set`;
  if (!/^https:\/\//i.test(String(config.aiBaseUrl).trim())) return 'AI_BASE_URL must start with https://';
  return '';
}

// The API's own error message, short, and never with the key in it.
function modelErrorDetail_(text, apiKey) {
  let message = '';
  try {
    const parsed = JSON.parse(text);
    // Gemini wraps this endpoint's errors in a one-item array.
    const body = Array.isArray(parsed) ? parsed[0] : parsed;
    message = String((body && body.error && body.error.message) || '');
  } catch (e) {
    message = '';
  }
  return message.split(apiKey).join('[key]').replace(/\s+/g, ' ').slice(0, 200);
}

// Models often wrap JSON in a Markdown code fence even when told not to.
function stripCodeFence_(text) {
  const m = /^```[a-z]*\s*\n([\s\S]*?)\n?```$/i.exec(text.trim());
  return (m ? m[1] : text).trim();
}

// One call. Returns { ok: true, text } with text a JSON object, or
// { ok: false, kind, detail }, kind as in this file's header. Only a JSON
// object is accepted, so nothing a model writes can land in the sheet as a
// formula.
function askModel_(prompt, config, httpFetch) {
  const apiKey = String(config.aiApiKey).trim();
  let status, body;
  try {
    const response = httpFetch(aiUrl_(config.aiBaseUrl, '/chat/completions'), {
      method: 'post',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      payload: JSON.stringify({
        model: String(config.aiModel).trim(),
        // No temperature, top_p or top_k: current Gemini models ignore them,
        // and Google says later ones will refuse the whole call.
        messages: [{ role: 'user', content: prompt }]
      }),
      muteHttpExceptions: true
    });
    status = response.getResponseCode();
    body = response.getContentText();
  } catch (e) {
    return { ok: false, kind: 'outage', detail: 'no response: ' + String(e.message).split(apiKey).join('[key]').slice(0, 200) };
  }

  if (status < 200 || status >= 300) {
    const message = modelErrorDetail_(body, apiKey);
    const detail = `HTTP ${status}${message ? ': ' + message : ''}`;
    if (status === 429) return { ok: false, kind: 'limit', detail };
    if (status >= 500) return { ok: false, kind: 'outage', detail };
    // Gemini reports a bad key as a 400, not a 401.
    if ([401, 402, 403, 404].indexOf(status) !== -1 || /api key/i.test(message)) return { ok: false, kind: 'setup', detail };
    return { ok: false, kind: 'refused', detail };
  }

  let choice;
  try {
    choice = JSON.parse(body).choices[0];
  } catch (e) {
    choice = null;
  }
  const content = choice && choice.message && choice.message.content;
  if (typeof content !== 'string' || !content.trim()) return { ok: false, kind: 'row', detail: 'the model returned no text' };
  if (choice.finish_reason === 'length') return { ok: false, kind: 'row', detail: 'the answer was cut off at the length limit' };
  const text = stripCodeFence_(content);
  let answer;
  try {
    answer = JSON.parse(text);
  } catch (e) {
    answer = null;
  }
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return { ok: false, kind: 'row', detail: 'the answer was not a JSON object' };
  return { ok: true, text };
}

// Whose fault a failed call was: 'row', or why the run has to stop.
function blameFor_(result, ask) {
  if (result.kind !== 'refused' && result.kind !== 'outage') return result.kind;
  const probe = ask(MODEL_CHECK_PROMPT);
  if (probe.ok || probe.kind === 'row') return 'row';
  return probe.kind === 'refused' ? 'setup' : probe.kind;
}

// The testable core, for one tab. ask(prompt) is askModel_ with its
// settings. Returns { answered, retrying, gaveUp, waiting, stopped }, where
// stopped is '' or why the run ended early.
function answerWaitingRows_(sheet, queue, ask, nowMs) {
  const clock = nowMs || Date.now;
  const startedAt = clock();
  const data = sheet.getDataRange().getValues();
  const report = { answered: 0, retrying: 0, gaveUp: 0, waiting: 0, stopped: '', lastError: '' };
  let asked = 0;

  const recordAttempt = (rowNum, attempts, detail) => {
    const next = attempts + 1;
    const givingUp = next >= ANSWER_MAX_ATTEMPTS;
    sheet.getRange(rowNum, queue.statusCol + 1).setValue(givingUp ? 'ERROR_NO_ANSWER' : 'RETRY_' + next);
    report[givingUp ? 'gaveUp' : 'retrying']++;
    Logger.log(`[QueueAnswerer] Row ${rowNum}: attempt ${next} of ${ANSWER_MAX_ATTEMPTS} failed: ${detail}`);
  };

  for (let i = 1; i < data.length; i++) {
    const attempts = answerAttempts_(String(data[i][queue.statusCol] || '').trim());
    // The canary answers its own row; a fixture is for testing a Flow.
    if (attempts === null || queue.rowKind(data[i]) !== 'real') continue;
    if (report.stopped || asked >= ANSWER_MAX_ROWS_PER_RUN || clock() - startedAt > ANSWER_START_BUDGET_MS) {
      report.waiting++;
      continue;
    }
    const rowNum = i + 1;
    asked++;
    const result = ask(String(data[i][queue.promptCol] || ''));
    if (result.ok) {
      try {
        // The answer before the status: the harvest acts on the status.
        sheet.getRange(rowNum, queue.outputCol + 1).setValue(result.text);
        sheet.getRange(rowNum, queue.statusCol + 1).setValue('EVALUATED');
        SpreadsheetApp.flush();
        report.answered++;
        continue;
      } catch (e) {
        // A cell holds 50,000 characters.
        result.kind = 'row';
        result.detail = 'the answer could not be written to the sheet: ' + e.message;
      }
    }
    report.lastError = result.detail;
    const blame = blameFor_(result, ask);
    if (blame === 'row') {
      recordAttempt(rowNum, attempts, result.detail);
    } else {
      report.stopped = blame;
      report.waiting++;
    }
  }
  return report;
}

function readAnswererStatus_(props) {
  try {
    const status = JSON.parse((props && props.getProperty(QUEUE_ANSWERER_STATUS_KEY)) || '{}');
    return status && typeof status === 'object' && !Array.isArray(status) ? status : {};
  } catch (e) {
    return {};
  }
}

// Answers one tab's waiting rows. Returns '' or a sentence the owner has to
// act on. An empty queue makes no call and records nothing.
function answerQueue_(tab, config, httpFetch) {
  const ss = openQueueSpreadsheet_(config);
  if (!ss) return '';
  const queue = answerableQueue_(tab);
  const sheet = ensureQueueTab_(ss, tab, queue.headers);
  const settingsProblem = modelSettingsProblem_(config);
  const ask = settingsProblem
    ? () => ({ ok: false, kind: 'setup', detail: settingsProblem })
    : (prompt) => askModel_(prompt, config, httpFetch);
  const report = answerWaitingRows_(sheet, queue, ask);
  if (report.answered + report.retrying + report.gaveUp + report.waiting === 0) return '';

  Logger.log(`[QueueAnswerer] ${tab}: ${JSON.stringify(report)}`);
  if (config.scriptProperties) {
    const status = readAnswererStatus_(config.scriptProperties);
    status[tab] = Object.assign({ at: new Date().toISOString() }, report);
    config.scriptProperties.setProperty(QUEUE_ANSWERER_STATUS_KEY, JSON.stringify(status));
  }
  const problems = [];
  if (report.stopped === 'setup') problems.push(`${tab}: the model could not be called (${report.lastError}). Rows are waiting; fix the AI settings.`);
  if (report.gaveUp > 0) problems.push(`${tab}: gave up on ${report.gaveUp} row(s) after ${ANSWER_MAX_ATTEMPTS} attempts (last error: ${report.lastError}). They are marked ERROR_NO_ANSWER; type READY there to try again.`);
  return problems.join(' ');
}

// What the harvest triggers run, under the harvest lock. The harvest goes
// ahead even when answering failed: earlier answers still have to be filed.
function answerThenHarvest_(tab, config, harvest) {
  if (!config.hubAnswersQueue) return harvest();
  let problem;
  try {
    problem = answerQueue_(tab, config, UrlFetchApp.fetch);
  } catch (e) {
    problem = `${tab}: answering failed: ${e.message}`;
  }
  const result = harvest();
  // Fails the execution, which Apps Script reports to the owner.
  if (problem) throw new Error('Queue answerer: ' + problem);
  return result;
}

// Run from the editor after changing the AI settings. One tiny real call,
// sent whether or not HUB_ANSWERS_QUEUE is on yet; touches no queue row.
function runQueueAnswererCheckNow() {
  requireOwner_();
  const props = PropertiesService.getScriptProperties();
  const config = loadConfig_();
  const problem = modelSettingsProblem_(config);
  const result = problem
    ? { ok: false, kind: 'setup', detail: problem.replace('HUB_ANSWERS_QUEUE is true but ', '') }
    : askModel_(MODEL_CHECK_PROMPT, config, UrlFetchApp.fetch);
  Logger.log(`[QueueAnswerer] The model ${result.ok ? 'answered: ' + result.text : `did not answer (${result.kind}): ${result.detail}`}`);
  Logger.log(`[QueueAnswerer] HUB_ANSWERS_QUEUE is ${config.hubAnswersQueue ? 'on: the hub answers the queue' : 'off: a Workspace Flow has to answer the queue'}.`);
  Logger.log(`[QueueAnswerer] Last runs: ${JSON.stringify(readAnswererStatus_(props))}`);
  return result;
}
