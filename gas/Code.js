// Apps Script Web App entry point. Deploy this project ("Deploy" > "New
// deployment" > type "Web app", "Execute as: Me", "Who has access: Anyone")
// to get a stable HTTPS URL that GitHub Actions can POST to - with no
// deployment-protection wall to fight, unlike the Vercel deployment this
// replaces.
//
// Apps Script Web Apps expose exactly one URL, not one route per file the
// way Vercel's api/*.js did - callers pick an endpoint via a query
// parameter (?endpoint=autonomous_agent or ?endpoint=recursive_learning),
// appended to the deployed URL. See README.md's "Apps Script Deployment"
// section for the exact URLs each workflow should be pointed at.
//
// Real limitation worth knowing: Apps Script Web Apps always answer with
// HTTP 200 for a request the script actually handles (a script exception
// that escapes doPost is the one way to get anything else, and that's a
// Google-rendered error page, not JSON) - there's no way to set an
// arbitrary status code the way Vercel's res.status(x) could. The intended
// `httpStatus` (400 for bad input, 200 for everything else) is preserved
// inside the JSON body as `_httpStatus` instead, since nothing that calls
// this endpoint today branches on the transport-level status code anyway.
// GET requests: only ?endpoint=settings does anything real (see
// gas/settings.js) - a small, token-gated page for viewing/updating this
// deployment's config without reopening the Apps Script IDE every time.
// Anything else just says what this URL is, since there was no doGet at all
// before this - GET requests used to fall through to Apps Script's own
// default error page, which said nothing useful either.
function doGet(e) {
  const endpoint = (e && e.parameter && e.parameter.endpoint) || '';
  if (endpoint === 'settings') {
    return renderSettingsPage_((e && e.parameter && e.parameter.token) || '');
  }
  if (endpoint === 'health') {
    return renderHealthResponse();
  }
  return HtmlService.createHtmlOutput(
    '<!doctype html><html><body><p>Mothership hub webhook endpoint. POST requests only.</p></body></html>'
  );
}

// Minimal liveness endpoint for scripts/smoke-test.js to hit right after a
// CD deploy - zero PropertiesService/UrlFetchApp/GitHub/AI calls,
// deliberately, so it can't itself be the thing that's broken. Doesn't
// carry a deployed-commit identifier - clasp/Apps Script has no equivalent
// automatic value to read (a real platform difference, not an oversight);
// the smoke test that hits this only ever checks `status === 'ok'`.
function renderHealthResponse() {
  return ContentService
    .createTextOutput(JSON.stringify({ status: 'ok', timestamp: new Date().toISOString() }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  const endpoint = (e && e.parameter && e.parameter.endpoint) || 'autonomous_agent';

  let reqBody = {};
  try {
    if (e && e.postData && e.postData.contents) {
      reqBody = JSON.parse(e.postData.contents);
    }
  } catch (err) {
    reqBody = {};
  }

  const config = loadConfig_();
  // githubFactory defers client construction until processRequest_/
  // runRecursiveLearning_ know which tenant's credential to use (decision
  // #1 in lessons.md's multi-tenancy entry) - hubGithub stays the one,
  // hub-repo-scoped client (still GLOBAL_GITHUB_TOKEN under the hood) used
  // only for this hub's own registry/usage-log reads/writes, never for a
  // tenant's spoke operations. config.scriptProperties lets
  // resolveSecretRef's env: scheme read other Script Properties by name.
  const githubFactory = (token) => makeGithubClient(UrlFetchApp.fetch, token);
  const hubGithub = makeGithubClient(UrlFetchApp.fetch, config.globalGithubToken);
  config.scriptProperties = PropertiesService.getScriptProperties();

  let result;
  try {
    if (endpoint === 'recursive_learning') {
      // Operator-only, same gate as install-triggers: ADMIN_SETTINGS_TOKEN
      // as `adminToken` in the POST body. It used to have no check at all
      // on a web app anyone can reach. The token is dropped before the
      // body goes any further. See requireAdminToken_() in settings.js.
      requireAdminToken_(reqBody.adminToken);
      const { adminToken, ...learningBody } = reqBody;
      result = runRecursiveLearning_(learningBody, { githubFactory, hubGithub, base64Encode, base64Decode, config });
    } else if (endpoint === 'install-triggers') {
      // POST only, token in the body, so it never lands in a URL or a log.
      // See installHubTriggers() in settings.js.
      result = { httpStatus: 200, body: installHubTriggers(reqBody.adminToken) };
    } else {
      result = processRequest_(reqBody, { githubFactory, hubGithub, base64Encode, base64Decode, config });
    }
  } catch (err) {
    result = /^Unauthorized(:|$)/.test(err.message)
      ? { httpStatus: 401, body: { error: err.message } }
      : { httpStatus: 500, body: { error: err.message } };
  }

  const responseBody = Object.assign({}, result.body, { _httpStatus: result.httpStatus });
  return ContentService
    .createTextOutput(JSON.stringify(responseBody))
    .setMimeType(ContentService.MimeType.JSON);
}

// Config lives in Script Properties (Project Settings > Script Properties,
// or `clasp` / the Apps Script API) - the equivalent of Vercel's
// per-project environment variables. Same defaults-that-fail-safe behavior
// (a missing DRY_RUN_MODE still means dry-run, handled inside
// processRequest_/runRecursiveLearning_ exactly as before).
//
// AI_API_KEY/AI_MODEL/AI_BASE_URL are used only when HUB_ANSWERS_QUEUE is
// "true" (queue_answerer.js); otherwise a Workspace Flow answers the queue.
function loadConfig_() {
  const props = PropertiesService.getScriptProperties();
  return {
    aiApiKey: props.getProperty('AI_API_KEY'),
    aiModel: props.getProperty('AI_MODEL'),
    aiBaseUrl: props.getProperty('AI_BASE_URL'),
    // Whether the hub answers its own queue (queue_answerer.js) or leaves
    // it to a Workspace Flow.
    hubAnswersQueue: String(props.getProperty('HUB_ANSWERS_QUEUE') || '').trim().toLowerCase() === 'true',
    globalGithubToken: props.getProperty('GLOBAL_GITHUB_TOKEN'),
    dryRunMode: props.getProperty('DRY_RUN_MODE'),
    rateCapPerRepoPerDay: props.getProperty('RATE_CAP_PER_REPO_PER_DAY'),
    hubOwner: props.getProperty('HUB_GITHUB_OWNER'),
    hubRepo: props.getProperty('HUB_GITHUB_REPO'),
    // ID of the single Google Sheet holding both the ReviewQueue and
    // LearningQueue tabs - the hand-off point between this code and a
    // human-built Workspace Studio Flow's native inference step. See
    // review_queue.js's header comment and README.md's "Deploy Without
    // Vercel" section for the one-time setup this requires.
    queueSheetId: props.getProperty('QUEUE_SHEET_ID')
  };
}

// Utilities.base64Encode/base64Decode wrapped to a plain (string) => string
// signature, matching what autonomous_agent.js/recursive_learning.js
// inject and call - and matching Buffer's behavior in the original Vercel
// code closely enough that porting the call sites was a rename, not a
// rewrite.
function base64Encode(str) {
  return Utilities.base64Encode(str, Utilities.Charset.UTF_8);
}

function base64Decode(b64) {
  return Utilities.newBlob(Utilities.base64Decode(b64)).getDataAsString('UTF-8');
}
