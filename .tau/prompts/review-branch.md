---
label: "review current branch"
---

Review the current branch against its target branch with the `review` workflow from skill `tau-workflows`. You can delegate as the workflow needs.

- `gatherContext`: `true`
- `focus`: unset
- `depth`: `auto`

Valid depths are `auto` (let the workflow choose), `light`, `standard`, and `deep`.

Use these settings unless I override them below. Leave `focus` out when it's unset, and `depth` when it's `auto`. The workflow handles context gathering from my Tau history and GitHub itself, so don't look for context or pass any.

The target branch is the branch I name, otherwise the base branch of the current branch's open PR if there is one, otherwise `main`. Use the merge base of the target branch and `HEAD` as the base and `HEAD` as the head. If there are uncommitted changes, ask me what to do with them first.

When it finishes, show me any warnings and then its findings exactly as the result has them. The workflow has already chosen which findings are worth raising and written them for me, so don't summarize, reword, reformat, or drop any, and don't check them again or add your own. Don't change anything, and don't post anything on GitHub.
