import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFailureTracker } from '../src/failures.js'
import { createHandoffs } from '../src/handoff.js'
import { customTool, TOOLS } from '../src/tools.js'

// The tools' logs go to the temp folder; keep them out of the real one.
process.env.TMPDIR = mkdtempSync(join(tmpdir(), 'handoff-tmp-'))
process.on('exit', () => rmSync(process.env.TMPDIR, { recursive: true, force: true }))

const session = { id: 's1', header: {} }
const failTurn = { type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'SERVER' } } } }

const queuedMessage = { source: { kind: 'user' }, content: [{ type: 'text', text: 'do B instead' }] }

function setup(t, { automatic = true, order = ['claude', 'cursor'], reviewed = true, writable = true, unavailable = {}, unguarded = [], missing = [], custom, queued = [], during = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'handoff-'))
  const terminals = []
  const steps = []
  const options = { automatic, custom }
  const failures = createFailureTracker({ outageMs: () => 180_000 })
  const step = async (name) => { steps.push(name); await during[name]?.() }
  const dsh = {
    agent: async (id) => ({ id, session: { id, header: { origin: id === 'child' ? 'subagent' : undefined } } }),
    isDelegated: (agent) => agent.session.header.origin !== undefined,
    startsUnprompted: () => reviewed,
    mayWrite: () => writable,
    // Like DSH, stopping a turn logs its end, which clears the failure.
    stop: async () => { await step('stop'); failures.observe(session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } }); return queued },
    requeue: (_agent, messages) => { steps.push(`requeue ${messages.length}`) },
    transcript: async () => { await step('transcript'); return { markdown: '# conversation\n', jobs: [] } },
    openTerminal: async (_agent, request) => {
      await step('terminal')
      const terminal = {
        ...request, current: 'shell',
        type: async (command, { submit }) => { await step('type'); Object.assign(terminal, { command, submit, current: submit ? 'tool' : 'shell' }) },
        close: async () => { steps.push('close') },
        end: async () => { await step('end'); terminal.current = 'closed' },
        state: async () => terminal.current,
      }
      terminals.push(terminal)
      return terminal
    },
  }
  const handoffs = createHandoffs({
    dsh, failures, log: () => {}, root, pollMs: 5, launchMs: 30,
    settings: { automatic: () => options.automatic, order: () => order },
    unavailableReason: async (id) => { await during.check?.(); return unavailable[id] },
    isUnguarded: (id) => unguarded.includes(id),
    findTool: (id) => `/bin/${id}`,
    isInstalled: (id) => !missing.includes(id),
    tools: () => (options.custom ? { ...TOOLS, custom: customTool(options.custom) } : TOOLS),
  })
  t.after(() => { handoffs.dispose(); rmSync(root, { recursive: true }) })
  return {
    handoffs, terminals, steps, options, failures,
    fail: () => failures.observe(session, failTurn),
    report: (line) => appendFileSync(join(terminals.at(-1).env.DSH_HANDOFF_DIR, 'events'), `${line}\n`),
    until: async (check) => {
      for (let i = 0; i < 200; i += 1) {
        if (check()) return
        await new Promise((resolve) => { setTimeout(resolve, 5) })
      }
      assert.fail(`never happened: ${check}`)
    },
    settle: () => new Promise((resolve) => { setTimeout(resolve, 60) }),
  }
}
const code = (expected) => (error) => error.code === expected

