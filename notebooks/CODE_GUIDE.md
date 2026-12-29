This notebook holds the code of the Mothership repo, with its documents, and the code of the `drive-mothership` repo when that was at hand. Each file is headed by its path. A second notebook, the context one, holds the reasons and the plans.

# Which source to trust

- **The code is the authority.** Where a document disagrees with it, the document is wrong.
- **MOTHERSHIP_CODE_04_HUB is the hub that runs.** MOTHERSHIP_CODE_05_VERCEL is a second version of the same logic that is not deployed. Many functions exist in both, so check which one a passage came from.
- **MOTHERSHIP_CODE_03_HISTORY is dated.** Its older entries describe code that has changed since.
- MOTHERSHIP_CODE_01_INDEX says which commit this copy came from, which source holds each file, and what was left out and why.

# Where to look

| To ask about | Source |
|---|---|
| How it is meant to work | MOTHERSHIP_CODE_02_DOCS |
| Why something was changed | MOTHERSHIP_CODE_03_HISTORY |
| How the hub finds commits, asks for reviews and reads the answers | MOTHERSHIP_CODE_04_HUB |
| Sign-up, billing and the GitHub App | MOTHERSHIP_CODE_05_VERCEL |
| The health dashboard | MOTHERSHIP_CODE_06_DASHBOARD |
| What CI runs, and how a check decides | MOTHERSHIP_CODE_07_TOOLS |
| What the hub's code is promised to do | MOTHERSHIP_CODE_08_TESTS_HUB |
| What the rest is promised to do | MOTHERSHIP_CODE_09_TESTS |
| The school workbench: its guardrails, its sealed frame and its deploy tool | MOTHERSHIP_CODE_10_DRIVE_MOTHERSHIP |

# How the code is laid out

- **`gas/` is one program.** Apps Script joins every file in it, so a function in one file can call one in another with no import.
- **Files under `scripts/` whose names start with `dev-test-` are the tests.** Each runs on its own.
- **Paths that start with `drive-mothership/` are in the other repo.** The rest are in Mothership.
- **Checks that both repos share are shown once,** under Mothership. The index lists the copies.
