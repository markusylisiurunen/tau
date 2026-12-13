---
label: "explain current branch"
---

Explain the current branch against its target branch with the `explain` workflow from skill `tau-workflows`. You can delegate and write the explanation to its destination.

- `output`: `"artifacts"`
- `context`: unset
- `model`: unset

Valid outputs are `"artifacts"` (a new Artifacts document), a Markdown file path, and an existing Artifacts document URL.

Use these settings unless I override them below. Leave `context` and `model` out when they're unset.

The target branch is the branch I name, otherwise the base branch of the current branch's open PR if there is one, otherwise `main`. Use the merge base of the target branch and `HEAD` as the base and `HEAD` as the head. If there are uncommitted changes to tracked files, ask me what to do with them first.

When it finishes, give me the link or path to the explanation along with the workflow's brief summary, updates, and widgets if any. Don't edit tracked files, commit, push, or post anything on GitHub.
