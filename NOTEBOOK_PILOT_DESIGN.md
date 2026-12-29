# Design: the hub's new home, and a notebook that keeps itself current

**Status: proposed 2026-12-24. Step 2 of the order of work is built (2026-12-29, `gas/queue_answerer.js`), not deployed.** The hub has not moved, and the notebook is not built.

The owner asked for two things:

1. **A developer notebook that resists going stale.** A NotebookLM notebook you can ask about a repo, fed from the repo itself, starting with Mothership.
2. **The hub outside the managed school account** it runs in today, in an account the owner controls.

They are one design because the notebook's documents belong to whichever account publishes them. Move first, so nothing has to be published twice.

## What KOS already proved, and what it didn't

KOS writes its notebooks' sources into standing Google Docs after each full push (its `notebook-publish` tool). Four ideas carry over:

- The repo is the only source; nobody edits the notebook's Docs.
- Each source is one permanent Doc, rewritten in place, so it is added to the notebook once.
- A Doc's identity lives in its own private Drive properties, so no Drive ID is kept in a repo.
- A write counts only after the Doc reads back as written.

Four things to do differently:

| In KOS | Why it goes stale | Here |
|---|---|---|
| The Docs follow a push from one machine | On 2026-12-24 its guide Docs dated from 12-21, while their sources had changed at least five times that day | The hub publishes on a timer, from what is merged |
| A Doc is stamped only when it is rewritten | An old stamp could mean "unchanged" or "the publisher stopped" | A small status Doc says when the repo was last checked |
| Builder code runs from the repo's checkout | Fine on the owner's machine; not in a hub that reads several repos | Each repo supplies data only. The hub never runs a spoke's code |
| Stale prose is copied faithfully | Its guide still says it was written on 2026-10-23 | See "Keeping the words true" |

**Not proved anywhere yet:** that a notebook answers from a rewritten Doc without a manual sync. Search results say Google made Drive syncing automatic in May 2026; Google's own page could not be opened to confirm it. A second search on 2026-12-28 found the announcement itself (Google Workspace Updates, 2026-05-26: Docs, Sheets and Slides), but its page still could not be opened from a cloud session. The first check below settles it, before any code.

## Part 1: Move the hub

### What the move changes for the better

The hub hands every review to a hand-built Workspace Studio Flow for one reason: the managed account doesn't allow Google Cloud access or a Gemini API key (`gas/review_queue.js`, header comment). Outside it, that reason is gone. **The hub can call Gemini itself, and the Flow, the hardest part to build and to watch, can go.**

It may also have to go. Search results disagree on whether a personal account can use Workspace Studio at all.

- The prompt, the queue, the validation, dry-run and the rate cap all stay as they are.
- One new step replaces the Flow: take a `READY` row, send its prompt to the model, write the answer into `GeminiFullOutput`, and mark it `EVALUATED`. The existing harvest does the rest.
- The settings already exist (`AI_API_KEY`, `AI_BASE_URL`, `AI_MODEL`), and `api/autonomous_agent.js` already makes this kind of call.
- **As built,** it needs its own switch, `HUB_ANSWERS_QUEUE`, so a leftover key can't make the hub and a Flow answer the same row.
- A row whose answer is unusable is retried and given up on loudly after three attempts. A bad key, a rate limit or an outage is not the row's fault, so it only waits. Neither ever becomes "no findings".
- The harvest ran every 5 minutes because a Flow answers whenever it likes. Now one job every 30 minutes answers and harvests. That matters: a consumer account is reported to get about 90 minutes of trigger time a day, against 6 hours for a managed one.

**The key should be on a paid plan before Argoloth is reviewed.** Google's pricing page lists free-tier content as used to improve its products, and paid content as not. Mothership, KOS and TSO are public; Argoloth is private.

### What moves

| Thing | What happens |
|---|---|
| The code | Same `gas/` folder, pushed to a new Apps Script project |
| The web app address | New. Only the `APPS_SCRIPT_URL` secret names it, and that was never set |
| The queue Sheet | A new, empty one. The old one stays behind |
| What was already reviewed | Nothing to move: the decision logs are in GitHub, so a reviewed commit is not reviewed twice |
| Every secret | **New values, never copied**: `GLOBAL_GITHUB_TOKEN`, `ADMIN_SETTINGS_TOKEN`, `DEFAULT_TENANT_CALLER_KEY` |
| KOS's own systems, notebooks and Drive files | They stay in the school account. The hub reads KOS's public repo and nothing else of it |

