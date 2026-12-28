import z from '@deepseek-ai/schemastery'
import { createDsh, isFromUser, missingApis } from './dsh.js'
import { createFailureTracker } from './failures.js'
import { createHandBack, NOTE_KIND } from './handback.js'
import { createHandoffs, HandoffError } from './handoff.js'
import { recordRoot } from './record.js'
import { customTool, TOOLS } from './tools.js'

export const name = 'dsh-outage-handoff'
export const inject = ['connection', 'permissionPresets', 'sessionController', 'sessionQuery', 'terminalController', 'workingDirectory']
export const PATH = '/api/dsh-outage-handoff'

export const Config = z.object({
  automatic: z.boolean().default(false)
    .description('Hand off by itself, after a 15-second notice, when the model provider fails in the open session.').volatile(),
  order: z.array(z.union([z.const('claude'), z.const('cursor'), z.const('codex'), z.const('custom')])).default(['claude', 'cursor'])
    // A tool gets the whole conversation, so an update never adds one here by itself.
    .description('Tools to try, first to last. Only these are used automatically.').volatile(),
  customName: z.string().default('')
    .description('Name of the custom tool, as shown in the menu.').volatile(),
  customCommand: z.string().default('')
    .description('Command of the custom tool. The prompt is added as its last argument, and it always waits for Enter.').volatile(),
  outageMinutes: z.number().min(0).max(1440).default(3)
    .description('How long retries may go on before a provider counts as down.').volatile(),
})

// Written with console.error because ctx.logger lines do not reach the log file under `dsh web`.
const log = (message) => console.error(`[${name}] ${message}`)
const json = (value, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
const validId = (value) => typeof value === 'string' && value.length > 0 && value.length <= 200

export function createFetch(handoffs) {
  const state = (sessionId) => json({ notice: handoffs.view(sessionId), tools: handoffs.tools() })
  return async (request) => {
    if (request.method === 'GET') {
      const sessionId = new URL(request.url).searchParams.get('sessionId')
      return validId(sessionId) ? state(sessionId) : json({ error: 'invalid-request' }, 400)
    }
    const body = await request.json().catch(() => undefined)
    if (!validId(body?.sessionId)) return json({ error: 'invalid-request' }, 400)
    try {
      if (body.action === 'start') await handoffs.startByHand(body.sessionId, body.tool)
      else if (body.action === 'automatic') await handoffs.startAutomatically(body.sessionId, body.failureId)
      else if (body.action === 'dismiss') handoffs.dismiss(body.sessionId)
      else return json({ error: 'invalid-request' }, 400)
    } catch (error) {
      if (error instanceof HandoffError) return json({ error: error.code, detail: error.message }, 409)
      log(`handoff failed: ${error.stack ?? error}`)
      return json({ error: 'failed', detail: error.message }, 500)
    }
    return state(body.sessionId)
  }
}

export function createListener({ dsh, failures, handoffs, handBack }) {
  return (session, event) => {
    failures.observe(session, event)
    if (event.type === 'user/message' && event.data.source?.kind === NOTE_KIND) handBack.delivered(session.id)
    if (event.type === 'job/settled') {
      try { handoffs.jobEnded(session.id, event.data) } catch (error) { log(`could not record the end of a background job: ${error.message}`) }
    }
    // A queued message says who sent it before its turn starts.
    if (event.type === 'agent/inbox/spliced' && event.data.inserted.some(isFromUser)) handoffs.userReturned(session.id)
    else if (event.type === 'turn/start' && handoffs.hasWork(session.id)) {
      dsh.agent(session.id).then((agent) => {
        log(`stopped a turn DSH started by itself in session ${session.id}; another tool has the work`)
        dsh.interrupt(agent)
      }).catch((error) => log(`could not stop DSH: ${error.message}`))
    }
  }
}

/** Adds what the other tool did to the first step that answers the user again. */
export function createPreStep(handBack) {
  return async ({ agent, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted || !decision.messages.some(isFromUser)) return decision
    try {
      const message = handBack.message(agent.session.id)
      return message ? { ...decision, messages: [...decision.messages, message] } : decision
    } catch (error) {
      log(`could not tell DSH what the other tool did: ${error.message}`)
      return decision
    }
  }
}

export function apply(ctx, config) {
  const missing = process.platform === 'win32' ? ['a POSIX shell'] : missingApis(ctx)
  if (missing.length > 0) {
    log(`turned off: this DSH version has no ${missing.join(', ')}`)
    ctx.effect(() => ctx.connection.fetch.register({
      path: PATH, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: async () => json({ error: 'unsupported' }, 501),
    }), `${name}: route`)
    return
  }
  const failures = createFailureTracker({ outageMs: () => config.outageMinutes.get() * 60_000 })
  const dsh = createDsh(ctx)
  const root = recordRoot()
  const handBack = createHandBack({ root })
  const handoffs = createHandoffs({
    dsh, failures, log, root, handBack,
    tools: () => {
      const custom = customTool({ name: config.customName.get(), command: config.customCommand.get() })
      return custom ? { ...TOOLS, custom } : TOOLS
    },
    settings: { automatic: () => config.automatic.get(), order: () => config.order.get() },
  })
  ctx.on('session/event', createListener({ dsh, failures, handoffs, handBack }))
  ctx.on('agent/pre-step', createPreStep(handBack))
  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (frame.type === 'chunk') failures.responding(agent.session.id)
  })
  ctx.effect(() => () => handoffs.dispose(), `${name}: handoffs`)
  // Exact connection routes accept only the signed-in owner of this DSH.
  ctx.effect(() => ctx.connection.fetch.register({
    path: PATH, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: createFetch(handoffs),
  }), `${name}: route`)
}
