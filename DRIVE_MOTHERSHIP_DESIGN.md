# Design: Drive Mothership, a workbench inside the school domain

**Status, 2026-12-29: agreed in outline, and nothing has run in Google yet.** Merged in the `drive-mothership` repo: the step 0 checks, the deploy tool, the repo's own checks, the box, and the guardrails that are plain rules. The owner can push to the school account from 2027-01-04, and step 0 runs then.

The owner wants something that works like an IDE but lives entirely in the school's Google domain: make a small app, change it with AI help, and let people use it. No one opens GitHub, because the school network blocks it, and no laptop sits in the middle.

## The four levels

```
GitHub Mothership            this repo: standards, lessons, shared code, templates
      |
drive-mothership             its own repo, a spoke of this one: the Google-only edition
      |                      code, tests, template releases, packets
      |
Drive Mothership             that edition, deployed in the school domain
      |                      web app, Drive folders, one Sheet, one Flow
      |
Spokes                       what people make with it, inside the domain
```

| Level | Owns | Never holds |
|---|---|---|
| GitHub Mothership | The standards, the shared code and the lessons from every spoke | Anything from inside the domain that isn't in a packet |
| The `drive-mothership` repo | Drive Mothership's code and tests, and the released templates | Drive IDs, script IDs, names, secrets |
| Drive Mothership | Every spoke's files, who may open each one, the guardrails, the AI queue, the only GitHub token | Student data (first version), or any way to open KOS's files |
| A spoke | One page, its settings and its data | Any code that runs on Google's servers, any secret, any access to another spoke |

"Hub" alone now has two meanings, so this document says **the reviewer** for the hub that exists today (`gas/`), which reviews commits.

**The reviewer stays separate.** It needs a token for every repo it reviews; Drive Mothership needs one for its own repo only. Its move out of the school account ([`NOTEBOOK_PILOT_DESIGN.md`](./NOTEBOOK_PILOT_DESIGN.md)) is a separate plan and is not changed by this one.

## What a spoke is

**A spoke is content that Drive Mothership runs, not an Apps Script project of its own.** This is what makes the rest possible:

- **A script can't install code in another project here.** That takes the Apps Script API through a Google Cloud project, and Cloud projects are turned off for the domain. KOS once had an installer built that way and archived it.
- **A copied file brings its script, but never the fixes.** KOS records this as a known gap: a push changes the master, not the copies already made.
- **Students can't run Apps Script in this domain.** They can open a web page that runs as someone else, which is how KOS's Student Dashboard works.

So a spoke is a folder in Drive Mothership's Drive. Where that folder lives and how it is found again is in [`FILING_MAP_DESIGN.md`](./FILING_MAP_DESIGN.md) (proposed).

| In the folder | What it is |
|---|---|
| The page | One HTML file with its own style and script. At most 30,000 characters in the first version, so that the page, the request and the answer fit in Sheet cells (50,000 each) |
| The settings | Its id, title, template and version. Written by Drive Mothership when it makes the folder, because script settings don't travel with a copy |
| The data | One Sheet, made when the page first saves something |
| Versions | A full copy of the page before every change |

Changing a spoke means changing a file. It is live the next time the page is opened, and going back means choosing an older version.

**The limit this sets:** a spoke can do only what Drive Mothership offers it. In the first version that is four things: load its data, save its data, ask who is using it, and report a problem.

## How people use it

One web app, which runs as the account that owns it. **Until the district agrees, only the owner can open it** (the manifest says `MYSELF`). After that it is open to the domain and never beyond it (`DOMAIN`).

- **The workbench** lists your spokes: new from a template, edit, ask for a change, compare, accept, go back, share.
- **A spoke's own address** opens just that spoke.

Google tells a web app who is signed in only when the visitor and the owner are in the same domain. That is why Drive Mothership has to live **inside** the school domain.

| Role | Can |
|---|---|
| Owner | Everything, including approving a share, the pause switches and what goes to GitHub |
| Maker | Make spokes, change their own, and ask for one to be shared |
| Viewer | Open the spokes shared with them |

A spoke is private to its maker until the owner approves sharing it with named people. The files stay with the owner's account, and nobody else is given access to them in Drive: everything goes through the web app. KOS's dashboards work this way.

## Keeping a spoke in its box

A spoke's page is written by a person or an AI, and it runs in the browser of someone who may be the owner. In Apps Script, a page can call every public function of the project that served it. Unboxed, one bad spoke could act as whoever opened it.

