// Local verification harness for gas/Code.js's doPost() - the routing and
// config-loading layer no other test covers. Since Code.js references
// Apps Script-only globals (UrlFetchApp, PropertiesService, ContentService,
// Utilities) that don't exist outside a real deployment, this seeds fakes
// for all four into the same vm sandbox the harness uses to load the real
// gas/*.js files, then drives doPost() exactly as the platform would.
//
// Usage: node scripts/dev-test-gas-code.mjs

import { readFileSync } from 'fs';
import { loadGasGlobals } from './gas-test-harness.mjs';
import { makeFakeSpreadsheet, makeFakeSpreadsheetApp } from './gas-sheet-fakes.mjs';

let failures = 0;

function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}

function b64(str) {
  return Buffer.from(str, 'utf8').toString('base64');
}
function unb64(str) {
  return Buffer.from(str, 'base64').toString('utf8');
}

// A single fake UrlFetchApp.fetch answers both the GitHub-shaped calls
// `github.js` makes and the AI chat-completions call Code.js wires up as
// `aiFetch` - both go through the exact same primitive in real Apps
// Script, so faking them identically here is the faithful choice, not a
// shortcut.
function makeFakeUrlFetchApp({ aiJsonContent, githubResponses = {} } = {}) {
  const calls = [];
  return {
    calls,
    fetch: (url, options) => {
      calls.push({ url, options });
      if (url.includes('api.github.com')) {
        // Longest-match-wins: '/commits/abc123' must beat '/commits' when a
        // URL matches both, or the more specific mock never fires.
        const match = Object.keys(githubResponses)
          .filter((k) => url.includes(k))
          .sort((a, b) => b.length - a.length)[0];
        if (match) return githubResponses[match];
        return { getResponseCode: () => 404, getContentText: () => '{}' };
      }
      // AI call
      return {
        getResponseCode: () => 200,
        getContentText: () => JSON.stringify({ choices: [{ message: { content: aiJsonContent } }] })
      };
    }
  };
}

function makeFakePropertiesService(props) {
  return {
    getScriptProperties: () => ({
      getProperty: (key) => (props[key] !== undefined ? props[key] : null),
      setProperty: (key, value) => { props[key] = String(value); }
    })
  };
}

function makeFakeContentService() {
  return {
    MimeType: { JSON: 'JSON' },
    createTextOutput(text) {
      const output = {
        _text: text,
        setMimeType(mt) {
          output._mimeType = mt;
          return output;
        }
      };
      return output;
    }
  };
}

// Only doGet's plain-info-page fallback needs this - the real HtmlService
// API is much larger, but nothing here exercises more than
// createHtmlOutput(text).
function makeFakeHtmlService() {
  return {
    createHtmlOutput(text) {
      return { _text: text };
    }
  };
}

function makeFakeUtilities() {
  return {
    Charset: { UTF_8: 'UTF-8' },
    base64Encode: (str) => b64(str),
    base64Decode: (b64str) => Buffer.from(b64str, 'base64'),
    newBlob: (bytes) => ({
      getDataAsString: () => Buffer.from(bytes).toString('utf8')
    })
  };
}

const NO_FINDING_JSON = JSON.stringify({
  has_findings: false,
  action_summary: '',
  code_patch: '',
  value_impact: { reasoning: '' }
});

function loadCodeWithFakes({ props = {}, aiJsonContent = NO_FINDING_JSON, githubResponses = {}, spreadsheetsById = {} } = {}) {
  const urlFetchApp = makeFakeUrlFetchApp({ aiJsonContent, githubResponses });
  const spreadsheetApp = makeFakeSpreadsheetApp(spreadsheetsById);
  const openByIdCalls = [];
  const trackedSpreadsheetApp = {
    ...spreadsheetApp,
    openById: (id) => { openByIdCalls.push(id); return spreadsheetApp.openById(id); }
  };
  const seed = {
    UrlFetchApp: urlFetchApp,
    PropertiesService: makeFakePropertiesService(props),
    ContentService: makeFakeContentService(),
    HtmlService: makeFakeHtmlService(),
    Utilities: makeFakeUtilities(),
    SpreadsheetApp: trackedSpreadsheetApp,
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    Logger: { log: () => {} }
  };
  const context = loadGasGlobals('constants.js', 'github.js', 'review_queue.js', 'autonomous_agent.js', 'recursive_learning.js', 'deploy_version_marker.js', 'deploy_version_report.js', 'spoke_poller.js', 'settings.js', 'Code.js', seed);
  return { context, urlFetchApp, openByIdCalls };
}

