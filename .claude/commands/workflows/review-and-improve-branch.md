---
description: "review and improve current branch"
disable-model-invocation: true
---

Review the current branch against its target branch, then improve it without changing what the branch is meant to do. Run the review in a subagent with skill `code-review`, so it judges the change with a fresh context. Tell it what the diff can't show, such as why I'm making this change and what I've decided about it.

Then fix the findings worth fixing yourself, and use skill `design-afresh` to reconsider the design and skill `deslop` for the details in the code.

The target branch is the branch I name, otherwise the base branch of the current branch's open PR if there is one, otherwise `main`. Use the merge base of the target branch and `HEAD` as the base and `HEAD` as the head.

Leave your changes uncommitted, and tell me which findings you fixed and which you left and why, what else changed and why it's better, and what's still open. Number the open findings, and explain each the way skill `code-review` explains a finding. Don't commit, push, or post anything on GitHub.
