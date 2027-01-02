# Notebooks

Two NotebookLM notebooks about this repo, built from its files:

| Notebook | Holds | Ask it |
|---|---|---|
| **Context** | What Mothership is for, how it works, the Drive Mothership design, where the work stands, past lessons | Why, what next, what only the owner can do |
| **Codebase** | Every file here and in `drive-mothership`, or a reason it was left out | How something works and where it is |

They are two because answers get vaguer as a notebook grows, and code would crowd out the reasons.

## Set them up

`drive-mothership`'s deploy tool writes every source into its own Google Doc, in the Drive of the account it pushes to. After each push it does this by itself. To do only this, and push no code:

```
node drive-mothership.js --latest --notebooks
```

It needs a fresh ZIP of **both** repos in Downloads or beside the tool, because the notebooks hold both. `scripts/notebook-publish.mjs` here does the work.

The first run lists every Doc with its link. Once only: make two notebooks in NotebookLM, **Mothership Context** and **Mothership Codebase**, and add each Doc to its own (Add source, Google Drive). Then paste this into each notebook's chat settings:

```
Answer from these sources only, and name the file path behind every claim.
The code beats the documents, and a newer dated note beats an older one.
If the sources don't answer the question, say so. When asked whether something
is current, say which commit the INDEX source names.
```

**Never share the Docs, their folders or the notebooks.** `drive-mothership` is a private repo. The tool writes nothing to a folder or Doc that is shared, and says which one it is.

## Keep them current

Download both ZIPs again and run the command above whenever you want the notebooks caught up. A merge changes nothing in them by itself.

- A changed source is rewritten in the same Doc, so there is nothing to add again. The rest are skipped.
- The index is rewritten on every run. It names the commits, and any source that couldn't be written.
- A new source is listed with its link, to add once. One that is no longer used is named, never deleted.

**Not proved yet:** that NotebookLM notices a rewritten Doc without being told. After the second run, ask a notebook which commit its index names. If it gives the old one, open the source in the notebook and sync it with Drive.

The plan for following each merge with nobody running anything is in [`NOTEBOOK_PILOT_DESIGN.md`](../NOTEBOOK_PILOT_DESIGN.md). It waits on the hub's move.

## Without Google Docs

`npm run notebooks` writes the same sources as files, in `built-sources/` in this folder (not committed). Use it to read them, or to upload them by hand. It needs only Node, so it also works in an unzipped download: `node scripts/notebooks.mjs`. To include `drive-mothership`, have its folder beside this one.

## Change them

[`.github/notebook.json`](../.github/notebook.json) decides which file goes where. A new kind of file that fits no source stops the build and fails `scripts/dev-test-notebooks.mjs`. Edit the two guides here when the shape of the project changes, and keep dates, counts and status out of them, because those go stale.
