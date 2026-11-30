// helm's hub: the status line (the one row above the prompt), the /helm
// command, and the feature switches every other part reads.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, ModelUsage, On } from 'claude-code'

import type { HelmFeatures, HelmUsage } from '../types'
import { AGENTS_PANE, noteViewport, readAgents, toggleAgentsPane } from './agents'
import { FILES_PANE, askRollback, createCheckpoint, rollbackTo, toggleFilesPane } from './files'
import {
  COLOR,
  GLYPH,
  NAME,
  basename,
  count,
  isOn,
  loadFeatures,
  projectColor,
  quietly,
  readFeatures,
  setFeature,
} from './look'
import { SOUND, notify } from './notify'
import { readAutocheck, runAutocheck } from './autocheck'
import { hours, readTimeToday, timeCsv, timeReport } from './timelog'
import { runTodo } from './todo'
import { QUEUE_PANE, readQueue, toggleQueuePane } from './queue'
import { readTick } from './ticker'

const usageAtom = atom({ plugin: 'helm', key: 'usage' } as const, { tokens: 0, window: 0, percent: 0, total: 0 } as HelmUsage)

const FEATURES = ['agents', 'files', 'queue', 'statusline', 'notify', 'guard', 'time', 'todo'] as const satisfies readonly (keyof HelmFeatures)[]
const PANES = { agents: AGENTS_PANE, files: FILES_PANE, queue: QUEUE_PANE } as const

/** The warning shows this share of the window before auto-compact runs. */
const WARN_BEFORE = 0.1
const USAGE_EVERY_MS = 5_000
const COMPACT_EVERY_MS = 5 * 60_000

let projectRoot = ''
let lastUsageAt = 0
let lastCompactAt = 0
let compactAt: number | undefined
let hasWarned = false

const HELP = [
  '/helm                      open or close the agent pane',
  '/helm files | queue        open or close the files or approvals pane',
  '/helm checkpoint [name]    save the changed files as they are now',
  '/helm rollback [name]      put changed files back to a checkpoint',
  '/helm status               show which features are on',
  '/helm <feature> on|off     agents, files, queue, statusline, notify, guard, time, todo',
  '/helm notify test          send a test notification',
  '/helm time [csv]           active time per project (csv: export)',
  '/autocheck                 formatter + linter after edits: on | off | fast | full | default',
  '/todo                      the project task list',
  '/shipit  /handoff          ship, or write a handoff note',
].join('\n')

async function statusText($: EngineInterface): Promise<string> {
  const features = await readFeatures($)
  return FEATURES.map(f => `${features[f] ? GLYPH.ok : GLYPH.bad} ${f.padEnd(11)}${features[f] ? 'on' : 'off'}`).join('\n')
}

async function runHelm($: EngineInterface, args: string): Promise<string> {
  const words = args.trim().split(/\s+/)
  const first = (words[0] ?? '').toLowerCase()
  const second = (words[1] ?? '').toLowerCase()
  const feature = FEATURES.find(f => f === (first === '' || first === 'pane' ? 'agents' : first))

  if (feature !== undefined && (second === 'on' || second === 'off')) {
    await setFeature($, feature, second === 'on')
    if (second === 'off' && (feature === 'agents' || feature === 'files' || feature === 'queue')) {
      await $.ui.close({ id: PANES[feature] })
    }
    return `${GLYPH.mark} helm ${feature} ${second}`
  }
  if (feature === 'agents' || feature === 'files' || feature === 'queue') {
    if (!(await isOn($, feature))) return `helm ${feature} is off. Turn it on with /helm ${feature} on.`
    const isOpen =
      feature === 'agents'
        ? await toggleAgentsPane($, true)
        : feature === 'files'
          ? await toggleFilesPane($, true)
          : await toggleQueuePane($, true)
    return isOpen ? `${feature} pane open.` : `${feature} pane closed.`
  }
  if (first === 'status') return statusText($)
  if (first === 'checkpoint') {
    const label = words.slice(1).join(' ').trim()
    const checkpoint = await createCheckpoint($, label === '' ? undefined : label)
    return `${GLYPH.mark} Saved checkpoint ${checkpoint.label} (${Object.keys(checkpoint.files).length} files).`
  }
  if (first === 'rollback') {
    const label = words.slice(1).join(' ').trim()
    return label === '' ? askRollback($) : rollbackTo($, label)
  }
  if (first === 'time') return second === 'csv' ? timeCsv($) : timeReport($)
  if (first === 'notify' && second === 'test') {
    await notify($, 'Test notification from helm', SOUND.done)
    return 'Sent a test notification. If no banner showed, allow notifications for Script Editor in System Settings → Notifications.'
  }
  return HELP
}

