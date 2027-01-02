# Design: one filing map for Drive, and a sentinel that keeps it

**Status, 2027-01-02: the owner approved the home folders and ended the hold on automated Drive upkeep. Building the map and the sentinel starts on 2027-01-29,** because KOS takes no new features before then (its decision D36). Step 1, a repair, is [KOS #951](https://github.com/adamberneche-afk/kos/pull/951). Nothing is live yet, and nothing in Drive has moved.

Each new app brings its own folders and files to the owner's Drive. The owner had an answer before there were many apps: a naming convention says where a file belongs, a job puts it there, and the code opens files by ID, so moving one breaks nothing. This design finishes that idea and extends it to every app.

## What exists today

| Part | Where | State |
|---|---|---|
| The naming convention, SMP-001: `CE-TAG: Title vX.X` | A Doc in Drive, and the tag table in [KOS's schema reference](https://github.com/adamberneche-afk/kos/blob/main/kos-personal/SCHEMA_REFERENCE.md) | In use in kos-personal only |
| The Semantic Sweeper, and a second job for `CE:` and `KOS:` Docs | [KOS's governance file](https://github.com/adamberneche-afk/kos/blob/main/kos-personal/6_Governance.gs), both set to run hourly | Files new arrivals once. Doesn't heal |
| Folder IDs in settings, with a search by name only for one that stopped working | [KOS's setup file](https://github.com/adamberneche-afk/kos/blob/main/kos-personal/1_Config_And_Deploy.gs) | Works. The search runs when setup is run, not by itself |
| The Drive Steward: a register of every file by ID, which proposes moves and earns trust | [KOS's archive](https://github.com/adamberneche-afk/kos/blob/main/archive/2026-27-Q2/meta/drive-steward-deploy/README.md) | Written, parked 2026-11-01, archived 2026-12-28, never run. This design replaces it |

**What is missing,** from reading the code and Drive on 2027-01-02:

1. **Nothing is ever put back.** The sweeper looks only at the top level of My Drive, and skips any file it has already stamped.
2. **The stamp hides the tag.** It puts `[UID_DOC_…]` in front of the name, while the convention says the tag comes first.
3. **The catch-all is too wide.** Any file at the top level whose name starts with "KOS " or "CE " is renamed and moved to Raw Exhaust. The last five of the 15 moves in its log matched only `KOS`.
4. **Only kos-personal has a map.** Of the 100 most recently changed loose files created since August, at least 28 belong to KOS or CAS.
5. **Some code still finds a folder by name.** In CAS, the agenda, lesson plan, course, class and warm-up folders; in all three KOS systems, the "KOS run results" folder. Rename one and the code makes a second.
6. **Some apps fall back to the top of My Drive.** CAS's agendas, lesson plans and turn-in checks do when `TEACHER_FOLDER_ID` isn't set. LeaderHub makes its Sheets there and leaves them.
7. **A lost file can be replaced in silence.** If LeaderHub's data Sheet is gone, it makes an empty one and carries on.
8. **No test covers the sweeper.**

## The rule

**Names and folders are for people. IDs are for code.** For every app:

1. **One home folder.** Everything the app makes goes in it, or in a folder inside it. Never the top of My Drive, not even as a fallback: a missing setting is an error that says so.
2. **Save the ID when the file is made,** and open it by that ID from then on.
3. **Find by name only in setup or repair,** only among files the owner owns, and stop if two match.
4. **A missing file is reported, not replaced.** Making a new one hides the loss and splits the data.
5. **Every kind of file an app makes has a row in the map.** A new kind without one fails that app's checks.

## The map

One row for each kind of file: how it is recognised, its home, how its code finds it, and whether it may be moved. The homes:

| App | Home | Notes |
|---|---|---|
| kos-personal | `Active_Brain_Trust_System` | Exists. The `CE-` tags choose the folder inside it |
| CAS, student work | The assignments folder its setup makes | Exists. **Off limits to the sentinel** |
| CAS, everything else | `CAS system files` | New. The ledger, master template, manual, video guides and test files |
| LeaderHub | `LeaderHub` | Exists. Its three Sheets go in it |
| Notebook sources | `Notebook sources` | New. One folder inside it for each notebook |
| Run results and signals between apps | `KOS shared` | New. What two or more KOS systems read |
| Drive Mothership | `Drive Mothership` | New, made by the app. Each spoke is a folder inside it |
| Argoloth | The folder its setup makes | Unchanged |

**How a file is recognised:**

- **A file a person makes: by its tag,** as SMP-001 says: the tag, a colon and a space, then the title.
- **A file an app makes: by its exact title or the fixed start of it.** These keep their names, because some are found by name.
- **LeaderHub's lesson names** (`[COURSE] | [QUARTER] | [TYPE] | [Title]`) stay as they are. They say what a lesson is, not where it goes.

**The map is a file in the KOS repo,** next to the sentinel that reads it. It holds titles, tags and folder names, never an ID. IDs stay in Drive, in the register.

## The sentinel

**It lives in kos-personal. It runs beside the two hourly jobs at first and replaces them once it is trusted,** so tagged files keep being filed in the meantime. kos-personal already has permission for the whole Drive and holds the convention. Drive Mothership can't do this: it is limited to files it made, and that limit is there to protect student work. It keeps its own home in order instead.

It keeps a **register**, a tab with one row per file: ID, kind, home, when it was first and last seen, and what was done. The stamp in the name is no longer needed. The 15 files already in the sweeper's log go in first.

Once a day it looks at two things only: loose files at the top of My Drive, and files in the register. It never walks through folders.

| It finds | It does |
|---|---|
| A loose file that matches the map | Adds it to the register and files it |
| A registered file outside its home | Puts it back, once |
| The same file moved out again | Leaves it and reports it. Someone means it to be there |
| A file whose tag was changed | Files it by the new tag. This is how a person moves something for good |
| A file whose tag was removed | Lets go of it |
| A tag that isn't in the map | Reports it. Nothing goes to Raw Exhaust by default |
| A home folder that was renamed or moved | Nothing. The ID still works |
| A home folder that is gone or in the trash | Stops for that app and reports it. Never makes a new one |
| Two files or folders that could be the one | Reports both. Never picks |
| A registered file in the trash, or one it can't open | Reports it. Never restores or replaces it |

### What it never does

- **Touch a file that isn't in the map.** No match, no action. It never guesses what a file is.
- **Touch student work, or any file that may name a student.** Those kinds are marked off limits in the map, and the app that makes one puts it in the right place to begin with. CAS's turn-in reports are one.
- **Move anything into or out of a shared folder.** A moved file takes on the new folder's sharing and loses what it got from the old one, so a move can show a file to someone or take it away from them. It checks both folders first and reports instead.
- **Delete, rename or restore.**
- **Touch a file the owner doesn't own,** or anything in a shared drive.

A check that can't run counts as a no.

### Earning trust

From the Drive Steward, without its statistics:

1. **Report.** It says what it would move and why. Nothing moves.
2. **Ask.** The owner ticks rows in the register and it moves those, checking each again first.
3. **By itself,** one kind at a time, when the owner switches that kind on after two weeks with no wrong proposal. One wrong move sends that kind back to Ask.

Every move is logged with the old folder's ID, and one function undoes a day's moves. One switch pauses it. The report is one line in KOS's daily primer when there is something to say, with the details in the register.

## Drive Mothership builds it in

Nothing there has made a folder yet, so it can start right:

- It makes its home folder once, saves the ID, and labels the folder so it can find it again if the setting is lost.
- A spoke's folder is found by the spoke's id in the register of spokes, never by its title. Two spokes may have the same title.
- Its daily check covers its own home only: a spoke folder that is missing, in the trash or moved shows in the workbench. It offers to put one back and never does so alone.
- A spoke that makes files makes them in its own folder. It can't name another.

The label is Google's private kind, which other apps can't read. The KOS sentinel doesn't need it: to KOS the whole home is one row in the map.

## Order of work

| Step | Where | Done when |
|---|---|---|
| 1. Narrow the catch-all and test the sweeper. **Written 2027-01-02** (KOS #951) | KOS | A file named "KOS something" stays where it is |
| 2. The map, with a check that every file KOS makes has a row | KOS | Making a file with no row fails CI |
| 3. The sentinel in Report, beside both jobs | KOS | Two weeks of reports with no wrong proposal |
| 4. Homes, and no more falling back to the top of My Drive | KOS | Each app's new files land in its home |
| 5. Folders found by name are found by ID, and a lost file is reported | KOS | In a test, renaming a folder makes no second one, and losing a file makes no empty one |
| 6. Ask, then by itself, one kind at a time | KOS | The owner switches each on. When the tagged files are, both old jobs are deleted |
| 7. Its own home and check | `drive-mothership` | Built with step 2 of its first version |
| 8. The rule becomes a Portfolio Standard | Here | After step 3 has shown that it works |

**Steps 2 to 6 start on 2027-01-29.** Step 1 went ahead because D36 allows repairs. **KOS's own rules apply:** one pull request for each change, and SMP-001 is a registered convention, so changing it (dropping the stamp, adding app homes) goes through KOS's SMP review first. Argoloth changes nothing.

**What came before.** On 2026-11-21 the owner held automated Drive maintenance until CAS and KOS were ready for a second user. On 2026-12-28 the old cleanup tools were archived (D34), to come back only if the Drive needed automatic upkeep. On 2027-01-02 the owner ended the hold. KOS's plan records it as D39. The old tools stay archived.

## Not known yet

- **Whether the hourly jobs are running now.** The last move in the log is from 2026-09-29. That may only mean nothing matched.
- **Why CAS's turn-in reports are at the top of My Drive.** An unset `TEACHER_FOLDER_ID` would explain it. The owner's settings weren't checked.
- **Whether Drive Mothership can still open its file after a person moves it.** It should, since its permission goes by file. It is worth trying by hand when step 0 runs.
- **Google's rule on sharing and moves** comes from a search summary of its documentation. The pages couldn't be opened from a cloud session. Test it with a blank file before step 6.

## Decisions

| Question | Where it stands |
|---|---|
| Are the homes and their names right? | **Approved by the owner, 2027-01-02,** as in "The map". Names can change later without breaking anything |
| Does the hold from November still stand? | **Ended by the owner, 2027-01-02** |
| When does the building start? | **2027-01-29 (the owner, 2027-01-02)** |
| One top folder holding every home? | Suggested: no. It adds a level, and moving CAS's student folders under it risks their sharing |
| Should a file moved twice by hand be left alone? | Suggested: yes. Otherwise the sentinel and a person fight over it. To settle before step 3 |