// A 404 for any GitHub content/commit lookup, and the AI returning
// "no findings" - the shortest path through processRequest_ that still
// exercises doPost's full routing and response-shaping.
const NOT_FOUND = { getResponseCode: () => 404, getContentText: () => '{}' };

// Registers 'o'/'r' (every generic doPost test below's owner/repo) as a
// real spoke on a tenant whose caller key is GENERIC_TEST_CALLER_KEY (caller
// auth fails closed, so every tenant needs one) - processRequest_() now
// rejects an owner/repo that isn't a registered spoke outright (see
// autonomous_agent.js's resolveTenantIdForSpoke), and these tests exist to
// exercise doPost's routing/config-loading, not tenant resolution. Longer
// than the generic '/contents/' NOT_FOUND key below, so the harness's
// longest-match-wins URL matching picks this one for these two specific
// paths instead.
function jsonFileResponse(value) {
  return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ content: b64(JSON.stringify(value)) }) };
}
const GENERIC_SPOKE_RESPONSES = {
  'contents/spokes.json': jsonFileResponse([
    { tenantId: 'generic', owner: 'o', repo: 'r', addedAt: '2026-08-13T00:00:00Z', status: 'active' }
  ]),
  'contents/tenants.json': jsonFileResponse([
    { tenantId: 'generic', name: 'Generic test tenant', status: 'active', plan: 'internal', quota: { reviewsPerMonth: null }, callerKeyRef: 'env:GENERIC_TEST_CALLER_KEY', createdAt: '2026-08-13T00:00:00Z' }
  ])
};

function testDefaultsToAutonomousAgentWhenNoEndpointGiven() {
  console.log("doPost defaults to autonomous_agent when no ?endpoint= is given (matches Vercel's original default route)");
  const { context } = loadCodeWithFakes({
    props: { DRY_RUN_MODE: 'true', GENERIC_TEST_CALLER_KEY: 'generic-caller-key' },
    githubResponses: { '/commits': NOT_FOUND, '/contents/': NOT_FOUND, ...GENERIC_SPOKE_RESPONSES }
  });
  const e = { parameter: {}, postData: { contents: JSON.stringify({ owner: 'o', repo: 'r', mode: 'debug', callerKey: 'generic-caller-key' }) } };
  const output = context.doPost(e);
  const body = JSON.parse(output._text);
  check('routed to autonomous_agent (a diff-shaped Skipped response, not a spokes.json one)', body.reason === 'No usable code diff found for the latest commit');
  check('mime type is set to JSON', output._mimeType === 'JSON');
}

function testExplicitEndpointRoutesToRecursiveLearning() {
  console.log('doPost routes to recursive_learning when ?endpoint=recursive_learning is given with the right admin token');
  const { context } = loadCodeWithFakes({
    props: { DRY_RUN_MODE: 'true', ADMIN_SETTINGS_TOKEN: 'admin-tok' },
    githubResponses: { 'spokes.json': { getResponseCode: () => 200, getContentText: () => JSON.stringify({ content: b64('[]') }) } }
  });
  const e = { parameter: { endpoint: 'recursive_learning' }, postData: { contents: JSON.stringify({ adminToken: 'admin-tok' }) } };
  const output = context.doPost(e);
  const body = JSON.parse(output._text);
  check('routed to runRecursiveLearning_ (its distinct "no spokes" message)', /no spokes/i.test(body.reason || ''));
}

// ?endpoint=recursive_learning used to run for any caller on a web app
// anyone can reach. It now takes the same POST-body admin token as
// install-triggers.
function testRecursiveLearningRefusesWithoutTheAdminToken() {
  console.log('doPost(?endpoint=recursive_learning) refuses a missing or wrong admin token with 401, and never runs');
  const cases = [
    { name: 'no token', contents: '{}' },
    { name: 'wrong token', contents: JSON.stringify({ adminToken: 'guess' }) },
    { name: 'token in the URL instead of the body', contents: '{}', param: 'admin-tok' }
  ];
  for (const c of cases) {
    const { context, urlFetchApp } = loadCodeWithFakes({ props: { DRY_RUN_MODE: 'true', ADMIN_SETTINGS_TOKEN: 'admin-tok' } });
    const parameter = { endpoint: 'recursive_learning' };
    if (c.param) parameter.token = c.param;
    const body = JSON.parse(context.doPost({ parameter, postData: { contents: c.contents } })._text);
    check(`${c.name}: _httpStatus is 401`, body._httpStatus === 401);
    check(`${c.name}: error is Unauthorized`, body.error === 'Unauthorized');
    check(`${c.name}: nothing was fetched (runRecursiveLearning_ never ran)`, urlFetchApp.calls.length === 0);
  }
}