1. **The page runs in a sandboxed frame** with scripts allowed and nothing else. It can't see the page around it or call its functions.
2. **Its content policy blocks every address.** It can't load or send anything.
3. **The page around it forbids frames from going anywhere.** Without this a spoke can still leak, by sending itself to another site with data in the address.
4. **Video-call connections are removed, and no page can be made inside a spoke.** Content rules don't cover those connections, and a page inside would get them back. The browser checks every piece of HTML a spoke makes (Trusted Types). A browser that can't do this opens no spoke.
5. **It asks by message.** The page around it accepts the four requests above, only from that frame, and adds the spoke's id itself. A spoke can't name another spoke.
6. **The server checks again.** Every public function finds out who is calling and whether they may, on its first line, as Portfolio Standard 1 asks.

**Tested 2026-12-29 in Chromium, not yet in Apps Script.** With no rules, a page in the frame reached an outside server. With 1 and 2, images, requests, forms and new windows were blocked, but the page could still send itself elsewhere. With 3 added, all of those were blocked. A later test found that a video-call connection still got out, which is why 4 was added. The hostile spokes in the `drive-mothership` repo now try each of these, and nothing gets out.

## Living in the same account as KOS

**Decided 2026-12-29: Drive Mothership is deployed in the account that runs KOS,** because the owner has no other. The question goes to the meeting with district IT. A script normally gets everything its owner can open, and this owner can open student work. So Drive Mothership is built to be unable to:

| Limit | How |
|---|---|
| It can open only files it made itself | Its manifest asks for Google's `drive.file` permission, never `drive`, `spreadsheets` or `documents`. `DriveApp` and `SpreadsheetApp` need those wider ones, so it uses the Drive and Sheets advanced services |
| It can call only GitHub | The manifest's `urlFetchWhitelist` holds one address, `https://api.github.com/`. Google then blocks every other one, KOS's web apps included |
| It can't read or send the owner's mail | No Gmail permission. Notices go by `script.send_mail`, to the owner only |
| Its Flow touches one Sheet | The Flow reads a queue row, asks Gemini and writes the answer. It gets no other step |
| It can't use up KOS's Flow runs | A daily limit on requests, set low. KOS's classes come first |

A CI check fails if the manifest gains a permission or an address, so widening either is a decision someone makes in a pull request.

**The first two come from Google's documentation and are not proven here.** Step 0 tests them by trying to open a file Drive Mothership didn't make: a blank one, not a KOS file. If `drive.file` turns out not to be enough, the build stops until the district answers. It does not fall back to the wider permission.

## Guardrails

**They live in Drive Mothership, not in the spokes.** Whatever a spoke saves, loads or asks passes through it, so no maker, template or AI edit can leave one out or switch one off. A check that can't run counts as a refusal. **All of them work before any spoke is shared.**

