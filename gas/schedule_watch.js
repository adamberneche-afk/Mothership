// Judges whether a scheduled GitHub workflow still runs. One file, the same in
// every place that asks. Change it in Mothership, then copy it out:
//
//   Mothership  gas/schedule_watch.js, used by the hub (weekly_jobs.js, for
//               every spoke) and by scripts/watchdog.js
//   KOS, Argoloth, TSO   tools/watchdog/schedule-rules.js
//
// Nothing here calls GitHub or Google.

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

// Apps Script has no `module`; Node does.
if (typeof module === 'object') {
  module.exports = { hasScheduleTrigger_, longestScheduleGapDays_, judgeScheduledWorkflow_ };
}
