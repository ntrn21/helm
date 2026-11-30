// Approval queue, mirror mode: every permission request waiting on the
// person, from the main thread and every agent, in one list, oldest first.
// Answers stay in Claude Code's own dialog; a mod cannot answer it.
//
// A request joins the list when the engine raises PermissionRequest, and
// leaves it when the call is allowed to run (tool.run) or ends (refused,
// interrupted, or a tool helm does not hear at tool.run).
import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, ToolCallInput } from 'claude-code'

import type { HelmPending } from '../types'
import { describeCall, readAgents } from './agents'
import { COLOR, GLYPH, cut, isOn, quietly } from './look'
import { hold, readTick, release } from './ticker'

const queueAtom = atom({ plugin: 'helm', key: 'queue' } as const, [] as HelmPending[], { shape: 'queue-1' })

export const QUEUE_PANE = 'helm-queue'
const PANE_TITLE = 'Approvals'
/** A request still listed after this long is dropped: helm lost track of it. */
const STALE_MS = 30 * 60_000

type Flight = { use: string; agentId?: string; tool: string; input: Record<string, unknown>; isAsked: boolean }
const flights = new Map<string, Flight>()

export async function readQueue($: EngineInterface): Promise<HelmPending[]> {
  return read($, queueAtom)
}

/** A tool call started: remember it, to match a permission request to it. */
export function queueCallStart(e: ToolCallInput): void {
  flights.set(e.tool_use_id, {
    use: e.tool_use_id,
    agentId: e.agentId,
    tool: String(e.tool),
    input: e as unknown as Record<string, unknown>,
    isAsked: false,
  })
}

// How many requests are listed, when known; undefined after a reload. A plain
// read inside a long dispatch can be stale, so removals go through update,
// which retries on a newer version, and are skipped only when none can be listed.
let listed: number | undefined

async function drop($: EngineInterface, isGone: (p: HelmPending) => boolean): Promise<void> {
  if (listed === 0) return
  let left = 0
  await update($, queueAtom, items => {
    const kept = items.filter(p => !isGone(p))
    left = kept.length
    return kept.length === items.length ? items : kept
  })
  listed = left
  if (left === 0) release('queue')
}

/** The call was allowed to run: it no longer waits. */
export async function queueAllowed($: EngineInterface, use: string): Promise<void> {
  await quietly(() => drop($, p => p.use === use))
}

/** The call ended, however it ended: it no longer waits, nor do unmatched asks like it. */
export async function queueCallEnd($: EngineInterface, use: string): Promise<void> {
  const flight = flights.get(use)
  flights.delete(use)
  await quietly(() =>
    drop(
      $,
      p =>
        p.use === use ||
        (p.use === undefined && flight !== undefined && p.tool === flight.tool && p.agentId === flight.agentId),
    ),
  )
}

/** The main turn ended: nothing of it can still wait. */
export async function queueTurnEnded($: EngineInterface, agentId: string | undefined): Promise<void> {
  await quietly(() => drop($, p => p.agentId === agentId))
}

function sameInput(call: Record<string, unknown>, asked: Record<string, unknown>): boolean {
  return Object.entries(asked).every(([key, value]) => JSON.stringify(call[key]) === JSON.stringify(value))
}

/** A permission prompt is about to show: list it. */
export async function queueAsked(
  $: EngineInterface,
  agentId: string | undefined,
  tool: string,
  toolInput: unknown,
): Promise<void> {
  await quietly(async () => {
    if (!(await isOn($, 'queue'))) return
    const input = (typeof toolInput === 'object' && toolInput !== null ? toolInput : {}) as Record<string, unknown>
    const flight = [...flights.values()].find(
      f => !f.isAsked && f.tool === tool && f.agentId === agentId && sameInput(f.input, input),
    )
    if (flight !== undefined) flight.isAsked = true
    const since = await $.clock.now()
    const agent = agentId === undefined ? undefined : (await readAgents($)).find(a => a.id === agentId)
    const item: HelmPending = {
      key: flight?.use ?? `ask-${since}-${crypto.randomUUID()}`,
      use: flight?.use,
      agentId,
      label: agentId === undefined ? 'main' : (agent?.description ?? 'agent'),
      tool,
      detail: describeCall(tool, input),
      since,
    }
    await update($, queueAtom, list => {
      const next = [...list.filter(p => p.key !== item.key), item]
      listed = next.length
      return next
    })
    hold($, 'queue')
  })
}

