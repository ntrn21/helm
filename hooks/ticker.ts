// One clock for everything that shows elapsed time or pulses. It runs only
// while some part holds it (an agent running, a request waiting), so an idle
// session pays nothing.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Timer } from 'claude-code'

import { agentsTick } from './agents'
import { quietly } from './look'
import { queueTick } from './queue'

const tickAtom = atom({ plugin: 'helm', key: 'tick' } as const, 0)

let timer: Timer | undefined
const holds = new Set<string>()

/** Keeps the clock running for `reason` until released. */
export function hold($: EngineInterface, reason: string): void {
  holds.add(reason)
  if (timer !== undefined) return
  timer = $.clock.every(1000, () => {
    void quietly(() => tick($))
  })
}

export function release(reason: string): void {
  holds.delete(reason)
  if (holds.size > 0) return
  timer?.cancel()
  timer = undefined
}

async function tick($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  await quietly(() => agentsTick($))
  await quietly(() => queueTick($, now))
  await update($, tickAtom, () => now)
}

/** Redraws everything that reads the clock, now. */
export async function stamp($: EngineInterface): Promise<number> {
  const now = await $.clock.now()
  await update($, tickAtom, () => now)
  return now
}

/** The last tick's clock reading; a draw that calls this redraws on every tick. */
export async function readTick($: EngineInterface): Promise<number> {
  return read($, tickAtom)
}
