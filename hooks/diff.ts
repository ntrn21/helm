// A small line diff (Myers) and unified hunks, for the files pane. Common
// head and tail lines are trimmed first, so a typical edit diffs a few lines.

export type DiffLine = { kind: ' ' | '-' | '+'; text: string }

/** Past this many steps the diff gives up and shows the middle as replaced. */
const MAX_STEPS = 2000

export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++
  }
  const midA = a.slice(head, a.length - tail)
  const midB = b.slice(head, b.length - tail)
  return [
    ...a.slice(0, head).map(text => ({ kind: ' ' as const, text })),
    ...myers(midA, midB),
    ...a.slice(a.length - tail).map(text => ({ kind: ' ' as const, text })),
  ]
}

function myers(a: string[], b: string[]): DiffLine[] {
  const n = a.length
  const m = b.length
  if (n === 0) return b.map(text => ({ kind: '+', text }))
  if (m === 0) return a.map(text => ({ kind: '-', text }))
  const max = n + m
  const off = max + 1
  const v = new Int32Array(2 * max + 3)
  const trace: Int32Array[] = []
  for (let d = 0; d <= max; d++) {
    if (d > MAX_STEPS) return replaced(a, b)
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      const goDown = k === -d || (k !== d && (v[off + k - 1] ?? 0) < (v[off + k + 1] ?? 0))
      let x = goDown ? (v[off + k + 1] ?? 0) : (v[off + k - 1] ?? 0) + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[off + k] = x
      if (x >= n && y >= m) return walkBack(trace, a, b, off)
    }
  }
  return replaced(a, b)
}

function walkBack(trace: Int32Array[], a: string[], b: string[], off: number): DiffLine[] {
  const out: DiffLine[] = []
  let x = a.length
  let y = b.length
  for (let d = trace.length - 1; d >= 0; d--) {
    const v = trace[d] as Int32Array
    const k = x - y
    const goDown = k === -d || (k !== d && (v[off + k - 1] ?? 0) < (v[off + k + 1] ?? 0))
    const prevK = goDown ? k + 1 : k - 1
    const prevX = v[off + prevK] ?? 0
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      out.push({ kind: ' ', text: a[x - 1] ?? '' })
      x--
      y--
    }
    if (d > 0) {
      if (x === prevX) {
        out.push({ kind: '+', text: b[y - 1] ?? '' })
        y--
      } else {
        out.push({ kind: '-', text: a[x - 1] ?? '' })
        x--
      }
    }
  }
  return out.reverse()
}

function replaced(a: string[], b: string[]): DiffLine[] {
  return [...a.map(text => ({ kind: '-' as const, text })), ...b.map(text => ({ kind: '+' as const, text }))]
}

export function countChanges(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of lines) {
    if (line.kind === '+') added++
    else if (line.kind === '-') removed++
  }
  return { added, removed }
}

/** Unified-diff hunks with `context` lines around each change; '' when nothing changed. */
export function unified(lines: readonly DiffLine[], context = 3): string {
  const changed: number[] = []
  lines.forEach((line, i) => {
    if (line.kind !== ' ') changed.push(i)
  })
  if (changed.length === 0) return ''

  // Line numbers in the old and new file at each position.
  const oldAt: number[] = []
  const newAt: number[] = []
  let o = 1
  let w = 1
  for (const line of lines) {
    oldAt.push(o)
    newAt.push(w)
    if (line.kind !== '+') o++
    if (line.kind !== '-') w++
  }

  const groups: [number, number][] = []
  for (const i of changed) {
    const last = groups[groups.length - 1]
    if (last && i - last[1] <= context * 2) last[1] = i
    else groups.push([i, i])
  }

  const out: string[] = []
  for (const [first, lastChange] of groups) {
    const start = Math.max(0, first - context)
    const end = Math.min(lines.length - 1, lastChange + context)
    const slice = lines.slice(start, end + 1)
    const oldLen = slice.filter(l => l.kind !== '+').length
    const newLen = slice.filter(l => l.kind !== '-').length
    const oldStart = oldLen === 0 ? (oldAt[start] ?? 1) - 1 : (oldAt[start] ?? 1)
    const newStart = newLen === 0 ? (newAt[start] ?? 1) - 1 : (newAt[start] ?? 1)
    out.push(`@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`)
    for (const line of slice) out.push(`${line.kind}${line.text}`)
  }
  return out.join('\n')
}
