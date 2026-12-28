// The adapter and event wiring against an agent that queues, claims, cancels
// and logs the way DSH 0.4's agent loop does.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backgroundJobs, createDsh } from '../src/dsh.js'
import { createFailureTracker } from '../src/failures.js'
import { createHandoffs } from '../src/handoff.js'
import { customTool } from '../src/tools.js'

// The tools' logs go to the temp folder; keep them out of the real one.
process.env.TMPDIR = mkdtempSync(join(tmpdir(), 'handoff-tmp-'))
process.on('exit', () => rmSync(process.env.TMPDIR, { recursive: true, force: true }))

// index.js builds its settings with DSH's schema library, which only DSH provides.
registerHooks({
  resolve: (specifier, context, next) => (specifier === '@deepseek-ai/schemastery'
    ? { url: 'data:text/javascript,const z=new Proxy(()=>z,{get:()=>z});export default z', shortCircuit: true } : next(specifier, context)),
})
const { createFetch, createListener } = await import('../src/index.js')

const message = (text, kind = 'user') => ({ id: text, source: { kind }, content: [{ type: 'text', text }] })
const texts = (messages) => messages.map(({ id }) => id)

function setup(t, { failTyping = false, events = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'handoff-'))
  const queues = { 'next-turn': [], 'next-step': [] }
  const session = { id: 's1', header: {} }
  let listener = () => {}
  const append = (type, data) => listener(session, { type, data })
  const splice = (target, start, count, inserted) => {
    const removed = queues[target].splice(start, count, ...inserted)
    append('agent/inbox/spliced', { target, start, inserted })
    return removed
  }
  let claimed = []
  const agent = {
    id: 's1', session, status: 'idle', cancels: 0,
    inbox: {
      get nextTurn() { return queues['next-turn'] },
      get nextStep() { return queues['next-step'] },
      append: (target, item) => { splice(target, queues[target].length, 0, [item]) },
      clear: () => { for (const target of ['next-step', 'next-turn']) if (queues[target].length > 0) splice(target, 0, queues[target].length, []) },
    },
    cancel(_cause, { keepInbox = false } = {}) {
      agent.cancels += 1
      if (!keepInbox) agent.inbox.clear()
      if (agent.status === 'idle') return
      agent.settled = Promise.resolve().then(() => {
        if (keepInbox && claimed.length > 0) splice('next-turn', 0, 0, claimed)
        claimed = []
        agent.status = 'idle'
        append('turn/end', { reason: { kind: 'aborted' } })
      })
    },
    whenIdle: async () => { await agent.settled },
    /** Start a turn; `unlogged` keeps its message claimed, as during compaction before the first step. */
    begin({ unlogged = false } = {}) {
      const items = splice('next-turn', 0, 1, [])
      agent.status = 'running'
      append('turn/start', { turn: 1 })
      if (unlogged) claimed = items
    },
  }
  const terminal = {
    info: { state: 'running' }, revision: 1, pid: 1, typed: '', closed: false,
    drain: async () => {}, read: () => ({ text: '$ ' }), release() {},
    async write(data) { if (failTyping) throw new Error('user-control'); terminal.typed += data },
    async close() { terminal.closed = true },
    inspectForeground: async () => ({ processGroupId: 2 }),
  }
  const ctx = {
    sessionController: { resolveAgent: async () => ({ agent }) },
    permissionPresets: { current: () => 'auto' },
    workingDirectory: { get: () => '/work' },
    sessionQuery: { readSession: async () => ({ events }) },
    terminalController: { openForAgent: async () => terminal },
  }
  const dsh = createDsh(ctx, { loadFormatter: async () => ({ formatSessionMarkdown: () => '# record\n' }) })
  const failures = createFailureTracker({ outageMs: () => 180_000 })
  const handoffs = createHandoffs({
    dsh, failures, root, log: () => {}, settings: { automatic: () => true, order: () => ['claude'] },
    unavailableReason: async () => undefined, isUnguarded: () => false, findTool: () => '/bin/claude',
  })
  listener = createListener({ dsh, failures, handoffs, handBack: { delivered() {} } })
  t.after(() => { handoffs.dispose(); rmSync(root, { recursive: true }) })
  const send = (item) => agent.inbox.append('next-turn', item)
  return {
    agent, terminal, handoffs, send, append, queue: () => texts(agent.inbox.nextTurn),
    record: (file = 'conversation.md') => readFileSync(join(root, readdirSync(root).find((name) => /^handoff-[0-9a-f-]{36}$/.test(name)), file), 'utf8'),
    fail: () => { agent.status = 'idle'; append('turn/end', { reason: { kind: 'error', error: { code: 'SERVER' } } }) },
  }
}

test('queued messages move to the other tool and leave DSH', async (t) => {
  const s = setup(t)
  s.send(message('first')); s.agent.begin(); s.send(message('second')); s.send(message('job done', 'job'))
  await s.handoffs.startByHand('s1', 'claude')
  assert.match(s.record(), /not yet read by DSH\n\n> second\n$/, 'without what DSH queued itself')
  assert.deepEqual(s.queue(), [])
  assert.match(s.terminal.typed, /^\/bin\/claude .*\r$/)
  assert.equal(s.handoffs.view('s1')?.phase, 'running', 'moving the messages must not look like the user coming back')
})

