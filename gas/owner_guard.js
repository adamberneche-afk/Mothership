// Who may run a public function of this project.
//
// The web app is deployed with access ANYONE, executing as its owner
// (appsscript.json). Any page it serves - the settings page, the
// not-found page, the plain landing page - gives a visitor
// google.script.run, and google.script.run can call EVERY top-level
// function whose name doesn't end in `_`, as the owner, with the owner's
// Script Properties and GitHub token behind it. So every public function
// is one of:
//   - an entry point that checks its own caller (doGet, doPost),
//   - token-gated (saveSettings, checkConfig, installHubTriggers:
//     ADMIN_SETTINGS_TOKEN, see settings.js),
//   - owner-only, starting with requireOwner_() (a function the operator
//     runs from the editor) or requireTriggerOrOwner_(e) (a trigger handler,
//     which the operator may also run from the editor),
//   - or reaches no Apps Script service at all (a pure helper over its
//     arguments).
// Everything else ends in `_`. scripts/dev-test-gas-webapp-guards.mjs holds
// that rule for every file in gas/.

// The caller is the script's owner: someone signed in, and the same account
// the script runs as. From the editor both are the owner. From the web app,
// a visitor's address is blank (anonymous, or an account outside the
// owner's domain) or a different account, and is refused either way.
function requireOwner_() {
  let active = '';
  let effective = '';
  try { active = String(Session.getActiveUser().getEmail() || '').toLowerCase(); } catch (e) { active = ''; }
  try { effective = String(Session.getEffectiveUser().getEmail() || '').toLowerCase(); } catch (e) { effective = ''; }
  if (!active || !effective || active !== effective) {
    throw new Error('Unauthorized: run this from the Apps Script editor as the script owner');
  }
}

// A trigger handler: run by one of this project's own triggers, or by the
// owner. A time-driven trigger passes an event whose triggerUid names the
// trigger; a visitor can pass any object through google.script.run, so the
// uid has to match a trigger this project really has.
function requireTriggerOrOwner_(e) {
  const uid = e && typeof e.triggerUid === 'string' ? e.triggerUid : '';
  if (uid && ScriptApp.getProjectTriggers().some((t) => t.getUniqueId() === uid)) return;
  requireOwner_();
}
