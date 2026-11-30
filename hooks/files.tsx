// Files pane: every file Claude or an agent edited this session, its diff
// against the session's start, checkpoints, and rollback.
//
// Before a file's first edit helm saves a copy of it under
// ~/.claude/helm/snapshots/<session>/, and the diff and rollback work from
// those copies. Changes made through the shell are not seen.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, ToolCallInput, ToolCallResult } from 'claude-code'

import type { HelmCheckpoint, HelmFile } from '../types'
import { countChanges, diffLines, unified } from './diff'
import { COLOR, GLYPH, basename, clockTime, cut, isOn, quietly, relative } from './look'

// Change a shape tag when its type's fields change: state outlives a reload.
const filesAtom = atom({ plugin: 'helm', key: 'files' } as const, [] as HelmFile[], { shape: 'files-1' })
const checkpointsAtom = atom({ plugin: 'helm', key: 'checkpoints' } as const, [] as HelmCheckpoint[], {
  shape: 'checkpoints-1',
})
const openAtom = atom({ plugin: 'helm', key: 'openFile' } as const, '')

export const FILES_PANE = 'helm-files'
const PANE_TITLE = 'Files'
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const MAX_BYTES = 1_000_000
const MAX_DIFF_LINES = 400
const KEEP_SNAPSHOT_DAYS = 7
const BEFORE_ROLLBACK = 'before rollback'

let sessionStartedAt = 0
let projectRoot = ''
let snapshotDir: string | undefined

type Contents = { kind: 'absent' } | { kind: 'text'; text: string } | { kind: 'skip'; why: 'binary' | 'large' }

async function readContents($: EngineInterface, path: string): Promise<Contents> {
  if (!(await $.fs.exists(path))) return { kind: 'absent' }
  const stat = await $.fs.stat(path)
  if (stat.kind !== 'file') return { kind: 'skip', why: 'binary' }
  if (stat.size > MAX_BYTES) return { kind: 'skip', why: 'large' }
  const text = await $.fs.read(path)
  return text.includes('\u0000') ? { kind: 'skip', why: 'binary' } : { kind: 'text', text }
}

async function home($: EngineInterface): Promise<string> {
  return (await $.env.get('HOME')) ?? '/tmp'
}

async function saveSnapshot($: EngineInterface, text: string): Promise<string> {
  if (snapshotDir === undefined) {
    snapshotDir = `${await home($)}/.claude/helm/snapshots/${await $.session.id()}`
  }
  const path = `${snapshotDir}/${crypto.randomUUID()}.txt`
  await $.fs.write(path, text)
  return path
}

/** At session start: note the project, and clear snapshots older than a week. */
export async function filesOnStart($: EngineInterface): Promise<void> {
  await quietly(async () => {
    sessionStartedAt = await $.clock.now()
    projectRoot = await $.session.root()
    const dir = `${await home($)}/.claude/helm/snapshots`
    void $.process
      .run(['find', dir, '-mindepth', '1', '-maxdepth', '1', '-type', 'd', '-mtime', `+${KEEP_SNAPSHOT_DAYS}`, '-exec', 'rm', '-r', '{}', '+'], {
        timeoutMs: 10_000,
      })
      .catch(() => undefined)
  })
}

/** Recounts a file's changes against its snapshot; drops it once it is back as it was. */
async function recount($: EngineInterface, path: string): Promise<void> {
  const row = (await read($, filesAtom)).find(f => f.path === path)
  if (row === undefined || row.skip !== undefined) return
  const now = await readContents($, path)
  if (now.kind === 'skip') return
  if (now.kind === 'absent' && row.isNew) {
    await update($, filesAtom, list => list.filter(f => f.path !== path))
    return
  }
  const before = row.base !== undefined ? await $.fs.read(row.base) : ''
  const after = now.kind === 'text' ? now.text : ''
  const { added, removed } = countChanges(diffLines(before, after))
  const at = await $.clock.now()
  await update($, filesAtom, list =>
    added === 0 && removed === 0 && !row.isNew
      ? list.filter(f => f.path !== path)
      : list.map(f => (f.path === path ? { ...f, added, removed, at } : f)),
  )
}

