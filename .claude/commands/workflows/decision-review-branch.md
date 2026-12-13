---
description: "review decisions in current branch"
disable-model-invocation: true
---

Use skill `decision-review` on the current branch against its target branch. Review for a decision-maker who has not read the supporting issue, discussion, diff, or source. Investigate the complete target first, then guide me through the material decisions.

The target branch is the branch I name, otherwise the base branch of the current branch's open PR if there is one, otherwise `main`. Use the merge base of the target branch and `HEAD` as the base and `HEAD` as the head.
