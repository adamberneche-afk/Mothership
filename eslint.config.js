// `npm run lint`: mistakes in gas/, not style. Ported from Argoloth.
//
// Apps Script runs every file in gas/ in one shared scope, so each file is
// linted knowing the names the others declare: calling one is fine, a name
// nobody declares is an error, and so is declaring one twice, because the
// file loaded last would silently win.
import { readFileSync, readdirSync } from 'node:fs';
import js from '@eslint/js';
import globals from 'globals';

const GAS = new URL('./gas/', import.meta.url);
const APPS_SCRIPT = ['ContentService', 'HtmlService', 'LockService', 'Logger', 'MailApp', 'PropertiesService',
  'ScriptApp', 'Session', 'SpreadsheetApp', 'UrlFetchApp', 'Utilities', 'console'];

const files = readdirSync(GAS).filter((f) => f.endsWith('.js'));
// Top-level code starts at column 0 throughout gas/.
const declaredIn = Object.fromEntries(files.map((f) =>
  [f, [...readFileSync(new URL(f, GAS), 'utf8').matchAll(/^(?:function|var|let|const) (\w+)/gm)].map((m) => m[1])]));

// The rules, for one file that shares its scope with these names.
export const gasConfig = (pattern, sharedNames) => ({
  ...js.configs.recommended,
  files: [pattern],
  languageOptions: {
    sourceType: 'script',
    // schedule_watch.js also runs in Node, where `module` exists.
    globals: { ...globals.es2021, ...Object.fromEntries([...APPS_SCRIPT, ...sharedNames, ...(pattern === 'gas/schedule_watch.js' ? ['module'] : [])].map((name) => [name, 'readonly'])) }
  },
  rules: {
    ...js.configs.recommended.rules,
    // Top-level names are used from other files, triggers and the editor.
    'no-unused-vars': ['error', { vars: 'local', args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
    // Off: this code puts the cause in the new error's message.
    'preserve-caught-error': 'off',
    // Off: a safe starting value before a try is on purpose (owner_guard.js).
    'no-useless-assignment': 'off'
  }
});

export default files.map((file) => gasConfig(`gas/${file}`, files.filter((f) => f !== file).flatMap((f) => declaredIn[f])));
