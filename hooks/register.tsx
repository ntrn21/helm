// helm: one mod, one look.
// Stage 1: agent pane, done notifications, safety guard.
// Stage 2: files pane with checkpoints, approval queue, status line.
// Stage 3: autocheck after edits, time log, /todo (plus /shipit, /handoff in commands/).
//
// The engine takes one unmatched hook per event from a plugin, so the events
// several features share are wired here, once, and each feature module
// registers only the hooks that are its alone.
import type { Register } from 'claude-code'

import { agentEnded, agents, agentsOnStart, markWaiting, trackCall } from './agents'
import { autocheck, autocheckCall, autocheckOnStart } from './autocheck'
import { addTokens, core, coreOnStart, refreshUsage } from './core'
import { files, filesOnStart, trackEdit } from './files'
import { GUARD_FAILED, guardCall } from './guard'
import { askNotify, noteTurnStart, permissionNotify, turnNotify } from './notify'
import { queue, queueAsked, queueCallEnd, queueCallStart, queueTurnEnded } from './queue'
import { noteActivity, noteTurn, timeOnStart } from './timelog'

export const register: Register = on => {
  core(on)
  agents(on)
  files(on)
  queue(on)
  autocheck(on)

  on('session.start', async ($, e, next) => {
    await coreOnStart($)
    const result = await next(e)
    await agentsOnStart($)
    await filesOnStart($)
    await autocheckOnStart($)
    await timeOnStart($)
    return result
  })

  on('turn.start', async ($, e, next) => {
    noteTurnStart(e)
    if (e.agentId === undefined) noteTurn(true)
    await noteActivity($)
    return next(e)
  })

  // Outside in: the agent tracker (sees every refusal), the guard (refuses
  // before anything is copied or run), the files tracker (copies a file
  // before its first edit), autocheck (checks the file once the edit ran,
  // so the files pane counts the formatted result), then the engine.
  on('tool.call', async ($, e, next) => {
    if (String(e.tool) === 'AskUserQuestion') await askNotify($, 'Claude has a question for you')
    queueCallStart(e)
    await noteActivity($)
    try {
      return await trackCall($, e, () =>
        guardCall($, e, () => trackEdit($, e, () => autocheckCall($, e, () => next(e)))),
      )
    } finally {
      await queueCallEnd($, e.tool_use_id)
      if (e.agentId === undefined) await refreshUsage($)
    }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: GUARD_FAILED }))

  on('classic.PermissionRequest', async ($, e, next) => {
    await markWaiting($, e.agent_id)
    await queueAsked($, e.agent_id, e.tool_name, e.tool_input)
    await permissionNotify($, e.tool_name, e.tool_input)
    return next(e)
  }).catch(($, e, next) => next(e)) // helm never stands between the person and a prompt

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined) noteTurn(false)
    await noteActivity($)
    if (e.agentId !== undefined) await agentEnded($, e.agentId, e.isAborted)
    await queueTurnEnded($, e.agentId)
    await addTokens($, e.usage)
    if (e.agentId === undefined) await refreshUsage($, true)
    await turnNotify($, e)
    return result
  })
}
