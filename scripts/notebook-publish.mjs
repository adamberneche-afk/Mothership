// Writes the two notebooks into standing Google Docs, so NotebookLM reads
// Docs that are rewritten in place and nothing is uploaded by hand.
// notebooks/README.md has the setup. The owner runs it through
// drive-mothership's deploy tool, which knows the account:
//
//   node scripts/notebook-publish.mjs --account <address> [--companion <drive-mothership's folder>]
//
// It signs in as clasp, whose permission covers only files it made itself. A
// Doc is found by a hidden label on it (appProperties), so no Drive ID is kept
// here. A changed source is rewritten in its own Doc, and counts as written
// only once it reads back. Nothing is ever deleted or shared, and nothing is
// written to a folder or Doc that is shared, because drive-mothership is a
// private repo. Needs only Node. Modelled on KOS's tools/notebook-publish and
// Argoloth's tools/repo-notebook.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isMainModule } from './install-hub-triggers.mjs';
import { DOC_CAP, ROOT, buildAll, findCompanion } from './notebooks.mjs';

const TITLES = { context: 'Mothership Context', codebase: 'Mothership Codebase' };
const FILES = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const DOC_MIME = 'application/vnd.google-apps.document';

/** clasp's stored sign-in: { client_id, client_secret, refresh_token }. */
export function claspSignIn(env = process.env) {
  let file = env.clasp_config_auth || join(homedir(), '.clasprc.json');
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, '.clasprc.json');
  const store = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (!store.tokens?.default?.refresh_token) throw new Error('clasp is not signed in. Run: clasp login');
  return store.tokens.default;
}