const started = (jobId, callId, owner = 's1') => ({ type: 'job/registered', data: { jobId, owner, kind: 'bash', label: `run ${jobId}\n--all`, startedAt: 0, toolCall: { callId, rootCallId: callId } } })
const settled = (job, detail) => ({ type: 'job/settled', data: { ...job.data, finishedAt: 1000, status: 'completed', detail } })
const answered = (toolCallId) => ({ type: 'tool/result', data: { message: { toolCallId } } })

test('commands DSH waited for and jobs of another session are not background jobs', () => {
  const [waited, done, open, inherited] = [started('j1', 'c1'), started('j2', 'c2'), started('j3', 'c3'), started('j4', 'c4', 's0')]
  const jobs = backgroundJobs([inherited, waited, settled(waited), answered('c1'), done, answered('c2'), open, answered('c3'), settled(done)], 's1')
  assert.deepEqual(jobs.map(({ jobId, status }) => [jobId, status]), [['j2', 'completed'], ['j3', undefined]])
})

test('the other tool can tell a finished job from one with an unknown outcome, also when it ends later', async (t) => {
  const [done, open, later] = [started('j1', 'c1'), started('j2', 'c2'), started('j3', 'c3')]
  const s = setup(t, { events: [done, answered('c1'), open, answered('c2'), settled(done, 'exit code: 3')] })
  await s.handoffs.startByHand('s1', 'claude')
  assert.match(s.record(), /## DSH background jobs[^]*jobs\.md[^]*look at the list again before you edit/)
  const before = '- j1 started 1970-01-01T00:00:00.000Z: run j1 --all\n- j1 ended 1970-01-01T00:00:01.000Z: completed (exit code: 3)\n- j2 started 1970-01-01T00:00:00.000Z: run j2 --all\n'
  assert.equal(s.record('jobs.md'), before)
  s.append('job/settled', settled(later).data)
  assert.equal(s.record('jobs.md'), before, 'a job from after the handoff is not the tool\'s concern')
  s.append('job/settled', settled(open).data)
  assert.equal(s.record('jobs.md'), `${before}- j2 ended 1970-01-01T00:00:01.000Z: completed\n`)
})

test('without background jobs nothing is said about them', async (t) => {
  const s = setup(t)
  await s.handoffs.startByHand('s1', 'claude')
  assert.doesNotMatch(s.record(), /background/)
})

test('a message DSH had claimed but not started is not lost', async (t) => {
  const s = setup(t)
  s.send(message('only request')); s.agent.begin({ unlogged: true })
  await s.handoffs.startByHand('s1', 'claude')
  assert.match(s.record(), /> only request/)
})

test('a handoff that fails late gives the messages back and offers again', async (t) => {
  const s = setup(t, { failTyping: true })
  s.send(message('first')); s.agent.begin(); s.fail(); s.send(message('second'))
  await assert.rejects(s.handoffs.startByHand('s1', 'claude'), /user-control/)
  assert.deepEqual(s.queue(), ['second'])
  assert.equal(s.handoffs.view('s1')?.kind, 'offer')
  assert.equal(s.terminal.closed, true)
})

test('during a handoff, DSH may not start by itself, but the user and the Retry button may', async (t) => {
  for (const [kind, stopped] of [['job', true], ['schedule', true], ['user', false], ['retry', false], ['user-question-reply', false]]) {
    const s = setup(t)
    await s.handoffs.startByHand('s1', 'claude')
    s.send(message('wake', kind)); s.agent.begin()
    for (let i = 0; i < 200 && (i === 0 || (stopped && !s.agent.cancels)); i += 1) await new Promise((resolve) => { setTimeout(resolve, 5) })
    assert.equal(s.agent.cancels, stopped ? 1 : 0, kind)
  }
})

test('with nothing replaced, only what is on this computer is listed, and a custom command starts', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-'))
  const typed = []
  const handoffs = createHandoffs({
    root, log: () => {}, settings: { automatic: () => false, order: () => ['ghost', 'custom'] },
    failures: createFailureTracker({ outageMs: () => 1 }),
    tools: () => ({ ghost: { label: 'Ghost', executable: 'no-such-agent-cli' }, custom: customTool({ name: 'Mine', command: 'mine' }) }),
    dsh: {
      agent: async () => ({}), isDelegated: () => false, startsUnprompted: () => true, mayWrite: () => true, stop: async () => [], transcript: async () => ({ markdown: '', jobs: [] }),
      openTerminal: async () => ({ type: async (...args) => { typed.push(args) }, close: async () => {}, state: async () => 'shell' }),
    },
  })
  t.after(() => { handoffs.dispose(); rmSync(root, { recursive: true }) })
  const ask = createFetch(handoffs)
  const { tools } = await (await ask(new Request('http://dsh/?sessionId=s1'))).json()
  assert.deepEqual(tools, [{ id: 'ghost', label: 'Ghost', pickable: false }, { id: 'custom', label: 'Mine', pickable: true }])
  const response = await ask(new Request('http://dsh/', { method: 'POST', body: JSON.stringify({ sessionId: 's1', action: 'start', tool: 'custom' }) }))
  assert.equal((await response.json()).notice.label, 'Mine')
  assert.deepEqual(typed, [['mine "$DSH_HANDOFF_PROMPT"', { submit: false }]])
})

test('only known access modes let another tool write or start by itself', () => {
  for (const [preset, writes, starts] of [['read-only', false, false], ['custom', false, false], ['workspace-write', true, false], ['auto', true, true], ['danger-full-access', true, true]]) {
    const dsh = createDsh({ permissionPresets: { current: () => preset } })
    assert.deepEqual([dsh.mayWrite({}), dsh.startsUnprompted({})], [writes, starts], preset)
  }
})
