import { expect, mock, test } from 'claude-code/testing'

const pane = (requestId: string, title: string) =>
  ({
    plugin: 'helm',
    component: 'Pane',
    requestId,
    props: { title, isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
  }) as const

const BAND = {
  plugin: 'helm',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 3,
    bodyColumns: 120,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop'] as const

type On = import('claude-code').On

/** The machine beneath helm, in memory: files, home, session, processes. */
function world(on: On, files: Record<string, string>, root = '/repo') {
  const mem = new Map(Object.entries(files))
  mock.clock(on, { now: 1_000_000 })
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
  on('session.root', () => ({ value: root }))
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_, e) => {
    if (e.argv[0] === 'mv' && e.argv[1] !== undefined) mem.delete(e.argv[1])
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('command.register', () => ({ value: { command: 'helm' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('classic.PermissionRequest', () => ({}))
  return Object.assign(mem, { toasts })
}

/** Stands for the engine running Edit and Write against the in-memory files. */
function editsRun(on: On, mem: Map<string, string>) {
  on('tool.call', (_, e) => {
    const input = e as unknown as Record<string, string>
    const path = input.file_path ?? ''
    if (String(e.tool) === 'Write') mem.set(path, input.content ?? '')
    if (String(e.tool) === 'Edit') mem.set(path, (mem.get(path) ?? '').replace(input.old_string ?? '', input.new_string ?? ''))
    return { result: {} }
  })
}

test('the files pane lists edits, shows a diff, and rolls back', async ($, on) => {
  const mem = world(on, { '/repo/src/a.ts': 'one\ntwo\nthree\n' })
  editsRun(on, mem)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })

  await $.tool.call({ tool: 'Edit', file_path: '/repo/src/a.ts', old_string: 'two', new_string: 'TWO\nextra' })
  await $.tool.call({ tool: 'Write', file_path: '/repo/src/new.ts', content: 'x\ny\n' })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...pane('helm-files', 'Files'), surface })
    expect(await ui.find({ type: 'Text', text: /2 changed · \+4 −1/ })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'file:/repo/src/a.ts' })).toBeDefined()
    await ui.press({ key: 'file:/repo/src/a.ts' })
    expect(await ui.find({ type: 'Code' })).toBeDefined()
    await ui.press({ key: 'file:/repo/src/a.ts' })
    await ui.unmount()
  }

  const saved = await $.command.run({ command: 'helm', args: 'checkpoint' } as never)
  expect(saved.text).toContain('cp1 (2 files)')

  await $.tool.call({ tool: 'Edit', file_path: '/repo/src/a.ts', old_string: 'three', new_string: 'THREE' })
  expect(mem.get('/repo/src/a.ts')).toBe('one\nTWO\nextra\nTHREE\n')

  const back = await $.command.run({ command: 'helm', args: 'rollback cp1' } as never)
  expect(back.text).toContain('Rolled back 2 files to cp1')
  expect(mem.get('/repo/src/a.ts')).toBe('one\nTWO\nextra\nthree\n')

  await $.command.run({ command: 'helm', args: 'rollback start' } as never)
  expect(mem.get('/repo/src/a.ts')).toBe('one\ntwo\nthree\n')
  expect(mem.has('/repo/src/new.ts')).toBe(false)

  const ui = await $.ui.mount({ ...pane('helm-files', 'Files'), surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /No files changed yet/ })).toBeDefined()
  await ui.unmount()
})

test('a refused edit is not listed and copies nothing', async ($, on) => {
  const mem = world(on, { '/repo/.env': 'A=1\n' })
  editsRun(on, mem)
  const result = await $.tool.call({ tool: 'Edit', file_path: '/repo/.env', old_string: 'A=1', new_string: 'A=2' })
  expect(result.deny).toBeDefined()
  expect([...mem.keys()].some(k => k.includes('/.claude/helm/snapshots/'))).toBe(false)
  const ui = await $.ui.mount({ ...pane('helm-files', 'Files'), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /No files changed yet/ })).toBeDefined()
  await ui.unmount()
})

test('the queue mirrors a waiting request until its call ends', async ($, on) => {
  world(on, {})
  let reached: () => void = () => undefined
  const isReached = new Promise<void>(resolve => {
    reached = resolve
  })
  let open: () => void = () => undefined
  const gate = new Promise<void>(resolve => {
    open = resolve
  })
  on('tool.call', async () => {
    reached()
    await gate
    return { result: {} }
  })

  const call = $.tool.call({ tool: 'Bash', command: 'pnpm test' })
  await isReached
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'pnpm test' } } as never)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...pane('helm-queue', 'Approvals'), surface })
      expect(await ui.find({ type: 'Text', text: /1 waiting/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /pnpm test/ })).toBeDefined()
    await ui.unmount()
  }
  const band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await band.find({ type: 'Text', text: /1 approval/ })).toBeDefined()
  await band.unmount()

  open()
  await call
  const ui = await $.ui.mount({ ...pane('helm-queue', 'Approvals'), surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Nothing waiting on you/ })).toBeDefined()
  await ui.unmount()
})

test('the status line shows the project, the context, and warns before compact', async ($, on) => {
  const { toasts } = world(on, {}, '/work/api-server')
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      rateLimits: [],
      context: {
        tokens: 170_000,
        window: 200_000,
        percent: 85,
        breakdown: { autoCompactThreshold: 180_000, isAutoCompactEnabled: true },
      },
    } as never,
  }))
  await $.session.start({ cwd: '/work/api-server', surface: 'terminal', isInteractive: true })
  expect(toasts.some(t => t.includes('auto-compact at 90%'))).toBe(true)

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Text', text: /▌api-server/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^85%$/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /compact at 90%/ })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'files' })).toBeDefined()
    await ui.unmount()
  }
})