function testRecursiveLearningRefusesWhenAdminTokenIsUnset() {
  console.log('doPost(?endpoint=recursive_learning) fails closed when ADMIN_SETTINGS_TOKEN is unset, naming the setting');
  const { context, urlFetchApp } = loadCodeWithFakes({ props: { DRY_RUN_MODE: 'true' } });
  const e = { parameter: { endpoint: 'recursive_learning' }, postData: { contents: JSON.stringify({ adminToken: '' }) } };
  const body = JSON.parse(context.doPost(e)._text);
  check('_httpStatus is 401', body._httpStatus === 401);
  check('error names ADMIN_SETTINGS_TOKEN', /ADMIN_SETTINGS_TOKEN/.test(body.error || ''));
  check('nothing was fetched', urlFetchApp.calls.length === 0);
}

function testResponseBodyCarriesHttpStatusSinceApsScriptCannotSetARealOne() {
  console.log("doPost surfaces the intended httpStatus inside the JSON body, since Apps Script Web Apps can't set a real HTTP status code");
  const { context } = loadCodeWithFakes({ props: {} });
  const e = { parameter: {}, postData: { contents: JSON.stringify({}) } }; // missing owner/repo/mode -> 400
  const output = context.doPost(e);
  const body = JSON.parse(output._text);
  check('_httpStatus reflects the 400 that a real Vercel response would have set', body._httpStatus === 400);
  check('the original error message is preserved', body.error === 'owner, repo, and mode are required');
}

function testMissingPostDataDoesNotThrow() {
  console.log('doPost tolerates a request with no postData at all instead of throwing');
  const { context } = loadCodeWithFakes({ props: {} });
  const e = { parameter: {} }; // no postData
  const output = context.doPost(e);
  const body = JSON.parse(output._text);
  check('still returns a well-formed error response, not an exception', body.error === 'owner, repo, and mode are required');
}

function testConfigIsReadFromScriptPropertiesNotHardcoded() {
  console.log('QUEUE_SHEET_ID actually comes from PropertiesService, not a hardcoded default baked into Code.js - and doPost queues into it, no more inline AI call');
  const reviewQueue = makeFakeSpreadsheet();
  const { context, openByIdCalls } = loadCodeWithFakes({
    props: { DRY_RUN_MODE: 'true', QUEUE_SHEET_ID: 'my-real-sheet-id', GENERIC_TEST_CALLER_KEY: 'generic-caller-key' },
    spreadsheetsById: { 'my-real-sheet-id': reviewQueue },
    githubResponses: { '/commits': { getResponseCode: () => 200, getContentText: () => JSON.stringify([{ sha: 'abc123' }]) },
                        '/commits/abc123': { getResponseCode: () => 200, getContentText: () => JSON.stringify({ files: [{ filename: 'x', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }] }) },
                        '/contents/': NOT_FOUND, ...GENERIC_SPOKE_RESPONSES }
  });
  const e = { parameter: {}, postData: { contents: JSON.stringify({ owner: 'o', repo: 'r', mode: 'debug', callerKey: 'generic-caller-key' }) } };
  const output = context.doPost(e);
  const body = JSON.parse(output._text);
  check('SpreadsheetApp.openById was called with the QUEUE_SHEET_ID read from Script Properties', openByIdCalls.includes('my-real-sheet-id'));
  check('doPost responds Queued, not an inline AI answer', body.status === 'Queued');
  check('a real row landed in the ReviewQueue tab of that spreadsheet', reviewQueue.getSheetByName('ReviewQueue')?._rows?.length === 2); // header + 1 row
}

function testHealthEndpointRespondsOkWithNoOtherCallsAtAll() {
  console.log('doGet(?endpoint=health) responds { status: "ok" } without touching GitHub, the AI, PropertiesService config, or the spreadsheet - it cannot itself be the thing that is broken');
  const { context, urlFetchApp } = loadCodeWithFakes({ props: {} });
  const e = { parameter: { endpoint: 'health' } };
  const output = context.doGet(e);
  const body = JSON.parse(output._text);
  check('status is ok', body.status === 'ok');
  check('a timestamp is present', typeof body.timestamp === 'string' && body.timestamp.length > 0);
  check('mime type is set to JSON', output._mimeType === 'JSON');
  check('no UrlFetchApp call was made - GitHub/AI reachability is not what this checks', urlFetchApp.calls.length === 0);
}

