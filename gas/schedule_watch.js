// Judges whether scheduled GitHub workflows still run. Used from both sides,
// so that neither can stop unnoticed:
//
//   weekly_jobs.js (Google) looks at every scheduled workflow in every active
//     spoke, their watchdogs included, for the weekly health report.
//   scripts/watchdog.js (GitHub Actions) loads this file for this repo's own
//     workflows, and to check that the hub's weekly health report still comes.
//
// Nothing here calls GitHub or Google, so the same code runs in both places.

// A plain text check, not a YAML parse, so that a workflow file with an error
// in it is still looked at.
function hasScheduleTrigger_(fileContent) {
  return /^\s*schedule:\s*(#.*)?$/m.test(fileContent);
}

// The numbers one cron field allows ('1-5', '*/2', '1,15'), or null for '*'.
function cronFieldValues_(field, max, names) {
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

const CRON_MONTHS = ['', 'jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const CRON_WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const SCHEDULE_DAY_MS = 24 * 60 * 60 * 1000;

// The longest a workflow's own schedule goes between two runs, in whole
// days (1 for anything that runs daily or more often). Counted by walking
// four years of dates, so lists, ranges and short months need no rules.
function longestScheduleGapDays_(fileContent) {
  const crons = [...fileContent.matchAll(/^\s*-\s*cron:\s*(['"]?)([^'"#\n]+)\1/gm)].map((m) => m[2].trim().split(/\s+/));
  if (!crons.length || crons.some((c) => c.length !== 5)) throw new Error('could not read its cron schedule');
  const schedules = crons.map(([, , day, month, weekday]) => ({
    days: cronFieldValues_(day, 31, []),
    months: cronFieldValues_(month, 12, CRON_MONTHS),
    weekdays: cronFieldValues_(weekday, 7, CRON_WEEKDAYS)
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
    if (!runsOn(new Date(Date.UTC(2024, 0, 1) + n * SCHEDULE_DAY_MS))) continue;
    if (last !== null) longest = Math.max(longest, n - last);
    last = n;
  }
  if (!longest) throw new Error('its cron schedule never comes round');
  return longest;
}

// GitHub starts scheduled runs late: up to 20 hours for this repo's own.
const LATE_START_DAYS = 2;

// lastRun: the workflow's newest scheduled run, or null for none. Returns
// { state, text }: 'ok', 'failed', 'stopped', 'new' (too recent to have run)
// or 'off' (switched off by a person).
//
// A 'stopped' given without `more` isn't final. Look up when the file last
// changed and the workflow's state, and ask again with { changedAt,
// workflowState }: a schedule that was only just added or changed gets one
// round to run in.
function judgeScheduledWorkflow_(content, lastRun, now, more) {
  const { changedAt, workflowState } = more || {};
  const gapDays = longestScheduleGapDays_(content);
  const isRecent = (at) => (now - new Date(at)) / SCHEDULE_DAY_MS <= gapDays + LATE_START_DAYS;
  if (lastRun && isRecent(lastRun.created_at)) {
    return lastRun.conclusion && lastRun.conclusion !== 'success'
      ? { state: 'failed', text: `last scheduled run concluded '${lastRun.conclusion}' (${lastRun.html_url})` }
      : { state: 'ok', text: '' };
  }
  if (workflowState === 'disabled_manually') return { state: 'off', text: 'switched off by hand' };
  if (changedAt && isRecent(changedAt)) return { state: 'new', text: 'its schedule is new or just changed, and has not come round yet' };
  const why = workflowState === 'disabled_inactivity' ? ' GitHub switched it off because the repo was quiet for 60 days.' : '';
  const what = lastRun
    ? `has stopped running: its last scheduled run was on ${String(lastRun.created_at).slice(0, 10)} (${lastRun.html_url})`
    : 'has never had a scheduled run';
  return { state: 'stopped', text: `${what}, and it should run at least every ${gapDays} day(s).${why}` };
}

const HEALTH_REPORT_ISSUE_LABEL = 'mothership-health-report';
const HEALTH_REPORT_ISSUE_TITLE = 'Mothership Health Report';
// In every report from a hub that this check is meant for. A report without
// it is from before the hub ran its own weekly jobs.
const HEALTH_REPORT_MARKER = '<!-- hub-weekly-report -->';
const HEALTH_REPORT_MAX_AGE_DAYS = 9; // weekly, and two days' grace

// Whether the hub's weekly report still comes, from its issue's text (null
// for no issue). Returns { state, text }: 'ok', 'stopped' or 'not-started'.
function judgeHubReport_(issueBody, now) {
  if (!issueBody || !issueBody.includes(HEALTH_REPORT_MARKER)) {
    return { state: 'not-started', text: 'The hub has not published a weekly report of its own yet, so there is nothing to check.' };
  }
  const at = (issueBody.match(/Generated: (\S+)/) || [])[1];
  if ((now - new Date(at)) / SCHEDULE_DAY_MS <= HEALTH_REPORT_MAX_AGE_DAYS) return { state: 'ok', text: `The hub's weekly report came on ${at.slice(0, 10)}.` };
  return { state: 'stopped', text: `The hub's weekly report has stopped: the last one is from ${String(at).slice(0, 10)}. In the hub's editor, run showWeeklyJobsStatus() and look at its triggers.` };
}
