import { describe, expect, test } from 'claude-code/testing'

import { checkCall, checkCommand, findKey, isEnvFile, mask } from '../hooks/guard'

describe('risky commands', () => {
  const blocked = [
    'rm -rf build',
    'rm -fr ./dist',
    'rm -r -f node_modules',
    'rm --recursive --force tmp',
    'sudo rm -Rf /var/tmp/x',
    'cd app && rm -rf .next',
    'find . -name "*.log" | xargs rm -rf',
    'git push --force',
    'git push -f origin main',
    'git push origin +main',
    'git -C repo push --force origin dev',
    'echo KEY=1 > .env',
    'echo KEY=1 >> config/.env.local',
    'cat <<EOF > .env.production\nA=1\nEOF',
    "sed -i '' 's/a/b/' .env",
    'cp .env.example .env',
    'mv tmp .env.local',
    'rm .env',
    'tee -a .env < x',
  ]
  for (const command of blocked) {
    test(`blocks: ${command.split('\n')[0]}`, () => {
      expect(checkCommand(command)).toBeDefined()
    })
  }

  const allowed = [
    'rm -r build',
    'rm -f a.txt',
    'rm file.txt',
    'grep -rf patterns.txt src',
    'git push',
    'git push -u origin main',
    'git push --force-with-lease',
    'git push --force-with-lease origin feat',
    'cat .env',
    'cp .env.example .env.sample',
    'echo hi > .env.example',
    'pnpm test 2>&1 | tail',
    'ls > /dev/null',
    'direnv allow .envrc',
  ]
  for (const command of allowed) {
    test(`allows: ${command}`, () => {
      expect(checkCommand(command)).toBeUndefined()
    })
  }
})

describe('.env files', () => {
  test('protects .env and its variants, not templates', () => {
    expect(isEnvFile('.env')).toBe(true)
    expect(isEnvFile('/a/b/.env.local')).toBe(true)
    expect(isEnvFile('apps/web/.env.production')).toBe(true)
    expect(isEnvFile('.env.example')).toBe(false)
    expect(isEnvFile('.env.sample')).toBe(false)
    expect(isEnvFile('.envrc')).toBe(false)
    expect(isEnvFile('src/env.ts')).toBe(false)
  })

  test('refuses Edit and Write on .env', () => {
    expect(checkCall('Edit', { file_path: '/p/.env', old_string: 'a', new_string: 'b' })).toBeDefined()
    expect(checkCall('Write', { file_path: '/p/.env.local', content: 'A=1' })).toBeDefined()
    expect(checkCall('Write', { file_path: '/p/.env.example', content: 'A=' })).toBeUndefined()
    expect(checkCall('Read', { file_path: '/p/.env' })).toBeUndefined()
  })
})

describe('key scan', () => {
  const openai = `sk-proj-${'Ab3'.repeat(20)}`
  const anthropic = `sk-ant-api03-${'x9Y'.repeat(15)}`

  test('finds known key formats and their line', () => {
    expect(findKey(`const a = 1\nconst k = "${openai}"`)).toEqual({
      name: 'an OpenAI key',
      masked: mask(openai),
      line: 2,
    })
    expect(findKey(anthropic)?.name).toBe('an Anthropic key')
    expect(findKey('AKIAIOSFODNN7EXAMPLE')?.name).toBe('an AWS access key')
    expect(findKey(`ghp_${'a'.repeat(36)}`)?.name).toBe('a GitHub token')
    expect(findKey('-----BEGIN RSA PRIVATE KEY-----')?.name).toBe('a private key')
  })

  test('leaves ordinary text alone', () => {
    expect(findKey('const task = "risk-assessment-for-the-quarterly-report"')).toBeUndefined()
    expect(findKey('OPENAI_API_KEY=process.env.OPENAI_API_KEY')).toBeUndefined()
    expect(findKey('sk-your-key-here')).toBeUndefined()
  })

  test('masks to a hint, never the key', () => {
    expect(mask(openai)).toBe(`sk-…${openai.slice(-4)}`)
    expect(mask(openai).length).toBeLessThan(12)
  })

  test('refuses a write that carries a key, and says where', () => {
    const finding = checkCall('Write', { file_path: '/p/src/config.ts', content: `x\nexport const KEY = "${openai}"` })
    expect(finding?.toast).toContain('config.ts')
    expect(finding?.toast).toContain('line 2')
    expect(finding?.why).not.toContain(openai)
    expect(checkCall('Edit', { file_path: '/p/a.ts', old_string: 'x', new_string: anthropic })).toBeDefined()
    expect(checkCall('Bash', { command: `echo ${anthropic} > key.txt` })).toBeDefined()
  })
})

test('the guard refuses through the hook, with a toast', async ($, on) => {
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('tool.call', () => ({ result: {} }))

  const refused = await $.tool.call({ tool: 'Bash', command: 'rm -rf build' })
  expect(refused.deny).toContain('rm -rf')
  expect(toasts[0]).toContain('guard')

  const allowed = await $.tool.call({ tool: 'Bash', command: 'ls' })
  expect(allowed.deny).toBeUndefined()
})

test('with the guard off, the call goes through', async ($, on) => {
  on('state.get', (_, e, next) =>
    e.key === 'features' ? { value: { value: { agents: true, notify: true, guard: false }, version: 1 } } : next(e),
  )
  on('tool.call', () => ({ result: {} }))
  const result = await $.tool.call({ tool: 'Bash', command: 'rm -rf build' })
  expect(result.deny).toBeUndefined()
})