The last row is a rule, not a convenience: the new account never gets access to a school Drive file, and no student data can reach the hub.

### Owner steps, in order

1. **Revoke the old hub's GitHub token, on GitHub.** This can be done today and doesn't wait for anything else. The version live on 12-24 predates #95, so that token may have been readable by anyone with the web app address. Revoking it also stops the old hub, so reviews pause until the new one runs.
2. Choose the account. A personal Google account is enough for everything in this design.
3. Create a fine-grained GitHub token limited to the hub's repos: Contents, Issues and Pull requests, read and write.
4. Create the Apps Script project, push `gas/`, deploy the web app, and set the three new secrets. Follow README's "Alternative: Deploy Without Vercel", steps 1 to 5. **Create the project in an empty folder, not in `gas/`,** or `clasp` replaces our web app settings with blank ones.
5. Set `AI_API_KEY`, `AI_MODEL` and `AI_BASE_URL`, run `runQueueAnswererCheckNow`, and once it answers set `HUB_ANSWERS_QUEUE` to `true`.
6. Install the timers. Nothing runs on its own without them. In the editor, run once each: `installReviewQueueTriggers`, `installSpokePollerTriggers`, `installWeeklyJobTriggers`, `installFlowMonitorTrigger` and `installDeployVersionReportTrigger`. (A deploy that calls `?endpoint=install-triggers` does all five.)
7. Run the hub's checks: `runReviewQueueCanaryNow`, `pollSpokesDebug`, `showSpokePollStatus`, `runReportDeployVersionNow`. The last one, on a match, closes issue #78.
8. In the old account, delete the old hub's triggers and archive its deployment.

This replaces "Start here" step 1 in the handoff. **Deploying the old hub once more buys nothing** if it is about to be retired.

### Deploying it afterwards

KOS's `node run.js --hub latest` uses whichever account `clasp` is signed in to, which is the school one. `clasp` can keep a second, named sign-in (`clasp login --user hub`), but teaching KOS's runner to use it was offered and declined (2026-12-29). So the new hub is deployed one of two ways, both in README's "Alternative: Deploy Without Vercel":

- **By hand,** from `gas/`, with `clasp` signed in to the hub's account. Each `clasp` command takes the same `--user hub`.
- **By this repo's own workflow,** `deploy-apps-script.yml`, on every merge. It needs that account's `clasp` sign-in stored as a GitHub secret, and does nothing until its secrets are set.

## Part 2: The notebook

### How it works

```
merge to main  ->  the hub's timer sees it  ->  rewrites the Docs whose files changed  ->  NotebookLM
```

- **Each repo describes its notebook in one data file,** `notebook.json` in its `.github` folder: the notebook's name, its guide, and which files go in which source. A pattern that matches no file is an error.
- **The hub asks GitHub for the file list of the newest commit.** GitHub gives every file a content hash, so each source's fingerprint costs no download. Only a source whose fingerprint changed is fetched and rewritten.
- **A file list GitHub cut short is an error,** never a smaller notebook.
- **The hub's own log commits change nothing here.** The files they touch are in no source.
- **Every file is accounted for.** The index lists which source holds each file, and which files were left out.
- **One source at a time,** each recorded when it reads back. A run that hits the time limit continues on the next one.
- **Nothing is deleted.** A Doc whose source is gone is named, and removed from the notebook by hand.

### Knowing it is current

A status Doc is one of the notebook's sources, so you can ask the notebook itself. It holds the commit last checked, when, and any source that failed. It is rewritten when a source changes, and otherwise once a day.

**A status older than two days means the publisher has stopped.** The hub also emails the owner once per outage, the way `gas/flow_monitor.js` does for a silent Flow.

### Keeping the words true

Publishing proves the notebook matches the repo. It can't prove the repo is right. Mothership shows why: on 2026-12-24 README.md still said no Flow had been built, while the handoff said the Flow was answering. A notebook would quote either one.

