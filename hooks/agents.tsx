// Agent pane: each subagent's task, the tool it is using now, the files it
// touched, its time, and a stop button. Collapses to a chip on helm's band.
import { atom, read, update } from 'claude-code'
import type {
  AgentInfo,
  AgentStatus,
  EngineInterface,
  On,
  ToolCallInput,
  ToolCallResult,
} from 'claude-code'

import type { HelmAgent, HelmAgentStatus } from '../types'
import { COLOR, GLYPH, ago, basename, cut, isOn, quietly } from './look'
import { hold, readTick, release, stamp } from './ticker'

// Change the shape tag when HelmAgent's fields change: a reload keeps state,
// and the tag makes new code read an older version's rows as empty.
const agentsAtom = atom({ plugin: 'helm', key: 'agents' } as const, [] as HelmAgent[], {
  shape: 'agents-1',
})
const doneOpenAtom = atom({ plugin: 'helm', key: 'isDoneOpen' } as const, false)

/** The rows as they stand; a draw that calls this redraws when they change. */
export async function readAgents($: EngineInterface): Promise<HelmAgent[]> {
  return read($, agentsAtom)
}

export const AGENTS_PANE = 'helm-agents'
const PANE_TITLE = 'Agents'
const KEEP_FINISHED = 8

let hasAutoOpened = false
let isFullscreenTerminal: boolean | undefined

export function isLive(a: HelmAgent): boolean {
  return a.status === 'running' || a.status === 'waiting' || a.status === 'blocked'
}

