---
label: "explain current branch"
---

Explain the current branch against `main` with the `explain` workflow from skill `tau-workflows`. You can delegate and write the explanation to its destination.

- `output`: `"artifacts"`
- `context`: unset
- `model`: unset

Valid outputs are `"artifacts"` (a new Artifacts document), a Markdown file path, and an existing Artifacts document URL.

Use these settings unless I override them below. Leave `context` and `model` out when they're unset.

Use the merge base of `main` and `HEAD` as the base and `HEAD` as the head. If there are uncommitted changes to tracked files, ask me what to do with them first.

When it finishes, give me the link or path to the explanation along with the workflow's brief summary, updates, and widgets if any. Don't edit tracked files, commit, push, or post anything on GitHub.
