---
description: Run the full tests, then commit, push and deploy. Stops at the first failure.
argument-hint: "[commit message]"
---

Ship the current work in this project. Do the four steps below in order, and stop at the first one that fails: say what failed and why, and do not go on to the next step.

Settings: if `.claude/helm.json` exists in the project root, read it. It may name `"test"` and `"deploy"` commands; use those over anything you would detect. Use pnpm rather than npm, unless the project clearly requires npm (a package-lock.json and no pnpm-lock.yaml).

1. **Tests.** Run the project's full test suite: `"test"` from helm.json, else the `test` script in package.json (`pnpm test`), else `pytest`, `go test ./...` or `cargo test`, whichever fits the project. If the project has no tests, say so and continue. If any test fails, stop here.
2. **Commit.** Run `git status`. If there is nothing to commit, skip this step. Otherwise stage the changes that belong to this work (never `.env` files or anything holding a secret), and commit with a short conventional message (`feat: …`, `fix: …`) written from the diff. If the user gave a message, use it: $ARGUMENTS
3. **Push.** Push the current branch to its upstream, setting the upstream to `origin` if it has none. Never force-push. If the push is rejected, stop and say why.
4. **Deploy.** Run `"deploy"` from helm.json, else the `deploy` script in package.json (`pnpm run deploy`). If neither exists, do not guess a deploy command: ask the user which command deploys this project, run it once they answer, and offer to save it as `"deploy"` in `.claude/helm.json`.

End with this checklist, one line per step: `✓` done, `✕` failed, `–` skipped, and a few words each.

```
✓ tests   <command> · <result>
✓ commit  <message>
✓ push    <branch> → <remote>
✓ deploy  <command> · <result>
```