/** The tool call in one short phrase: `Bash pnpm test`, `Grep "token"`. */
export function describeCall(tool: string, input: Record<string, unknown>): string {
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '')
  switch (tool) {
    case 'Bash':
      return cut(text('command'), 60)
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return basename(text('file_path'))
    case 'NotebookEdit':
      return basename(text('notebook_path'))
    case 'Grep':
      return `"${cut(text('pattern'), 40)}"`
    case 'Glob':
      return cut(text('pattern'), 40)
    case 'WebFetch':
      return cut(text('url').replace(/^https?:\/\//, ''), 40)
    case 'WebSearch':
      return `"${cut(text('query'), 40)}"`
    case 'Agent':
    case 'Task':
      return cut(text('description'), 40)
    default:
      return ''
  }
}

/** The file a call reads or writes, if it names one. */
export function touchedFile(tool: string, input: Record<string, unknown>): string | undefined {
  const key = tool === 'NotebookEdit' ? 'notebook_path' : 'file_path'
  const isFileTool = ['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)
  const value = input[key]
  return isFileTool && typeof value === 'string' && value !== '' ? value : undefined
}

function statusFromInfo(status: AgentStatus, previous?: HelmAgentStatus): HelmAgentStatus {
  switch (status) {
    case 'pending':
    case 'running':
      return previous === 'waiting' || previous === 'blocked' ? previous : 'running'
    case 'waiting':
      return 'waiting'
    case 'idle':
    case 'completed':
      return 'done'
    case 'failed':
      return 'error'
    case 'killed':
      return 'stopped'
    default:
      return previous ?? 'running'
  }
}

/** Folds the engine's agent list into helm's rows; keeps the last few finished. */
export function merge(rows: HelmAgent[], infos: readonly AgentInfo[], now: number): HelmAgent[] {
  const byId = new Map(rows.map(r => [r.id, r]))
  for (const info of infos) {
    const row = byId.get(info.id)
    const status = statusFromInfo(info.status, row?.status)
    const hasEnded = !['running', 'waiting', 'blocked'].includes(status)
    byId.set(info.id, {
      id: info.id,
      description: row?.description || info.description || info.label || info.type,
      type: info.type,
      startedAt: row?.startedAt ?? (info.startTime || now),
      endedAt: hasEnded ? (row?.endedAt ?? now) : undefined,
      status,
      active: hasEnded ? [] : (row?.active ?? []),
      note: row?.note,
      files: row?.files ?? [],
    })
  }
  const all = [...byId.values()]
  const live = all.filter(isLive)
  const finished = all
    .filter(a => !isLive(a))
    .sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    .slice(0, KEEP_FINISHED)
  return [...live.sort((a, b) => a.startedAt - b.startedAt), ...finished]
}

async function patch($: EngineInterface, id: string, change: (a: HelmAgent) => HelmAgent) {
  await update($, agentsAtom, list => list.map(a => (a.id === id ? change(a) : a)))
}

async function sync($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  const infos = await $.agent.list()
  await update($, agentsAtom, rows => merge(rows, infos, now))
  const rows = await read($, agentsAtom)
  if (!rows.some(isLive)) stopTicking()
}

// While agents run, each tick refreshes their status from the engine.
let isTracking = false
/** Each tick: refresh the agents from the engine while any runs. */
export async function agentsTick($: EngineInterface): Promise<void> {
  if (isTracking) await sync($)
}

function startTicking($: EngineInterface): void {
  isTracking = true
  hold($, 'agents')
}

function stopTicking(): void {
  isTracking = false
  release('agents')
}

export async function toggleAgentsPane($: EngineInterface, shouldFocus: boolean): Promise<boolean> {
  const panes = await $.ui.panes()
  const pane = panes.find(p => p.id === AGENTS_PANE)
  if (pane?.isShown) {
    await $.ui.close({ id: AGENTS_PANE })
    return false
  }
  await quietly(() => sync($))
  await $.ui.open(
    shouldFocus ? { id: AGENTS_PANE, title: PANE_TITLE, focus: true } : { id: AGENTS_PANE, title: PANE_TITLE },
  )
  return true
}

/** Opens the pane the first time an agent starts, where it docks beside the chat. */
async function autoOpen($: EngineInterface): Promise<void> {
  if (hasAutoOpened) return
  hasAutoOpened = true
  const surface = await $.session.surface()
  const isSidebar = surface === 'desktop' || (surface === 'terminal' && isFullscreenTerminal === true)
  if (!isSidebar) return
  const panes = await $.ui.panes()
  if (panes.some(p => p.id === AGENTS_PANE && p.isShown)) return
  await $.ui.open({ id: AGENTS_PANE, title: PANE_TITLE })
}

async function stopAgent($: EngineInterface, agent: HelmAgent): Promise<void> {
  const result = await $.tool.call({ tool: 'TaskStop', task_id: agent.id })
  if (result.deny !== undefined) {
    $.ui.toast(`${GLYPH.bad} helm couldn't stop "${cut(agent.description, 30)}": ${cut(result.deny, 80)}`)
    return
  }
  const now = await $.clock.now()
  await patch($, agent.id, a => ({ ...a, status: 'stopped', endedAt: now, active: [] }))
}

/** At session start: pick up agents already running (after a reload, say). */
export async function agentsOnStart($: EngineInterface): Promise<void> {
  await quietly(async () => {
    await sync($)
    if ((await read($, agentsAtom)).some(isLive)) startTicking($)
  })
}

/**
 * Wraps one tool call to keep its agent's row current: the tool it is using
 * now, the files it touched, and whether the call was refused. `run` is the
 * rest of the chain (the guard, then the engine), so a guard refusal shows.
 */
export async function trackCall(
  $: EngineInterface,
  e: ToolCallInput,
  run: () => Promise<ToolCallResult>,
): Promise<ToolCallResult> {
  const agentId = e.agentId
  if (agentId === undefined || !(await isOn($, 'agents'))) return run()
  const tool = String(e.tool)
  const input = e as unknown as Record<string, unknown>
  const use = e.tool_use_id
  const file = touchedFile(tool, input)
  await quietly(async () => {
    const rows = await read($, agentsAtom)
    if (!rows.some(a => a.id === agentId)) await sync($)
    startTicking($)
    await patch($, agentId, a => ({
      ...a,
      status: a.status === 'blocked' ? 'running' : a.status,
      note: a.status === 'blocked' ? undefined : a.note,
      active: [...a.active.filter(x => x.use !== use), { use, tool, detail: describeCall(tool, input) }],
      files: file ? [...a.files.filter(f => f !== file), file].slice(-20) : a.files,
    }))
  })
  const result = await run()
  await quietly(() =>
    patch($, agentId, a => ({
      ...a,
      active: a.active.filter(x => x.use !== use),
      status: result.deny !== undefined ? 'blocked' : a.status === 'waiting' ? 'running' : a.status,
      note: result.deny !== undefined ? cut(result.deny, 120) : a.note,
    })),
  )
  return result
}

/** A permission prompt is up for this agent's call: amber until it is answered. */
export async function markWaiting($: EngineInterface, agentId: string | undefined): Promise<void> {
  if (agentId === undefined) return
  await quietly(() => patch($, agentId, a => ({ ...a, status: 'waiting' })))
}

/** An agent's run ended: done, or stopped when it was interrupted. */
export async function agentEnded($: EngineInterface, agentId: string, isAborted: boolean): Promise<void> {
  await quietly(async () => {
    const now = await $.clock.now()
    await patch($, agentId, a => ({
      ...a,
      status: isAborted ? 'stopped' : a.status === 'error' ? 'error' : 'done',
      endedAt: a.endedAt ?? now,
      active: [],
    }))
    await sync($)
  })
}

export function agents(on: On): void {
  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)
    const agentId = result.agentId
    if (agentId === undefined) return result
    await quietly(async () => {
      const now = await $.clock.now()
      const row: HelmAgent = {
        id: agentId,
        description: e.description,
        type: e.subagentType,
        startedAt: now,
        status: 'running',
        active: [],
        files: [],
      }
      await update($, agentsAtom, list => [...list.filter(a => a.id !== agentId), row])
      await stamp($)
      startTicking($)
      if (await isOn($, 'agents')) await autoOpen($)
    })
    return result
  })

  on('ui.render', { component: 'Pane', requestId: AGENTS_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const rows = await read($, agentsAtom)
    const tick = await readTick($)
    const isDoneOpen = await read($, doneOpenAtom)
    const now = Math.max(tick, await $.clock.now())
    const width = Math.max(24, e.props.bodyColumns)
    const isDim = Math.floor(now / 1000) % 2 === 1 // the running dot's slow pulse

    const live = rows.filter(isLive)
    const finished = rows.filter(a => !isLive(a))
    const counts = [
      ['running', live.filter(a => a.status === 'running').length],
      ['waiting', live.filter(a => a.status === 'waiting').length],
      ['blocked', live.filter(a => a.status === 'blocked').length],
    ] as const
    const summary = counts
      .filter(([, n]) => n > 0)
      .map(([word, n]) => `${n} ${word}`)
      .join(` ${GLYPH.sep} `)

    const row = (a: HelmAgent) => {
      const color = a.status === 'running' ? COLOR.run : a.status === 'waiting' ? COLOR.wait : COLOR.bad
      const glyph = a.status === 'blocked' ? GLYPH.bad : GLYPH.dot
      const time = ago((a.endedAt ?? now) - a.startedAt)
      const current = a.active[a.active.length - 1]
      const doing =
        a.status === 'waiting' ? (
          <Text>
            <Text color={COLOR.wait}>needs ok</Text>
            {current ? ` ${current.tool} ${current.detail}` : ''}
          </Text>
        ) : a.status === 'blocked' ? (
          <Text>
            <Text color={COLOR.bad}>blocked</Text> {a.note ?? ''}
          </Text>
        ) : current ? (
          <Text>
            <Text>{current.tool}</Text>
            <Text dimColor> {current.detail}</Text>
          </Text>
        ) : (
          <Text dimColor>thinking…</Text>
        )
      const files = a.files.slice(-3).map(basename)
      const more = a.files.length - files.length
      return (
        <Box key={a.id} flexDirection="column" marginBottom={1}>
          <Box justifyContent="space-between">
            <Button key={`view:${a.id}`} plain onPress={() => viewAgent($, a)}>
              <Text color={color} dimColor={a.status === 'running' && isDim}>
                {glyph}
              </Text>{' '}
              {cut(a.description, width - 10)}
            </Button>
            <Text dimColor tabular>
              {time}
            </Text>
          </Box>
          <Box paddingLeft={2}>
            <Text dimColor>{GLYPH.sub} </Text>
            <Text wrap="truncate-end">{doing}</Text>
          </Box>
          {files.length > 0 && (
            <Box paddingLeft={4}>
              <Text dimColor wrap="truncate-end">
                {files.join(` ${GLYPH.sep} `)}
                {more > 0 ? ` ${GLYPH.sep} +${more}` : ''}
              </Text>
            </Box>
          )}
          <Box justifyContent="flex-end">
            <Button key={`stop:${a.id}`} plain onPress={() => stopAgent($, a)}>
              <Text color={COLOR.bad}>{GLYPH.bad}</Text> stop
            </Button>
          </Box>
        </Box>
      )
    }

    const doneRow = (a: HelmAgent) => (
      <Box key={a.id} justifyContent="space-between">
        <Text wrap="truncate-end">
          <Text color={a.status === 'error' ? COLOR.bad : undefined} dimColor={a.status !== 'error'}>
            {a.status === 'done' ? GLYPH.ok : GLYPH.bad}
          </Text>
          <Text dimColor> {cut(a.description, width - 10)}</Text>
        </Text>
        <Text dimColor tabular>
          {ago((a.endedAt ?? now) - a.startedAt)}
        </Text>
      </Box>
    )

    return (
      <Box flexDirection="column">
        <Text dimColor>{summary || 'No agents running.'}</Text>
        <Box marginTop={1} flexDirection="column">
          {live.map(row)}
        </Box>
        {finished.length > 0 && (
          <Box flexDirection="column">
            <Button key="done" plain onPress={() => update($, doneOpenAtom, v => !v)}>
              <Text color={COLOR.accent}>{isDoneOpen ? GLYPH.open : GLYPH.shut}</Text>
              <Text dimColor> Done ({finished.length})</Text>
            </Button>
            {isDoneOpen && finished.map(doneRow)}
          </Box>
        )}
        <Box marginTop={1}>
          <Text dimColor>tab move {GLYPH.sep} enter open/stop {GLYPH.sep} esc back</Text>
        </Box>
      </Box>
    )
  })
}

async function viewAgent($: EngineInterface, agent: HelmAgent): Promise<void> {
  const result = await $.ui.view({ agentId: agent.id })
  if (result.deny !== undefined) {
    $.ui.toast(`${GLYPH.bad} helm can't open "${cut(agent.description, 30)}": ${cut(result.deny, 80)}`)
  }
}

/** Remembers whether the terminal docks panes, for the first auto-open. */
export function noteViewport(isFullscreen: boolean | undefined): void {
  if (isFullscreen !== undefined) isFullscreenTerminal = isFullscreen
}
