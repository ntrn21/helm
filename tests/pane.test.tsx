import { expect, mock, test } from 'claude-code/testing'

const PANE = {
  plugin: 'helm',
  component: 'Pane',
  requestId: 'helm-agents',
  props: {
    title: 'Agents',
    isFocused: false,
    bodyColumns: 44,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop'] as const

function spawnArgs(args: { prompt: string; description: string; subagentType: string }) {
  // The engine fills the rest of AgentSpawnInput for a plugin's own spawn.
  return args as never
}

test('an agent shows its task, the files it touched, and a stop button', async ($, on) => {
  const stopped: string[] = []
  const clock = mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'helm' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.spawn', () => ({ model: 'claude-test', agentId: 'a1' }))
  on('tool.call', (_, e) => {
    if (String(e.tool) === 'TaskStop') stopped.push(String((e as unknown as { task_id: string }).task_id))
    return { result: {} }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.agent.spawn(spawnArgs({ prompt: 'Look at auth', description: 'Explore auth flow', subagentType: 'Explore' }))
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/auth/session.ts', agentId: 'a1' })
  await $.tool.call({ tool: 'Read', file_path: '/repo/src/auth/jwt.ts', agentId: 'a1' })

  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /1 running/ })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'view:a1' })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /session\.ts · jwt\.ts/ })).toBeDefined()
    await ui.unmount()
  }

  // The time ticks on while the agent runs.
  await clock.advance(65_000)
  const timed = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await timed.find({ type: 'Text', text: /^1m 05s$/ })).toBeDefined()
  await timed.unmount()

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'stop:a1' })
  expect(stopped).toEqual(['a1'])
  expect(await ui.find({ type: 'Text', text: /No agents running/ })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'done' })).toBeDefined()
  await ui.unmount()
})

test('a guard refusal marks the agent blocked', async ($, on) => {
  mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  on('agent.list', () => ({ value: [] }))
  on('ui.panes', () => ({ value: [] }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('agent.spawn', () => ({ model: 'claude-test', agentId: 'a2' }))
  on('tool.call', () => ({ result: {} }))
  on('ui.toast', () => ({ value: undefined }))

  await $.agent.spawn(spawnArgs({ prompt: 'Clean up', description: 'Refactor billing', subagentType: 'general-purpose' }))
  const result = await $.tool.call({ tool: 'Edit', file_path: '/repo/.env', old_string: 'a', new_string: 'b', agentId: 'a2' })
  expect(result.deny).toBeDefined()

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /1 blocked/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^blocked$/ })).toBeDefined()
  await ui.unmount()
})

test('the pane is calm with no agents', async ($, on) => {
  mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: /No agents running/ })).toBeDefined()
    await ui.unmount()
  }
})