function testGetWithNoRecognizedEndpointStillReturnsAPlainInfoPage() {
  console.log('doGet with no endpoint (or an unrecognized one) still falls through to the plain info page, unaffected by the new health route');
  const { context } = loadCodeWithFakes({ props: {} });
  const output = context.doGet({ parameter: {} });
  check('returns the generic HtmlService page, not JSON', typeof output._text === 'string' && output._text.includes('webhook endpoint'));
}

// gas/spoke_poller.js's trigger handler builds its own dependencies the way
// doPost() does (buildHubDeps_). With every GitHub read 404ing, spokes.json
// can't be read: the run has to get that far through the real
// loadConfig_/makeGithubClient/Script Properties wiring, then fail loudly
// with a status record that says why - not "poll" zero spokes and look clean.
function testSpokePollerTriggerHandlerRunsThroughRealWiring() {
  console.log('pollSpokesDebug() runs through the same config/github wiring as doPost and records a failed run when spokes.json is unreadable');
  const props = { GLOBAL_GITHUB_TOKEN: 'ghp_fake' };
  const { context } = loadCodeWithFakes({ props });
  let thrown = null;
  try { context.pollSpokesDebug(); } catch (e) { thrown = e; }
  check('the run fails, naming spokes.json', thrown && /spokes\.json/.test(thrown.message));
  const status = props.SPOKE_POLL_STATUS ? JSON.parse(props.SPOKE_POLL_STATUS) : {};
  check('SPOKE_POLL_STATUS records the failed debug run and its reason', status.mode === 'debug' && /spokes\.json/.test(status.error || '') && status.results.length === 0);
}

// The manifest is not code, so nothing else here reads it. A misspelled key
// is not ignored: `clasp push` rejected `timezone` (the field is `timeZone`)
// on the owner's first deploy of the hub (KOS meta/HANDOFF_2026-11-01.md),
// and the push only went through from a hand-edited copy.
function testManifestUsesOnlyKnownTopLevelKeys() {
  console.log('gas/appsscript.json uses only manifest keys Apps Script accepts');
  const manifest = JSON.parse(readFileSync(new URL('../gas/appsscript.json', import.meta.url), 'utf8'));
  const known = ['timeZone', 'dependencies', 'exceptionLogging', 'runtimeVersion', 'webapp', 'oauthScopes', 'executionApi', 'urlFetchWhitelist', 'addOns', 'sheets', 'dataStudio', 'chat'];
  const unknown = Object.keys(manifest).filter((k) => known.indexOf(k) === -1);
  check(`no unknown keys (found: ${unknown.join(', ') || 'none'})`, unknown.length === 0);
  // Without these a deploy reports success and gives no working link.
  check('it is a web app anyone can reach, running as its owner', !!manifest.webapp && manifest.webapp.access === 'ANYONE' && manifest.webapp.executeAs === 'USER_DEPLOYING');
  check('timeZone is set, so trigger hours mean what installSpokePollerTriggers() says', typeof manifest.timeZone === 'string' && manifest.timeZone.length > 0);
}

function main() {
  testDefaultsToAutonomousAgentWhenNoEndpointGiven();
  testExplicitEndpointRoutesToRecursiveLearning();
  testRecursiveLearningRefusesWithoutTheAdminToken();
  testRecursiveLearningRefusesWhenAdminTokenIsUnset();
  testResponseBodyCarriesHttpStatusSinceApsScriptCannotSetARealOne();
  testMissingPostDataDoesNotThrow();
  testConfigIsReadFromScriptPropertiesNotHardcoded();
  testHealthEndpointRespondsOkWithNoOtherCallsAtAll();
  testGetWithNoRecognizedEndpointStillReturnsAPlainInfoPage();
  testSpokePollerTriggerHandlerRunsThroughRealWiring();
  testManifestUsesOnlyKnownTopLevelKeys();

  console.log('');
  if (failures > 0) {
    console.error(`${failures} check(s) failed.`);
    process.exit(1);
  }
  console.log('All checks passed.');
}

main();
