// `npm run notebooks`: writes this repo as the sources of two NotebookLM
// notebooks, into notebooks/built-sources/ (not committed). notebooks/README.md says how
// to use them.
//
//   node scripts/notebooks.mjs [--out <folder>]
//
// .github/notebook.json says which file goes in which source. The context
// notebook is chosen by hand. In the codebase notebook every file is in a
// source or left out with a reason, and one that is neither stops the build.
//
// The drive-mothership repo is read too when its folder is beside this one.
// Its files go by drive-mothership/<path>.
//
// Needs only Node: no npm packages, and no Git, so a downloaded ZIP works.
// Modelled on KOS's tools/notebook-codebase and tools/notebook-context.

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './install-hub-triggers.mjs';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DOC_CAP = 1000000; // characters a Google Doc holds; notebook-publish.mjs writes these as Docs
const ZIP_NOTE = /^\.[\w-]+-zip\.json$/;

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'ignore'] });

// Without Git, .gitignore is read here, so that a clasp setting or an earlier
// run's output is never copied. It knows the three shapes these repos use: a
// name, *.ending and a path.
function ignoredBy(root) {
  const file = join(root, '.gitignore');
  const rules = (existsSync(file) ? readFileSync(file, 'utf8') : '').split(/\r?\n/)
    .map((l) => l.trim().replace(/\/$/, '')).filter((l) => l && !l.startsWith('#'));
  return (path, name) => name === '.git' || rules.some((r) => (
    r.startsWith('*.') ? name.endsWith(r.slice(1)) : r.includes('/') ? path === r.replace(/^\//, '') : name === r));
}

function walk(root, ignored = ignoredBy(root), dir = '') {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) => {
    const p = dir ? `${dir}/${e.name}` : e.name;
    if (ignored(p, e.name)) return [];
    return e.isDirectory() ? walk(root, ignored, p) : [p];
  });
}

/** A repo's files, and the commit they came from as far as this copy can tell. */
export function readRepo(root) {
  const read = (p) => readFileSync(join(root, p), 'utf8').replace(/\r\n/g, '\n').trimEnd();
  if (!existsSync(join(root, '.git'))) {
    const paths = walk(root).sort();
    // drive-mothership's deploy tool leaves this note in what it unpacks.
    const note = paths.find((p) => ZIP_NOTE.test(p));
    const version = note ? `commit ${JSON.parse(read(note)).commit.slice(0, 7)}, from a downloaded ZIP` : 'a downloaded ZIP, which does not say its commit';
    return { paths: paths.filter((p) => p !== note), version, read };
  }
  const [sha, date] = git(root, 'log', '-1', '--format=%h %cs').trim().split(' ');
  const changed = git(root, 'status', '--porcelain').trim() ? ', with changes not committed yet' : '';
  return { paths: git(root, 'ls-files', '-z').split('\0').filter(Boolean).sort(), version: `commit ${sha} of ${date}${changed}`, read };
}

/** This repo's files, then the companion's under its own name. */
export function readAll(root, companionName, companionRoot) {
  const own = readRepo(root);
  const files = own.paths.map((path) => ({ path, read: () => own.read(path) }));
  const versions = [`Mothership: ${own.version}`];
  if (companionRoot) {
    const other = readRepo(companionRoot);
    const same = new Set(own.paths);
    files.push(...other.paths.map((p) => ({
      path: `${companionName}/${p}`,
      read: () => other.read(p),
      copy: same.has(p) && own.read(p) === other.read(p)
    })));
    versions.push(`${companionName}: ${other.version}`);
  } else {
    versions.push(`${companionName}: not included, because its folder was not beside this one`);
  }
  return { files, versions, hasCompanion: !!companionRoot };
}

const hits = (patterns, path) => patterns.some((p) => new RegExp(p).test(path));

/** Which files each source of a notebook holds. Throws on a file with no place. */
export function assign(notebook, companionName, { files, hasCompanion }) {
  const left = [];
  const homeless = [];
  const sources = notebook.sources.map((s) => ({ ...s, files: [] }));
  for (const f of files) {
    const out = (notebook.leaveOut || []).find((l) => hits([l.match], f.path));
    if (f.copy) left.push({ path: f.path, why: "the same as Mothership's" });
    else if (out) left.push({ path: f.path, why: out.why });
    else {
      const home = sources.find((s) => hits(s.match, f.path));
      if (home) home.files.push(f);
      else homeless.push(f.path);
    }
  }
  if (notebook.everyFile && homeless.length) {
    throw new Error(`${notebook.prefix}: no source holds ${homeless.join(', ')}. Add each to a source or to leaveOut in .github/notebook.json.`);
  }
  for (const s of sources) {
    for (const p of s.match) {
      const needsCompanion = p.startsWith(`^${companionName}/`);
      if (needsCompanion && !hasCompanion) continue;
      if (!files.some((f) => new RegExp(p).test(f.path))) throw new Error(`${s.name}: nothing matches ${p}. Update .github/notebook.json.`);
    }
  }
  return { sources: sources.filter((s) => s.files.length), left };
}

const isDoc = (p) => /\.md$/.test(p);

// Headings go two levels down, to sit under their file's own heading. Lines in
// a code block are left alone.
export function demote(text) {
  let open = '';
  return text.split('\n').map((line) => {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (f) {
      if (!open) open = f[1];
      else if (f[1][0] === open[0] && f[1].length >= open.length) open = '';
      return line;
    }
    return !open && /^#{1,4} /.test(line) ? `##${line}` : line;
  }).join('\n');
}

// Each file is headed by the source and its path, so a quoted passage says
// where it is from.
function section(name, path, text) {
  const fence = '`'.repeat(Math.max(3, ...(text.match(/`{3,}/g) || []).map((r) => r.length + 1)));
  const body = isDoc(path) ? demote(text) : `${fence}${extname(path).slice(1)}\n${text}\n${fence}`;
  return `## ${name} · ${path}\n\nFile: \`${path}\`\n\n${body}\n`;
}

const fingerprint = (text) => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);

/** { file name: text } for one notebook. */
export function build(notebook, companionName, repos) {
  const { sources, left } = assign(notebook, companionName, repos);
  const outputs = {};
  const guideName = `${notebook.prefix}_00_GUIDE`;
  const guide = repos.files.find((f) => f.path === notebook.guide);
  if (!guide) throw new Error(`${notebook.prefix}: its guide, ${notebook.guide}, is missing.`);
  outputs[guideName] = `# ${guideName}: how to read this notebook\n\nNotebook source: ${guideName}.\n\n${demote(guide.read())}\n`;
  for (const s of sources) {
    outputs[s.name] = `# ${s.name}: ${s.about}\n\nNotebook source: ${s.name}.\n${s.warning ? `\n**${s.warning}**\n` : ''}\n`
      + s.files.map((f) => section(s.name, f.path, f.read())).join('\n');
  }
  for (const [name, text] of Object.entries(outputs)) {
    if (text.length > DOC_CAP) throw new Error(`${name} is ${text.length} characters, more than one Google Doc holds. Split it in .github/notebook.json.`);
  }

  const indexName = `${notebook.prefix}_01_INDEX`;
  const rows = [{ name: guideName, about: 'How to read this notebook', files: [guide] }, ...sources];
  outputs[indexName] = [
    `# ${indexName}: what this notebook holds, and how new it is`, '',
    `Notebook source: ${indexName}.`, '',
    'Copied from:', '', ...repos.versions.map((v) => `- ${v}`), '',
    'Anything merged after that is not here. The repo on GitHub is the authority.', '',
    `## ${indexName} · Sources`, '',
    '| Source | Holds | Files | Fingerprint |', '|---|---|---|---|',
    ...rows.map((s) => `| ${s.name} | ${s.about} | ${s.files.length} | ${fingerprint(outputs[s.name])} |`), '',
    ...rows.flatMap((s) => [`## ${indexName} · Files in ${s.name}`, '', ...s.files.map((f) => `- \`${f.path}\``), '']),
    ...(notebook.everyFile ? [`## ${indexName} · Left out`, '', ...left.map((l) => `- \`${l.path}\`: ${l.why}`), ''] : [])
  ].join('\n');
  return outputs;
}

/** The companion's folder: a clone, or an unzipped download, beside this one. */
export function findCompanion(root, name) {
  return [name, `${name}-main`].map((n) => join(root, '..', n)).find((p) => existsSync(join(p, 'README.md'))) || '';
}

export function buildAll({ root = ROOT, companion } = {}) {
  const config = JSON.parse(readFileSync(join(root, '.github', 'notebook.json'), 'utf8'));
  const beside = companion === undefined ? findCompanion(root, config.companion) : companion;
  const repos = readAll(root, config.companion, beside);
  return {
    versions: repos.versions,
    notebooks: Object.fromEntries(Object.entries(config.notebooks).map(([key, n]) => [key, build(n, config.companion, repos)]))
  };
}

function main(args) {
  const i = args.indexOf('--out');
  if (i !== -1 && !args[i + 1]) throw new Error('--out needs a folder.');
  const out = i === -1 ? join(ROOT, 'notebooks', 'built-sources') : resolve(args[i + 1]);
  const { versions, notebooks } = buildAll();
  for (const [key, outputs] of Object.entries(notebooks)) {
    const dir = join(out, key);
    mkdirSync(dir, { recursive: true });
    // Only files this tool names, so a mistyped --out can't lose anything else.
    readdirSync(dir).filter((f) => /^MOTHERSHIP_[A-Z0-9_]+\.md$/.test(f)).forEach((f) => rmSync(join(dir, f)));
    const names = Object.keys(outputs).sort();
    names.forEach((n) => writeFileSync(join(dir, `${n}.md`), outputs[n]));
    console.log(`\n${key} notebook: ${names.length} sources in ${dir}`);
    names.forEach((n) => console.log(`  ${n.padEnd(38)}${outputs[n].length.toLocaleString('en-US').padStart(9)} characters`));
  }
  console.log(`\n${versions.join('\n')}`);
}

if (isMainModule(import.meta.url, process.argv[1])) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`notebooks: ${e.message}`);
    process.exitCode = 1;
  }
}
