import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyFailure, createFailureTracker } from '../src/failures.js'

const session = { id: 's1', header: {} }
const retry = (code, provider = 'openrouter') => ({ type: 'llm/retry', data: { provider, failure: { code, message: '' } } })
const ended = (error) => ({ type: 'turn/end', data: { turn: 1, reason: error ? { kind: 'error', error } : { kind: 'completed' } } })

function setup(outageMs = 180_000) {
  let time = 1000
  const tracker = createFailureTracker({ now: () => time, outageMs: () => outageMs })
  return { tracker, advance: (ms) => { time += ms }, see: (event, from = session) => tracker.observe(from, event) }
}

test('provider failures are classified, and everything else is left alone', () => {
  assert.equal(classifyFailure({ code: 'SERVER' }), 'outage')
  assert.equal(classifyFailure({ code: 'TRANSPORT' }), 'outage')
  assert.equal(classifyFailure({ code: 'RATE_LIMIT' }), 'rate-limit')
  assert.equal(classifyFailure({ code: 'QUOTA' }), 'quota')
  assert.equal(classifyFailure({ code: 'AUTH', message: '403: Workspace monthly budget of $100.00 exceeded' }), 'quota')
  assert.equal(classifyFailure({ code: 'AUTH', message: '401: No auth credentials found' }), undefined)
  assert.equal(classifyFailure({ code: 'INVALID_REQUEST', message: 'request blocked by content filter' }), undefined)
  for (const message of [
    '402 This request requires more credits, or fewer max_tokens', '402 Payment Required',
    'Key limit exceeded (monthly limit)', 'Your credit balance is too low to access the API',
  ]) assert.equal(classifyFailure({ code: 'PI_AI_ERROR', message }), 'quota', message)
  assert.equal(classifyFailure({ code: 'INVALID_REQUEST', message: 'Budget 0 is invalid. This model only works in thinking mode.' }), undefined)
  assert.equal(classifyFailure({ code: 'INVALID_REQUEST', message: 'thinking budget exceeds max_tokens' }), undefined)
  assert.equal(classifyFailure({ code: 'INVALID_REQUEST', message: 'Your credit balance is too low to access the Anthropic API.' }), 'quota')
  assert.equal(classifyFailure({ code: 'UNKNOWN', message: 'EDQUOT: disk quota exceeded, write' }), undefined)
  assert.equal(classifyFailure({ code: 'CONTEXT_WINDOW_EXCEEDED', message: 'prompt is over the credits limit' }), undefined)
  assert.equal(classifyFailure(undefined), undefined)
})

test('a failed turn is ready at once and names the provider seen while retrying', () => {
  const { tracker, see } = setup()
  see(retry('SERVER'))
  assert.equal(tracker.ready('s1'), undefined, 'one retry is not an outage')
  see(ended({ code: 'SERVER' }))
  const failure = tracker.ready('s1')
  assert.equal(failure.reason, 'outage')
  assert.equal(failure.provider, 'openrouter')
  assert.equal(tracker.ready('s1').id, failure.id, 'the same failure keeps its id')
})

test('endless retries count as an outage after the configured time', () => {
  const { tracker, see, advance } = setup()
  see(retry('TRANSPORT'))
  advance(179_999)
  see(retry('TRANSPORT'))
  assert.equal(tracker.ready('s1'), undefined)
  advance(1)
  see(retry('TRANSPORT'))
  assert.equal(tracker.ready('s1').reason, 'outage')
})

test('one retry followed by a long healthy reply is not an outage', () => {
  const { tracker, see, advance } = setup()
  see(retry('SERVER'))
  tracker.responding('s1')
  advance(600_000)
  assert.equal(tracker.ready('s1'), undefined)
})

test('a provider that starts answering after a long outage is left alone', () => {
  const { tracker, see, advance } = setup()
  see(retry('SERVER'))
  advance(200_000)
  see(retry('SERVER'))
  assert.ok(tracker.ready('s1'))
  tracker.responding('s1')
  assert.equal(tracker.ready('s1'), undefined)
  see(retry('SERVER'))
  assert.ok(tracker.ready('s1'), 'and counts again if that reply breaks off too')
})

test('recovery, a new turn, a cancel and a normal end all clear the failure', () => {
  for (const event of [
    { type: 'assistant/message', data: {} }, { type: 'turn/start', data: { turn: 2 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } }, ended(),
  ]) {
    const { tracker, see, advance } = setup()
    see(retry('SERVER'))
    advance(200_000)
    see(retry('SERVER'))
    assert.ok(tracker.ready('s1'))
    see(event)
    assert.equal(tracker.ready('s1'), undefined, event.type)
  }
})

test('partial output from an interrupted request is not a recovery', () => {
  const { tracker, see, advance } = setup()
  see(retry('TRANSPORT'))
  see({ type: 'assistant/message', data: { interrupted: true } })
  advance(200_000)
  see(retry('TRANSPORT'))
  assert.ok(tracker.ready('s1'))
})

test('subagent sessions are ignored', () => {
  const { tracker, see } = setup()
  see(ended({ code: 'SERVER' }), { id: 'child', header: { origin: 'subagent' } })
  assert.equal(tracker.ready('child'), undefined)
})