test('DSH works until the terminal is ready, then stops before the tool starts', async (t) => {
  const s = setup(t, { queued: [queuedMessage] })
  await s.handoffs.startByHand('s1', 'claude')
  assert.deepEqual(s.steps, ['terminal', 'stop', 'transcript', 'type'])
  const [{ env, title, submit, command }] = s.terminals
  assert.match(command, /^\/bin\/claude /)
  assert.equal(title, 'Claude Code')
  assert.equal(submit, true)
  assert.equal(readFileSync(join(env.DSH_HANDOFF_DIR, 'conversation.md'), 'utf8'), '# conversation\n')
  assert.match(readFileSync(join(env.DSH_HANDOFF_DIR, 'brief.md'), 'utf8'), /## Sent by the user, not yet read by DSH\n\n> do B instead\n$/)
  assert.deepEqual(s.handoffs.view('s1'), { kind: 'handoff', tool: 'claude', label: 'Claude Code', phase: 'running', unguarded: false, failure: null, next: 'cursor' })
})

test('other access modes leave the command waiting for Enter', async (t) => {
  const s = setup(t, { reviewed: false })
  await s.handoffs.startByHand('s1', 'cursor')
  assert.equal(s.terminals[0].submit, false)
  assert.equal(s.handoffs.view('s1').phase, 'waiting')
  s.terminals[0].current = 'tool'
  await s.until(() => s.handoffs.view('s1').phase === 'running')
})

test('a tool that asks nothing waits for Enter even in Full access', async (t) => {
  const s = setup(t, { unguarded: ['cursor'] })
  await s.handoffs.startByHand('s1', 'cursor')
  assert.equal(s.terminals[0].submit, false)
  const view = s.handoffs.view('s1')
  assert.deepEqual([view.phase, view.unguarded], ['waiting', true])
})

test('a failure is offered, and one automatic start is accepted per failure', async (t) => {
  const s = setup(t)
  s.fail()
  const offer = s.handoffs.view('s1')
  assert.equal(offer.kind, 'offer')
  assert.equal(offer.automatic, true)
  assert.equal(offer.next, 'claude')
  await assert.rejects(s.handoffs.startAutomatically('s1', 'other'), code('stale'))
  const [first, second] = await Promise.allSettled([1, 2].map(() => s.handoffs.startAutomatically('s1', offer.failureId)))
  assert.equal(first.status, 'fulfilled')
  assert.equal(second.reason.code, 'stale')
  assert.equal(s.terminals.length, 1)
})

test('with automatic off the failure is still offered, without a countdown', async (t) => {
  const s = setup(t, { automatic: false })
  s.fail()
  const offer = s.handoffs.view('s1')
  assert.equal(offer.automatic, false)
  await assert.rejects(s.handoffs.startAutomatically('s1', offer.failureId), code('stale'))
})

test('a dismissed failure stays dismissed', async (t) => {
  const s = setup(t)
  s.fail()
  const { failureId } = s.handoffs.view('s1')
  s.handoffs.dismiss('s1')
  assert.equal(s.handoffs.view('s1'), null)
  await assert.rejects(s.handoffs.startAutomatically('s1', failureId), code('stale'))
})

test('an untouched handoff moves to the next tool, then stops', async (t) => {
  const s = setup(t)
  s.fail()
  await s.handoffs.startAutomatically('s1', s.handoffs.view('s1').failureId)
  s.report('failed rate_limit')
  await s.until(() => s.terminals.length === 2)
  assert.equal(s.terminals[1].title, 'Cursor')
  assert.match(s.terminals[1].env.DSH_HANDOFF_PROMPT, /Claude Code was asked to continue it first/)
  s.report('failed rate_limit')
  await s.until(() => s.handoffs.view('s1').phase === 'failed')
  await s.settle()
  assert.equal(s.terminals.length, 2, 'it must not loop back to the first tool')
  assert.equal(s.handoffs.view('s1').next, null)
})

for (const [name, arrange] of [
  ['work had begun', (s) => s.report('worked')],
  ['automatic was turned off meanwhile', (s) => { s.options.automatic = false }],
]) {
  test(`the next tool is only suggested when ${name}`, async (t) => {
    const s = setup(t)
    s.fail()
    await s.handoffs.startAutomatically('s1', s.handoffs.view('s1').failureId)
    arrange(s)
    s.report('failed rate_limit')
    await s.until(() => s.handoffs.view('s1').phase === 'failed')
    await s.settle()
    assert.equal(s.terminals.length, 1)
    assert.equal(s.handoffs.view('s1').next, 'cursor')
  })
}

test('a handoff started by hand never moves on by itself', async (t) => {
  const s = setup(t)
  await s.handoffs.startByHand('s1', 'claude')
  s.report('failed rate_limit')
  await s.until(() => s.handoffs.view('s1').phase === 'failed')
  await s.settle()
  assert.equal(s.terminals.length, 1)
})

test('unavailable tools are skipped, and none left is an error that is not retried', async (t) => {
  const one = setup(t, { unavailable: { claude: 'signed-out' } })
  one.fail()
  await one.handoffs.startAutomatically('s1', one.handoffs.view('s1').failureId)
  assert.equal(one.terminals[0].title, 'Cursor')

  const none = setup(t, { unavailable: { claude: 'signed-out', cursor: 'not-installed' } })
  none.fail()
  await assert.rejects(none.handoffs.startAutomatically('s1', none.handoffs.view('s1').failureId), code('no-tool'))
  assert.deepEqual(none.steps, [], 'DSH must keep running when nothing can take over')
  assert.equal(none.handoffs.view('s1').automatic, false)
})

test('the order setting decides, and ignores unknown or repeated tools', async (t) => {
  const s = setup(t, { order: ['cursor', 'nope', 'cursor'] })
  s.fail()
  const offer = s.handoffs.view('s1')
  assert.deepEqual(offer.tools, ['cursor'])
  assert.equal(offer.next, 'cursor')
})

test('only installed tools are offered, or all of them when there are none', async (t) => {
  const some = setup(t, { order: ['claude', 'codex', 'cursor'], missing: ['claude', 'codex'] })
  some.fail()
  assert.deepEqual([some.handoffs.view('s1').tools, some.handoffs.view('s1').next], [['cursor'], 'cursor'])
  assert.deepEqual(some.handoffs.tools().filter((tool) => tool.pickable), [{ id: 'cursor', label: 'Cursor', pickable: true }])
  await some.handoffs.startByHand('s1', 'cursor')
  assert.equal(some.handoffs.view('s1').next, null, 'nothing installed is left to switch to')

  const none = setup(t, { missing: ['claude', 'cursor', 'codex'] })
  assert.deepEqual(none.handoffs.tools().filter((tool) => tool.pickable).map(({ id }) => id), ['claude', 'cursor', 'codex'])
  none.fail()
  assert.equal(none.handoffs.view('s1').automatic, false, 'a countdown to nothing')
})

test('an installed tool outside the order is offered when none in it is, but never started by itself', async (t) => {
  const s = setup(t, { missing: ['claude', 'cursor', 'codex'], custom: { command: 'agent' } })
  s.fail()
  const { tools, automatic, next } = s.handoffs.view('s1')
  assert.deepEqual([tools, automatic, next], [['custom'], false, null])

  const picked = setup(t, { order: ['codex'], missing: ['codex'] })
  await picked.handoffs.startByHand('s1', 'claude')
  assert.equal(picked.handoffs.view('s1').next, null)
})

test('a signed-out tool is refused by hand, except Codex, which may not need a login', async (t) => {
  const s = setup(t, { unavailable: { claude: 'signed-out', codex: 'signed-out' } })
  await assert.rejects(s.handoffs.startByHand('s1', 'claude'), code('signed-out'))
  await s.handoffs.startByHand('s1', 'codex')
  assert.equal(s.terminals[0].title, 'Codex')
})

test('Codex may not write where DSH could not', async (t) => {
  for (const [writable, sandbox] of [[true, 'workspace-write'], [false, 'read-only']]) {
    const s = setup(t, { reviewed: false, writable })
    await s.handoffs.startByHand('s1', 'codex')
    assert.match(s.terminals[0].command, new RegExp(` --sandbox ${sandbox} `))
  }
})

test('a changed custom command replaces the old one, and a cleared one is refused', async (t) => {
  const s = setup(t, { custom: { name: 'One', command: 'one' } })
  await s.handoffs.startByHand('s1', 'custom')
  s.terminals[0].current = 'tool'
  await assert.rejects(s.handoffs.startByHand('s1', 'custom'), code('working'))
  s.options.custom = { name: 'Two', command: 'two' }
  await s.handoffs.startByHand('s1', 'custom')
  assert.deepEqual([s.terminals[0].current, s.terminals[1].title], ['closed', 'Two'])

  const cleared = setup(t, { custom: { command: 'one' } })
  const starting = cleared.handoffs.startByHand('s1', 'custom')
  cleared.options.custom = undefined
  await assert.rejects(starting, code('unknown-tool'))
  assert.deepEqual(cleared.steps, [])

  let late
  late = setup(t, { custom: { command: 'one' }, during: { check: () => { late.options.custom = undefined } } })
  await late.handoffs.startByHand('s1', 'custom')
  assert.equal(late.terminals[0].command, 'one "$DSH_HANDOFF_PROMPT"', 'what the user picked')
})

test('a custom command waits for Enter even in Full access, and can be one of the tools', async (t) => {
  const s = setup(t, { order: ['custom', 'claude'], custom: { name: 'My agent', command: 'agent run' } })
  assert.deepEqual(s.handoffs.tools().at(-1), { id: 'custom', label: 'My agent', pickable: true })
  s.fail()
  await s.handoffs.startAutomatically('s1', s.handoffs.view('s1').failureId)
  assert.deepEqual([s.terminals[0].title, s.terminals[0].command, s.terminals[0].submit], ['My agent', 'agent run "$DSH_HANDOFF_PROMPT"', false])
  assert.deepEqual([s.handoffs.view('s1').label, s.handoffs.view('s1').phase], ['My agent', 'waiting'])

  const unset = setup(t, { order: ['custom', 'claude'] })
  unset.fail()
  assert.deepEqual(unset.handoffs.view('s1').tools, ['claude'])
  await assert.rejects(unset.handoffs.startByHand('s1', 'custom'), code('unknown-tool'))
})

test('subagent sessions are refused', async (t) => {
  const s = setup(t)
  await assert.rejects(s.handoffs.startByHand('child', 'claude'), code('subagent'))
})

test('writing to DSH again ends the handoff, and nothing starts beside the running tool', async (t) => {
  const s = setup(t)
  await s.handoffs.startByHand('s1', 'claude')
  assert.equal(s.handoffs.hasWork('s1'), true, 'a turn DSH starts by itself must be stopped')
  s.handoffs.userReturned('s1')
  assert.equal(s.handoffs.hasWork('s1'), false, 'the user\'s own turn must not be')
  assert.equal(s.handoffs.view('s1'), null)
  s.fail()
  const offer = s.handoffs.view('s1')
  assert.equal(offer.automatic, false, 'Claude Code is still running')
  await assert.rejects(s.handoffs.startAutomatically('s1', offer.failureId), code('stale'))
  s.report('failed rate_limit')
  await s.settle()
  assert.equal(s.terminals.length, 1)
})

test('a provider that recovers while the handoff starts keeps its turn', async (t) => {
  let s
  s = setup(t, { during: { check: () => { s.failures.observe(session, { type: 'assistant/message', data: {} }) } } })
  s.fail()
  await assert.rejects(s.handoffs.startAutomatically('s1', s.handoffs.view('s1').failureId), code('stale'))
  assert.deepEqual(s.steps, ['terminal', 'close'])
})

for (const [when, stopped] of [['terminal', false], ['transcript', true]]) {
  test(`a message sent to DSH while the handoff is at "${when}" wins`, async (t) => {
    let s
    s = setup(t, { queued: [queuedMessage], during: { [when]: () => { s.handoffs.userReturned('s1') } } })
    await assert.rejects(s.handoffs.startByHand('s1', 'claude'), code('interrupted'))
    assert.ok(!s.steps.includes('type'), 'the tool must not start')
    assert.equal(s.steps.includes('requeue 1'), stopped, 'messages taken from DSH go back')
    assert.equal(s.steps.at(-1), 'close')
  })
}

for (const when of ['terminal', 'transcript', 'type']) {
  test(`when "${when}" fails the failure is offered again, without a countdown`, async (t) => {
    const s = setup(t, { queued: [queuedMessage], during: { [when]: () => { throw new Error('no space left') } } })
    s.fail()
    await assert.rejects(s.handoffs.startAutomatically('s1', s.handoffs.view('s1').failureId), /no space left/)
    const offer = s.handoffs.view('s1')
    assert.deepEqual([offer?.kind, offer?.automatic], ['offer', false])
    assert.equal(s.steps.includes('requeue 1'), when !== 'terminal')
    assert.equal(s.handoffs.hasWork('s1'), false)
  })
}

test('a tool counts as started once it runs, not while its command waits', async (t) => {
  const s = setup(t, { reviewed: false })
  await s.handoffs.startByHand('s1', 'claude')
  const { env } = s.terminals[0]
  const facts = () => JSON.parse(readFileSync(join(env.DSH_HANDOFF_DIR, 'handoff.json'), 'utf8'))
  await s.settle()
  assert.deepEqual([facts().sessionId, facts().label, facts().log, facts().started], ['s1', 'Claude Code', env.DSH_HANDOFF_LOG, undefined])
  assert.ok(env.DSH_HANDOFF_SETTINGS.includes(`Edit(/${env.DSH_HANDOFF_LOG})`))
  assert.ok(env.DSH_HANDOFF_PROMPT.includes(env.DSH_HANDOFF_LOG))
  s.terminals[0].current = 'tool'
  await s.until(() => facts().started)
})

test('switching tools ends the one still at work first', async (t) => {
  const s = setup(t)
  await s.handoffs.startByHand('s1', 'claude')
  s.steps.length = 0
  await s.handoffs.startByHand('s1', 'cursor')
  assert.deepEqual(s.steps, ['terminal', 'stop', 'transcript', 'end', 'type'])
  assert.equal(s.terminals[0].current, 'closed')
  assert.equal(s.handoffs.view('s1').tool, 'cursor')
})

for (const event of ['failed rate_limit', 'idle']) {
  test(`a tool that reported "${event}" keeps its tab when the next one starts`, async (t) => {
    const s = setup(t)
    await s.handoffs.startByHand('s1', 'claude')
    s.report(event)
    await s.settle()
    await s.handoffs.startByHand('s1', 'cursor')
    assert.ok(!s.steps.includes('end'))
  })
}

test('a failed tool the user gets going again is ended by a switch, even before the next poll', async (t) => {
  const s = setup(t)
  await s.handoffs.startByHand('s1', 'claude')
  s.report('busy\nfailed rate_limit')
  await s.until(() => s.handoffs.view('s1').phase === 'failed')
  s.report('busy')
  await s.handoffs.startByHand('s1', 'cursor')
  assert.ok(s.steps.includes('end'))
})

test('a tool still at work is not replaced by itself; a finished one is, and the new one is told', async (t) => {
  const s = setup(t)
  await s.handoffs.startByHand('s1', 'claude')
  await assert.rejects(s.handoffs.startByHand('s1', 'claude'), code('working'))
  assert.equal(s.terminals.length, 1)
  s.report('idle')
  await s.handoffs.startByHand('s1', 'claude')
  assert.match(s.terminals[1].env.DSH_HANDOFF_PROMPT, /Claude Code was asked to continue it first/)
})

for (const [name, arrange, options] of [
  ['exited', async (s) => { s.terminals[0].current = 'shell'; await s.until(() => s.handoffs.view('s1').phase === 'ended') }],
  ['was closed a moment ago', async (s) => { s.terminals[0].current = 'closed' }],
  ['never ran', async () => {}, { reviewed: false }],
]) {
  test(`a tool that ${name} can be picked again`, async (t) => {
    const s = setup(t, options)
    await s.handoffs.startByHand('s1', 'claude')
    await arrange(s)
    await s.handoffs.startByHand('s1', 'claude')
    assert.equal(s.terminals.length, 2)
    if (name === 'exited') assert.ok(!s.steps.includes('end'), 'its output can still be read')
  })
}

test('a first tool that will not close keeps the session', async (t) => {
  const s = setup(t, { during: { end: () => { throw new Error('still there') } } })
  await s.handoffs.startByHand('s1', 'claude')
  await assert.rejects(s.handoffs.startByHand('s1', 'cursor'), /still there/)
  assert.equal(s.handoffs.hasWork('s1'), true)
  assert.equal(s.handoffs.view('s1').tool, 'claude')
})

test('a tool the user gets going again while the next one starts keeps the session', async (t) => {
  let s
  let armed = false
  s = setup(t, { during: { terminal: () => { if (armed) appendFileSync(join(s.terminals[0].env.DSH_HANDOFF_DIR, 'events'), 'busy\n') } } })
  s.fail()
  await s.handoffs.startAutomatically('s1', s.handoffs.view('s1').failureId)
  armed = true
  s.report('failed rate_limit')
  await s.until(() => s.steps.at(-1) === 'close')
  await s.until(() => s.handoffs.view('s1').phase === 'running')
  assert.equal(s.handoffs.view('s1').tool, 'claude')
  assert.ok(!s.steps.includes('end'))
})

test('a new provider failure still tells the next tool who had the session', async (t) => {
  const s = setup(t)
  await s.handoffs.startByHand('s1', 'claude')
  s.handoffs.userReturned('s1')
  s.fail()
  await s.handoffs.startByHand('s1', 'cursor')
  assert.match(s.terminals[1].env.DSH_HANDOFF_PROMPT, /Claude Code was asked to continue it first/)
})

for (const [what, stop, error] of [
  ['a message to DSH', (s) => s.handoffs.userReturned('s1'), code('interrupted')],
  ['turning the plugin off', (s) => s.handoffs.dispose(), /dsh-outage-handoff stopped/],
]) {
  test(`${what} while the first tool is closing keeps the next one from starting`, async (t) => {
    let s
    s = setup(t, { during: { end: () => stop(s) } })
    await s.handoffs.startByHand('s1', 'claude')
    s.steps.length = 0
    await assert.rejects(s.handoffs.startByHand('s1', 'cursor'), error)
    assert.ok(!s.steps.includes('type'))
    assert.equal(s.steps.at(-1), 'close')
    assert.equal(s.handoffs.hasWork('s1'), false)
  })
}

test('a waiting command the user walked away from does not block later handoffs', async (t) => {
  const s = setup(t, { reviewed: false })
  await s.handoffs.startByHand('s1', 'claude')
  s.handoffs.userReturned('s1')
  s.fail()
  assert.equal(s.handoffs.view('s1').automatic, true)
})

test('a failed tool the user gets going again has the work again', async (t) => {
  const s = setup(t)
  await s.handoffs.startByHand('s1', 'claude')
  s.report('failed rate_limit')
  await s.until(() => s.handoffs.view('s1').phase === 'failed')
  assert.equal(s.handoffs.hasWork('s1'), false)
  s.report('worked')
  await s.until(() => s.handoffs.view('s1').phase === 'running')
  assert.equal(s.handoffs.hasWork('s1'), true)
})

for (const [when, steps] of [['terminal', ['terminal', 'close']], ['transcript', ['terminal', 'stop', 'transcript', 'requeue 1', 'close']]]) {
  test(`turning the plugin off at "${when}" starts nothing`, async (t) => {
    let s
    s = setup(t, { queued: [queuedMessage], during: { [when]: () => { s.handoffs.dispose() } } })
    await assert.rejects(s.handoffs.startByHand('s1', 'claude'), /dsh-outage-handoff stopped/)
    assert.deepEqual(s.steps, steps)
  })
}

test('a tool that exits or never starts is reported', async (t) => {
  const s = setup(t)
  await s.handoffs.startByHand('s1', 'claude')
  await s.settle()
  assert.equal(s.handoffs.view('s1').phase, 'running')
  s.terminals[0].current = 'shell'
  await s.until(() => s.handoffs.view('s1').phase === 'ended')
  assert.equal(s.handoffs.view('s1').next, 'cursor')
  assert.equal(s.handoffs.hasWork('s1'), false, 'DSH may work again')

  const missing = setup(t)
  await missing.handoffs.startByHand('s1', 'claude')
  missing.terminals[0].current = 'shell'
  await missing.until(() => missing.handoffs.view('s1').phase === 'ended')
})

test('closing the terminal ends the handoff', async (t) => {
  const s = setup(t)
  await s.handoffs.startByHand('s1', 'claude')
  s.terminals[0].current = 'closed'
  await s.until(() => s.handoffs.view('s1') === null)
})
