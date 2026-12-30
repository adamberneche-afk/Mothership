# The CI/CD Floor

What every repo in this portfolio is expected to have, why, and how it gets
there. Mothership is the source of truth: the canonical copy of each floor
artifact is **this repo's own working copy of it**. Copies are still made by
hand; the distributor below is designed, not built.

Scope: `Mothership` (hub), `KOS`, `TSO`, `ThinkOS-Server`, `Argoloth`,
`drive-mothership`.
`Tais` is archived and deliberately out of scope.

## Why a written floor at all

These tools were built one repo at a time and hand-ported outward. That
worked, but it drifted: `coverage-gaps` now exists in two divergent
implementations, the watchdog has been copied five times, and four of the
ten checks below exist in some repos and not others with no record of
whether that was a decision or an oversight. A written floor turns each
port from a judgment call into a mechanical one, and makes "is this repo
compliant?" a question with an answer.

## The floor

A compliant repo has all ten. Anything absent is either scaffolded or
recorded below as a deliberate exemption with a reason. In the matrix, ❌
means missing and ⛔ means exempt with a recorded reason — the difference
between work outstanding and a decision already made.

| # | Check | What it gates |
|---|---|---|
| 1 | **CodeQL** | Every language actually present in the repo. Rust uses `build-mode: none` — `autobuild` is unsupported and fails hard (CodeQL 2.27.0). |
| 2 | **Dependabot** | Every package ecosystem in the repo, plus `github-actions` itself. Actions are pinned to a commit with the version in a comment, never a bare tag; Dependabot moves the pins. |
| 3 | **watchdog** | `actionlint` over every workflow file, plus the last run of every `schedule`-triggered workflow: did it succeed, and is it as recent as its schedule says? (Those rules are one file, `gas/schedule_watch.js`, copied byte for byte into each repo's watchdog folder. The hub applies them to every spoke each week, so a stopped watchdog is noticed, and Mothership's watchdog checks on the hub.) Weekly. |
| 4 | **Tests gated in CI** | A required check that runs the repo's real test suite on every PR. |
| 5 | **docs-check** | A PR adding a new capability file must touch that area's docs. |
| 6 | **doc-currency** | Docs may not cite a file or a function that no longer exists in the repo. A line carrying a `doc-currency:ignore` marker is skipped, and a path that is legitimately never present here (a spoke's file, a gitignored one) is declared in `floor.json`'s `knownAbsentPaths` — a map, so each entry carries its written reason. |
| 7 | **doc-link-check** | No dead relative links between Markdown files. |
| 8 | **doc-placeholder-check** | No unedited template text (`[Your Company Name]`, lorem ipsum). A line carrying a `floor-allow-placeholder` marker is skipped — for docs that describe the check and therefore must contain its patterns. <!-- floor-allow-placeholder: this row documents the patterns --> |
| 9 | **coverage-gaps** | Every scheduled job's script has test coverage CI can actually reach. Distinguishes "no test exists" from "a real test exists that `npm test` never runs" — the second is the one that reads green. A scheduled workflow invoking no local script is named in the report rather than silently dropped. |
| 10 | **secrets-doctor** | Dispatch-only pre-flight that every secret the repo's workflows reference is configured and non-empty, using **static** references so a job receives only the secret it names. Its list is generated from the workflow files and drift-gated on every PR — see below. |

### Conventions that come with them

The engineering rules behind these are the Portfolio Standards in
`universal_lessons.md`. Three are held by CI rather than by review:

- **Pinned actions, linted before merge.** `actionlint` also runs on every
  pull request, not only in the weekly watchdog. Mothership, KOS and Argoloth
  do both, and so has TSO since TSO #2072, except for the one action in its
  `call-hub.yml`. drive-mothership does the first; it has no watchdog (see
  Exemptions).
- **`npm run check` runs what CI runs.** Mothership, KOS, Argoloth, TSO and
  drive-mothership have it.
- **No job stays red.** A scheduled job that fails twice in a row is fixed,
  removed, or given a written exception with an owner and an end date.
- **Pinned-issue alerting.** Anything that reports findings on a schedule
  updates one issue in place and reopens it if a human closed it. Never a
  new issue per run.
- **Graceful degradation, not perpetual red.** A workflow depending on
  infrastructure that may not be provisioned yet checks for it first and
  reports a clean skip. A permanently-red required check trains people to
  ignore red checks.
- **Untrusted input through `env:`, never `${{ }}` into `run:`.** Applies
  to `workflow_dispatch` inputs, `repository_dispatch` payloads, and
  anything from an issue or comment body.
- **Credential hard-skip, never silent fallback.** A configured credential
  that fails to resolve is a hard skip. Falling back to a broader,
  operator-owned credential is backwards: a revoked credential should lose
  access, not gain someone else's.

## Definition of done: prove it fails

**No floor check counts as installed until it has been shown to go red on a
deliberately planted violation, then green once removed.** Record the
planted case in the PR that installs it.

**A dispatch-only check is the one case this cannot be done in the PR.** A
`workflow_dispatch` workflow cannot be dispatched until it exists on the
default branch, so check 10's proof is a dispatch *after* merge, recorded on
the PR once it runs. Its harness covers every status the check can report in
the meantime — that is evidence, not the proof, and the two are not
interchangeable.

**That dispatch has now run, in all four repos (2026-09-21).** Every
`probe` went red, and every finding was real — no false positives, and the
declared-optional entries warned without failing exactly as configured:

| repo | secrets checked | verdict |
|---|---|---|
| Mothership | 11 | `APPS_SCRIPT_URL`, `TENANT_CALLER_KEY` missing; 8 optional warned; `GLOBAL_GITHUB_TOKEN` ok |
| Argoloth | 2 | both missing (`APPS_SCRIPT_URL`, `TENANT_CALLER_KEY`) |
| KOS | 4 | the same two missing; 2 sandbox secrets warned |
| TSO | 5 | `BACKUP_DATABASE_URL`, `BACKUP_PASSPHRASE`, `VERCEL_URL` missing; `VERCEL_BYPASS_TOKEN` warned; `CRON_SECRET` ok |

The check is proven by what it found rather than by a plant. `call-hub.yml`
in Argoloth and KOS has failed **every run since it was created** — 16 and 17
runs, zero successes — on `curl: (3) URL rejected: No host part in the URL`,
because `APPS_SCRIPT_URL` expands to nothing. Three days of a dead heartbeat
that no other check reported.

This is not ceremony. Every significant failure in this portfolio's history
was a green check that meant nothing:

- A bad `GLOBAL_GITHUB_TOKEN` let `health-report.yml` fail silently for five
  consecutive runs. Nobody noticed. The watchdog exists because of this.
- A spoke's `call-hub.yml` fired every ten minutes for ~4 months with no
  code context in the payload, producing ~1,974 fabricated issues, ~220 of
  them failing to even serialize (`[object Object]` bodies).
- A quoted glob in `npm test` silently matched zero test files on the pinned
  Node version. The suite "passed."
- A Workspace Flow logged "Run Completed" on a lookup that matched zero rows.
- Workflow files sat unparseable — no run, no red X, no signal — for five
  months in a sibling repo.

A check nobody has watched fail is indistinguishable from a check that
cannot fail.

## Distribution: the installer is the distributor

Decided over two alternatives (keep hand-porting; a shared reusable-workflow
repo). Rationale: this repo already solved this exact problem once, for
`setup_hub.py`, with machinery that is proven and trusted —
`scripts/sync-installer-copies.py` plus a CI gate that installs into a
scratch directory and diffs every generated file against the real one.
Reusing that beats introducing a second mechanism alongside it.

### How it works

**Status: only 1 and 4 are true today.** `setup_spoke.py` writes no floor file,
the sync script covers `setup_hub.py` alone, and there is no `floor-drift`
check (`SESSION_HANDOFF.md` item 17). The rest is the design.

1. **Mothership's own working files are canonical.** There is no separate
   template directory to drift from. `.github/workflows/watchdog.yml` as this
   repo runs it *is* the spec for every other repo's copy.
2. **`setup_spoke.py` embeds and writes them**, the same way `setup_hub.py`
   already embeds its own generated files as Python string literals.
3. **`scripts/sync-installer-copies.py` covers both installers.** It is
   currently hardcoded to `INSTALLER = "setup_hub.py"`; it generalizes to a
   list. Every embedded literal keeps its `ast.literal_eval` round-trip
   verification — a literal that doesn't reproduce its source bytes exactly
   is never spliced.
4. **Per-repo variation is runtime config, never generated-code templating.**
   See below. This is the load-bearing design choice.
5. **Each spoke verifies its own floor.** Mothership's CI cannot see a
   spoke's files, so each spoke is to carry a `floor-drift` check comparing
   its floor artifacts against canonical — structurally the same
   self-report-then-compare shape as `deploy-drift`. **Not built yet**
   (`SESSION_HANDOFF.md` item 17). Until it is, copies drift unnoticed: on
   2026-12-24 Argoloth's and TSO's doc-link-check and doc-placeholder-check
   were behind the pinned ones here (Argoloth's were renewed 2026-12-28). The
   pins themselves may differ, because Dependabot moves them in each repo.

### Constraints a distributed artifact must satisfy

Both were discovered by attempting the first shipment (Argoloth), not by
design, and both are load-bearing rather than stylistic.

1. **A script artifact is `.mjs`, never `.js`.** Mothership is
   `"type": "module"`, so `.js` is already ESM here — but the same bytes
   have to load in a repo that is not. Argoloth has a CommonJS root
   `package.json` and CommonJS tests, where a `.js` file carrying `import`
   fails to parse at all. `.mjs` is ESM regardless of the host
   `package.json`, so one set of bytes runs in both kinds of repo.
2. **A script artifact lives at `scripts/<name>.mjs`, and says so out
   loud.** It computes the repo root as one level up, which is correct only
   at that path — and wrong *quietly*, because a walk rooted in the wrong
   directory finds nothing and prints "clean". Argoloth keeps its own
   tooling at `tools/<name>/check.js`, one level deeper, where the root
   would have resolved to `tools/`. Each script therefore asserts `.github/`
   exists under its computed root and exits 2 if not, turning a vacuous
   green into a loud refusal. The fixed path is also what lets `floor-drift`
   know where to look.

Harnesses are **not** floor artifacts and are not byte-identical: each repo
tests in its own idiom (Mothership's `scripts/dev-test-*.mjs`, Argoloth's
`tests/*.test.js` under `node --test`). The floor is the ten checks, not a
test style.

### How `secrets-doctor` checks a secret, and why its list is generated

Worth writing down, because the two designs that look right are both wrong
and CodeQL caught each of them.

GitHub gives a repo **no way to list its own secrets**. The REST endpoint
needs a PAT, and `GITHUB_TOKEN` has no permission scope that covers it —
there is no `secrets:` key in a workflow's `permissions` block.

| attempt | what it did | why `js/excessive-secrets-exposure` was right |
|---|---|---|
| 1 | passed the whole context as JSON, reduced to names with `jq` | hands every secret value to the runner, to learn a list of names |
| 2 | a matrix over the derived names, with a **dynamic** `secrets[…]` index collapsed to a boolean inside the expression | looked airtight and was not. With a dynamic index the Actions service cannot know before dispatch which secret a job will read, so it ships the job every secret it might need. Only the boolean reached the step; the values were in the job payload |

A **static** `${{ secrets.NAME != '' }}` is resolvable before dispatch, so
the job receives that secret and nothing else. It is what Mothership's own
`doctor.yml` has always used and what CodeQL has never flagged there. The
comparison still happens inside the expression, so what lands in the
environment is `true` or `false` rather than a credential.

**That puts the list back in the workflow, and nothing human maintains it:**

| command | does |
|---|---|
| `--sync` | rewrites the env block from the names the workflow files reference |
| `--check` | fails if that block has fallen behind, in **either** direction |

Same generate-then-verify shape `scripts/sync-installer-copies.py` already
uses for `setup_hub.py`.

The workflow splits into two jobs by what each needs to see:

| job | trigger | secrets context | does |
|---|---|---|---|
| `drift` | pull request **and** dispatch | none at all | `--check` |
| `probe` | dispatch only | one boolean per secret | the verdicts |

That split is what catches the drift half **before merge**: a workflow that
starts needing a new secret turns a PR red until the block is regenerated.
Crucially it needs no test suite to do it — ThinkOS-Server has no Node test
suite at all, so wiring the gate through a harness would have left the list
unguarded in the one repo least able to notice. `probe` carries
`if: github.event_name == 'workflow_dispatch'` because on a fork PR the
secrets context is empty and every secret would report missing — a false red
trains people to ignore the check.

This answers the real objection to a hand-written list. The problem was
never that the list lived in a file — it was that a human had to remember
to extend it, and nobody did. It also splits the check by what can be
answered when: *is the list current?* is a question about files, caught
before merge; *are the secrets set?* needs the secrets context, so it stays
on dispatch.

**One subtlety, found by a failing test.** The doctor's own workflow is
excluded from the reference scan. Its generated block necessarily names
every secret it checks, so counting those as uses would make the expected
set self-fulfilling: a secret would stay "referenced" forever once wired,
and a stale entry could never be found.

**Nothing is echoed when the wiring is wrong.** The script rejects any
`CONFIGURED_<NAME>` that is not exactly `true` or `false`, and reports only
its *shape* — unset, empty, or present-but-not-a-boolean. That branch fires
only when the variable is not a boolean, and the most plausible cause is a
mis-wiring that drops the `!= ''` and puts the real credential there. So the
one case where printing the value would help debugging is the case where it
might be a secret. CodeQL's `js/clear-text-logging` rule flagged the
revision that echoed it, which was a real finding and not a taint-tracking
false positive. A test pins it, so it cannot come back as a debugging
convenience.

**A real, disclosed limit.** This confirms a secret exists and is non-empty,
never that its value is correct. It would have caught every incident that
motivated it — a `VERCEL_URL` never set, a `VERCEL_TOKEN` that never existed
— and it would **not** catch a token that is set but expired. Mothership's
hub doctor exercises a few credentials live for exactly that reason; doing
the same generically would mean firing real side effects (a hub review, an
email) to validate a credential, which is worse than the gap it closes.

**Not byte-identical, and that is the point.** `secrets-doctor.yml` carries
a per-repo generated block, so unlike checks 6–9 it is not the same bytes
everywhere. The *script* is. A generated file with a drift gate is a
stronger guarantee than an identical one, because it cannot be correct-
looking and stale at the same time.

### Why runtime config instead of templating

The floor is not byte-identical by nature: `docs-check` watches different
directories per repo, and CodeQL's language matrix differs. The obvious move
is to template the YAML with substitution tokens at generation time. Don't.

Templating breaks the invariant the whole mechanism rests on. Today the
embedded copy must equal the source file *exactly*, which is what
`ast.literal_eval` verification proves. Under templating the generated file
is *supposed* to differ from the canonical one, so that check can no longer
tell an intended substitution from a corrupted literal.

Instead: every distributed file stays **byte-identical in every repo**, and
the variation moves into a committed `.github/floor.json` that the workflows
and scripts read at runtime. The round-trip invariant survives untouched, and
a repo can change its watched directories without regenerating anything.

This also matches existing convention — `spokes.json`, `tenants.json` and
`plans.json` are all committed JSON config read at runtime.

### `.github/floor.json`

Abridged — this repo's real `.github/floor.json` is the authority, and it
grows a key each time a check is adopted. The shape:

```json
{
  "floorVersion": "1",
  "docExcludePaths": ["node_modules"],
  "docCurrency": { "excludeDirs": [], "exemptDocs": [], "codeExtensions": [], "knownAbsentPaths": {} },
  "coverageGaps": { "testFilePatterns": [], "testCommandGlobs": [], "exemptScripts": {} },
  "doctor": { "optionalSecrets": {} },
  "placeholderPatterns": []
}
```

**Only keys something reads today.** `codeqlLanguages`, `testCommand` and
`docsCheck` were written into this file ahead of the code that would consume
them, and removed once it was clear nothing did — the same mistake as
`scheduledScriptDir`. Their designs are still described here (CodeQL's matrix
job below, `docs-check` above); the key comes back in the change that adds
the reader, not before. A key nobody reads is a key that eventually gets
trusted wrongly.

Every key is read defensively — a missing one degrades to a documented
default rather than hard-failing the check. That matters because a spoke's
copy of `floor.json` will routinely predate a key the hub has just added,
and the distributed workflow has to keep working in the interval.

**Known cost.** A `strategy.matrix` needs its values at workflow-parse time,
so it cannot read a file directly. CodeQL therefore gains a small preceding
job that reads `floor.json` and emits the matrix as an output, consumed via
`strategy.matrix: ${{ fromJSON(needs.setup.outputs.matrix) }}`. One extra job
per CodeQL run is the price of keeping the YAML identical everywhere.

## Current compliance

**Correction (2026-09-21, later same day):** the table below originally
showed Argoloth/KOS/TSO as missing checks 6–10, current only as of the point
where this repo's own work reached full compliance and *before* those three
repos had actually received the distribution. It was never updated after —
which this document's own later "dispatch proof" section already
contradicted (a `probe` job cannot report real per-secret results in a repo
that doesn't have `secrets-doctor.yml` installed) and `SESSION_HANDOFF.md`
already recorded correctly (Argoloth #13–#14, KOS #30, TSO #2054, all
merged). Fixed here rather than left to keep contradicting evidence three
sections down in the same file.

Verified 2026-09-21 by direct inspection, not by reading docs. Re-checked
2026-12-29 from each repo's workflow folder and by comparing the shared files:
the table holds. KOS's `scripts/secrets-doctor.mjs` is one version behind the
hub's (a fix for repos with no secrets, which KOS doesn't need).
ThinkOS-Server couldn't be read, so its column is as of 2026-09-21.

**Correction (2026-10-31):** two rows below were never true as written. KOS
never had checks 7 or 8: neither workflow appears anywhere in its history,
and KOS #30 installed secrets-doctor only. TSO had both, but its own
originals, not the canonical copies, so "byte-identical in every repo" held
for `scripts/secrets-doctor.mjs` alone. Found by hashing every floor file
in every spoke against this repo's copy. Fixed by KOS #341 (installs both)
and TSO #2064 (swaps in the canonical copies, settings moved to
`floor.json`), both merged 2026-10-31 with green CI, the link check run by lychee itself. Argoloth
was already byte-identical on all seven floor files.

| | Mothership | KOS | Argoloth | TSO | ThinkOS | drive-mothership |
|---|---|---|---|---|---|---|
| 1 CodeQL | ✅ | ✅ | ⛔ | ✅ | ✅ | ⛔ |
| 2 Dependabot | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 3 watchdog | ✅ | ✅ | ✅ | ✅ | ❌ | ⛔ |
| 4 tests in CI | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ |
| 5 docs-check | ✅ | ✅ | ✅ | ✅ (TSO #2072) | ❌ | ✅ (a test: every file in `app/` and `tools/` is in its README) |
| 6 doc-currency | ✅ | pre-existing own | ✅ | pre-existing own | ❌ | ✅ |
| 7 doc-link-check | ✅ | ✅ (KOS #341) | ✅ | ✅ (TSO #2064) | non-canonical | ✅ |
| 8 doc-placeholder-check | ✅ | ✅ (KOS #341) | ✅ | ✅ (TSO #2064) | non-canonical | ✅ |
| 9 coverage-gaps | ✅ | pre-existing own | ✅ | ✅ | ❌ | ✅ |
| 10 secrets-doctor | ✅ | ✅ | ✅ | ✅ | PR #6, draft | ✅ |

**The hub was not compliant, and that blocked everything.** A distributor
can only distribute what it has, so bringing this repo to full compliance was
the first implementation step, not a parity cleanup to be done later. **The
hub is now compliant on all ten, and Argoloth, KOS and TSO have received the
distribution** (merged: Argoloth #13–#14, KOS #30, TSO #2054). ThinkOS-Server
is the only repo left short of the floor — see open item 9 in
`SESSION_HANDOFF.md`.

Where a check's mature implementation lives elsewhere, it is adopted here
rather than rewritten. Which copy to adopt was decided by reading both, not
by reputation:

- **`doc-currency` from TSO**, not KOS. KOS's is much the more capable of the
  two: it also checks cited test counts, line citations past the end of a file,
  dead registry keys, paths that were archived, and docs that present a
  blocked feature as live. But it leans on KOS's own Apps Script parser,
  archive catalog and platform map. Adopting it wholesale would mean dragging
  those into every repo the floor reaches. TSO's is a
  dependency-free slice of the same original and imports nothing but node
  builtins, which is the property that matters for a file that has to run
  unchanged in five repos. Porting the two checks it kept
  (`cited-file-missing`, `cited-function-missing`) is a deliberate floor,
  not a shortfall: a repo wanting KOS's others can still have them.
- **`secrets-doctor` written fresh**, and the only one of the ten that is.
  Both existing doctors — Mothership's `scripts/doctor.js` and TSO's
  `tools/doctor/check.js` — name their secrets **in source**. That is right <!-- doc-currency:ignore: TSO's file, cited for contrast - deliberately not this repo's -->
  for a hub, which checks *other* repos and has to be told which, but for a
  repo checking itself it puts the same list in two or three places (the
  script, the doctor workflow's own `env:` block, and the workflows that
  really use the secret) with nothing reconciling them.

  It has already drifted, which is why this one is derived rather than
  ported. TSO's doctor checks `VERCEL_URL`, `VERCEL_BYPASS_TOKEN` and
  `CRON_SECRET`. TSO's `db-backup.yml` also references
  `BACKUP_DATABASE_URL` and `BACKUP_PASSPHRASE`, and its doctor has never
  looked at either — so a database backup failing on an unset passphrase is
  invisible to the exact tool built to see it. A list a human has to
  remember to extend is the same shape as the bug.

  Mothership's hub doctor stays, as an additional repo-specific tool: it
  exercises credentials live and walks the spoke and tenant registries,
  neither of which generalizes. The floor artifact is the generic one.
- **`coverage-gaps` from TSO**, whose module-graph resolution supersedes
  KOS's VM-instrumented original. KOS's answers "was this Apps Script
  trigger handler's body ever entered", using V8 coverage instrumentation
  over files loaded into a `vm` sandbox — a real trick, needed because Apps
  Script has no module system and every file in a project shares one global
  scope. Neither TSO nor this repo has that problem, so the same question is
  answerable by resolving the module graph directly. Two changes were forced
  by this repo: it resolves ESM `import` as well as CJS `require` (Mothership
  is `"type": "module"`, so a require-only scanner would resolve zero edges
  and report every scheduled script as uncovered), and the `npm test`
  reachability globs are **declared** in `floor.json` and verified against
  `package.json` rather than parsed out of the test command. TSO parses its
  own `node --test <globs>`; that parse is specific to one command shape,
  this repo's test script is a shell for-loop, and a distributed copy would
  meet a third shape in the next repo. A declared glob that no longer
  appears in `package.json`'s test script is a hard failure, because every
  reachability verdict is meaningless while those two disagree.

## Latent gap this surfaced

`setup_spoke.py` is tracked by nothing. `sync-installer-copies.py` covers
only `setup_hub.py`, so the `call-hub.yml` that `setup_spoke.py` embeds for a
Vercel hub has
had no drift protection since it was written and may already disagree with
what this repo considers current. Generalizing the sync tool closes this as
a side effect of step 3 above — but it is a real, pre-existing hole, not
newly introduced by the floor work.

## Partial credit (historical)

**TSO, check 10, before PR #2054 merged.** TSO had a doctor and it worked,
but it hand-listed three secrets while its workflows referenced five that
needed configuring — `BACKUP_DATABASE_URL` and `BACKUP_PASSPHRASE` from
`db-backup.yml` were unchecked. Superseded: the generic `secrets-doctor` is
merged and running (see "Current compliance" above), and its first real
dispatch found exactly the gap this section predicted — both secrets unset,
`db-backup.yml` never once successful. Kept as the record of why the generic
check replaced the hand-written one, not as current status.

## Exemptions

An exemption names the repo, the check, and the reason; "not done yet" is not
an exemption.

### Argoloth — check 1 (CodeQL)

**Exempt. Structurally cannot run, verified independently of the claim.**

CodeQL was added to Argoloth and then deliberately removed in `8215271`,
because code scanning is a repo-Settings gate, not a workflow setting:
Argoloth is a **private** repo (confirmed via the API, `"private": true`),
and this account's plan does not carry GitHub Advanced Security for private
repos — Settings → Code security shows Dependency graph and Dependabot and
no Code scanning section at all. There is no toggle to flip. The check had
failed every run since it was added, always on the same
"Code scanning is not enabled for this repository" wall.

Removing it was right, and it is the floor's own
**"graceful degradation, not perpetual red"** convention applied correctly:
a check that can structurally never pass was sitting red forever and
masking the two that matter (`test`, `check`) under it. The audit table
below recorded Argoloth's ❌ without a reason, which is precisely the
"decision or oversight?" ambiguity this document exists to end. It was a
decision.

**Restore condition:** making the repo public, or the account's plan gaining
GHAS for private repos. The original file is in history — restoring it is a
one-file `git checkout`, not a rebuild.

Mothership by contrast is a public repo, which is why the identical check
runs there for free. Nothing about this exemption generalizes to the other
repos; each private repo has to be checked on its own facts.

### drive-mothership: check 1 (CodeQL) and check 3 (watchdog)

**CodeQL: exempt for Argoloth's reason.** The repo is private and on the same
account, whose plan has no code scanning for private repos. **Restore when** the
repo is made public or the plan changes.

**watchdog: exempt because it has nothing to watch.** It reports scheduled
workflows whose last run failed, and this repo has none. Its other half,
`actionlint`, runs on every pull request instead. **Restore with the first
scheduled workflow,** in the same pull request.
