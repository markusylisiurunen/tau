---
description: "review current branch"
disable-model-invocation: true
---

Review the current branch against its target branch with skill `code-review`. Run the review in a subagent, so it judges the change with a fresh context. Tell it what the diff can't show, such as why I'm making this change and what I've decided about it, and ask it to investigate the whole change. Tell it that I'll read its findings as it writes them.

The target branch is the branch I name, otherwise the base branch of the current branch's open PR if there is one, otherwise `main`. Use the merge base of the target branch and `HEAD` as the base and `HEAD` as the head.

Give me its findings exactly as it wrote them, without summarizing, rewording, or dropping any. Don't change anything, and don't post anything on GitHub.