/**
 * Wraps one tool call: keeps a copy of a file before its first edit, and
 * recounts it once the edit ran. `run` is the rest of the chain.
 */
export async function trackEdit(
  $: EngineInterface,
  e: ToolCallInput,
  run: () => Promise<ToolCallResult>,
): Promise<ToolCallResult> {
  const tool = String(e.tool)
  if (!WRITE_TOOLS.has(tool)) return run()
  const input = e as unknown as Record<string, unknown>
  const named = tool === 'NotebookEdit' ? input.notebook_path : input.file_path
  if (typeof named !== 'string' || named === '' || !(await isOn($, 'files'))) return run()

  let first: HelmFile | undefined
  let path = named
  await quietly(async () => {
    path = named.startsWith('/') ? named : `${await $.session.cwd()}/${named}`
    if ((await read($, filesAtom)).some(f => f.path === path)) return
    const at = await $.clock.now()
    const before = await readContents($, path)
    first =
      before.kind === 'text'
        ? { path, base: await saveSnapshot($, before.text), isNew: false, added: 0, removed: 0, at }
        : before.kind === 'absent'
          ? { path, isNew: true, added: 0, removed: 0, at }
          : { path, isNew: false, skip: before.why, added: 0, removed: 0, at }
  })

  const result = await run()
  if (result.deny === undefined && result.isError !== true) {
    await quietly(async () => {
      const row = first
      // Keep the first snapshot if another edit of this file listed it meanwhile.
      if (row !== undefined) await update($, filesAtom, list => (list.some(f => f.path === path) ? list : [...list, row]))
      await recount($, path)
    })
  }
  return result
}

/** Saves the current state of every changed file. */
export async function createCheckpoint($: EngineInterface, label?: string): Promise<HelmCheckpoint> {
  const rows = (await read($, filesAtom)).filter(f => f.skip === undefined)
  const at = await $.clock.now()
  const files: Record<string, string | null> = {}
  for (const f of rows) {
    const now = await readContents($, f.path)
    if (now.kind === 'text') files[f.path] = await saveSnapshot($, now.text)
    else if (now.kind === 'absent') files[f.path] = null
  }
  const taken = (await read($, checkpointsAtom)).filter(c => /^cp\d+$/.test(c.label)).length
  const checkpoint: HelmCheckpoint = { id: crypto.randomUUID(), label: label ?? `cp${taken + 1}`, at, files }
  await update($, checkpointsAtom, list => [...list, checkpoint].slice(-20))
  return checkpoint
}

/** What a file held at a checkpoint: a snapshot, null for "did not exist", undefined for "unknown". */
function stateAt(f: HelmFile, checkpoint: HelmCheckpoint | 'start'): string | null | undefined {
  if (f.skip !== undefined) return undefined
  if (checkpoint !== 'start' && f.path in checkpoint.files) return checkpoint.files[f.path] ?? null
  return f.isNew ? null : f.base
}

