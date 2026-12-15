// Who may take control of a thread, and who may open a terminal on its computer
// (docs/decisions.md, Takeover). A terminal needs no control: on the cloud computer, the members
// who may take control open one alongside the teammate, which keeps working; on a member's own
// computer, only its owner, as it runs as them.
import { TERMINAL_PROTOCOL } from '@brigade/contracts'
import type { WorkspaceScope } from './scope.js'

type Thread = {
  controlledByMemberId: string | null
  computer: { kind: 'cloud' | 'member_machine'; memberId: string | null; name?: string }
}

/** What its computer's runner last said of itself: unknown while it never connected. */
export type RunnerInfo = { platform?: string | null; protocolVersion?: number | null }

const VIEWER = 'You can view this workspace but not change it. Ask an owner or admin.'

/**
 * Why this member may not take control of the thread, or null when they may (POST
 * /threads/:id/takeover): not a viewer, on the cloud computer, and nobody else has control.
 */
export function controlRefusal(scope: Pick<WorkspaceScope, 'memberId' | 'role'>, thread: Thread) {
  if (scope.role === 'viewer') return VIEWER
  if (thread.computer.kind !== 'cloud')
    return 'On your own machine, just use your machine. Takeover is for the cloud computer.'
  if (thread.controlledByMemberId && thread.controlledByMemberId !== scope.memberId)
    return 'Another member has control of this thread'
  return null
}

/**
 * Why this member may not open a terminal in the thread now, or null when they may. On the cloud
 * computer: exactly who may take control (controlRefusal), with or without control (without, once
 * its runner tells the teammate what was run). On a member's own computer: its owner only, on a
 * Mac or Linux, once its runner opens them there.
 */
export function terminalRefusal(
  scope: Pick<WorkspaceScope, 'memberId' | 'role'>,
  thread: Thread,
  runner: RunnerInfo,
) {
  if (thread.computer.kind === 'cloud') {
    const refused = controlRefusal(scope, thread)
    if (refused) return refused
    // An older runner would not tell the teammate what was run without control.
    if (
      thread.controlledByMemberId !== scope.memberId &&
      runner.protocolVersion != null &&
      runner.protocolVersion < TERMINAL_PROTOCOL
    )
      return "Take over the thread to open a terminal until this computer's Brigade updates"
    return null
  }
  if (scope.role === 'viewer') return VIEWER
  if (!thread.computer.memberId || thread.computer.memberId !== scope.memberId)
    return 'Only the owner of this computer can open a terminal on it'
  if (runner.platform?.startsWith('win32'))
    return 'Terminals are not available on Windows computers yet'
  if (runner.protocolVersion != null && runner.protocolVersion < TERMINAL_PROTOCOL)
    return `${thread.computer.name ?? 'This computer'}'s Brigade is too old to open a terminal. Try again once it updates.`
  return null
}

/**
 * Whether the dashboard offers this member a terminal in the thread (the thread's `mayTerminal`).
 * Stricter than terminalRefusal on a member's computer whose runner never said its version: none
 * is offered until it did.
 */
export function mayOpenTerminal(
  scope: Pick<WorkspaceScope, 'memberId' | 'role'>,
  thread: Thread,
  runner: RunnerInfo | null | undefined,
) {
  if (thread.computer.kind !== 'cloud' && runner?.protocolVersion == null) return false
  return terminalRefusal(scope, thread, runner ?? {}) === null
}