async function driveClient(signIn, fetchFn) {
  const timed = (url, init) => fetchFn(url, { ...init, signal: AbortSignal.timeout(120000) });
  const token = await timed('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: signIn.client_id, client_secret: signIn.client_secret,
      refresh_token: signIn.refresh_token, grant_type: 'refresh_token'
    }).toString()
  });
  if (!token.ok) throw new Error(`Google refused clasp's sign-in (${token.status}). Run: clasp login`);
  const auth = { Authorization: `Bearer ${(await token.json()).access_token}` };

  async function call(method, url, { headers, body } = {}) {
    const r = await timed(url, { method, headers: { ...auth, ...headers }, body });
    if (!r.ok) throw new Error(`Drive said ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r;
  }
  const json = (body) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  // The file's details and its text together. Google turns the text into the Doc's contents.
  function withText(meta, text) {
    const b = `mothership${randomBytes(8).toString('hex')}`;
    return {
      headers: { 'Content-Type': `multipart/related; boundary=${b}` },
      body: `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`
        + `--${b}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${text}\r\n--${b}--`
    };
  }
  return {
    async account() {
      const about = await call('GET', 'https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)');
      return (await about.json()).user.emailAddress.toLowerCase();
    },
    /** This account's own files. A label can also be on a file someone else shared. */
    async list(query) {
      const files = [];
      let page = '';
      do {
        const params = new URLSearchParams({
          q: `${query} and trashed=false and 'me' in owners`, pageSize: '100',
          fields: 'nextPageToken,files(id,name,shared,appProperties)', ...(page && { pageToken: page })
        });
        const got = await (await call('GET', `${FILES}?${params}`)).json();
        files.push(...got.files);
        page = got.nextPageToken;
      } while (page);
      return files;
    },
    // A school can share every new file with its domain. ignoreDefaultVisibility keeps these out of that.
    createFolder: async (meta) => (await call('POST', `${FILES}?ignoreDefaultVisibility=true&fields=id,name,shared`, json(meta))).json(),
    createDoc: async (meta, text) => (await call('POST', `${UPLOAD}?uploadType=multipart&ignoreDefaultVisibility=true&fields=id,webViewLink`, withText(meta, text))).json(),
    rewriteDoc: (id, meta, text) => call('PATCH', `${UPLOAD}/${id}?uploadType=multipart&fields=id`, withText(meta, text)),
    label: (id, appProperties) => call('PATCH', `${FILES}/${id}?fields=id`, json({ appProperties })),
    text: async (id) => (await call('GET', `${FILES}/${id}/export?mimeType=text/plain`)).text()
  };
}

const hashOf = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** One notebook. Returns true when every source is in its Doc. */
async function publishOne(drive, key, sources, { stamp, log }) {
  const title = TITLES[key];
  if (!title) throw new Error('it has no title in TITLES in scripts/notebook-publish.mjs');
  const folderName = `${title} (notebook sources)`;
  const folders = await drive.list(`mimeType='${FOLDER_MIME}' and appProperties has { key='mothershipNotebook' and value='${key}' }`);
  if (folders.length > 1) throw new Error(`Drive has two "${folderName}" folders. Delete the one the notebook doesn't use.`);
  const folder = folders[0] || await drive.createFolder({ name: folderName, mimeType: FOLDER_MIME, appProperties: { mothershipNotebook: key } });

  const found = await drive.list(`'${folder.id}' in parents`);
  const shared = [folder, ...found].filter((f) => f.shared).map((f) => f.name);
  if (shared.length) throw new Error(`these are shared in Drive, and the notebook holds a private repo's files: ${shared.join(', ')}. Stop sharing them, then run this again.`);
  const docs = {};
  for (const doc of found) {
    const name = doc.appProperties?.mothershipSource;
    if (!name) continue;
    if (docs[name]) throw new Error(`the folder has two Docs for ${name}. Delete the one the notebook doesn't use.`);
    docs[name] = { id: doc.id, hash: doc.appProperties.mothershipHash };
  }

  const added = [];
  const failed = [];
  async function write(name, text, hash) {
    const body = `${text}\n${stamp}\n`;
    try {
      if (body.length > DOC_CAP) throw new Error('too long for one Google Doc. Split it in .github/notebook.json');
      // No hash until it reads back, so that a run cut short is written again next time.
      if (docs[name]) await drive.rewriteDoc(docs[name].id, { appProperties: { mothershipHash: '' } }, body);
      else {
        const doc = await drive.createDoc({ name, mimeType: DOC_MIME, parents: [folder.id], appProperties: { mothershipSource: name, mothershipHash: '' } }, body);
        docs[name] = { id: doc.id };
        added.push({ name, link: doc.webViewLink });
      }
      const got = await drive.text(docs[name].id);
      if (!got.includes(`Notebook source: ${name}.`) || !got.includes(stamp)) throw new Error('the Doc did not read back as written');
      await drive.label(docs[name].id, { mothershipHash: hash });
    } catch (e) {
      failed.push(name);
      log(`  FAILED: ${name}: ${e.message}. The next run tries again.`);
    }
  }

  const index = Object.keys(sources).find((n) => n.endsWith('_01_INDEX'));
  const names = Object.keys(sources).filter((n) => n !== index).sort();
  const changed = names.filter((n) => docs[n]?.hash !== hashOf(sources[n]));
  for (const n of changed) await write(n, sources[n], hashOf(sources[n]));
  // Last, and every time: it says when the notebook was checked and what went wrong.
  const notes = failed.map((n) => `- ${n} could not be written and may be out of date.`);
  await write(index, [sources[index], ...(notes.length ? [`## ${index} · Problems`, '', ...notes, ''] : [])].join('\n'), '');

  log(`${title}: ${changed.length} of ${names.length} sources had changed${failed.length ? `, ${failed.length} FAILED` : ''}.`);
  Object.keys(docs).filter((n) => !(n in sources)).sort()
    .forEach((n) => log(`  ${n} is no longer used. Remove it from the notebook, then delete its Doc.`));
  if (added.length) {
    log(`  New Docs. Add each one to the ${title} notebook once (Add source, Google Drive):`);
    added.sort((a, b) => a.name.localeCompare(b.name)).forEach((a) => log(`    ${a.name}  ${a.link}`));
  }
  return !failed.length;
}

/** Both notebooks. A problem with one doesn't stop the other. */
export async function publish({ built, account, signIn, fetchFn = fetch, now = new Date(), log = console.log }) {
  const drive = await driveClient(signIn, fetchFn);
  const signedIn = await drive.account();
  if (signedIn !== account.toLowerCase()) throw new Error(`clasp is signed in as ${signedIn}, not ${account}, so nothing was written.`);
  const when = `${now.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  const stamp = `Written to this Doc ${when}. ${built.versions.join('. ')}.`;
  let ok = true;
  for (const [key, sources] of Object.entries(built.notebooks)) {
    try {
      if (!await publishOne(drive, key, sources, { stamp, log })) ok = false;
    } catch (e) {
      ok = false;
      log(`${TITLES[key] || key}: not written: ${e.message}`);
    }
  }
  log(built.versions.join('\n'));
  return ok;
}

async function main(args) {
  const o = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--account', '--companion'].includes(args[i]) || !args[i + 1]) throw new Error(`can't use ${args[i]}. It takes --account <address> and --companion <folder>.`);
    o[args[i].slice(2)] = args[i + 1];
  }
  if (!o.account) throw new Error('--account <address> says whose Drive the Docs belong in.');
  // Half a notebook would tell the owner that the other repo is gone.
  const companion = o.companion ? resolve(o.companion) : findCompanion(ROOT, 'drive-mothership');
  if (!existsSync(join(companion || '.', 'step0'))) throw new Error('the drive-mothership folder is missing. Put it beside this one, or name it with --companion.');
  return publish({ built: buildAll({ companion }), account: o.account, signIn: claspSignIn() });
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2))
    .catch((e) => { console.error(`Notebooks not written: ${e.message}`); return false; })
    .then((ok) => { process.exitCode = ok ? 0 : 1; });
}