/** Puts every changed file back as it was at the checkpoint. Saves a checkpoint first. */
export async function rollback($: EngineInterface, checkpoint: HelmCheckpoint | 'start'): Promise<string> {
  const rows = await read($, filesAtom)
  if (rows.length === 0) return 'No changed files to roll back.'
  await createCheckpoint($, BEFORE_ROLLBACK)
  const now = await $.clock.now()
  const trash = `${await home($)}/.Trash`
  const done: string[] = []
  const failed: string[] = []
  for (const f of rows) {
    const target = stateAt(f, checkpoint)
    if (target === undefined) continue
    try {
      if (target === null) {
        if (await $.fs.exists(f.path)) {
          const moved = await $.process.run(['mv', f.path, `${trash}/${basename(f.path)} (helm ${now % 100000})`])
          if (moved.exitCode !== 0) throw new Error(moved.stderr)
          done.push(basename(f.path))
        }
      } else {
        await $.fs.write(f.path, await $.fs.read(target))
        done.push(basename(f.path))
      }
    } catch {
      failed.push(basename(f.path))
    }
  }
  for (const f of rows) await quietly(() => recount($, f.path))
  const label = checkpoint === 'start' ? 'start' : checkpoint.label
  if (done.length > 0) {
    await quietly(() =>
      $.session.append({
        message: {
          type: 'user',
          content: [
            {
              type: 'text',
              text: `helm: the user rolled back ${done.join(', ')} to checkpoint "${label}". These files changed outside your view: read a file again before editing it.`,
            },
          ],
        },
      }),
    )
  }
  const note = failed.length > 0 ? ` Couldn't restore: ${failed.join(', ')}.` : ''
  return `${GLYPH.mark} Rolled back ${done.length} ${done.length === 1 ? 'file' : 'files'} to ${label}. Undo: roll back to "${BEFORE_ROLLBACK}".${note}`
}

/** Rolls back to a checkpoint the person named: `start`, `cp2`, `before rollback`. */
export async function rollbackTo($: EngineInterface, label: string): Promise<string> {
  if (label === 'start') return rollback($, 'start')
  const checkpoint = [...(await read($, checkpointsAtom))].reverse().find(c => c.label === label)
  return checkpoint === undefined ? `No checkpoint named "${label}".` : rollback($, checkpoint)
}

/** Asks which checkpoint to return to, then rolls back. */
export async function askRollback($: EngineInterface): Promise<string> {
  const rows = await read($, filesAtom)
  if (rows.length === 0) return 'No changed files to roll back.'
  const recent = (await read($, checkpointsAtom)).slice(-2).reverse()
  const choices: { label: string; to: HelmCheckpoint | 'start' }[] = [
    ...recent.map(c => ({ label: `${c.label} (${clockTime(c.at)})`, to: c })),
    { label: `start (${clockTime(sessionStartedAt)})`, to: 'start' as const },
  ]
  let answer: string
  try {
    answer = await $.ui.ask(
      `Roll back ${rows.length} changed ${rows.length === 1 ? 'file' : 'files'}? Pick a checkpoint. helm saves the current state first, so you can undo.`,
      { header: 'Rollback', options: [...choices.map(c => c.label), 'Cancel'] },
    )
  } catch {
    return 'Rollback cancelled.'
  }
  const choice = choices.find(c => c.label === answer)
  return choice === undefined ? 'Rollback cancelled.' : rollback($, choice.to)
}

export async function toggleFilesPane($: EngineInterface, shouldFocus: boolean): Promise<boolean> {
  const pane = (await $.ui.panes()).find(p => p.id === FILES_PANE)
  if (pane?.isShown) {
    await $.ui.close({ id: FILES_PANE })
    return false
  }
  await $.ui.open(shouldFocus ? { id: FILES_PANE, title: PANE_TITLE, focus: true } : { id: FILES_PANE, title: PANE_TITLE })
  return true
}

/** `…/auth/session.ts`: keeps the end of a path, where the name is. */
function cutStart(text: string, n: number): string {
  return text.length <= n ? text : `…${text.slice(text.length - Math.max(1, n - 1))}`
}

async function diffOf($: EngineInterface, f: HelmFile): Promise<string> {
  if (f.skip !== undefined) return ''
  const now = await readContents($, f.path)
  if (now.kind === 'skip') return ''
  const before = f.base !== undefined ? await $.fs.read(f.base) : ''
  return unified(diffLines(before, now.kind === 'text' ? now.text : ''))
}

