import { expect, mock, test } from 'claude-code/testing'

const BAND = {
  plugin: 'helm',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 3,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 3 },
    view: {},
  },
} as const

test('the band shows helm, the guard and the agents hotkey', async ($, on) => {
  mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ type: 'Text', text: /helm/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /^on$/ })).toBeDefined()
    expect(await ui.find({ type: 'Button', key: 'agents' })).toBeDefined()
    await ui.unmount()
  }
})

test('/helm guard off is shown on the band', async ($, on) => {
  mock.clock(on, { now: 1_000_000 })
  mock.store(on)
  on('command.register', () => ({ value: { command: 'helm' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('agent.list', () => ({ value: [] }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ran = await $.command.run({ command: 'helm', args: 'guard off' } as never)
  expect(ran.text).toContain('guard off')

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /^off$/ })).toBeDefined()
  await ui.unmount()
})
