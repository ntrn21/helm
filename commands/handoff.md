---
description: Write a summary of where this session left off to .claude/handoff.md
allowed-tools: Bash(git status:*), Bash(git log:*), Bash(git diff:*)
---

Write a handoff note for whoever picks this work up next: possibly you, in a new session that remembers nothing of this one. Save it to `.claude/handoff.md` in the project root. If that file already exists, first copy it to `.claude/handoff.prev.md`.

Use what you know from this session, and this state of the repository (empty outside a git repository):

!`git status --short 2>/dev/null | head -50`

!`git log --oneline -5 2>/dev/null`

Write these sections, short and concrete, no filler:

```
# Handoff · <date> <time>
## Goal
## Done
## In progress
## Next steps          (numbered, the first one first)
## Open questions      (decisions waiting on the user)
## Files changed       (path · one line on why)
## How to resume       (commands to run, what to check first)
```

Then print the file's path and the Next steps section.
