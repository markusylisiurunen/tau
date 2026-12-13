---
description: "guide review of current branch"
disable-model-invocation: true
---

Use skill `guided-review` on the current branch against its target branch.

The target branch is the branch I name, otherwise the base branch of the current branch's open PR if there is one, otherwise `main`. Use the merge base of the target branch and `HEAD` as the base and `HEAD` as the head.