/** Each tick: drop requests helm lost track of. */
export async function queueTick($: EngineInterface, now: number): Promise<void> {
  await drop($, p => now - p.since > STALE_MS)
}

export async function toggleQueuePane($: EngineInterface, shouldFocus: boolean): Promise<boolean> {
  const pane = (await $.ui.panes()).find(p => p.id === QUEUE_PANE)
  if (pane?.isShown) {
    await $.ui.close({ id: QUEUE_PANE })
    return false
  }
  await $.ui.open(shouldFocus ? { id: QUEUE_PANE, title: PANE_TITLE, focus: true } : { id: QUEUE_PANE, title: PANE_TITLE })
  return true
}

function waited(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

async function viewAsker($: EngineInterface, item: HelmPending): Promise<void> {
  const result = await $.ui.view(item.agentId === undefined ? {} : { agentId: item.agentId })
  if (result.deny !== undefined) $.ui.toast(`${GLYPH.bad} helm can't open ${item.label}: ${cut(result.deny, 80)}`)
}

export function queue(on: On): void {
  // A call reaches tool.run once it is allowed. tool.run is heard by exact
  // tool name only, so the tools that most often ask are named one by one;
  // any other leaves the list when its call ends.
  on('tool.run', { tool: 'Bash' }, async ($, e, next) => {
    await queueAllowed($, e.tool_use_id)
    return next(e)
  })
  on('tool.run', { tool: 'Edit' }, async ($, e, next) => {
    await queueAllowed($, e.tool_use_id)
    return next(e)
  })
  on('tool.run', { tool: 'Write' }, async ($, e, next) => {
    await queueAllowed($, e.tool_use_id)
    return next(e)
  })
  on('tool.run', { tool: 'NotebookEdit' }, async ($, e, next) => {
    await queueAllowed($, e.tool_use_id)
    return next(e)
  })
  on('tool.run', { tool: 'WebFetch' }, async ($, e, next) => {
    await queueAllowed($, e.tool_use_id)
    return next(e)
  })
  on('tool.run', { tool: 'WebSearch' }, async ($, e, next) => {
    await queueAllowed($, e.tool_use_id)
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: QUEUE_PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const items = [...(await read($, queueAtom))].sort((a, b) => a.since - b.since)
    const now = Math.max(await readTick($), await $.clock.now())
    const width = Math.max(24, e.props.bodyColumns)

    return (
      <Box flexDirection="column">
        <Text dimColor>{items.length === 0 ? 'Nothing waiting on you.' : `${items.length} waiting`}</Text>
        <Box marginTop={1} flexDirection="column">
          {items.map(item => (
            <Box key={item.key} flexDirection="column" marginBottom={1}>
              <Box justifyContent="space-between">
                <Button key={`ask:${item.key}`} plain onPress={() => viewAsker($, item)}>
                  <Text color={COLOR.wait}>{GLYPH.dot}</Text> {cut(item.label, width - 10)}
                </Button>
                <Text dimColor tabular>
                  {waited(now - item.since)}
                </Text>
              </Box>
              <Box paddingLeft={2}>
                <Text dimColor>{GLYPH.sub} </Text>
                <Text wrap="truncate-end">
                  {item.tool}
                  <Text dimColor> {item.detail}</Text>
                </Text>
              </Box>
            </Box>
          ))}
        </Box>
        <Text dimColor>answer in Claude Code's dialog {GLYPH.sep} enter view {GLYPH.sep} esc back</Text>
      </Box>
    )
  })
}
