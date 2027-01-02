// Tests scripts/notebook-publish.mjs with an in-memory stand-in for Google
// Drive behind fetch, as KOS and Argoloth test theirs. It never signs in.
//
// Usage: node scripts/dev-test-notebook-publish.mjs

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DOC_CAP, ROOT, buildAll, readRepo } from './notebooks.mjs';
import { claspSignIn, publish } from './notebook-publish.mjs';

let failures = 0;
function check(name, condition) {
  if (condition) {
    console.log(`  ok - ${name}`);
  } else {
    console.error(`  FAIL - ${name}`);
    failures++;
  }
}
const ME = 'me@school.org';
const TOKEN = 'ACCESS-TOKEN';

function fakeDrive() {
  const files = {};
  const made = (f) => {
    const id = `id${Object.keys(files).length + 1}`;
    files[id] = { id, mine: true, shared: false, webViewLink: `https://docs.example/${id}`, appProperties: {}, ...f };
    return files[id];
  };
  const answer = (body, status = 200) => ({
    ok: status < 300, status,
    json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  });
  const drive = {
    files, made, account: ME, writes: [],
    cutShort: null, // a source whose text Google drops
    refuse: null, // a source Google won't take
    sharesNew: false, // the school shares every new file
    sharesAnyway: false, // and doesn't honor a request not to
    docs: () => Object.values(files).filter((f) => f.text !== undefined),
    doc: (name) => drive.docs().find((f) => f.name === name),
    folder: (key) => Object.values(files).find((f) => f.mine && f.appProperties.mothershipNotebook === key),
    async fetch(url, { method = 'GET', headers = {}, body } = {}) {
      if (url === 'https://oauth2.googleapis.com/token') return answer({ access_token: TOKEN });
      if (headers.Authorization !== `Bearer ${TOKEN}`) return answer('no sign-in', 401);
      const { pathname, searchParams } = new URL(url);
      if (pathname.endsWith('/about')) return answer({ user: { emailAddress: drive.account } });
      const shared = drive.sharesAnyway || (drive.sharesNew && searchParams.get('ignoreDefaultVisibility') !== 'true');
      const id = (/\/files\/([^/]+)/.exec(pathname) || [])[1];
      if (method === 'GET' && !id) {
        const q = searchParams.get('q');
        if (!q.includes('trashed=false')) return answer('the query takes files in the trash', 400);
        const parent = (/^'([^']+)' in parents/.exec(q) || [])[1];
        const key = (/key='mothershipNotebook' and value='(\w+)'/.exec(q) || [])[1];
        const all = Object.values(files).filter((f) => (parent ? (f.parents || []).includes(parent) : f.appProperties.mothershipNotebook === key))
          .filter((f) => f.mine || !q.includes("'me' in owners"));
        // Two files a page, so a second page has to be asked for.
        const at = Number(searchParams.get('pageToken') || 0);
        return answer({ files: all.slice(at, at + 2), ...(all.length > at + 2 && { nextPageToken: String(at + 2) }) });
      }
      if (method === 'GET') return answer(files[id].text);
      if (!pathname.startsWith('/upload/')) {
        if (method === 'POST') return answer(made({ ...JSON.parse(body), shared }));
        Object.assign(files[id].appProperties, JSON.parse(body).appProperties);
        return answer({ id });
      }
      const boundary = /boundary=(\S+)/.exec(headers['Content-Type'])[1];
      const [meta, text] = body.split(`--${boundary}`).slice(1, 3).map((p) => p.slice(p.indexOf('\r\n\r\n') + 4, -2));
      const details = JSON.parse(meta);
      const name = id ? files[id].name : details.name;
      if (name === drive.refuse) return answer('Google is busy', 503);
      const file = id ? files[id] : made({ ...details, shared, appProperties: {} });
      Object.assign(file.appProperties, details.appProperties);
      file.text = name === drive.cutShort ? text.slice(0, 40) : text;
      drive.writes.push(name);
      return answer(file);
    }
  };
  return drive;
}

