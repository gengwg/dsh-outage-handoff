import { userTexts } from './dsh.js'
import { createHandBack } from './handback.js'
import { createLog, createRecord, handoffPrompt, readEvents, recordJobEnd, recordRoot, removeOldRecords, updateHandoff, writeConversation, writeJobs } from './record.js'
import { findExecutable, TOOLS, unavailableReason as checkTool } from './tools.js'

export class HandoffError extends Error {
  constructor(code, detail) {
    super(detail ?? code)
    this.code = code
  }
}

// How long a typed command may take to appear in the foreground.
const LAUNCH_MS = 10_000

/**
 * One handoff per session at a time. `tried` survives moving on to the next
 * tool, so a chain visits each tool once and then stops.
 */
export function createHandoffs({
  dsh, failures, settings, log, root = recordRoot(), handBack = createHandBack({ root }), pollMs = 1500, launchMs = LAUNCH_MS,
  tools = () => TOOLS, unavailableReason = (_id, tool) => checkTool(tool), isUnguarded = (_id, tool) => tool.unguarded(),
  findTool = (id) => findExecutable(tools()[id].executable), isInstalled = (id) => tools()[id].custom || findTool(id) !== undefined,
}) {
  const active = new Map()
  const starting = new Map()
  const lifetime = new AbortController()
  removeOldRecords(root)

  const order = () => [...new Set(settings.order())].filter((id) => Object.hasOwn(tools(), id))
  const nextTool = (tried = new Set()) => order().find((id) => isInstalled(id) && !tried.has(id))
  /** Tools to pick by hand. With none installed all are listed, so that picking one says what is missing. */
  const pickable = () => {
    const ids = Object.keys(tools())
    const installed = ids.filter(isInstalled)
    return installed.length > 0 ? installed : ids
  }
  /** The ones in the user's order, or whatever else is there when none of those is. */
  const offered = () => { const ids = order().filter(isInstalled); return ids.length > 0 ? ids : pickable() }
  /** Another tool has this session's work. A command the user left unrun does not count once they are back in DSH. */
  const isWorking = (handoff) => handoff !== undefined
    && (handoff.phase === 'running' || (handoff.phase === 'waiting' && !handoff.returned))

  /** Neither finished with its answer nor stopped by a failure. Read from the hooks, which are ahead of `phase`. */
  const isBusy = (handoff) => {
    const { idle, failure } = readEvents(handoff.dir)
    return handoff.phase !== 'ended' && !idle && !failure
  }

  async function firstAvailable(tried) {
    const skipped = []
    for (const id of order()) {
      const definition = tools()[id]
      if (tried.has(id) || !definition) continue
      const why = await unavailableReason(id, definition)
      if (!why) return { tool: id, definition }
      tried.add(id)
      skipped.push(`${definition.label} (${why.replace('-', ' ')})`)
    }
    throw new HandoffError('no-tool', skipped.join(', '))
  }

  /** Messages that move because of the handoff itself are not the user coming back. */
  async function moving(attempt, move) {
    attempt.moving = true
    try { return await move() } finally { attempt.moving = false }
  }

  /** A tool's definition is read once: the user may change the custom command while this runs. */
  async function choose(tool, tried) {
    if (!tool) return firstAvailable(tried)
    const definition = Object.hasOwn(tools(), tool) ? tools()[tool] : undefined
    if (!definition) throw new HandoffError('unknown-tool')
    const why = await unavailableReason(tool, definition)
    if (why && !(why === 'signed-out' && definition.signInOptional)) throw new HandoffError(why, definition.label)
    return { tool, definition }
  }

  async function launch(sessionId, { tool: wanted, automatic, reason, failureId, tried, chained }, attempt) {
    const agent = await dsh.agent(sessionId)
    if (dsh.isDelegated(agent)) throw new HandoffError('subagent')
    const { tool, definition } = await choose(wanted, tried)
    const { label, env, custom } = definition
    const current = active.get(sessionId)
    const same = current?.tool === tool && (!custom || current.command === definition.command())
    if (same && isBusy(current) && await current.terminal.state() === 'tool') throw new HandoffError('working', label)
    const previous = current && current.phase !== 'waiting' ? current.label : undefined
    const reviewed = dsh.startsUnprompted(agent)
    const unguarded = isUnguarded(tool, definition)
    const command = definition.command({ path: custom ? undefined : findTool(tool), reviewed, writable: dsh.mayWrite(agent) })
    const submit = reviewed && !unguarded && !custom
    removeOldRecords(root)
    const dir = createRecord(root)
    const toolLog = createLog()
    updateHandoff(dir, { sessionId, label, log: toolLog, at: Date.now() })
    // DSH keeps working until the terminal is ready, so a failure here costs nothing.
    const terminal = await dsh.openTerminal(agent, {
      title: label,
      env: { ...env(dir, toolLog), DSH_HANDOFF_DIR: dir, DSH_HANDOFF_LOG: toolLog ?? '', DSH_HANDOFF_PROMPT: handoffPrompt({ dir, log: toolLog, reason, previous }) },
    }, lifetime.signal)
    const failure = failures.ready(sessionId)
    let queued
    const checkWanted = () => {
      // A tool that failed can be going again by now, because the user retried in its tab.
      if (chained && current && !readEvents(current.dir).failure) throw new HandoffError('stale')
      if (attempt.userReturned) throw new HandoffError('interrupted')
      lifetime.signal.throwIfAborted()
    }
    try {
      // Getting here can take many seconds, enough for the provider or the user to come back.
      if (automatic && !chained && failure?.id !== failureId) throw new HandoffError('stale')
      checkWanted()
      attempt.stopped = true
      queued = await moving(attempt, () => dsh.stop(agent))
      const { markdown, jobs } = await dsh.transcript(sessionId)
      attempt.dir = dir
      writeConversation(dir, markdown + writeJobs(dir, jobs), userTexts(queued), handBack.summary(sessionId))
      checkWanted()
      // A tool still at work goes first, or both would edit the same files. One that
      // has finished its answer or failed keeps its tab, so the text can still be read.
      if (current && active.get(sessionId) === current && isBusy(current)) {
        await current.terminal.end()
        active.delete(sessionId)
        checkWanted()
      }
      await terminal.type(command, { submit })
    } catch (error) {
      attempt.stopped = false
      try {
        if (queued) await moving(attempt, () => dsh.requeue(agent, queued))
      } finally {
        if (queued && failure && !attempt.userReturned) failures.restore(sessionId, failure)
        await terminal.close().catch(() => { /* the user has taken the tab over */ })
      }
      throw error
    }
    if (submit) updateHandoff(dir, { started: true })
    tried.add(tool)
    failures.forget(sessionId)
    active.set(sessionId, {
      tool, label, command, automatic, reason, failureId, tried, dir, terminal, unguarded,
      phase: submit ? 'running' : 'waiting', seen: false, typedAt: Date.now(),
      failure: undefined, hidden: false, returned: false, checking: false,
    })
    log(`handed session ${sessionId} to ${label}${automatic ? ' automatically' : ''}`)
  }

  async function start(sessionId, options) {
    if (starting.has(sessionId)) throw new HandoffError('busy')
    const attempt = { userReturned: false, stopped: false, moving: false }
    starting.set(sessionId, attempt)
    try { await launch(sessionId, options, attempt) } finally { starting.delete(sessionId) }
  }

  async function check(sessionId, handoff) {
    const { worked, failure } = readEvents(handoff.dir)
    const state = await handoff.terminal.state()
    if (active.get(sessionId) !== handoff) return
    if (state === 'closed') { active.delete(sessionId); return }
    if (state === 'tool') {
      if (!handoff.seen) updateHandoff(handoff.dir, { started: true })
      handoff.seen = true
      if (['waiting', 'ended'].includes(handoff.phase)) handoff.phase = 'running'
    } else if (handoff.phase === 'running' && (handoff.seen || Date.now() - handoff.typedAt > launchMs)) {
      handoff.phase = 'ended'
      handoff.hidden = false
    }
    if (!failure && handoff.phase === 'failed') handoff.phase = 'running'
    if (!failure || handoff.phase === 'failed') return
    handoff.phase = 'failed'
    handoff.failure = failure
    handoff.hidden = false
    log(`${handoff.label} stopped in session ${sessionId}: ${failure}`)
    // Work that may be partly done needs a person to decide; an untouched handoff can move on.
    if (!handoff.automatic || handoff.returned || !settings.automatic() || worked || !nextTool(handoff.tried)) return
    await start(sessionId, { ...handoff, tool: undefined, chained: true })
  }

  const timer = setInterval(() => {
    for (const [sessionId, handoff] of active) {
      if (handoff.checking) continue
      handoff.checking = true
      check(sessionId, handoff)
        .catch((error) => log(`handoff check failed: ${error.message}`))
        .finally(() => { handoff.checking = false })
    }
  }, pollMs)
  timer.unref()

  /** One automatic start per failure, and never beside a tool that already has the work. */
  const mayStartAutomatically = (sessionId, failure) =>
    settings.automatic() && !failure.attempted && !failure.dismissed && !isWorking(active.get(sessionId))

  return {
    /** Every tool with its name, and whether the menu should list it. */
    tools() {
      const ids = pickable()
      return Object.entries(tools()).map(([id, { label }]) => ({ id, label, pickable: ids.includes(id) }))
    },

    /** What the session's notice should show, or null. */
    view(sessionId) {
      if (starting.has(sessionId)) return { kind: 'starting' }
      const failure = failures.ready(sessionId)
      if (failure && !failure.dismissed) {
        const next = nextTool() ?? null
        return {
          kind: 'offer', failureId: failure.id, reason: failure.reason, provider: failure.provider ?? null,
          tools: offered(), automatic: next !== null && mayStartAutomatically(sessionId, failure), next,
        }
      }
      const handoff = active.get(sessionId)
      if (!handoff || handoff.hidden || handoff.returned) return null
      return {
        kind: 'handoff', tool: handoff.tool, label: handoff.label, phase: handoff.phase, unguarded: handoff.unguarded,
        failure: handoff.failure ?? null, next: nextTool(handoff.tried) ?? null,
      }
    },

    /** The user picked a tool, from the menu or a notice. */
    async startByHand(sessionId, tool) {
      const failure = failures.ready(sessionId)
      const current = failure ? undefined : active.get(sessionId)
      await start(sessionId, {
        tool, automatic: false,
        reason: failure?.reason ?? current?.reason,
        failureId: failure?.id ?? current?.failureId,
        tried: new Set(current?.tried),
      })
    },

    /** The notice's countdown ran out. Stale or repeated requests are refused. */
    async startAutomatically(sessionId, failureId) {
      const failure = failures.ready(sessionId)
      if (failure?.id !== failureId || !failure || !mayStartAutomatically(sessionId, failure)) throw new HandoffError('stale')
      failure.attempted = true
      await start(sessionId, { automatic: true, reason: failure.reason, failureId, tried: new Set() })
    },

    /** The user wrote to DSH again, so DSH has the session back. */
    userReturned(sessionId) {
      const attempt = starting.get(sessionId)
      if (attempt && !attempt.moving) attempt.userReturned = true
      const handoff = active.get(sessionId)
      if (handoff) handoff.returned = true
    },

    /** A background job of DSH ended. The tool that has the work, or is about to, may be waiting to know. */
    jobEnded(sessionId, job) {
      for (const handoff of [starting.get(sessionId), active.get(sessionId)]) if (handoff?.dir) recordJobEnd(handoff.dir, job)
    },

    /** Whether a turn that starts now is DSH waking itself while another tool has the work. */
    hasWork(sessionId) {
      const attempt = starting.get(sessionId)
      if (attempt) return attempt.stopped && !attempt.userReturned
      const handoff = active.get(sessionId)
      return isWorking(handoff) && !handoff.returned
    },

    dismiss(sessionId) {
      const failure = failures.ready(sessionId)
      if (failure) failure.dismissed = true
      const handoff = active.get(sessionId)
      if (handoff) handoff.hidden = true
    },

    dispose() {
      clearInterval(timer)
      lifetime.abort(new Error('dsh-outage-handoff stopped'))
    },
  }
}
