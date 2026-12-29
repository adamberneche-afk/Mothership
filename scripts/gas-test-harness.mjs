// Loads gas/*.js the same way Apps Script does: as raw script text sharing
// one global function scope, not ES modules (Apps Script has no
// import/export - see gas/github.js's header comment). This harness runs
// the literal, unmodified file content through Node's built-in `vm` module
// instead of a compiled/bundled intermediate, so there's exactly one
// canonical source for each file - what this loads for testing is
// byte-for-byte what `clasp push` uploads for real.
//
// Usage: const { processRequest, makeGithubClient } = loadGasGlobals('github.js', 'autonomous_agent.js');
//
// Pass a `seed` object to pre-populate the sandbox before any file runs -
// this is how tests that exercise Code.js (which references Apps
// Script-only globals: UrlFetchApp, PropertiesService, ContentService,
// Utilities) supply fakes for those, the same way the other harnesses fake
// github/aiFetch for the decision-logic files.

import vm from 'vm';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const GAS_DIR = join(__dirname, '..', 'gas');

const OWNER_EMAIL = 'owner@example.com';
export const OWNER_SESSION = {
  getActiveUser: () => ({ getEmail: () => OWNER_EMAIL }),
  getEffectiveUser: () => ({ getEmail: () => OWNER_EMAIL })
};

export function loadGasGlobals(...args) {
  const files = args.filter((a) => typeof a === 'string');
  const seed = args.find((a) => typeof a === 'object') || {};
  // owner_guard.js is part of every real deployment (Apps Script loads
  // every file), so it is loaded here first. Unless a test seeds its own
  // Session, the caller is the script's owner, as in the editor - a test
  // of the guards themselves seeds a visitor instead.
  // Apps Script's V8 runtime has a console global, as Node does.
  // Queuing a row flushes, so every sandbox gets a SpreadsheetApp that can.
  const context = { Session: OWNER_SESSION, console, SpreadsheetApp: { flush() {} }, ...seed };
  vm.createContext(context);
  for (const file of ['owner_guard.js', ...files.filter((f) => f !== 'owner_guard.js')]) {
    const source = readFileSync(join(GAS_DIR, file), 'utf8');
    vm.runInContext(source, context, { filename: file });
  }
  return context;
}