const source = (name, text) => `# ${name}: about\n\nNotebook source: ${name}.\n\n${text}\n`;
function world() {
  const built = {
    versions: ['Mothership: commit aaaaaaa', 'drive-mothership: commit bbbbbbb'],
    notebooks: {
      context: { T_CONTEXT_01_INDEX: source('T_CONTEXT_01_INDEX', 'index'), T_CONTEXT_00_GUIDE: source('T_CONTEXT_00_GUIDE', 'guide'), T_CONTEXT_02_A: source('T_CONTEXT_02_A', 'a') },
      codebase: { T_CODE_01_INDEX: source('T_CODE_01_INDEX', 'index'), T_CODE_02_B: source('T_CODE_02_B', 'b') }
    }
  };
  const drive = fakeDrive();
  const w = { built, drive, log: '' };
  w.run = async (options = {}) => {
    w.log = '';
    drive.writes = [];
    return publish({ built, account: ME, signIn: {}, fetchFn: drive.fetch, now: new Date('2027-01-05T12:00:00Z'), log: (l) => { w.log += `${l}\n`; }, ...options });
  };
  return w;
}

console.log('the first run');
{
  const w = world();
  check('it succeeds', await w.run() === true);
  check('it makes one folder for each notebook', w.drive.folder('context').name === 'Mothership Context (notebook sources)'
    && w.drive.folder('codebase').name === 'Mothership Codebase (notebook sources)');
  check('every source is a Doc in its own folder', w.drive.docs().length === 5
    && w.drive.docs().every((d) => d.mimeType === 'application/vnd.google-apps.document'
      && d.parents[0] === w.drive.folder(d.name.includes('CONTEXT') ? 'context' : 'codebase').id));
  check('each new Doc is listed with its link', w.drive.docs().every((d) => w.log.includes(`${d.name}  ${d.webViewLink}`)));
  check('each Doc says when, and from which commits', w.drive.docs().every((d) => /Written to this Doc 2027-01-05 12:00 UTC\. Mothership: commit aaaaaaa\. drive-mothership: commit bbbbbbb\.\n$/.test(d.text)));
  check('the sign-in is never printed', !w.log.includes(TOKEN));

  console.log('later runs');
  await w.run();
  check('only the indexes are written when nothing changed', w.drive.writes.join() === 'T_CONTEXT_01_INDEX,T_CODE_01_INDEX');
  check('no Doc is listed as new', !w.log.includes('New Docs'));
  const before = w.drive.doc('T_CODE_02_B').id;
  w.built.notebooks.codebase.T_CODE_02_B = source('T_CODE_02_B', 'changed');
  await w.run();
  check('a changed source is rewritten in its own Doc', w.drive.doc('T_CODE_02_B').id === before && w.drive.doc('T_CODE_02_B').text.includes('changed')
    && w.drive.docs().length === 5);
  delete w.built.notebooks.context.T_CONTEXT_02_A;
  await w.run();
  check('a source that is gone is named, and its Doc is kept', /T_CONTEXT_02_A is no longer used/.test(w.log) && !!w.drive.doc('T_CONTEXT_02_A'));
}

console.log('when something goes wrong');
for (const how of ['cutShort', 'refuse']) {
  const w = world();
  await w.run();
  w.built.notebooks.codebase.T_CODE_02_B = source('T_CODE_02_B', 'changed');
  w.drive[how] = 'T_CODE_02_B';
  check(`${how}: the run fails`, await w.run() === false && /FAILED: T_CODE_02_B/.test(w.log));
  check(`${how}: the index says so`, /T_CODE_02_B could not be written/.test(w.drive.doc('T_CODE_01_INDEX').text));
  w.drive[how] = null;
  check(`${how}: the next run writes it`, await w.run() === true && w.drive.doc('T_CODE_02_B').text.includes('changed'));
  check(`${how}: and the index is clean again`, !/could not be written/.test(w.drive.doc('T_CODE_01_INDEX').text));
}
{
  const w = world();
  w.drive.account = 'other@example.org';
  let message = '';
  await w.run().catch((e) => { message = e.message; });
  check('another account: nothing is made', /not me@school\.org, so nothing was written/.test(message) && !Object.keys(w.drive.files).length);
}