/** Reads the context figures; warns once as auto-compact nears. */
export async function refreshUsage($: EngineInterface, isForced = false): Promise<void> {
  await quietly(async () => {
    const now = await $.clock.now()
    if (!isForced && now - lastUsageAt < USAGE_EVERY_MS) return
    lastUsageAt = now
    // The compact threshold needs the slower breakdown, so it is read rarely.
    const needsBreakdown = compactAt === undefined || now - lastCompactAt > COMPACT_EVERY_MS
    const usage = await $.session.usage(needsBreakdown ? { breakdown: 'summary' } : undefined)
    const context = usage.context
    if (needsBreakdown && context.breakdown !== undefined) {
      lastCompactAt = now
      compactAt = context.breakdown.isAutoCompactEnabled ? context.breakdown.autoCompactThreshold : undefined
    }
    const tokens = context.tokens ?? 0
    const window = context.window
    const percent = context.percent ?? (window > 0 ? Math.round((tokens / window) * 100) : 0)
    await update($, usageAtom, previous => ({ ...previous, tokens, window, percent, compactAt }))

    const isNear = compactAt !== undefined && window > 0 && tokens >= compactAt - WARN_BEFORE * window
    if (isNear && !hasWarned && (await isOn($, 'statusline'))) {
      const at = Math.round(((compactAt ?? 0) / window) * 100)
      $.ui.toast(`${GLYPH.mark} helm  context ${percent}%, auto-compact at ${at}%. /compact now, or start fresh.`, {
        timeoutMs: 10_000,
      })
    }
    hasWarned = isNear
  })
}

/** Adds a finished turn's tokens to the session total. */
export async function addTokens($: EngineInterface, usage: ModelUsage | undefined): Promise<void> {
  if (usage === undefined) return
  const n = usage.input_tokens + usage.output_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens
  await quietly(() => update($, usageAtom, previous => ({ ...previous, total: previous.total + n })))
}

/** At session start: switches, the /helm command, the project, the first figures. */
export async function coreOnStart($: EngineInterface): Promise<void> {
  await loadFeatures($)
  await $.command.register({
    name: 'helm',
    description: 'helm: panes (agents, files, queue), checkpoints, and feature switches',
    argumentHint: '[files | queue | checkpoint | rollback | status | <feature> on|off]',
    immediate: true,
  })
  await quietly(() =>
    $.command.register({
      name: 'autocheck',
      description: 'helm: formatter and linter after each edit (this session, or the project default)',
      argumentHint: '[on | off | fast | full | default <mode> | reset]',
      immediate: true,
    }),
  )
  await quietly(() =>
    $.command.register({
      name: 'todo',
      description: 'helm: the project task list (TODO.md)',
      argumentHint: '[add <task> | done N | undo N | rm N | sync]',
      immediate: true,
    }),
  )
  await quietly(async () => {
    projectRoot = await $.session.root()
  })
  await refreshUsage($, true)
}

