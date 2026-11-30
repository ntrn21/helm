// Autocheck: after each edit, run the project's formatter and linter on the
// file (fast), plus its type-check (full), and hand any problems to Claude
// with the edit's result. Off means off: the hook returns before anything
// runs, and Claude is sent nothing.
//
// The mode is this session's /autocheck choice, else the project's default
// in .claude/helm.json, else off. Tools are found in the project
// (node_modules/.bin, ruff, gofmt, rustfmt, shellcheck) unless helm.json
// names commands. Commands run without a shell: `{file}` is one argument.
import { atom, memberOf, read, update } from 'claude-code'
import type { EngineInterface, On, ToolCallInput, ToolCallResult } from 'claude-code'

import type { HelmAutocheck, HelmCheck, HelmCheckMode, HelmCheckStep, HelmProjectConfig } from '../types'
import { COLOR, GLYPH, basename, quietly, relative } from './look'

const autocheckAtom = atom({ plugin: 'helm', key: 'autocheck' } as const, {
  projectDefault: 'off',
  isRunning: false,
} as HelmAutocheck)
const checksFamily = atom({ plugin: 'helm', key: 'checks' } as const, null as HelmCheck | null)

export const CONFIG_FILE = '.claude/helm.json'
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const MAX_CONTEXT_LINES = 40
const TIMEOUT = { format: 15_000, lint: 30_000, types: 120_000 } as const

const JS_FORMAT = /\.(c|m)?(j|t)sx?$|\.(json|jsonc|css|scss|less|md|mdx|ya?ml|html|vue|svelte|graphql)$/
const JS_CODE = /\.(c|m)?(j|t)sx?$|\.(vue|svelte)$/
const TS_CODE = /\.(c|m)?tsx?$/

type Kind = 'format' | 'lint' | 'types'
type Step = { kind: Kind; name: string; argv: string[] }

let projectRoot = ''
let config: HelmProjectConfig = {}
const onPath = new Map<string, string | null>()

export async function readAutocheck($: EngineInterface): Promise<HelmAutocheck> {
  return read($, autocheckAtom)
}

/** The mode in force: this session's override, else the project default. */
export async function modeNow($: EngineInterface): Promise<HelmCheckMode> {
  const state = await read($, autocheckAtom)
  return state.override ?? state.projectDefault
}

function isMode(value: unknown): value is HelmCheckMode {
  return value === 'off' || value === 'fast' || value === 'full'
}

async function loadConfig($: EngineInterface): Promise<void> {
  config = {}
  const path = `${projectRoot}/${CONFIG_FILE}`
  if (projectRoot === '' || !(await $.fs.exists(path))) return
  try {
    const parsed: unknown = JSON.parse(await $.fs.read(path))
    if (typeof parsed === 'object' && parsed !== null) config = parsed as HelmProjectConfig
  } catch {
    $.ui.toast(`${GLYPH.bad} helm: ${CONFIG_FILE} is not valid JSON; autocheck uses defaults`)
  }
}

/** At session start: read the project default. */
export async function autocheckOnStart($: EngineInterface): Promise<void> {
  await quietly(async () => {
    projectRoot = await $.session.root()
    await loadConfig($)
    const projectDefault = isMode(config.autocheck) ? config.autocheck : 'off'
    await update($, autocheckAtom, state => ({ ...state, projectDefault, isRunning: false }))
  })
}

/** A program on PATH, or null; asked once per session. */
async function which($: EngineInterface, program: string): Promise<string | null> {
  const known = onPath.get(program)
  if (known !== undefined) return known
  const found = await $.process.run(['/bin/sh', '-c', 'command -v "$1"', 'sh', program], { timeoutMs: 5000 })
  const path = found.exitCode === 0 ? found.stdout.trim().split('\n')[0] ?? null : null
  onPath.set(program, path === '' ? null : path)
  return path === '' ? null : path
}