console.log('who can read it');
{
  const w = world();
  const planted = w.drive.made({ name: 'planted', mine: false, shared: true, appProperties: { mothershipNotebook: 'codebase' } });
  check("a folder someone else shared is never used, whatever its label", await w.run() === true
    && !w.drive.docs().some((d) => d.parents.includes(planted.id)));
  for (const [what, file] of [['folder', w.drive.folder('codebase')], ['Doc', w.drive.doc('T_CODE_02_B')]]) {
    file.shared = true;
    w.built.notebooks.codebase.T_CODE_02_B = source('T_CODE_02_B', `private ${what}`);
    const ok = await w.run();
    check(`a shared ${what} gets no new text`, ok === false && !w.drive.doc('T_CODE_02_B').text.includes(`private ${what}`) && w.log.includes(`shared in Drive`));
    check('the other notebook is still written', w.drive.writes.join() === 'T_CONTEXT_01_INDEX');
    file.shared = false;
  }
}
{
  const w = world();
  w.drive.sharesNew = true;
  check('a school that shares new files by default: these stay private', await w.run() === true && Object.values(w.drive.files).every((f) => !f.shared));
  const other = world();
  other.drive.sharesAnyway = true;
  check('a new folder that comes out shared gets no Docs', await other.run() === false && !other.drive.docs().length);
}
{
  const w = world();
  await w.run();
  w.drive.made({ ...w.drive.doc('T_CODE_02_B'), id: undefined, appProperties: { ...w.drive.doc('T_CODE_02_B').appProperties } });
  Object.entries(w.drive.files).forEach(([id, f]) => { f.id = id; });
  check('two Docs for one source: it asks, and guesses nothing', await w.run() === false && /two Docs for T_CODE_02_B/.test(w.log));
}

console.log('the real repo, and the command');
{
  const long = Object.values(buildAll({ companion: '' }).notebooks).flatMap((n) => Object.entries(n)).filter(([, text]) => text.length > DOC_CAP * 0.9);
  check(`every source fits a Google Doc with room to grow${long.length ? ` (not ${long.map((l) => l[0]).join(', ')})` : ''}`, !long.length);

  const scratch = mkdtempSync(join(tmpdir(), 'notebook-publish-'));
  const command = (...args) => spawnSync(process.execPath, [join(ROOT, 'scripts', 'notebook-publish.mjs'), ...args],
    { encoding: 'utf8', env: { ...process.env, clasp_config_auth: join(scratch, 'none.json') } });
  check('it needs to know whose Drive', /--account <address> says whose/.test(command().stderr));
  check('it needs drive-mothership, so half a notebook is never written', /drive-mothership folder is missing/.test(command('--account', ME, '--companion', scratch).stderr));
  mkdirSync(join(scratch, 'zip', 'step0'), { recursive: true });
  writeFileSync(join(scratch, 'zip', '.drive-mothership-zip.json'), JSON.stringify({ commit: 'c'.repeat(40) }));
  writeFileSync(join(scratch, 'zip', 'README.md'), 'x');
  const zip = readRepo(join(scratch, 'zip'));
  check('an unpacked ZIP says its commit, and the note is not a source', zip.version === 'commit ccccccc, from a downloaded ZIP' && zip.paths.join() === 'README.md');
  let message = '';
  try { claspSignIn({ clasp_config_auth: join(scratch, 'none.json') }); } catch (e) { message = e.message; }
  check('no sign-in: it says to run clasp login', /Run: clasp login/.test(message));
  rmSync(scratch, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log('\nAll notebook-publish checks passed.');
