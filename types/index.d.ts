/** Where an agent stands, in helm's status colours. */
export type HelmAgentStatus =
  | 'running' // green
  | 'waiting' // amber: a permission prompt waits on the person
  | 'blocked' // red: its last call was refused (guard, rule or the person)
  | 'error' // red: it failed
  | 'done'
  | 'stopped'

/** One tool call an agent has in flight. */
export type HelmActive = { use: string; tool: string; detail: string }

/** One subagent as the agent pane draws it. */
export type HelmAgent = {
  id: string
  description: string
  type: string
  startedAt: number
  endedAt?: number
  status: HelmAgentStatus
  active: HelmActive[]
  /** Last refusal or error, shown while status is blocked or error. */
  note?: string
  /** Paths it read or wrote, newest last, at most 20. */
  files: string[]
}

/** The features a person can switch off with /helm <feature> off. */
export type HelmFeatures = {
  agents: boolean
  notify: boolean
  guard: boolean
  files: boolean
  queue: boolean
  statusline: boolean
  time: boolean
  todo: boolean
}

export type HelmCheckMode = 'off' | 'fast' | 'full'

/** Autocheck as the status line draws it. */
export type HelmAutocheck = {
  /** This session's choice from /autocheck; absent: the project default. */
  override?: HelmCheckMode
  /** From .claude/helm.json in the project; off when it names none. */
  projectDefault: HelmCheckMode
  isRunning: boolean
  last?: { isOk: boolean; problems: number; at: number }
}

/** One check step under an edit row: `prettier`, `eslint`, `tsc`. */
export type HelmCheckStep = { name: string; isOk: boolean; problems: number; isTimedOut?: boolean }

/** What autocheck did after one edit. */
export type HelmCheck = { steps: HelmCheckStep[]; ms: number; isSent: boolean }

/** .claude/helm.json in a project. */
export type HelmProjectConfig = {
  autocheck?: HelmCheckMode
  format?: string
  lint?: string
  types?: string
  test?: string
  deploy?: string
}

/** One file edited this session, as the files pane lists it. */
export type HelmFile = {
  path: string
  /** Snapshot of the file before its first edit this session; absent when it did not exist. */
  base?: string
  isNew: boolean
  /** Set when helm keeps no snapshot: binary or over 1 MB. No diff, no rollback. */
  skip?: 'binary' | 'large'
  added: number
  removed: number
  at: number
}

/** A saved state of the changed files: path to snapshot, or null where the file did not exist. */
export type HelmCheckpoint = {
  id: string
  label: string
  at: number
  files: Record<string, string | null>
}

/** One permission request waiting on the person. */
export type HelmPending = {
  key: string
  /** The tool call it belongs to, when helm could match it. */
  use?: string
  agentId?: string
  label: string
  tool: string
  detail: string
  since: number
}

/** The figures the status line draws. */
export type HelmUsage = {
  tokens: number
  window: number
  percent: number
  /** Token count where auto-compact runs; absent when it is off or unknown. */
  compactAt?: number
  /** Tokens processed this session, every request of every agent. */
  total: number
}

declare module 'claude-code' {
  interface PluginState {
    helm: {
      agents: Shaped<HelmAgent[]>
      /** The clock reading of the last tick, written once a second while something runs or waits. */
      tick: number
      features: HelmFeatures
      /** Whether the agent pane's "Done" list is expanded. */
      isDoneOpen: boolean
      files: Shaped<HelmFile[]>
      checkpoints: Shaped<HelmCheckpoint[]>
      /** The file whose diff the files pane shows; '' for none. */
      openFile: string
      queue: Shaped<HelmPending[]>
      usage: HelmUsage
      autocheck: HelmAutocheck
      /** Per tool call: what autocheck did after that edit. */
      checks: StateFamily<HelmCheck | null>
      /** Active time today in this project, in ms. */
      timeToday: number
    }
  }
}
