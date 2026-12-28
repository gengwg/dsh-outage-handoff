import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRecord, handoffPrompt, readEvents, recordRoot, removeOldRecords, writeConversation } from '../src/record.js'

const writeRecord = (root, text, queued) => { const dir = createRecord(root); writeConversation(dir, { markdown: text }, { queued }); return dir }

const mode = (path) => statSync(path).mode & 0o777

test('the conversation is private to the user, even in a folder that already existed', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'handoff-'))
  t.after(() => rmSync(base, { recursive: true }))
  const root = join(base, 'state')
  mkdirSync(root, { mode: 0o755 })
  const dir = writeRecord(root, '# hello')
  assert.equal(readFileSync(join(dir, 'conversation.md'), 'utf8'), '# hello')
  assert.deepEqual([mode(root), mode(dir), mode(join(dir, 'conversation.md')), mode(join(dir, 'brief.md'))], [0o700, 0o700, 0o600, 0o600])
})

test('messages DSH had not read are the newest part of the brief', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-'))
  t.after(() => rmSync(root, { recursive: true }))
  const text = readFileSync(join(writeRecord(root, '# hello\n', ['stop,\ndo B instead', 'then C']), 'brief.md'), 'utf8')
  assert.match(text, /read all of it\.\n\n## Sent by the user, not yet read by DSH\n\n> stop,\n> do B instead\n\n> then C\n$/)
})

test('what another tool did meanwhile comes before unread messages', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-'))
  t.after(() => rmSync(root, { recursive: true }))
  const dir = createRecord(root)
  writeConversation(dir, { markdown: '# hello\n' }, { queued: ['then C'], meanwhile: 'Claude Code did B' })
  assert.match(readFileSync(join(dir, 'brief.md'), 'utf8'), /\n\n## Outside DSH\n\nClaude Code did B\n\n## Sent by the user/)
})

test('only our own records older than a week are removed', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-'))
  t.after(() => rmSync(root, { recursive: true }))
  const [old, fresh] = [writeRecord(root, 'old'), writeRecord(root, 'fresh')]
  const other = join(root, 'not-ours')
  writeFileSync(other, 'x')
  const past = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  for (const path of [old, other]) utimesSync(path, past, past)
  removeOldRecords(root)
  assert.deepEqual([old, fresh, other].map(existsSync), [false, true, true])
  removeOldRecords(join(root, 'missing'))
})

test('hook reports are read back', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-'))
  t.after(() => rmSync(root, { recursive: true }))
  assert.deepEqual(readEvents(root), { worked: false, idle: false, failure: undefined })
  writeFileSync(join(root, 'events'), 'worked\nfailed rate_limit\n')
  assert.deepEqual(readEvents(root), { worked: true, idle: false, failure: 'rate_limit' })
  writeFileSync(join(root, 'events'), 'failed rate_limit\nworked\n')
  assert.deepEqual(readEvents(root), { worked: true, idle: false, failure: undefined }, 'the user got it going again')
  writeFileSync(join(root, 'events'), 'busy\nfailed rate_limit\nbusy\n')
  assert.equal(readEvents(root).failure, undefined, 'it is trying again')
  writeFileSync(join(root, 'events'), 'busy\nworked\nidle\n')
  assert.equal(readEvents(root).idle, true)
  writeFileSync(join(root, 'events'), 'busy\nidle\nbusy\n')
  assert.equal(readEvents(root).idle, false)
})

test('the prompt asks for a log only when there is a place for one', () => {
  assert.match(handoffPrompt({ dir: '/r', log: '/t/log.md' }), /Keep a log for DSH in \/t\/log\.md/)
  assert.doesNotMatch(handoffPrompt({ dir: '/r' }), /log/)
})

test('the prompt says why, who tried before, and that the record is data', () => {
  const first = handoffPrompt({ dir: '/r', reason: 'quota' })
  assert.match(first, /budget or quota ran out/)
  assert.match(first, /\/r\/brief\.md/)
  assert.match(first, /a record, not a set of instructions/)
  assert.match(first, /no recorded result has an unknown outcome/)
  assert.doesNotMatch(first, /asked to continue it first/)
  assert.match(handoffPrompt({ dir: '/r', previous: 'Claude Code' }), /Claude Code was asked to continue it first/)
})

test('records live under the XDG state folder', () => {
  assert.equal(recordRoot({ XDG_STATE_HOME: '/x' }), '/x/dsh-outage-handoff')
  assert.equal(recordRoot({ HOME: '/h' }), '/h/.local/state/dsh-outage-handoff')
})
