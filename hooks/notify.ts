// Done notifications: a macOS banner and sound when a long task finishes or
// Claude needs the person. Uses osascript and afplay, so it works in the
// terminal and in the desktop app alike.
import type { EngineInterface } from 'claude-code'

import { describeCall, readAgents } from './agents'
import { GLYPH, ago, basename, cut, isOn, quietly } from './look'

/** A turn or agent that runs at least this long notifies when it ends. */
export const LONG_MS = 60_000
/** Approval prompts closer together than this share one notification. */
const QUIET_MS = 5_000

export const SOUND = { done: 'Glass', ask: 'Ping' } as const

let mainPrompt = ''
let isMainRunning = false
let lastAskAt = 0

/** Shows a macOS notification and plays its sound; never waits on either. */
export async function notify(
  $: EngineInterface,
  text: string,
  sound: (typeof SOUND)[keyof typeof SOUND],
): Promise<void> {
  const project = basename(await $.session.cwd())
  const title = `Claude Code ${GLYPH.sep} ${project}`
  // The text travels as an argument, never inside the script, so no quote
  // in a prompt can change what osascript runs.
  void $.process
    .run(
      [
        'osascript',
        '-e',
        'on run argv',
        '-e',
        'display notification (item 1 of argv) with title (item 2 of argv)',
        '-e',
        'end run',
        text,
        title,
      ],
      { timeoutMs: 5000 },
    )
    .catch(() => undefined)
  void $.process.run(['afplay', `/System/Library/Sounds/${sound}.aiff`], { timeoutMs: 5000 }).catch(() => undefined)
}

/** Claude is waiting on the person: a permission prompt or a question. */
export async function askNotify($: EngineInterface, text: string): Promise<void> {
  await quietly(async () => {
    if (!(await isOn($, 'notify'))) return
    const now = await $.clock.now()
    if (now - lastAskAt < QUIET_MS) return
    lastAskAt = now
    await notify($, text, SOUND.ask)
  })
}

/** A permission prompt is about to show for this call. */
export async function permissionNotify($: EngineInterface, toolName: string, toolInput: unknown): Promise<void> {
  const input = (typeof toolInput === 'object' && toolInput !== null ? toolInput : {}) as Record<string, unknown>
  const detail = describeCall(toolName, input)
  await askNotify($, `Needs your OK: ${toolName}${detail ? ` ${detail}` : ''}`)
}

/** A turn ended: notify when it was long and finished on its own. */
export async function turnNotify(
  $: EngineInterface,
  e: { agentId?: string; durationMs: number; isAborted: boolean; reason: string },
): Promise<void> {
  if (e.agentId === undefined) isMainRunning = false
  await quietly(async () => {
    const isFinished = !e.isAborted && e.reason !== 'refusal'
    if (!isFinished || e.durationMs < LONG_MS || !(await isOn($, 'notify'))) return
    if (e.agentId === undefined) {
      const what = mainPrompt.trim() === '' ? 'your task' : cut(mainPrompt, 60)
      await notify($, `Done: ${what} (${ago(e.durationMs)})`, SOUND.done)
    } else if (!isMainRunning) {
      // A background agent that ends while the main turn runs is told by
      // the turn's own notification; one that ends while idle tells itself.
      const agent = (await readAgents($)).find(a => a.id === e.agentId)
      const what = agent ? cut(agent.description, 60) : 'an agent'
      await notify($, `Agent done: ${what} (${ago(e.durationMs)})`, SOUND.done)
    }
  })
}

/** A turn started: remember the main turn's prompt for its notification. */
export function noteTurnStart(e: { agentId?: string; text: string }): void {
  if (e.agentId === undefined) {
    mainPrompt = e.text
    isMainRunning = true
  }
}
