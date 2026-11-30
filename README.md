# helm

A Claude Code mod with one quiet, dark look: violet accent, green = running,
amber = waiting on you, red = error or blocked.

## Install

At the prompt of a Claude Code session in a terminal:

```
/plugin install helm --marketplace ntrn21/helm
```

Answer `y` to add the marketplace, then pick a scope (user scope loads helm in
every session). From a shell:

```
claude plugin install helm --marketplace ntrn21/helm
```

In the desktop app, where `/plugin` does not run: click + next to the prompt
box, then Plugins, Add marketplace with `ntrn21/helm`, then Add plugin.

Built on Claude Code 2.1.331 (function-hook mods are early access and may
change between releases). Notifications use macOS's `osascript` and `afplay`;
everything else works on any platform.

## Features

| Feature | What it does | Shortcut |
| --- | --- | --- |
| Status line | The row above the prompt: project stripe (a fixed colour per folder), context meter and %, tokens in context / window, Σ session tokens, agent and approval counts, guard state, autocheck state, today's time here. Amber, with one toast, 10 points before auto-compact. Collapse it with its `[-]` mark. | `ctrl+x tab` |
| Agent pane | Each running subagent: task, tool in use now, files touched, time, stop button. Enter on a name opens that agent's transcript. | `ctrl+x tab` then `a`, or `/helm` |
| Files pane | Files edited this session (`M`/`A`, +/− lines). Enter shows the diff against the session's start. `c` saves a checkpoint, `r` rolls back to one (asks first; saves "before rollback" so you can undo). | `ctrl+x tab` then `f`, or `/helm files` |
| Approval queue | Every permission request waiting on you, from the main thread and all agents, oldest first. You answer in Claude Code's own dialog. Enter on a row opens that agent's transcript. | `ctrl+x tab` then `q`, or `/helm queue` |
| Done notifications | macOS banner + sound when a turn or background agent that ran 60s+ finishes (Glass), or when Claude needs your OK or asks a question (Ping). | `/helm notify test` |
| Safety guard | Blocks `rm -rf`, `git push --force` (use `--force-with-lease`), any edit of `.env`/`.env.*` (not `.env.example`), and writes holding an API key. A toast says why. | – |
| Autocheck | After each edit, the project's formatter and linter on that file (`fast`), plus its type-check (`full`). Problems go to Claude with the edit's result; a line under the edit row shows what ran. `off` runs nothing and sends nothing. | `/autocheck` |
| Time log | Active minutes per project per day (gaps over 5 min don't count), kept 90 days. | `/helm time` |
| `/shipit` | Full tests → commit → push → deploy, stopping at the first failure. Never force-pushes. Asks for a deploy command if the project has none. | `/shipit [message]` |
| `/handoff` | Writes `.claude/handoff.md`: goal, done, in progress, next steps, open questions, files changed, how to resume. | `/handoff` |
| `/todo` | `TODO.md` in the project as a checklist: show, add, done, undo, rm (no model call); `sync` asks Claude to update it. | `/todo` |

The guard reads commands as written: a seatbelt, not a sandbox. The files
pane and autocheck see edits made with Claude's edit tools, not changes made
through the shell (`sed -i`, `mv`). Claude Code's own `/rewind` is still there.

## Commands

```
/helm                      agent pane
/helm files | queue        files or approvals pane
/helm checkpoint [name]    save the changed files as they are now
/helm rollback [name]      roll back (no name: pick in a dialog)
/helm time [csv]           active time per project (csv: ~/.claude/helm/time.csv)
/helm status               which features are on
/helm <feature> on|off     agents, files, queue, statusline, notify, guard, time, todo
/helm notify test          test notification

/autocheck                 mode, project default, the tools it found
/autocheck on|off|fast|full        this session only
/autocheck default off|fast|full   the project default, saved in .claude/helm.json
/autocheck reset                   back to the project default

/todo [add <task> | done N | undo N | rm N | sync]
/shipit [commit message]   (also /helm:shipit)
/handoff                   (also /helm:handoff)
```

Switches are kept across sessions; `/autocheck` overrides last for the session.

## .claude/helm.json (per project, optional)

```json
{
  "autocheck": "fast",
  "format": "pnpm exec prettier --write {file}",
  "lint": "pnpm exec eslint {file}",
  "types": "pnpm exec tsc --noEmit",
  "test": "pnpm test",
  "deploy": "pnpm run deploy"
}
```

Every field is optional. Without `format`/`lint`/`types`, autocheck finds the
tools itself: Biome or Prettier and ESLint and tsc from `node_modules/.bin`,
ruff, gofmt + go vet, rustfmt + clippy (full), shellcheck. Commands run
without a shell; `{file}` is replaced by the edited file as one argument.
Only files inside the project are checked. `test` and `deploy` are read by
`/shipit`.

## What helm writes

- `~/.claude/helm/snapshots/<session>/`: copies of files before their first
  edit, and checkpoints. Folders older than 7 days are cleared at session start.
- `~/.claude/helm/time.csv`, only when you run `/helm time csv`.
- Rolled-back files that did not exist at the checkpoint go to `~/.Trash`.
- In a project, only when you ask: `.claude/helm.json` (`/autocheck default`),
  `TODO.md` (`/todo`), `.claude/handoff.md` (`/handoff`).

Nothing else: no settings, no hooks in settings.json.

## Turning things off, removing helm

- A feature: `/helm <feature> off` (see Commands). Autocheck: `/autocheck off`
  for the session, `/autocheck default off` for the project.
- `/shipit` or `/handoff`: delete `commands/shipit.md` or `commands/handoff.md`
  from your copy of the mod.
- All of helm: `/plugin uninstall helm` (or `claude plugin uninstall helm`), or
  delete the mod's folder if you load it from one, and `~/.claude/helm/` for its
  snapshots and time log export. The switches and the time log sit in helm's
  plugin store, which Claude Code keeps under `~/.claude/plugins/store/`
  (a file whose name contains `helm`); delete that file too for a clean slate.

## Notifications don't show?

macOS shows them as coming from Script Editor. Allow it in
System Settings → Notifications → Script Editor. Sounds play either way.