async function localBin($: EngineInterface, name: string): Promise<string | null> {
  const path = `${projectRoot}/node_modules/.bin/${name}`
  return (await $.fs.exists(path)) ? path : null
}

/** `pnpm exec eslint {file}` → argv, `{file}` swapped for the path as one argument. */
function argvOf(command: string, file: string): string[] {
  return command
    .trim()
    .split(/\s+/)
    .map(word => (word === '{file}' ? file : word.replaceAll('{file}', file)))
}

/** The steps for one file: from helm.json where it names them, else what the project has. */
export async function stepsFor($: EngineInterface, file: string, mode: HelmCheckMode): Promise<Step[]> {
  const steps: Step[] = []
  const add = (kind: Kind, argv: string[]) => steps.push({ kind, name: basename(argv[0] ?? kind), argv })
  const wants = (kind: Kind) => kind !== 'types' || mode === 'full'

  if (config.format !== undefined || config.lint !== undefined || config.types !== undefined) {
    for (const kind of ['format', 'lint', 'types'] as const) {
      const command = config[kind]
      if (command !== undefined && command.trim() !== '' && wants(kind)) {
        const argv = argvOf(command, file)
        steps.push({ kind, name: argv[0] === 'pnpm' || argv[0] === 'npx' ? (argv[2] ?? argv[1] ?? kind) : basename(argv[0] ?? kind), argv })
      }
    }
    return steps
  }

  if (JS_FORMAT.test(file)) {
    const hasBiome =
      (await $.fs.exists(`${projectRoot}/biome.json`)) || (await $.fs.exists(`${projectRoot}/biome.jsonc`))
    const biome = hasBiome ? await localBin($, 'biome') : null
    const prettier = biome === null ? await localBin($, 'prettier') : null
    if (biome !== null) add('format', [biome, 'format', '--write', file])
    else if (prettier !== null) add('format', [prettier, '--write', '--log-level', 'warn', file])
    if (JS_CODE.test(file)) {
      const eslint = biome === null ? await localBin($, 'eslint') : null
      if (biome !== null) add('lint', [biome, 'lint', file])
      else if (eslint !== null) add('lint', [eslint, file])
    }
    if (TS_CODE.test(file) && wants('types') && (await $.fs.exists(`${projectRoot}/tsconfig.json`))) {
      const tsc = await localBin($, 'tsc')
      if (tsc !== null) add('types', [tsc, '--noEmit', '--pretty', 'false', '-p', projectRoot])
    }
  } else if (file.endsWith('.py')) {
    const ruff = (await $.fs.exists(`${projectRoot}/.venv/bin/ruff`)) ? `${projectRoot}/.venv/bin/ruff` : await which($, 'ruff')
    if (ruff !== null) {
      add('format', [ruff, 'format', file])
      add('lint', [ruff, 'check', file])
    }
  } else if (file.endsWith('.go')) {
    const gofmt = await which($, 'gofmt')
    const go = await which($, 'go')
    if (gofmt !== null) add('format', [gofmt, '-w', file])
    if (go !== null) {
      const dir = relative(file.slice(0, file.lastIndexOf('/')), projectRoot)
      add('lint', [go, 'vet', dir === file.slice(0, file.lastIndexOf('/')) ? '.' : `./${dir}`])
      if (wants('types')) add('types', [go, 'build', './...'])
    }
  } else if (file.endsWith('.rs')) {
    const rustfmt = await which($, 'rustfmt')
    const cargo = await which($, 'cargo')
    if (rustfmt !== null) add('format', [rustfmt, '--edition', '2021', file])
    if (cargo !== null && wants('types')) add('types', [cargo, 'clippy', '--quiet', '--message-format=short'])
  } else if (/\.(sh|bash)$/.test(file)) {
    const shellcheck = await which($, 'shellcheck')
    if (shellcheck !== null) add('lint', [shellcheck, '-f', 'gcc', file])
  }
  return steps
}

