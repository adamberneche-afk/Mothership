# Design: Drive Mothership, a workbench inside the school domain

**Status: agreed in outline 2026-12-29. Nothing is built.** The owner agreed the four levels and asked for this document before any code.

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
| Drive Mothership | Every spoke's files, who may open each one, the AI queue, the only GitHub token | Student data (first version) |
| A spoke | One page, its settings and its data | Any code that runs on Google's servers, any secret, any access to another spoke |

"Hub" alone now has two meanings, so this document says **the reviewer** for the hub that exists today (`gas/`), which reviews commits.

**The reviewer stays separate.** It needs a token for every repo it reviews; Drive Mothership needs one for its own repo only. Its move out of the school account ([`NOTEBOOK_PILOT_DESIGN.md`](./NOTEBOOK_PILOT_DESIGN.md)) is a separate plan and is not changed by this one.

## What a spoke is

**A spoke is content that Drive Mothership runs, not an Apps Script project of its own.** This is what makes the rest possible:

- **A script can't install code in another project here.** That takes the Apps Script API through a Google Cloud project, and Cloud projects are turned off for the domain. KOS once had an installer built that way and archived it.
- **A copied file brings its script, but never the fixes.** KOS records this as a known gap: a push changes the master, not the copies already made.
- **Students can't run Apps Script in this domain.** They can open a web page that runs as someone else, which is how KOS's Student Dashboard works.

So a spoke is a folder in Drive Mothership's Drive:

| In the folder | What it is |
|---|---|
| The page | One HTML file with its own style and script. At most 30,000 characters in the first version, so that the page, the request and the answer fit in Sheet cells (50,000 each) |
| The settings | Its id, title, template and version. Written by Drive Mothership when it makes the folder, because script settings don't travel with a copy |
| The data | One Sheet, made when the page first saves something |
| Versions | A full copy of the page before every change |

Changing a spoke means changing a file. It is live the next time the page is opened, and going back means choosing an older version.

**The limit this sets:** a spoke can do only what Drive Mothership offers it. In the first version that is four things: load its data, save its data, ask who is using it, and report a problem.

## How people use it

One web app, which runs as the account that owns it and is open to the domain only.

- **The workbench** lists your spokes: new from a template, edit, ask for a change, compare, accept, go back, share.
- **A spoke's own address** opens just that spoke.

Google tells a web app who is signed in only when the visitor and the owner are in the same domain. That is why Drive Mothership has to live **inside** the school domain.

| Role | Can |
|---|---|
| Owner | Everything, including settings and what goes to GitHub |
| Maker | Make spokes, and change and share their own |
| Viewer | Open the spokes shared with them |

A spoke is private to its maker until it is shared with named people. The files stay with the owner's account, and nobody else is given access to them in Drive: everything goes through the web app. KOS's dashboards work this way.

## Keeping a spoke in its box

A spoke's page is written by a person or an AI, and it runs in the browser of someone who may be the owner. In Apps Script, a page can call every public function of the project that served it. Unboxed, one bad spoke could act as whoever opened it.

1. **The page runs in a sandboxed frame** with scripts allowed and nothing else. It can't see the page around it or call its functions.
2. **Its content policy blocks every address.** It can't load or send anything.
3. **The page around it forbids frames from going anywhere.** Without this a spoke can still leak, by sending itself to another site with data in the address.
4. **It asks by message.** The page around it accepts the four requests above, only from that frame, and adds the spoke's id itself. A spoke can't name another spoke.
5. **The server checks again.** Every public function finds out who is calling and whether they may, on its first line, as Portfolio Standard 1 asks.

**Tested 2026-12-29 in Chromium, not yet in Apps Script.** With no rules, a page in the frame reached an outside server. With 1 and 2, images, requests, forms and new windows were blocked, but the page could still send itself elsewhere. With 3 added, nothing got out.

## Asking for a change

The queue, the Flow test and the repeat asks are the ones in `gas/review_queue.js`.

1. The maker says what to change. Drive Mothership puts the request, the page and the rules in a queue row.
2. The Flow answers with a list of edits, each one "find this text, put this instead", and the row's id.
3. Drive Mothership checks the answer: right id, each piece of text found exactly once, page still within its limit, and unchanged since the request. A bad answer is asked for again, not shown.
4. The maker sees what would change and tries the new page in the same box, with its saving turned off.
5. Only **Accept** changes the spoke. The old page goes to Versions first.

It is not instant. An answer takes as long as the Flow takes, so the workbench shows what is waiting and doesn't need to stay open. Runs are limited per account, and KOS's Flows run in the same domain: if both use one account, they share the limit.

## Drive Mothership and GitHub Mothership

