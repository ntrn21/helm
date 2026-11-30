// Time log: active minutes in Claude Code, per project and day, kept in
// helm's store across sessions. A minute counts while a turn runs or while
// the person acted in the last 5 minutes; longer gaps are idle.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Timer } from 'claude-code'

import { basename, isOn, quietly } from './look'

const todayAtom = atom({ plugin: 'helm', key: 'timeToday' } as const, 0)

const MINUTE = 60_000
const IDLE_MS = 5 * MINUTE
const KEEP_DAYS = 90
const PREFIX = 'time:'

let projectRoot = ''
let lastActivity = 0
let isTurnRunning = false
let minuteTimer: Timer | undefined

/** `2026-11-30`, in the machine's time zone. */
export function dayKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** `1h 42m`, `0h 25m`. */
export function hours(ms: number): string {
  const m = Math.round(ms / MINUTE)
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

type Day = Record<string, number>

async function dayOf($: EngineInterface, key: string): Promise<Day> {
  const stored = await $.store.get(key)
  return typeof stored === 'object' && stored !== null ? (stored as Day) : {}
}

/** Anything the person or Claude did: keeps the next minutes active. */
export async function noteActivity($: EngineInterface): Promise<void> {
  await quietly(async () => {
    lastActivity = await $.clock.now()
  })
}

export function noteTurn(isRunning: boolean): void {
  isTurnRunning = isRunning
}

async function minute($: EngineInterface): Promise<void> {
  if (!(await isOn($, 'time'))) return
  const now = await $.clock.now()
  if (!isTurnRunning && now - lastActivity > IDLE_MS) return
  const key = `${PREFIX}${dayKey(now)}`
  const day = await dayOf($, key)
  day[projectRoot] = (day[projectRoot] ?? 0) + MINUTE
  await $.store.set(key, day)
  await update($, todayAtom, () => day[projectRoot] ?? 0)
}

/** At session start: today's total, the minute clock, and days past 90 cleared. */
export async function timeOnStart($: EngineInterface): Promise<void> {
  await quietly(async () => {
    projectRoot = await $.session.root()
    const now = await $.clock.now()
    lastActivity = now
    const today = await dayOf($, `${PREFIX}${dayKey(now)}`)
    await update($, todayAtom, () => today[projectRoot] ?? 0)
    minuteTimer?.cancel()
    minuteTimer = $.clock.every(MINUTE, () => {
      void quietly(() => minute($))
    })
    const oldest = dayKey(now - KEEP_DAYS * 24 * 60 * MINUTE)
    for (const key of await $.store.keys()) {
      if (key.startsWith(PREFIX) && key.slice(PREFIX.length) < oldest) await $.store.delete(key)
    }
  })
}

export async function readTimeToday($: EngineInterface): Promise<number> {
  return read($, todayAtom)
}

type Totals = { today: number; week: number; month: number }

async function totals($: EngineInterface): Promise<Map<string, Totals>> {
  const now = await $.clock.now()
  const today = dayKey(now)
  const weekFrom = dayKey(now - 6 * 24 * 60 * MINUTE)
  const monthFrom = dayKey(now - 29 * 24 * 60 * MINUTE)
  const byProject = new Map<string, Totals>()
  for (const key of await $.store.keys()) {
    if (!key.startsWith(PREFIX)) continue
    const day = key.slice(PREFIX.length)
    if (day < monthFrom) continue
    for (const [project, ms] of Object.entries(await dayOf($, key))) {
      const t = byProject.get(project) ?? { today: 0, week: 0, month: 0 }
      t.month += ms
      if (day >= weekFrom) t.week += ms
      if (day === today) t.today += ms
      byProject.set(project, t)
    }
  }
  return byProject
}

/** The table /helm time prints. */
export async function timeReport($: EngineInterface): Promise<string> {
  const rows = [...(await totals($)).entries()].sort((a, b) => b[1].month - a[1].month)
  if (rows.length === 0) return 'No time logged yet. helm counts active minutes from now on.'
  const width = Math.min(28, Math.max(...rows.map(([p]) => basename(p).length)) + 2)
  const cell = (ms: number) => (ms === 0 ? '—' : hours(ms)).padStart(8)
  const lines = [
    `${'project'.padEnd(width)}${'today'.padStart(8)}${'7 days'.padStart(9)}${'30 days'.padStart(9)}`,
    ...rows.map(([p, t]) => `${`▌${basename(p)}`.padEnd(width)}${cell(t.today)} ${cell(t.week)} ${cell(t.month)}`),
    '',
    'Active time: counted while you or Claude act; gaps over 5 min do not count.',
    '/helm time csv exports every day logged.',
  ]
  return lines.join('\n')
}

/** Writes every logged day to ~/.claude/helm/time.csv. */
export async function timeCsv($: EngineInterface): Promise<string> {
  const lines = ['date,project,minutes']
  const keys = (await $.store.keys()).filter(k => k.startsWith(PREFIX)).sort()
  for (const key of keys) {
    for (const [project, ms] of Object.entries(await dayOf($, key))) {
      lines.push(`${key.slice(PREFIX.length)},"${project.replaceAll('"', '""')}",${Math.round(ms / MINUTE)}`)
    }
  }
  const path = `${(await $.env.get('HOME')) ?? '/tmp'}/.claude/helm/time.csv`
  await $.fs.write(path, `${lines.join('\n')}\n`)
  return `${lines.length - 1} rows written to ${path}`
}
