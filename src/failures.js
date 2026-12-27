// Tracks provider failures per session from DSH's durable session events. The
// log is used instead of the agent's request hook because that hook was renamed
// between DSH 0.3 and 0.4, which silently disabled every listener.
import { randomUUID } from 'node:crypto'

const REASON_BY_CODE = {
  QUOTA: 'quota',
  ACCOUNT_QUOTA: 'quota',
  RATE_LIMIT: 'rate-limit',
  SERVER: 'outage',
  TIMEOUT: 'outage',
  TRANSPORT: 'outage',
  EMPTY_RESPONSE: 'outage',
}
// OpenRouter and others answer 403 when a budget runs out, which DSH reports as AUTH.
// Both halves must match, so "budget 0 is invalid" is not taken for a used-up budget.
const FUNDS = /\b(?:budget|quota|credits?|balance|funds|spend(?:ing)? (?:limit|cap)|key limit)\b/i
// A request's own thinking budget is a parameter, not money.
const PARAMETER = /\bthinking\b/i
const USED_UP = /exceed|exhaust|insufficient|depleted|used up|r[au]n out|reached|too low|not enough|requires more/i
const QUOTA_CARRIERS = new Set(['AUTH', 'INVALID_REQUEST', 'PI_AI_ERROR'])

/** Why another tool could help, or undefined when the failure is not the provider's. */
export function classifyFailure(failure) {
  if (!failure) return undefined
  const known = REASON_BY_CODE[failure.code]
  if (known) return known
  if (!QUOTA_CARRIERS.has(failure.code)) return undefined
  const message = failure.message ?? ''
  return /payment required/i.test(message) || (FUNDS.test(message) && USED_UP.test(message) && !PARAMETER.test(message)) ? 'quota' : undefined
}

export function createFailureTracker({ now = Date.now, outageMs }) {
  const bySession = new Map()

  function note(sessionId, reason, { provider, final }) {
    const known = bySession.get(sessionId)
    bySession.set(sessionId, {
      id: randomUUID(), firstAt: now(), attempted: false, dismissed: false,
      ...known, provider: provider ?? known?.provider, lastAt: now(), responding: false, reason, final,
    })
  }

  return {
    observe(session, event) {
      // Delegated sessions fail back to their parent, which decides what to do.
      if (session.header?.origin !== undefined) return
      if (event.type === 'llm/retry') {
        const reason = classifyFailure(event.data.failure)
        if (reason) note(session.id, reason, { provider: event.data.provider, final: false })
      } else if (event.type === 'turn/end') {
        const reason = event.data.reason?.kind === 'error' ? classifyFailure(event.data.reason.error) : undefined
        if (reason) note(session.id, reason, { final: true })
        else bySession.delete(session.id)
      } else if (event.type === 'turn/start' || (event.type === 'assistant/message' && !event.data.interrupted)) {
        bySession.delete(session.id)
      }
    },
    /** The provider is answering. DSH logs the reply only once it is complete, which can take minutes. */
    responding(sessionId) {
      const failure = bySession.get(sessionId)
      if (failure) failure.responding = true
    },
    /** The failure worth acting on: the turn has ended, or its retries have kept failing for too long. */
    ready(sessionId) {
      const failure = bySession.get(sessionId)
      if (!failure) return undefined
      const down = !failure.responding && failure.lastAt - failure.firstAt >= outageMs()
      return failure.final || down ? failure : undefined
    },
    forget(sessionId) { bySession.delete(sessionId) },
    /** Put a failure back after a handoff that stopped DSH could not finish. */
    restore(sessionId, failure) { bySession.set(sessionId, { ...failure, final: true }) },
  }
}