| Guardrail | What it does | Learned from KOS |
|---|---|---|
| **Private data** | Refuses to save, or put in an AI request, an email address, a phone number or a number of six or more digits, and says why | [The name filter](https://github.com/adamberneche-afk/kos/blob/main/cas-ccps/scripts/40b_NameFilter.js) and [the student-data scan](https://github.com/adamberneche-afk/kos/blob/main/tools/student-data-scan/README.md) |
| **AI sees little** | The Flow gets the page and the request, never a spoke's saved data | [The data map](https://github.com/adamberneche-afk/kos/blob/main/cas-ccps/docs/FERPA_DATA_MAP.md) |
| **Safe text** | Text that starts like a formula is stored as text. Text shown in the workbench is escaped | [The shared helpers](https://github.com/adamberneche-afk/kos/blob/main/cas-ccps/scripts/00_SharedConfig.js) |
| **Scan before live** | Every new version, from a person or the AI, is checked for private data, Drive links, keys, outside addresses and size | [The release check](https://github.com/adamberneche-afk/kos/blob/main/tools/release-check/README.md) |
| **Approval to share** | The owner sees the page and what it saves before anyone else can open it. A later change to the page needs approval again | The teacher's release of held feedback |
| **Banner** | Drive Mothership's own line above every spoke, outside its frame: who made it, and never to type a password or a student's information | New here: the frame can't stop a page from asking |
| **Limits** | A cap on the size and number of saves for each spoke | New here |
| **Pause** | One switch each for a spoke, all spokes and all AI. Nothing waiting is lost | [The pause switches](https://github.com/adamberneche-afk/kos/blob/main/cas-ccps/scripts/00k_FlowPause.js) |
| **Change log** | Who changed, shared, approved or paused what, and when. Never the content | KOS's log of setting changes |
| **Report** | Weekly counts of what each guardrail refused, on a page that can be shown to the district | [The guardrails report](https://github.com/adamberneche-afk/kos/blob/main/cas-ccps/scripts/93d_GuardrailsReport.js) |

**What they can't do.** Nothing here recognises a name: KOS can because it has the class rosters, and Drive Mothership can't open them. So the rule "no student data" rests on the banner, the owner's approval and the maker as well as on code, and **a spoke meant for student data is not allowed** until names can be handled. The scan is a second lock; the box is the first.

### Keeping them true

- **Hostile spokes.** A set of test pages, each trying to get past one guardrail: call a function of Drive Mothership, send data out five ways, name another spoke, save an address, save a formula, flood the saves, act while paused. CI runs them all in a real browser, and one that succeeds fails the build. One of them is also opened in the school account after each push, because Google's pages are not quite CI's.
- **KOS's code checks,** from its `gas-lint`: a caller check in every public function, the outside addresses a file may call, and permissions that match what the code uses. Its release check comes too, for Drive IDs, keys and student data in the repo.
- **A list of the guardrails,** each with its test and the KOS file it came from, with that file's fingerprint. A guardrail without a test fails CI. A weekly check says when KOS has changed one, so a later KOS fix is looked at here and not missed.

## Asking for a change

The queue, the Flow test and the repeat asks are the ones in `gas/review_queue.js`.

1. The maker says what to change. Drive Mothership checks it for private data, then puts the request, the page and the rules in a queue row.
2. The Flow answers with a list of edits, each one "find this text, put this instead", and the row's id.
3. Drive Mothership checks the answer: right id, each piece of text found exactly once, page still within its limit, unchanged since the request, and clean in the scan. A bad answer is asked for again, not shown.
4. The maker sees what would change and tries the new page in the same box, with its saving turned off.
5. Only **Accept** changes the spoke. The old page goes to Versions first.

It is not instant. An answer takes as long as the Flow takes, so the workbench shows what is waiting and doesn't need to stay open. Runs are limited per account, and KOS's Flows share this one, which is why requests have a daily limit.

## Drive Mothership and GitHub Mothership

**Drive Mothership starts every exchange.** GitHub can't call into the domain, but Drive Mothership can ask GitHub for something and read the answer. The reviewer does both from the school account today: on 2026-12-29 it logged a review of an Argoloth commit about 20 minutes after it was merged.

### Coming in, once a day

Drive Mothership reads one release file from its repo. It lists each template and standard with a version and a fingerprint, and replies to packets ("fixed in release 4"). Drive Mothership checks every file against its fingerprint and uses all of them or none, keeping the last good copy. KOS's central library works this way.

- **Templates and standards install themselves.** They are content.
- **Drive Mothership's own code does not.** The workbench says that a newer version is out, and the owner pushes it from a laptop ("Deploying it", below). This is the only step that needs one.
- An existing spoke is never changed by a new template. Its maker is offered the update.

### Going out: packets

A packet is a short message with a fixed list of fields. Anything not on the list is refused, not trimmed.

| Kind | Carries | When |
|---|---|---|
| Version | Which release is running | Daily |
| Usage | How many spokes, opens, requests, and answers accepted or refused, by template, and how often each guardrail refused something | Weekly |
| Error | An error code, the template and version, how many times | Daily, if any |
| Lesson | A sentence or two | Only after the owner reads it and presses **Send** |

**Never in a packet:** a name, an email address, a Drive or script ID, a spoke's title, page or data, a request someone typed, or an error's own message, which can quote any of these. The lesson is the only free text, which is why a person sends it.

Packets go to issues in the `drive-mothership` repo: a comment on one standing issue for each of the first three kinds, and an issue of its own for a lesson. Nothing is committed, so the daily traffic never touches the code. (The reviewer commits its logs, and most of this repo's recent commits are those logs.) Each packet has an id, and Drive Mothership looks for that id before it sends again. A failed send waits in the Sheet and shows on the settings page. Whatever reads packets counts only those the owner's account wrote, because in a public repo anyone can comment.

From there it is GitHub to GitHub. A lesson worth keeping is added to that repo's `lessons.md` by pull request. `drive-mothership` is listed in `spokes.json`, so the reviewer reads its lessons with every other spoke's, and one that holds elsewhere becomes a pull request to the shared standards.

### The token

One fine-grained token, for the `drive-mothership` repo only: **Contents read, Issues read and write.** It can't change code. That matters because the code in that repo is what gets pushed into the school, so a token lost from the school side must not be a way to change it.

## Deploying it

KOS's pipeline, in one file of its own in the `drive-mothership` repo. The owner downloads the repo's ZIP and runs one command with Node and `clasp`. The file sits beside KOS's `run.js` and shares its registry folder, so KOS's tools don't change.

| KOS's rule | Here |
|---|---|
| A ZIP replaces the whole folder | The same, and only the files Google needs are pushed |
| Script and link IDs live in the registry, never in a repo | The same |
| Nothing is pushed under the wrong Google account | The same: the account is named once, on the first run |
| One link for good. Each push cuts a version and moves the link to it | The same, and it prints how to go back |
| The same code cuts no new version | The same |
| Each push carries its commit | The same. The version packet reports it, so drift shows by itself |
| Production credentials stay on the owner's computer | The same. No CI job can push to the school |

**One rule is new.** The tool refuses to push code that asks Google for more than "Living in the same account as KOS" allows. The CI check can be merged past; this one runs last, on the owner's computer.

Step 0 goes out this way too, to the project that will become Drive Mothership, so the pipeline is tried before anything depends on it.

## What is reused

| From | What |
|---|---|
| `gas/` here | The GitHub client, the caller checks, the queue with its Flow test and monitor, the version report |
| KOS | Copy, file and share from one account; settings written into the copy; the nightly library; the guardrails above and the checks that hold them; the deploy rules |
| Mothership's floor | The same checks as every other spoke |

The files from `gas/` stay canonical here and are copied by a script that fails CI when a copy differs, like the floor files. Two hand-kept copies would drift.

## The first version

**One spoke, made from one template, changed once through the Flow, and one packet home.** The owner is the only user, and there is no student data in it.

| Step | Done when |
|---|---|
| 0. **Prove the five unknowns** with throwaway code | In the school account: the box holds in a real Apps Script page; a Sheet it made can be read and written with `drive.file`, and a file it didn't make can't be opened; a call to any address but GitHub is blocked; a file is read from GitHub; a packet is written to it |
| 1. The repo, with the floor checks and KOS's code checks. **Done 2026-12-29** | `npm run check` passes, CI is green, and a wider permission turns it red |
| 2. Make and open a spoke | A new spoke opens from its own address, saves, and loads what it saved. An address, a long number and a formula are each handled as the guardrails say |
| 3. Versions | A bad edit is undone in one click |
| 4. Ask for a change | A request comes back as edits and is accepted; an answer with the wrong id is refused |
| 5. Library in | A new template version appears without a push; a damaged one is refused and the last good copy stays |
| 6. Packets out | One of each kind arrives, and a test proves that an address, an ID or a field not on the list is refused |
| 7. The rest of the guardrails | Each has a test, every hostile spoke fails, and all three pause switches stop what they say they stop |

Step 0 comes first because a failure there changes the design. If the box doesn't hold in Apps Script, spokes can't be free-form pages and become filled-in templates instead. If GitHub can't be reached, releases and packets travel as files on the laptop that does the push.

Guardrails are built with the step they protect: private data, safe text, the banner and limits with 2, the scan with 3 and 4. Step 7 finishes the set.

**Written ahead of their steps:** the box with its banner, and the rules for private data, safe text, the scan, sharing, limits, pause, what the AI sees and what a packet may hold. Each has a test. None is joined to Google yet, so steps 2 to 7 are still to do. The change log, the report and the weekly look at KOS's guardrails are not started.

**After that, not before:** makers other than the owner, viewers, more than one page per spoke, spokes that write Docs or send mail.

## For the meeting with district IT

Until these are answered, the owner is the only user and no spoke holds student data.

1. **The account.** Can Drive Mothership have its own, with no student files in it? If not, are the limits under "Living in the same account as KOS" enough?
2. **The AI.** Does the approval of Gemini for staff cover Workspace Studio, which runs the Flow? KOS has the same question in a draft that has not been sent.
3. **The people.** May other teachers use it? May students open a spoke?
4. **GitHub.** May a script in the domain read templates from GitHub, and send it counts and short notes the owner has read?
5. **Oversight.** Who should get the guardrails report, and who besides the owner may pause it?

Student data would also need KOS's kind of field-by-field record, a rule for how long it is kept, and a way to handle names.

## Owner steps, in order

1. ~~Create the `drive-mothership` repo.~~ Done 2026-12-29: private, and Claude's GitHub App can reach it.
2. From 2027-01-04: download a fresh ZIP of `drive-mothership` and one of this repo, push step 0 with `drive-mothership`'s deploy tool and run its five checks in the KOS account. Its `step0` folder has the steps. The same push writes both notebooks' Docs: add each to its notebook once ([`notebooks/README.md`](./notebooks/README.md)).

## Decisions still open

| Question | Suggested |
|---|---|
| Who is the first person besides the owner to use it? | Decide after step 7 and the district's answer |
| What is the first template? | Something the owner would use that week, with no student data |
