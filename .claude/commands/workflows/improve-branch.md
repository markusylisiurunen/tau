---
description: "improve current branch"
disable-model-invocation: true
---

Improve the design of the current branch against its target branch without changing what the branch is meant to do. Start from what the branch changes, use skill `design-afresh` to reconsider the design, and use skill `deslop` for the details in the code.

The target branch is the branch I name, otherwise the base branch of the current branch's open PR if there is one, otherwise `main`. Use the merge base of the target branch and `HEAD` as the base and `HEAD` as the head.

Leave your changes uncommitted, and tell me what changed and why it's better, and what's still open. Don't commit, push, or post anything on GitHub.
