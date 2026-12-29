# Notebooks

Two NotebookLM notebooks about this repo, built from its files:

| Notebook | Holds | Ask it |
|---|---|---|
| **Context** | What Mothership is for, how it works, the Drive Mothership design, where the work stands, past lessons | Why, what next, what only the owner can do |
| **Codebase** | Every file here and in `drive-mothership`, or a reason it was left out | How something works and where it is |

They are two because answers get vaguer as a notebook grows, and code would crowd out the reasons.

## Make them

```
npm run notebooks
```

It writes `built-sources/context/` and `built-sources/codebase/` in this folder. They are not committed. It needs only Node, so it also works in an unzipped download: `node scripts/notebooks.mjs`. To include `drive-mothership`, have its folder beside this one.

In NotebookLM, make one notebook for each folder and upload every file in it. Then paste this into each notebook's chat settings:

```
Answer from these sources only, and name the file path behind every claim.
The code beats the documents, and a newer dated note beats an older one.
If the sources don't answer the question, say so. When asked whether something
is current, say which commit the INDEX source names.
```

**Don't share them wider than the owner.** `drive-mothership` is a private repo.

## Keep them current

An upload is a copy, and it goes stale with the next merge. Run the command again, delete the old files from the notebook and upload the new ones. The index in each names the commit it came from, and gives each source a fingerprint, so you can replace only those that changed.

Doing this by itself is the plan in [`NOTEBOOK_PILOT_DESIGN.md`](../NOTEBOOK_PILOT_DESIGN.md): the hub would rewrite standing Google Docs after each merge. It waits on the hub's move, and will read the same settings file.

## Change them

[`.github/notebook.json`](../.github/notebook.json) decides which file goes where. A new kind of file that fits no source stops the build and fails `scripts/dev-test-notebooks.mjs`. Edit the two guides here when the shape of the project changes, and keep dates, counts and status out of them, because those go stale.