/** How many problems a tool's output lists; at least one when it failed. */
function problemsIn(output: string, isOk: boolean): number {
  const located = output.split('\n').filter(l => /:\d+:\d+|^\s+\d+:\d+\s|\(\d+,\d+\)/.test(l)).length
  return isOk ? 0 : Math.max(1, located)
}

function tail(output: string): string {
  const lines = output.trim().split('\n')
  return lines.length <= MAX_CONTEXT_LINES
    ? lines.join('\n')
    : [...lines.slice(0, MAX_CONTEXT_LINES), `… ${lines.length - MAX_CONTEXT_LINES} more lines`].join('\n')
}

/**
 * Wraps one tool call: once an edit ran, checks the file and attaches what
 * the tools found to the result Claude reads. `run` is the rest of the chain.
 */
export async function autocheckCall(
  $: EngineInterface,
  e: ToolCallInput,
  run: () => Promise<ToolCallResult>,
): Promise<ToolCallResult> {
  const tool = String(e.tool)
  if (!WRITE_TOOLS.has(tool)) return run()
  const mode = await modeNow($)
  if (mode === 'off') return run()

  const result = await run()
  if (result.deny !== undefined || result.isError === true) return result
  const input = e as unknown as Record<string, unknown>
  const named = tool === 'NotebookEdit' ? input.notebook_path : input.file_path
  if (typeof named !== 'string' || named === '') return result
  if (projectRoot === '') projectRoot = await $.session.root()
  const file = named.startsWith('/') ? named : `${await $.session.cwd()}/${named}`
  if (!file.startsWith(`${projectRoot}/`)) return result // only the project's own files

  const steps = await stepsFor($, file, mode)
  if (steps.length === 0) return result

  const startedAt = await $.clock.now()
  await update($, autocheckAtom, state => ({ ...state, isRunning: true }))
  const done: HelmCheckStep[] = []
  const reports: string[] = []
  let isReformatted = false
  try {
    for (const step of steps) {
      const before = step.kind === 'format' ? await $.fs.read(file).catch(() => '') : ''
      let output = ''
      let isOk = false
      let isTimedOut = false
      try {
        const ran = await $.process.run(step.argv, { cwd: projectRoot, timeoutMs: TIMEOUT[step.kind] })
        output = `${ran.stdout}\n${ran.stderr}`.trim()
        isOk = ran.exitCode === 0
      } catch {
        isTimedOut = true
      }
      if (isTimedOut) {
        done.push({ name: step.name, isOk: true, problems: 0, isTimedOut: true })
        continue
      }
      if (step.kind === 'format' && isOk) isReformatted = (await $.fs.read(file).catch(() => before)) !== before
      const problems = problemsIn(output, isOk)
      done.push({ name: step.name, isOk, problems })
      if (!isOk) reports.push(`${step.name} (${step.kind}):\n${tail(output) || `exited with an error`}`)
    }
  } finally {
    const ms = (await $.clock.now()) - startedAt
    const problems = done.reduce((n, s) => n + s.problems, 0)
    const isOk = reports.length === 0
    await update($, autocheckAtom, state => ({ ...state, isRunning: false, last: { isOk, problems, at: startedAt } }))
    await quietly(() =>
      update($, memberOf(checksFamily, { requestId: e.tool_use_id }), () => ({ steps: done, ms, isSent: !isOk })),
    )
  }

  const rel = relative(file, projectRoot)
  const notes: string[] = []
  if (reports.length > 0) {
    notes.push(`helm autocheck (${mode}) found problems after this edit of ${rel}:\n\n${reports.join('\n\n')}\n\nFix these before moving on.`)
  }
  if (isReformatted) notes.push(`helm autocheck: the formatter rewrote ${rel}. Read it again before your next edit to it.`)
  return notes.length === 0 ? result : { ...result, context: [...(result.context ?? []), ...notes] }
}