**Drive Mothership starts every exchange.** GitHub can't call into the domain, but Drive Mothership can ask GitHub for something and read the answer. The reviewer does both from the school account today: on 2026-12-29 it logged a review of an Argoloth commit about 20 minutes after it was merged.

### Coming in, once a day

Drive Mothership reads one release file from its repo. It lists each template and standard with a version and a fingerprint, and replies to packets ("fixed in release 4"). Drive Mothership checks every file against its fingerprint and uses all of them or none, keeping the last good copy. KOS's central library works this way.

- **Templates and standards install themselves.** They are content.
- **Drive Mothership's own code does not.** The workbench says that a newer version is out, and the owner pushes it from a laptop with Node and `clasp`, as KOS does. This is the only step that needs a laptop.
- An existing spoke is never changed by a new template. Its maker is offered the update.

### Going out: packets

A packet is a short message with a fixed list of fields. Anything not on the list is refused, not trimmed.

| Kind | Carries | When |
|---|---|---|
| Version | Which release is running | Daily |
| Usage | How many spokes, opens, requests, and answers accepted or refused, by template | Weekly |
| Error | An error code, the template and version, how many times | Daily, if any |
| Lesson | A sentence or two | Only after the owner reads it and presses **Send** |

**Never in a packet:** a name, an email address, a Drive or script ID, a spoke's title, page or data, a request someone typed, or an error's own message, which can quote any of these. The lesson is the only free text, which is why a person sends it.

Packets go to issues in the `drive-mothership` repo: a comment on one standing issue for each of the first three kinds, and an issue of its own for a lesson. Nothing is committed, so the daily traffic never touches the code. (The reviewer commits its logs, and most of this repo's recent commits are those logs.) Each packet has an id, and Drive Mothership looks for that id before it sends again. A failed send waits in the Sheet and shows on the settings page. Whatever reads packets counts only those the owner's account wrote, because in a public repo anyone can comment.

From there it is GitHub to GitHub. A lesson worth keeping is added to that repo's `lessons.md` by pull request. `drive-mothership` is listed in `spokes.json`, so the reviewer reads its lessons with every other spoke's, and one that holds elsewhere becomes a pull request to the shared standards.

### The token

One fine-grained token, for the `drive-mothership` repo only: **Contents read, Issues read and write.** It can't change code. That matters because the code in that repo is what gets pushed into the school, so a token lost from the school side must not be a way to change it.

## What is reused

| From | What |
|---|---|
| `gas/` here | The GitHub client, the caller checks, the queue with its Flow test and monitor, the version report |
| KOS | Copy, file and share from one account; settings written into the copy; the nightly library; one sign-in check per public function |
| Mothership's floor | The same checks as every other spoke |

The files from `gas/` stay canonical here and are copied by a script that fails CI when a copy differs, like the floor files. Two hand-kept copies would drift.

## The first version

**One spoke, made from one template, changed once through the Flow, and one packet home.** The owner is the only user, and there is no student data in it.

| Step | Done when |
|---|---|
| 0. **Prove the three unknowns** with throwaway code | In the school account: the box holds in a real Apps Script page; a file is read from GitHub; a packet is written to it |
| 1. The repo, with the floor checks | `npm run check` passes and CI is green |
| 2. Make and open a spoke | A new spoke opens from its own address, saves, and loads what it saved |
| 3. Versions | A bad edit is undone in one click |
| 4. Ask for a change | A request comes back as edits and is accepted; an answer with the wrong id is refused |
| 5. Library in | A new template version appears without a push; a damaged one is refused and the last good copy stays |
| 6. Packets out | One of each kind arrives, and a test proves that a name, address or ID in any field is refused |

Step 0 comes first because a failure there changes the design. If the box doesn't hold in Apps Script, spokes can't be free-form pages and become filled-in templates instead. If GitHub can't be reached, releases and packets travel as files on the laptop that does the push.

**After that, not before:** makers other than the owner, viewers, more than one page per spoke, spokes that write Docs or send mail.

## Before anyone else uses it

- **The district's approval.** Other teachers or students using a tool that one account runs is the district's decision.
- **Student data.** The first version holds none. Allowing it needs the kind of field-by-field record KOS keeps, and rules for who sees what and for how long.

## Owner steps, in order

1. Create an empty repo named `drive-mothership`, and give Claude's GitHub App access to it.
2. Say which school account owns Drive Mothership. The one that runs KOS works, but shares its Flow limit.
3. Run the three step 0 checks in that account. They will come as one file to paste, each with the line it should print.

## Decisions still open

| Question | Suggested |
|---|---|
| Is the `drive-mothership` repo public or private? | Private. The packet rules already keep personal data out; private is a second lock. It costs CI minutes, which are free only on public repos |
| Who is the first person besides the owner to use it? | Decide after step 6 |
| What is the first template? | Something the owner would use that week, with no student data |
