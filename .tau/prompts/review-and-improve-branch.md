---
label: "review and improve current branch"
---

Review the current branch against its target branch and improve it based on the reviews with the `review-and-improve` workflow from skill `tau-workflows`, without changing what the branch is meant to do. You can delegate and let the workflow edit files.

- `gatherContext`: `true`
- `focus`: unset
- `depth`: `auto`

Valid depths are `auto` (let the workflow choose), `light`, `standard`, and `deep`.

Use these settings unless I override them below. Leave `focus` out when it's unset, and `depth` when it's `auto`. The workflow handles context gathering from my Tau history and GitHub itself, so don't look for context or pass any.

The target branch is the branch I name, otherwise the base branch of the current branch's open PR if there is one, otherwise `main`. Use the merge base of the target branch and `HEAD` as the base and `HEAD` as the head. If there are uncommitted changes, ask me what to do with them first.

Leave the workflow's edits uncommitted, without reviewing, changing, or rechecking them. Report any check failures it lists, and use its result to tell me briefly what changed and why, which findings it fixed, and which suggestions were rejected and why. Then show me its unresolved items exactly as the result has them, without summarizing, rewording, or dropping any. Don't commit, push, or post anything on GitHub.
