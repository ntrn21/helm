import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const BAND = {
  plugin: 'helm',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 3,
    bodyColumns: 140,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const

type Ran = { exitCode: number; stdout?: string }

/** The machine beneath helm, in memory; `run` answers each process by its argv. */
function world(on: On, files: Record<string, string>, run: (argv: readonly string[]) => Ran = () => ({ exitCode: 0 })) {
  const mem = new Map(Object.entries(files))
  const ran: string[][] = []
  const clock = mock.clock(on, { now: Date.UTC(2026, 10, 30, 12) })
  mock.store(on)
  on('fs.exists', (_, e) => ({ value: mem.has(e.path) }))
  on('fs.stat', (_, e) => ({ value: { kind: 'file', size: (mem.get(e.path) ?? '').length, mtimeMs: 0, isLink: false } }))
  on('fs.read', (_, e) => ({ value: mem.get(e.path) ?? '' }))
  on('fs.write', (_, e) => {
    mem.set(e.path, e.text)
    return { value: undefined }
  })
  on('env.get', () => ({ value: '/home/t' }))
  on('session.id', () => ({ value: 's1' }))
  on('session.root', () => ({ value: '/repo' }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => {
    ran.push([...e.argv])
    const answer = run(e.argv)
    return {
      value: { exitCode: answer.exitCode, stdout: answer.stdout ?? '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  on('ui.toast', () => ({ value: undefined }))
  let lastUse = ''
  on('tool.call', (_, e) => {
    lastUse = e.tool_use_id
    const input = e as unknown as Record<string, string>
    if (String(e.tool) === 'Edit') {
      const path = input.file_path ?? ''
      mem.set(path, (mem.get(path) ?? '').replace(input.old_string ?? '', input.new_string ?? ''))
    }
    return { result: {} }
  })
  return { mem, ran, clock, use: () => lastUse }
}

const JS_PROJECT = {
  '/repo/src/a.ts': 'const a = 1\n',
  '/repo/node_modules/.bin/prettier': '',
  '/repo/node_modules/.bin/eslint': '',
}

const edit = { tool: 'Edit', file_path: '/repo/src/a.ts', old_string: '1', new_string: '2' } as const

test('autocheck off runs nothing and sends nothing', async ($, on) => {
  const w = world(on, JS_PROJECT)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const result = await $.tool.call(edit)
  expect(result.context ?? []).toEqual([])
  expect(w.ran.some(argv => argv.some(a => a.includes('eslint') || a.includes('prettier')))).toBe(false)
})

test('autocheck fast formats, lints, and hands the problems to Claude', async ($, on) => {
  const w = world(on, JS_PROJECT, argv =>
    (argv[0] ?? '').endsWith('eslint')
      ? { exitCode: 1, stdout: "/repo/src/a.ts\n  1:7  error  'a' is assigned a value but never used  no-unused-vars" }
      : { exitCode: 0 },
  )
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const set = await $.command.run({ command: 'autocheck', args: 'fast' } as never)
  expect(set.text).toContain('autocheck fast for this session')

  const result = await $.tool.call(edit)
  expect(w.ran.some(argv => (argv[0] ?? '').endsWith('prettier'))).toBe(true)
  expect(w.ran.some(argv => (argv[0] ?? '').endsWith('eslint'))).toBe(true)
  expect((result.context ?? []).join('\n')).toContain('no-unused-vars')

  for (const surface of ['terminal', 'desktop'] as const) {
    const row = await $.ui.mount({
      plugin: 'helm',
      component: 'ToolUse',
      requestId: w.use(),
      surface,
      props: { tool: 'Edit', input: {}, isRunning: false, isErrored: false, isInterrupted: false },
    } as never)
    expect(await row.find({ type: 'Text', text: /eslint/ })).toBeDefined()
    expect(await row.find({ type: 'Text', text: /sent to Claude/ })).toBeDefined()
    await row.unmount()

    const band = await $.ui.mount({ ...BAND, surface })
    expect(await band.find({ type: 'Text', text: /check fast/ })).toBeDefined()
    expect(await band.find({ type: 'Text', text: /✕ 1/ })).toBeDefined()
    await band.unmount()
  }

  await $.command.run({ command: 'autocheck', args: 'off' } as never)
  const before = w.ran.length
  const quiet = await $.tool.call(edit)
  expect(w.ran.length).toBe(before)
  expect(quiet.context ?? []).toEqual([])
})

test('/autocheck default saves the project default in .claude/helm.json', async ($, on) => {
  const w = world(on, JS_PROJECT)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const saved = await $.command.run({ command: 'autocheck', args: 'default full' } as never)
  expect(saved.text).toContain("full is now this project's default")
  expect(JSON.parse(w.mem.get('/repo/.claude/helm.json') ?? '{}')).toEqual({ autocheck: 'full' })
})

test('the time log counts active minutes per project', async ($, on) => {
  const w = world(on, {})
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await w.clock.advance(3 * 60_000)
  const report = await $.command.run({ command: 'helm', args: 'time' } as never)
  expect(report.text).toContain('▌repo')
  expect(report.text).toContain('0h 03m')
  // Idle for longer than 5 minutes: no more minutes.
  await w.clock.advance(20 * 60_000)
  const later = await $.command.run({ command: 'helm', args: 'time' } as never)
  expect(later.text).toContain('0h 05m')
})

test('/todo adds, completes and lists tasks in TODO.md', async ($, on) => {
  const w = world(on, {})
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await $.command.run({ command: 'todo', args: 'add refresh token rotation' } as never)
  await $.command.run({ command: 'todo', args: 'add migration rollback test' } as never)
  const done = await $.command.run({ command: 'todo', args: 'done 1' } as never)
  expect(done.text).toContain('1 open')
  expect(done.text).toContain('1 [✓] refresh token rotation')
  expect(w.mem.get('/repo/TODO.md')).toBe('# TODO\n\n- [x] refresh token rotation\n- [ ] migration rollback test\n')
  const removed = await $.command.run({ command: 'todo', args: 'rm 2' } as never)
  expect(removed.text).toContain('0 open')
})
