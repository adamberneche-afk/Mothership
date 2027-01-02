This notebook explains what Mothership is for, how it works, and where it is going. A second notebook, the codebase one, holds the code. Every other source here is a copy of files in the repo, each headed by its path.

# Which source to trust

- **The code beats every document.** For what the code does, ask the codebase notebook.
- **A newer dated note beats an older one.** The handoff is a log: its later updates correct its earlier ones.
- **Only the handoff says what is live today** (`SESSION_HANDOFF.md`, in MOTHERSHIP_CONTEXT_05_DIRECTION). Other documents say how things are built to work.
- **Merged is not live.** Code on GitHub does nothing in Google until the owner pushes it.
- MOTHERSHIP_CONTEXT_01_INDEX says which commit this copy came from. Anything merged after it is missing.

# The parts

| Part | What it is |
|---|---|
| GitHub Mothership | This repo. It holds the standards, the lessons and the shared code |
| The hub, or the reviewer | The code in `gas/`. It runs in Google Apps Script, reads new commits in each repo, and has a Google Workspace Flow review them |
| Spokes | The repos the hub reviews. They are listed in `spokes.json` |
| `drive-mothership` | A private repo for the version of Mothership that works inside a school's Google domain |
| Drive Mothership | That version once it is deployed: a workbench for making small apps without opening GitHub |

**"Spoke" has two meanings.** To the hub, a spoke is a repo. In Drive Mothership, a spoke is a small app that someone makes with it.

**The hub and Drive Mothership are separate,** with separate code, tokens and plans.

# The other repos

- **KOS:** the owner's school systems. Many of the rules here were learned there.
- **Argoloth:** a role-playing game run from Google Sheets and Docs. Private.
- **TSO and ThinkOS-Server:** web products.
- **Tais:** archived.

# Where to look

| To ask about | Source |
|---|---|
| Why this exists, and the rules for every repo | MOTHERSHIP_CONTEXT_02_PURPOSE |
| How a review happens, and which checks a repo must run | MOTHERSHIP_CONTEXT_03_SYSTEM |
| The school workbench, its limits and its guardrails, and where each app's files belong in Drive | MOTHERSHIP_CONTEXT_04_DRIVE_MOTHERSHIP |
| What is live, what is next, and what only the owner can do | MOTHERSHIP_CONTEXT_05_DIRECTION |
| Past failures and what each one taught | MOTHERSHIP_CONTEXT_06_HISTORY |

# Words that come up

- **The floor:** the ten automatic checks every repo should have (`CICD_FLOOR.md`).
- **Portfolio Standards:** seven rules, each from a real failure (`universal_lessons.md`).
- **Flow:** an automation built by hand in Google Workspace Studio. Here it answers rows in a Google Sheet.
- **Dry run:** the hub records what it would have filed, and files nothing.
- **Step 0:** the first test of Drive Mothership in the real school account.
- **Packet:** a short message, with a fixed list of fields, from Drive Mothership to GitHub.
