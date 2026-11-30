// Safety guard: refuses risky commands (rm -rf, git push --force, writes to
// .env files) and writes that carry an API key, with a toast saying why.
// Best effort by design: it reads the command as written, so a determined
// script can get past it. It is a seatbelt, not a sandbox.
import type { EngineInterface, ToolCallInput, ToolCallResult } from 'claude-code'

import { GLYPH, basename, cut, isOn } from './look'

/** `.env`, `.env.local`, `config/.env.production`; not `.env.example` and friends. */
const ENV_FILE = /(^|\/)\.env(\.(?!(example|sample|template|dist)$)[^/]+)?$/

export function isEnvFile(path: string): boolean {
  return ENV_FILE.test(path.replace(/^['"]|['"]$/g, ''))
}

type Finding = { why: string; toast: string }

const WRAPPERS = new Set(['sudo', 'command', 'exec', 'nohup', 'time', 'xargs', 'env', 'doas'])

/** The words of each simple command in a shell line, wrappers and VAR=x dropped. */
function commands(line: string): string[][] {
  return line
    .split(/;|&&|\|\||\||\n|`|\$\(|\(|\)/)
    .map(part => {
      const words = part.trim().split(/\s+/).filter(Boolean)
      while (words.length > 0) {
        const first = words[0] ?? ''
        if (WRAPPERS.has(first) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) words.shift()
        else if (first.startsWith('-') && words.length > 1) words.shift() // xargs -0 rm
        else break
      }
      return words
    })
    .filter(words => words.length > 0)
}

function program(word: string): string {
  return basename(word)
}

function isShortFlagWith(word: string, letters: RegExp): boolean {
  return /^-[A-Za-z]+$/.test(word) && letters.test(word.slice(1))
}

/** Why a shell command is refused, or undefined when it may run. */
export function checkCommand(line: string): Finding | undefined {
  for (const words of commands(line)) {
    const name = program(words[0] ?? '')
    const args = words.slice(1)

    if (name === 'rm') {
      const isRecursive = args.some(a => a === '--recursive' || isShortFlagWith(a, /[rR]/))
      const isForced = args.some(a => a === '--force' || isShortFlagWith(a, /f/))
      if (isRecursive && isForced) {
        return {
          why: 'helm guard: `rm -rf` is blocked. Delete specific files instead, or ask the user to run the command themselves.',
          toast: `blocked ${cut(words.join(' '), 50)} ${GLYPH.sep} recursive force delete. Run it yourself if you mean it.`,
        }
      }
    }

    if (name === 'git' && args.includes('push')) {
      const after = args.slice(args.indexOf('push') + 1)
      const isForced = after.some(
        a => a === '--force' || isShortFlagWith(a, /f/) || (/^\+[^+]/.test(a) && !a.startsWith('+-')),
      )
      if (isForced) {
        return {
          why: 'helm guard: `git push --force` is blocked. Use `--force-with-lease`, or ask the user to run it themselves.',
          toast: `blocked ${cut(words.join(' '), 50)} ${GLYPH.sep} use --force-with-lease, or run it yourself`,
        }
      }
    }

    const writesEnv =
      (['cp', 'mv', 'ln', 'install'].includes(name) && isEnvFile(args.filter(a => !a.startsWith('-')).pop() ?? '')) ||
      (['rm', 'truncate', 'touch', 'tee', 'chmod'].includes(name) &&
        args.some(a => !a.startsWith('-') && isEnvFile(a))) ||
      (['sed', 'perl', 'gsed'].includes(name) && args.some(a => /^-[^-]*i/.test(a)) && args.some(isEnvFile))
    if (writesEnv) return envFinding(args.find(isEnvFile) ?? '.env')
  }

  // Redirections: `echo x > .env`, `cat >> config/.env.local <<EOF`.
  for (const match of line.matchAll(/(?:^|[^<>&0-9])\d?>>?\|?\s*([^\s;|&<>]+)/g)) {
    const target = match[1] ?? ''
    if (isEnvFile(target)) return envFinding(target)
  }
  return undefined
}

function envFinding(path: string): Finding {
  return {
    why: `helm guard: editing ${basename(path)} is blocked. Tell the user which variable to set and let them edit the file.`,
    toast: `blocked edit of ${basename(path)} ${GLYPH.sep} .env files are yours to edit`,
  }
}

/** Key formats the guard knows, most specific first. */
const KEYS: readonly { name: string; pattern: RegExp }[] = [
  { name: 'an Anthropic key', pattern: /\bsk-ant-[A-Za-z0-9_-]{30,}/ },
  { name: 'an OpenAI key', pattern: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}|\bsk-[A-Za-z0-9]{40,}/ },
  { name: 'an AWS access key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'an AWS secret key', pattern: /aws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+]{40}/i },
  { name: 'a GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/ },
  { name: 'a Stripe live key', pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/ },
  { name: 'a Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'a Slack token', pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}/ },
  { name: 'a private key', pattern: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
]

/** `sk-…a91f`: enough to recognise, never enough to use. */
export function mask(secret: string): string {
  if (secret.startsWith('-----')) return 'PRIVATE KEY block'
  return `${secret.slice(0, 3)}…${secret.slice(-4)}`
}

export type KeyHit = { name: string; masked: string; line: number }

export function findKey(text: string): KeyHit | undefined {
  for (const { name, pattern } of KEYS) {
    const match = pattern.exec(text)
    if (match) {
      const line = text.slice(0, match.index).split('\n').length
      return { name, masked: mask(match[0]), line }
    }
  }
  return undefined
}

function keyFinding(hit: KeyHit, where: string, isWholeFile: boolean): Finding {
  const place = isWholeFile ? `line ${hit.line}` : 'the new text'
  return {
    why: `helm guard: blocked. ${place} of ${where} contains what looks like ${hit.name}. Never write secrets into files: read it from an environment variable, and ask the user to put the value in their .env themselves.`,
    toast: `blocked write to ${where} ${GLYPH.sep} ${place} looks like ${hit.name.replace(/^an? /, '')} (${hit.masked})`,
  }
}

/** Why a file or shell call is refused, or undefined when it may run. */
export function checkCall(tool: string, input: Record<string, unknown>): Finding | undefined {
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : '')

  if (tool === 'Bash') {
    const command = text('command')
    const risky = checkCommand(command)
    if (risky) return risky
    if (/>|\btee\b/.test(command)) {
      const hit = findKey(command)
      if (hit) return keyFinding(hit, 'a file from the shell', false)
    }
    return undefined
  }

  const path = tool === 'NotebookEdit' ? text('notebook_path') : text('file_path')
  const isWrite = ['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)
  if (!isWrite) return undefined
  if (isEnvFile(path)) return envFinding(path)

  const where = basename(path)
  if (tool === 'Write') {
    const hit = findKey(text('content'))
    return hit ? keyFinding(hit, where, true) : undefined
  }
  const pieces =
    tool === 'Edit'
      ? [text('new_string')]
      : tool === 'NotebookEdit'
        ? [text('new_source')]
        : Array.isArray(input.edits)
          ? (input.edits as unknown[]).map(x =>
              typeof x === 'object' && x !== null && typeof (x as Record<string, unknown>).new_string === 'string'
                ? ((x as Record<string, unknown>).new_string as string)
                : '',
            )
          : []
  for (const piece of pieces) {
    const hit = findKey(piece)
    if (hit) return keyFinding(hit, where, false)
  }
  return undefined
}

function toast($: EngineInterface, finding: Finding): void {
  $.ui.toast(`${GLYPH.bad} guard  ${finding.toast}`, { timeoutMs: 8000 })
}

/** Refuses the call with a toast, or runs the rest of the chain. */
export async function guardCall(
  $: EngineInterface,
  e: ToolCallInput,
  run: () => Promise<ToolCallResult>,
): Promise<ToolCallResult> {
  if (!(await isOn($, 'guard'))) return run()
  const finding = checkCall(String(e.tool), e as unknown as Record<string, unknown>)
  if (finding === undefined) return run()
  toast($, finding)
  return { deny: finding.why }
}

export const GUARD_FAILED = 'helm guard could not check this call, so it was blocked. The user can run /helm guard off.'
