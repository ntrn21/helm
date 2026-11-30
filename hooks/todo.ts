// /todo: the project's task list, TODO.md in the project root, as a
// markdown checklist (`- [ ] task`, `- [x] task`). Show, add, done, undo
// and rm happen here with no model call; `sync` asks Claude to update it.
import type { EngineInterface } from 'claude-code'

import { GLYPH, isOn } from './look'

const FILE = 'TODO.md'
const TASK = /^(\s*[-*] \[)( |x|X)(\] )(.*)$/

type Task = { line: number; isDone: boolean; text: string }

export function parseTodo(text: string): { lines: string[]; tasks: Task[] } {
  const lines = text.split('\n')
  const tasks: Task[] = []
  lines.forEach((line, i) => {
    const match = TASK.exec(line)
    if (match) tasks.push({ line: i, isDone: match[2] !== ' ', text: match[4] ?? '' })
  })
  return { lines, tasks }
}

export function showTodo(text: string): string {
  const { tasks } = parseTodo(text)
  if (tasks.length === 0) return `${FILE} has no tasks yet. Add one with /todo add <task>.`
  const open = tasks.filter(t => !t.isDone).length
  const pad = String(tasks.length).length
  return [
    `${FILE} ${GLYPH.sep} ${open} open`,
    ...tasks.map((t, i) => `${String(i + 1).padStart(pad)} [${t.isDone ? GLYPH.ok : ' '}] ${t.text}`),
    '',
    '/todo add <task> · done N · undo N · rm N · sync',
  ].join('\n')
}

async function rootOf($: EngineInterface): Promise<string> {
  return $.session.root()
}

export async function runTodo($: EngineInterface, args: string): Promise<string> {
  if (!(await isOn($, 'todo'))) return '/todo is off. Turn it on with /helm todo on.'
  const path = `${await rootOf($)}/${FILE}`
  const exists = await $.fs.exists(path)
  const text = exists ? await $.fs.read(path) : ''
  const trimmed = args.trim()
  const [verb = '', ...rest] = trimmed.split(/\s+/)
  const word = verb.toLowerCase()
  const value = trimmed.slice(verb.length).trim()

  if (word === '' || word === 'list' || word === 'show') {
    return exists ? showTodo(text) : `No ${FILE} yet. Add the first task with /todo add <task>.`
  }

  if (word === 'add') {
    if (value === '') return 'Use /todo add <task>.'
    const base = exists ? text : '# TODO\n\n'
    const next = `${base}${base.endsWith('\n') || base === '' ? '' : '\n'}- [ ] ${value}\n`
    await $.fs.write(path, next)
    return showTodo(next)
  }

  if (word === 'sync') {
    void $.prompt.submit({
      text: `Update ${FILE} in the project root (create it if missing): mark tasks this session finished as done ("- [x]"), add follow-up tasks you know of as "- [ ] ..." lines, and keep every other line as it is. Then show the list.`,
    } as never)
    return `Asked Claude to sync ${FILE}.`
  }

  if (word === 'done' || word === 'undo' || word === 'rm') {
    const n = Number(rest[0])
    const { lines, tasks } = parseTodo(text)
    const task = Number.isInteger(n) ? tasks[n - 1] : undefined
    if (task === undefined) return `No task ${rest[0] ?? ''}. /todo lists them with their numbers.`
    if (word === 'rm') {
      lines.splice(task.line, 1)
    } else {
      lines[task.line] = (lines[task.line] ?? '').replace(TASK, (_, a: string, _b: string, c: string, d: string) =>
        `${a}${word === 'done' ? 'x' : ' '}${c}${d}`,
      )
    }
    const next = lines.join('\n')
    await $.fs.write(path, next)
    return showTodo(next)
  }

  return 'Use /todo, /todo add <task>, /todo done N, /todo undo N, /todo rm N, or /todo sync.'
}