- **The guide holds what rarely changes:** what the repo is for, how its parts fit, and which source to trust. No counts, dates or status; those stay in the files that own them.
- **The guide states who wins:** the code beats the docs, and a newer dated note beats an older one.
- **History is labelled.** `lessons.md` and the handoff go into sources whose first line says older entries may be out of date.
- **CI already checks** that cited files and functions exist (`scripts/doc-currency.mjs`). The pilot adds a check of the data file: every pattern matches, and the guide names every source.
- **Before the first publish,** README.md's Flow passages are corrected. Done 2026-12-29: README.md no longer says what is live and points at the handoff for that.

### Mothership's sources

Sizes measured on 2026-12-24. A Google Doc holds about 1 million characters, so nothing needs splitting.

| Source | Holds | Characters |
|---|---|---|
| Guide | Written for the notebook | small |
| Index and status | Generated | small |
| Docs | README, North Star, the CI floor, the standards | 150,000 |
| Handoff | `SESSION_HANDOFF.md`, labelled as a dated log | 72,000 |
| Lessons | `lessons.md`, labelled as history | 117,000 |
| Live hub code | `gas/` | 165,000 |
| Vercel code, not deployed | `api/`, `lib/` | 131,000 |
| Tools, workflows and dashboard | `scripts/` without tests, `.github/`, `dashboard/` | 327,000 |
| Tests | `scripts/dev-test-*` and their harness | 586,000 |

Left out: `setup_hub.py`, which repeats other files (194,000), usage and decision logs, and lockfiles. `gas/` and `api/` are kept apart because they are near twins and only `gas/` is live.

### The new permission

The hub would ask for Drive access **only to files it creates**. Two consequences:

- Apps Script normally works out permissions from the code, and could ask for all of Drive. The manifest has to list every permission by name instead, including those the hub already uses.
- The hub is a web app anyone can reach, running as its owner. Its public functions already check their caller (`gas/owner_guard.js`), and the publisher follows the same rule. The narrow permission limits the harm if that ever fails.

The hub never shares a Doc or a notebook. Sharing stays the owner's choice, by hand.

## Order of work

| Step | Who | Done when |
|---|---|---|
| 0. Check that a notebook follows a rewritten Doc | Owner | A notebook in the new account answers from new text with no manual sync |
| 1. Revoke the old token | Owner | GitHub no longer lists it |
| 2. Let the hub answer its own queue (one PR). Built 2026-12-29 | Claude Code | Tests cover a good answer, a failed call, and a row that gives up |
| 3. Move the hub | Owner | The checks in "Owner steps" pass and issue #78 closes |
| 4. Test the narrow Drive permission in the new hub | Both | It creates, finds, rewrites and reads back one Doc, and the hub's other jobs still run |
| 5. The publisher, Mothership only (one PR) | Claude Code | See below |
| 6. Decide on the other repos | Owner | |

**If step 0 fails, stop there for the notebook.** The move is worth doing either way.

### The pilot has worked when

1. A merge that changes a source shows up in the notebook's answers within a day, with nobody touching it.
2. A merge that changes no source rewrites nothing but the daily status.
3. With publishing switched off, the status Doc and the email both show it within two days.
4. Asked "is the Vercel version live?", the notebook says no and names its source.
5. After a month, the owner has used it. If not, retire it rather than extend it.

## The other repos

- **Argoloth:** has its own publisher as of 2026-12-28, at the owner's request (merged in Argoloth #17, not yet deployed). Its story lives in its own Sheets, not in GitHub, so its own Apps Script project publishes them. **The hub must not publish an Argoloth notebook too.** The notebook holds the game master's secrets and is never shared. Reviews of Argoloth still wait for a paid key.
- **TSO:** leave out its weekly issue exports (80 MB). Waits on whether TSO continues. On hold by the owner's instruction.
- **KOS:** keeps its own publisher, in its own account. Two publishers for one notebook would fight.

## Decisions for the owner

1. **Which account** will own the hub.
2. **Free or paid Gemini key.** Recommended: paid, with a spending limit.
3. **Reviews paused until the move is done?** Recommended: yes. 745 of 852 reviews since 2026-11-02 were of the hub's own log commits, so little is lost. What was found on 2026-12-29 makes that stronger: the old hub loses every finding and can log one repo's answer for another, so its results can't be used.
