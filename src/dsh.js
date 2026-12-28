// Every call into DSH lives here, so an API change upstream is a one-file fix.

/** DSH APIs this plugin needs and the running version lacks. */
export function missingApis(ctx) {
  const required = {
    'sessionController.resolveAgent': ctx.sessionController?.resolveAgent,
    'sessionQuery.readSession': ctx.sessionQuery?.readSession,
    'terminalController.openForAgent': ctx.terminalController?.openForAgent,
    'terminalController.close': ctx.terminalController?.close,
    'permissionPresets.current': ctx.permissionPresets?.current,
  }
  return Object.keys(required).filter((name) => typeof required[name] !== 'function')
}

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/** Wait for the shell to finish starting: output has appeared and stopped changing. */
async function promptSettled(terminal, { quietMs = 500, limitMs = 10_000 } = {}) {
  const deadline = Date.now() + limitMs
  let revision = terminal.revision
  let quietSince = Date.now()
  while (Date.now() < deadline) {
    await pause(100)
    if (terminal.revision !== revision) {
      revision = terminal.revision
      quietSince = Date.now()
    } else if (Date.now() - quietSince >= quietMs) {
      await terminal.drain()
      if (terminal.read({ offset: 0, count: 50, maxBytes: 4096 }).text.trim() !== '') return
    }
  }
}

export function createDsh(ctx, { loadFormatter = () => import('@deepseek-ai/dsh-session-log-export') } = {}) {
  return {
    async agent(sessionId) {
      const found = await ctx.sessionController.resolveAgent(sessionId)
      if ('error' in found) throw found.error
      return found.agent
    },

    isDelegated: (agent) => agent.session.header.origin !== undefined,

    /** Auto review and Full access already let DSH act without asking. */
    startsUnprompted(agent) {
      return ['auto', 'danger-full-access'].includes(ctx.permissionPresets.current(agent.session))
    },

    /** Whether the session's access mode lets DSH change files. A mode this does not know counts as no. */
    mayWrite(agent) {
      return ['workspace-write', 'auto', 'danger-full-access'].includes(ctx.permissionPresets.current(agent.session))
    },

    /**
     * Stop the turn, including a pending retry wait, and take the messages DSH
     * had not started on, so two agents never do the same work.
     */
    async stop(agent) {
      // Keeping the inbox makes DSH put back a message it had claimed but not logged yet.
      for (let tries = 0; agent.status !== 'idle' && tries < 5; tries += 1) {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        await agent.whenIdle()
      }
      const queued = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
      if (queued.length > 0) agent.inbox.clear()
      return queued
    },

    /** Give taken messages back, without starting a turn. */
    requeue(agent, messages) {
      for (const message of messages) agent.inbox.append('next-turn', message)
    },

    /** End a turn DSH started by itself, for example when a background job finished. */
    interrupt(agent) { agent.cancel({ kind: 'user' }, { keepInbox: true }) },

    async transcript(sessionId) {
      const { formatSessionMarkdown } = await loadFormatter()
      const { events } = await ctx.sessionQuery.readSession(sessionId)
      let state
      // An entry this does not understand costs the brief, not the handoff.
      try { state = sessionState(events) } catch { /* the brief says so */ }
      return { markdown: formatSessionMarkdown(events), state, jobs: backgroundJobs(events, sessionId) }
    },

    /**
     * Open a sidebar terminal in the session's folder. It runs like any terminal
     * the user opens, not under the session's sandbox: Claude Code and Cursor
     * bring their own checks.
     */
    async openTerminal(agent, { title, env }, signal) {
      const terminal = await ctx.terminalController.openForAgent(agent, {
        title, env, cols: 100, rows: 30, preferredShells: [],
        policy: { mode: 'danger-full-access', workspaceRoot: ctx.workingDirectory.get(agent.session) },
      }, signal)
      await promptSettled(terminal)
      return {
        /** Type a command and give the terminal to the user. */
        async type(command, { submit }) {
          await terminal.write(command + (submit ? '\r' : ''))
          terminal.release()
        },
        close: () => terminal.close(),
        /** Close the tab and end its program, also after the user has been given control. */
        end: () => ctx.terminalController.close(agent, terminal.id),
        /** `shell` when the prompt has the foreground, `tool` when a program does, `closed` once it ended. */
        async state() {
          if (terminal.info.state !== 'running') return 'closed'
          const foreground = await terminal.inspectForeground()
          return foreground === undefined || foreground.processGroupId !== terminal.pid ? 'tool' : 'shell'
        },
      }
    },
  }
}

const FAILED = /^\[exit code: (?!0\])\d+\]$/m
const textOf = (content) => (Array.isArray(content) ? content : []).filter(({ type }) => type === 'text').map(({ text }) => text).join('\n').trim()

/** Where a session stands, as plain text. Messages are picked the way DSH's own transcript picks them. */
export function sessionState(events) {
  const state = { requests: [], answer: '', summary: '', todos: [], failure: undefined }
  const calls = new Map()
  for (const { type, surfaceOp, data } of events) {
    if (type === 'user/message' && surfaceOp === 'append' && data.source.kind === 'user') {
      const text = textOf(data.content)
      if (text !== '') state.requests.push(text)
    } else if (type === 'assistant/message' && surfaceOp === 'append') state.answer = textOf(data.message.content) || state.answer
    else if (type === 'compaction/summary') state.summary = textOf(data.summary)
    else if (type === 'todo/write') state.todos = data.todos.map(({ content, status }) => `[${status}] ${content}`)
    else if (type === 'tool/call') calls.set(data.callId, data)
    else if (type === 'tool/result' && surfaceOp === 'append') {
      const output = textOf(data.message.content)
      // A command that ends with an error code is a normal result to DSH; the marker is near the end.
      if (data.message.isError || FAILED.test(output.slice(-500))) {
        const { name = 'unknown tool', arguments: args = '' } = calls.get(data.message.toolCallId) ?? {}
        state.failure = { name, args, output, later: 0 }
      } else if (state.failure) state.failure.later += 1
    }
  }
  return state
}

/**
 * The background jobs a session started, each with how it ended, if it did. The
 * Markdown leaves DSH's own notices out, so there a finished job looks unfinished.
 * DSH logs commands it waited for as jobs too; those end before their call has a result.
 */
export function backgroundJobs(events, sessionId) {
  const jobs = new Map()
  const answered = new Set()
  for (const { type, data } of events) {
    if (type === 'tool/result') answered.add(data.message.toolCallId)
    else if (type === 'job/registered' && data.owner === sessionId) jobs.set(data.jobId, data)
    else if (type === 'job/settled' && jobs.has(data.jobId)) {
      if (data.toolCall && !answered.has(data.toolCall.rootCallId)) jobs.delete(data.jobId)
      else jobs.set(data.jobId, data)
    }
  }
  return [...jobs.values()]
}

// `retry` is the Retry button on a failed turn.
const USER_SOURCES = new Set(['user', 'user-question-reply', 'retry'])

/** Whether the user sent a message, as opposed to a job, a schedule or DSH itself. */
export const isFromUser = (message) => USER_SOURCES.has(message.source?.kind)

/** The text of messages the user typed. */
export const userTexts = (messages) => messages
  .filter((message) => isFromUser(message) && message.source.kind !== 'retry')
  .map((message) => (Array.isArray(message.content) ? message.content : []).filter((block) => block.type === 'text').map((block) => block.text).join('\n'))
  .filter((text) => text.trim() !== '')