export function core(on: On): void {
  on('command.run', { command: 'helm' }, async ($, e) => ({
    text: await runHelm($, e.args),
    isTextDisplayOnly: true,
  }))

  on('command.run', { command: 'autocheck' }, async ($, e) => ({
    text: await runAutocheck($, e.args),
    isTextDisplayOnly: true,
  }))

  on('command.run', { command: 'todo' }, async ($, e) => ({
    text: await runTodo($, e.args),
    isTextDisplayOnly: true,
  }))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    noteViewport(e.viewport?.isFullscreen)
    if (e.props.hasSurvey) return next(e)
    const { Box, Text, Button } = $.ui.resolve(e)
    const features = await readFeatures($)
    const agents = features.agents ? await readAgents($) : []
    const asks = features.queue ? await readQueue($) : []
    const usage = await read($, usageAtom)
    const tick = await readTick($)
    const check = await readAutocheck($)
    const today = features.time ? await readTimeToday($) : 0
    const width = e.props.bodyColumns
    const isWide = width >= 110
    const isNarrow = width < 80
    const isDim = Math.floor(tick / 1000) % 2 === 1

    const running = agents.filter(a => a.status === 'running').length
    const waiting = features.queue ? asks.length : agents.filter(a => a.status === 'waiting').length
    const blocked = agents.filter(a => a.status === 'blocked').length

    const root = projectRoot
    const name = root === '' ? NAME : basename(root)
    const isNear =
      usage.compactAt !== undefined && usage.window > 0 && usage.tokens >= usage.compactAt - WARN_BEFORE * usage.window
    const meterColor = isNear ? COLOR.wait : COLOR.accent
    const cells = isWide ? 10 : 5
    const filled = Math.max(0, Math.min(cells, Math.round((usage.percent / 100) * cells)))
    const compactPercent =
      usage.compactAt !== undefined && usage.window > 0 ? Math.round((usage.compactAt / usage.window) * 100) : undefined

    const chips = (
      <Text>
        {running > 0 && (
          <Text>
            {'  '}
            <Text color={COLOR.run} dimColor={isDim}>
              {GLYPH.dot}
            </Text>
            {isNarrow ? running : ` ${running} ${running === 1 ? 'agent' : 'agents'}`}
          </Text>
        )}
        {waiting > 0 && (
          <Text>
            {'  '}
            <Text color={COLOR.wait}>{GLYPH.dot}</Text>
            {isNarrow ? waiting : ` ${waiting} ${waiting === 1 ? 'approval' : 'approvals'}`}
          </Text>
        )}
        {blocked > 0 && (
          <Text>
            {'  '}
            <Text color={COLOR.bad}>{GLYPH.bad}</Text>
            {isNarrow ? blocked : ` ${blocked} blocked`}
          </Text>
        )}
      </Text>
    )

    const guard = (
      <Text>
        <Text dimColor>{`  ${GLYPH.sep} guard `}</Text>
        <Text color={features.guard ? COLOR.run : COLOR.bad}>{features.guard ? 'on' : 'off'}</Text>
        {!features.notify && <Text dimColor> {GLYPH.sep} notify off</Text>}
      </Text>
    )

    const mode = check.override ?? check.projectDefault
    const checkChip = (
      <Text>
        <Text dimColor>{`  ${GLYPH.sep} check ${mode}`}</Text>
        {check.override !== undefined && <Text color={COLOR.wait}>*</Text>}
        {mode === 'off' || (!check.isRunning && check.last === undefined) ? (
          ''
        ) : check.isRunning ? (
          <Text color={COLOR.run}> {GLYPH.dot}</Text>
        ) : check.last?.isOk ? (
          <Text color={COLOR.run}> {GLYPH.ok}</Text>
        ) : (
          <Text color={COLOR.bad}>
            {' '}
            {GLYPH.bad} {check.last?.problems ?? 0}
          </Text>
        )}
      </Text>
    )
    const timeChip = isWide && today >= 60_000 ? <Text dimColor>{`  ${GLYPH.sep} ${hours(today)}`}</Text> : ''

    const status = features.statusline ? (
      <Text wrap="truncate-end">
        <Text color={projectColor(root)}>▌{name}</Text>
        <Text color={COLOR.accent}>{`  ${GLYPH.mark} `}</Text>
        {!isNarrow && (
          <Text>
            <Text color={meterColor}>{'▰'.repeat(filled)}</Text>
            <Text dimColor>{'▱'.repeat(cells - filled)}</Text>{' '}
          </Text>
        )}
        <Text color={isNear ? COLOR.wait : undefined}>{usage.percent}%</Text>
        {isNear && compactPercent !== undefined && <Text color={COLOR.wait}> compact at {compactPercent}%</Text>}
        {!isNarrow && usage.window > 0 && (
          <Text dimColor>
            {'  '}
            {count(usage.tokens)}/{count(usage.window)}
          </Text>
        )}
        {isWide && usage.total > 0 && <Text dimColor>{` ${GLYPH.sep} Σ ${count(usage.total)} tok`}</Text>}
        {chips}
        {!isNarrow && guard}
        {!isNarrow && checkChip}
        {timeChip}
      </Text>
    ) : (
      <Text wrap="truncate-end">
        <Text color={COLOR.accent}>
          {GLYPH.mark} {NAME}
        </Text>
        {chips}
        {guard}
        {checkChip}
      </Text>
    )

    return (
      <Box justifyContent="space-between">
        <Box flexShrink={1}>{status}</Box>
        <Box flexShrink={0} gap={1}>
          {features.agents && (
            <Button key="agents" hotkey="a" plain label="agents" onPress={() => toggleAgentsPane($, true)} />
          )}
          {features.files && (
            <Button key="files" hotkey="f" plain label="files" onPress={() => toggleFilesPane($, true)} />
          )}
          {features.queue && (
            <Button key="queue" hotkey="q" plain label="queue" onPress={() => toggleQueuePane($, true)} />
          )}
        </Box>
      </Box>
    )
  })
}
