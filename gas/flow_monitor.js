// Watches the two queues on a timer and emails the owner once when one stops
// being answered, by its Workspace Flow or by the hub (queue_answerer.js).
// Nothing else would say so: a stopped Flow leaves no failed run here, and
// rows simply wait in the queue.
//
// Trigger: checkFlowsAnswering, every hour (installFlowMonitorTrigger, or a
// deploy's install-triggers call). It reads the two queue tabs and one
// Script Property, and writes only that property.
//
// "Stopped" is review_queue.js's `overdue` count: a row queued since the
// Flow's last answer that has gone FLOW_OVERDUE_MINS without one. A row the
// Flow skipped before answering a later one is `missed`: reported by the
// ...LivenessNow checks, but not an outage, so not emailed.
//
// One email per outage, per queue. FLOW_MONITOR_STATE remembers that an
// outage was reported and is cleared once nothing is overdue. It is set only
// after the send succeeds, so a failed send is retried on the next run.

const FLOW_MONITOR_STATE_KEY = 'FLOW_MONITOR_STATE';

// A function, not a const: the tab names live in review_queue.js, which
// Apps Script may load after this file.
function flowMonitorQueues_() {
  return [
    { tab: QUEUE_TAB_REVIEW, check: checkReviewQueueLiveness_ },
    { tab: QUEUE_TAB_LEARNING, check: checkLearningQueueLiveness_ }
  ];
}

// { <tab>: <ISO time its current outage was emailed> }. An unreadable value
// counts as nothing sent: a repeated email is better than a lost one.
function readFlowMonitorState_(props) {
  try {
    const state = JSON.parse(props.getProperty(FLOW_MONITOR_STATE_KEY) || '{}');
    return state && typeof state === 'object' && !Array.isArray(state) ? state : {};
  } catch (e) {
    return {};
  }
}

// The same alert when the hub answers the queue itself (queue_answerer.js).
function hubAlertBody_(tab, report, config) {
  const last = readAnswererStatus_(config.scriptProperties)[tab];
  return [
    `The hub is not getting its ${tab} rows answered by the AI model.`,
    '',
    describeLiveness_(report, true, true),
    last && last.lastError ? `Last error (${last.at}): ${last.lastError}` : 'No attempt has recorded an error, so the harvest trigger may not be running.',
    '',
    'What to check:',
    '1. In the hub\'s Apps Script editor, run runQueueAnswererCheckNow. It makes one small call and says what is wrong.',
    '2. An invalid key, a wrong model or a spending limit is fixed on the settings page or in the AI account. Waiting rows are then picked up by themselves.',
    '3. If that check passes, look for failed runHarvestReviewResults or runHarvestLearningResults runs under Executions.',
    '',
    `Queue: https://docs.google.com/spreadsheets/d/${config.queueSheetId}/edit`,
    '',
    'This is sent once per outage. The next one comes only if answers resume and then stop again.',
    '',
    'Mothership hub (automated)'
  ].join('\n');
}

function flowAlertBody_(tab, report, queueSheetId) {
  return [
    `The Workspace Flow that answers the hub's ${tab} tab is not answering.`,
    '',
    describeLiveness_(report, true),
    '',
    'What to check:',
    `1. Open the ${tab} Flow in Workspace Studio and look at its recent activity. Failed runs, or none at all, mean the Flow is off or one of its steps is broken.`,
    '2. Its update step must write GeminiFullOutput and set ReadyStatus to EVALUATED on the same row.',
    `3. To test it, run ${tab === QUEUE_TAB_REVIEW ? 'installReviewQueueFixtureNow' : 'installLearningQueueFixtureNow'} in the hub's Apps Script editor, and ${tab === QUEUE_TAB_REVIEW ? 'runReviewQueueLivenessNow' : 'runLearningQueueLivenessNow'} a few minutes later. It names the step that is wrong.`,
    '4. Once it works again, waiting rows are asked for again by themselves within a day. A row that has waited more than two days needs READY typed into its ReadyStatus cell.',
    '',
    `Queue: https://docs.google.com/spreadsheets/d/${queueSheetId}/edit`,
    '',
    'This is sent once per outage. The next one comes only if the Flow answers again and then stops.',
    '',
    'Mothership hub (automated)'
  ].join('\n');
}

// The testable core. deps: { config, props, sendEmail(subject, body), now }.
// Returns { <tab>: 'ok' | 'alerted' | 'already-alerted' | 'error: ...' }.
function checkFlows_({ config, props, sendEmail, now }) {
  const outcome = {};
  // Never let the check create the spreadsheet it is checking.
  if (!config.queueSheetId) return outcome;

  const state = readFlowMonitorState_(props);
  const errors = [];
  flowMonitorQueues_().forEach(({ tab, check }) => {
    try {
      const report = check(config);
      if (report.overdue === 0) {
        if (state[tab]) {
          delete state[tab];
          props.setProperty(FLOW_MONITOR_STATE_KEY, JSON.stringify(state));
        }
        outcome[tab] = 'ok';
      } else if (state[tab]) {
        outcome[tab] = 'already-alerted';
      } else {
        if (config.hubAnswersQueue) sendEmail(`Mothership: ${tab} rows are not being answered`, hubAlertBody_(tab, report, config));
        else sendEmail(`Mothership: the ${tab} Flow is not answering`, flowAlertBody_(tab, report, config.queueSheetId));
        state[tab] = (now || new Date()).toISOString();
        props.setProperty(FLOW_MONITOR_STATE_KEY, JSON.stringify(state));
        outcome[tab] = 'alerted';
      }
    } catch (e) {
      outcome[tab] = 'error: ' + e.message;
      errors.push(`${tab}: ${e.message}`);
    }
    Logger.log(`[FlowMonitor] ${tab}: ${outcome[tab]}`);
  });
  // Fails the execution, which Apps Script reports to the owner, but only
  // after both queues have been checked.
  if (errors.length) throw new Error('Flow monitor could not finish: ' + errors.join('; '));
  return outcome;
}

function checkFlowsAnswering(e) {
  requireTriggerOrOwner_(e);
  const props = PropertiesService.getScriptProperties();
  const config = loadConfig_();
  config.scriptProperties = props;
  if (!config.queueSheetId) Logger.log('[FlowMonitor] QUEUE_SHEET_ID is not set: nothing to check yet.');
  return checkFlows_({
    config,
    props,
    // The owner, who the script runs as. No address is stored anywhere.
    sendEmail: (subject, body) => MailApp.sendEmail(Session.getEffectiveUser().getEmail(), subject, body)
  });
}

// Run once from the editor, or let a deploy's install-triggers call do it.
// Idempotent by handler name, like the other installers.
function installFlowMonitorTrigger() {
  requireOwner_();
  return installFlowMonitorTrigger_();
}

function installFlowMonitorTrigger_() {
  const existing = ScriptApp.getProjectTriggers().map((t) => t.getHandlerFunction());
  if (existing.indexOf('checkFlowsAnswering') !== -1) return false;
  ScriptApp.newTrigger('checkFlowsAnswering').timeBased().everyHours(1).create();
  Logger.log('[FlowMonitor] Installed checkFlowsAnswering - every hour.');
  return true;
}