/** /autocheck: show, or set this session's mode, or the project default. */
export async function runAutocheck($: EngineInterface, args: string): Promise<string> {
  const [first = '', second = ''] = args.trim().toLowerCase().split(/\s+/)
  if (projectRoot === '') projectRoot = await $.session.root()
  await loadConfig($)
  const projectDefault = isMode(config.autocheck) ? config.autocheck : 'off'
  await update($, autocheckAtom, state => ({ ...state, projectDefault }))

  if (first === 'default') {
    if (!isMode(second)) return 'Use /autocheck default off|fast|full.'
    const next: HelmProjectConfig = { ...config, autocheck: second }
    await $.fs.write(`${projectRoot}/${CONFIG_FILE}`, `${JSON.stringify(next, null, 2)}\n`)
    config = next
    await update($, autocheckAtom, state => ({ ...state, projectDefault: second, override: undefined }))
    return `${GLYPH.mark} autocheck ${second} is now this project's default (${CONFIG_FILE}).`
  }
  if (first === 'reset') {
    await update($, autocheckAtom, state => ({ ...state, override: undefined }))
    return `${GLYPH.mark} autocheck back to the project default: ${projectDefault}.`
  }
  if (first === 'on' || isMode(first)) {
    const mode: HelmCheckMode = first === 'on' ? (projectDefault === 'full' ? 'full' : 'fast') : (first as HelmCheckMode)
    await update($, autocheckAtom, state => ({ ...state, override: mode }))
    return [`${GLYPH.mark} autocheck ${mode} for this session`, `  project default: ${projectDefault} (${CONFIG_FILE})`, ...(await toolLines($, mode))].join('\n')
  }

  const state = await read($, autocheckAtom)
  const mode = state.override ?? state.projectDefault
  return [
    `${GLYPH.mark} autocheck ${mode}${state.override !== undefined ? ' (this session)' : ''}`,
    `  project default: ${projectDefault} (${CONFIG_FILE})`,
    ...(await toolLines($, mode === 'off' ? 'full' : mode)),
    '',
    '/autocheck on | off | fast | full     this session only',
    '/autocheck default off | fast | full  saved in the project',
    '/autocheck reset                      back to the project default',
  ].join('\n')
}

async function toolLines($: EngineInterface, mode: HelmCheckMode): Promise<string[]> {
  const samples = ['src/x.ts', 'x.py', 'x.go', 'x.rs', 'x.sh'].map(s => `${projectRoot}/${s}`)
  const lines: string[] = []
  const seen = new Set<string>()
  for (const sample of samples) {
    for (const step of await stepsFor($, sample, mode)) {
      const shown = step.argv.map(a => (a === sample ? '{file}' : relative(a, projectRoot))).join(' ')
      if (seen.has(shown)) continue
      seen.add(shown)
      lines.push(`  ${step.kind.padEnd(7)}${shown}${step.kind === 'types' ? '   (full only)' : ''}`)
    }
  }
  return lines.length > 0 ? lines : ['  no formatter or linter found in this project']
}

export function autocheck(on: On): void {
  // The line under an edit's row: what autocheck ran and what it found.
  // Other rows pass straight through, reading no state.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if (!WRITE_TOOLS.has(e.props.tool)) return next(e)
    const check = await read($, memberOf(checksFamily, e))
    if (check === null) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {await next(e)}
        <Box paddingLeft={4}>
          <Text dimColor>{GLYPH.sub} </Text>
          {check.steps.map(step => (
            <Text key={step.name}>
              <Text color={step.isTimedOut ? undefined : step.isOk ? COLOR.run : COLOR.bad} dimColor={step.isTimedOut}>
                {step.isTimedOut ? '–' : step.isOk ? GLYPH.ok : GLYPH.bad}
              </Text>{' '}
              {step.name}
              {!step.isOk && step.problems > 0 ? <Text color={COLOR.bad}> {step.problems}</Text> : ''}
              {'  '}
            </Text>
          ))}
          <Text dimColor>
            {(check.ms / 1000).toFixed(1)}s{check.isSent ? ` ${GLYPH.sep} sent to Claude` : ''}
          </Text>
        </Box>
      </Box>
    )
  })
}