export function files(on: On): void {
  on('ui.render', { component: 'Pane', requestId: FILES_PANE }, async ($, e) => {
    const { Box, Text, Button, Code } = $.ui.resolve(e)
    const rows = await read($, filesAtom)
    const checkpoints = await read($, checkpointsAtom)
    const open = await read($, openAtom)
    const root = projectRoot === '' ? await $.session.root() : projectRoot
    const width = Math.max(24, e.props.bodyColumns)
    const added = rows.reduce((n, f) => n + f.added, 0)
    const removed = rows.reduce((n, f) => n + f.removed, 0)
    const openRow = rows.find(f => f.path === open)
    const diff = openRow === undefined ? '' : await diffOf($, openRow)
    const diffLinesShown = diff.split('\n')
    const isCut = diffLinesShown.length > MAX_DIFF_LINES

    const row = (f: HelmFile) => (
      <Box key={f.path} flexDirection="column">
        <Box justifyContent="space-between">
          <Button
            key={`file:${f.path}`}
            plain
            onPress={() => update($, openAtom, current => (current === f.path ? '' : f.path))}
          >
            <Text color={f.isNew ? COLOR.run : COLOR.wait}>{f.isNew ? 'A' : 'M'}</Text>{' '}
            {cutStart(relative(f.path, root), width - 14)}
          </Button>
          <Text tabular>
            {f.skip !== undefined ? (
              <Text dimColor>{f.skip}</Text>
            ) : (
              <Text>
                <Text color={COLOR.run}>+{f.added}</Text>
                {f.removed > 0 ? <Text color={COLOR.bad}> −{f.removed}</Text> : ''}
              </Text>
            )}
          </Text>
        </Box>
        {open === f.path && (
          <Box flexDirection="column" paddingLeft={1} marginBottom={1}>
            {f.skip !== undefined ? (
              <Text dimColor>No diff: {f.skip === 'large' ? 'over 1 MB' : 'not a text file'}.</Text>
            ) : diff === '' ? (
              <Text dimColor>No changes.</Text>
            ) : (
              <Code
                format="diff"
                path={relative(f.path, root)}
                source={isCut ? diffLinesShown.slice(0, MAX_DIFF_LINES).join('\n') : diff}
                wrap="truncate-end"
              />
            )}
            {isCut && <Text dimColor>… {diffLinesShown.length - MAX_DIFF_LINES} more lines</Text>}
          </Box>
        )}
      </Box>
    )

    const shown = checkpoints.slice(-3)
    return (
      <Box flexDirection="column">
        <Text dimColor>
          {rows.length === 0
            ? 'No files changed yet.'
            : `${rows.length} changed ${GLYPH.sep} +${added} −${removed}`}
        </Text>
        <Box marginTop={1} flexDirection="column">
          {rows.map(row)}
        </Box>
        <Box marginTop={1}>
          <Text dimColor wrap="truncate-end">
            checkpoints  <Text>start</Text> {clockTime(sessionStartedAt || Date.now())}
            {shown.map(c => (
              <Text key={c.id}>
                {' '}
                {GLYPH.sep} <Text color={c === checkpoints[checkpoints.length - 1] ? COLOR.accent : undefined}>{cut(c.label, 16)}</Text>{' '}
                {clockTime(c.at)}
              </Text>
            ))}
          </Text>
        </Box>
        <Box marginTop={1} justifyContent="flex-end" gap={2}>
          <Button key="checkpoint" hotkey="c" plain label="checkpoint" onPress={() => checkpointNow($)} />
          <Button key="rollback" hotkey="r" plain label="rollback" onPress={() => rollbackNow($)} />
        </Box>
        <Box marginTop={1}>
          <Text dimColor>enter diff {GLYPH.sep} tab move {GLYPH.sep} esc back</Text>
        </Box>
      </Box>
    )
  })
}

async function checkpointNow($: EngineInterface): Promise<void> {
  const checkpoint = await createCheckpoint($)
  $.ui.toast(`${GLYPH.mark} helm saved checkpoint ${checkpoint.label} (${Object.keys(checkpoint.files).length} files)`)
}

async function rollbackNow($: EngineInterface): Promise<void> {
  $.ui.toast(await askRollback($))
}
