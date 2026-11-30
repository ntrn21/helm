// helm's one look and its shared state. Every feature draws with these, so
// the panes, band, toasts and notifications read as one product.
import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { HelmFeatures } from '../types'

/** One accent, three status colours. Nothing else is coloured. */
export const COLOR = {
  accent: '#a78bfa',
  run: '#4ade80',
  wait: '#fbbf24',
  bad: '#f87171',
} as const

/** The only glyphs helm draws. */
export const GLYPH = {
  mark: '◆',
  dot: '●',
  ok: '✓',
  bad: '✕',
  open: '▾',
  shut: '▸',
  sub: '↳',
  sep: '·',
} as const

export const NAME = 'helm'

// The state library's calls name an atom declared in their own file (the
// validator reads them there), so each file declares the atoms it reads or
// writes and exports functions for the rest.
export const DEFAULT_FEATURES: HelmFeatures = {
  agents: true,
  notify: true,
  guard: true,
  files: true,
  queue: true,
  statusline: true,
  time: true,
  todo: true,
}
const featuresAtom = atom({ plugin: 'helm', key: 'features' } as const, DEFAULT_FEATURES)

/** The switches as they stand; a draw that calls this redraws when they change. */
export async function readFeatures($: EngineInterface): Promise<HelmFeatures> {
  return { ...DEFAULT_FEATURES, ...(await read($, featuresAtom)) }
}

/** A feature's switch as it stands; on when nothing was stored. */
export async function isOn($: EngineInterface, feature: keyof HelmFeatures): Promise<boolean> {
  const features = await read($, featuresAtom)
  return features[feature] !== false
}

/** Restores the switches stored by an earlier session. */
export async function loadFeatures($: EngineInterface): Promise<void> {
  const stored = await $.store.get('features')
  if (typeof stored === 'object' && stored !== null) {
    await update($, featuresAtom, () => ({ ...DEFAULT_FEATURES, ...(stored as Partial<HelmFeatures>) }))
  }
}

/** Flips a feature, here and in the store, so the choice outlives the session. */
export async function setFeature(
  $: EngineInterface,
  feature: keyof HelmFeatures,
  isEnabled: boolean,
): Promise<void> {
  await update($, featuresAtom, f => ({ ...DEFAULT_FEATURES, ...f, [feature]: isEnabled }))
  await $.store.set('features', await read($, featuresAtom))
}

/** `41s`, `1m 12s`, `1h 02m`. */
export function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** Cuts to n characters with an ellipsis. */
export function cut(text: string, n: number): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length <= n ? one : `${one.slice(0, Math.max(1, n - 1))}…`
}

export function basename(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/** Runs side work that must never break the call it rides on. */
export async function quietly(work: () => Promise<unknown>): Promise<void> {
  try {
    await work()
  } catch {
    // helm's bookkeeping is best effort; the call it watches goes on.
  }
}

/**
 * Project stripe colours: calm, and none of them green, amber, red or the
 * violet accent, so a stripe never reads as a status.
 */
export const PROJECT_COLORS = ['#38bdf8', '#f472b6', '#22d3ee', '#94a3b8', '#d6c7a1', '#60a5fa'] as const

/** The same folder always gets the same colour. */
export function projectColor(root: string): string {
  let hash = 0
  for (const char of root) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return PROJECT_COLORS[hash % PROJECT_COLORS.length] ?? PROJECT_COLORS[0]
}

/** `20:31`, in the machine's time zone. */
export function clockTime(ms: number): string {
  const at = new Date(ms)
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

/** `124k`, `1.3M`. */
export function count(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(1)}M`
}

/** Path relative to the project, for display. */
export function relative(path: string, root: string): string {
  return root !== '' && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path
}
