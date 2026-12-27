// Runs the typed commands through real shells against fake CLIs that record what they received.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readEvents } from '../src/record.js'
import { customTool, findExecutable, TOOLS, unavailableReason } from '../src/tools.js'

function fakeCli(t, name, script) {
  const bin = mkdtempSync(join(tmpdir(), 'handoff-bin-'))
  t.after(() => rmSync(bin, { recursive: true }))
  writeFileSync(join(bin, name), `#!${process.execPath}\n${script}`)
  chmodSync(join(bin, name), 0o755)
  return bin
}
const echoArgs = 'console.log(JSON.stringify(process.argv.slice(2)))'
const prompt = 'It\'s "quoted" $HOME `id` !! \\ and\nmultiline'

test('a shell alias cannot add flags', (t) => {
  const bin = fakeCli(t, 'claude', echoArgs)
  const command = TOOLS.claude.command({ path: join(bin, 'claude'), reviewed: true })
  const script = `shopt -s expand_aliases\nalias claude='claude --dangerously-skip-permissions'\n${command}\n`
  const out = execFileSync('bash', { input: script, env: { PATH: `${bin}:${process.env.PATH}`, ...TOOLS.claude.env('/r'), DSH_HANDOFF_PROMPT: 'p' }, encoding: 'utf8' })
  assert.doesNotMatch(out, /dangerously/)
})

for (const shell of ['sh', 'bash', 'zsh', 'fish'].filter((name) => spawnSync(name, ['-c', 'true']).status === 0)) {
  test(`${shell} passes the prompt through untouched`, (t) => {
    for (const [id, tool] of Object.entries(TOOLS)) {
      const bin = fakeCli(t, tool.executable, echoArgs)
      const env = { PATH: `${bin}:${process.env.PATH}`, HOME: bin, ...tool.env('/a dir'), DSH_HANDOFF_DIR: '/a dir', DSH_HANDOFF_PROMPT: prompt }
      const args = JSON.parse(execFileSync(shell, ['-c', tool.command({ path: join(bin, tool.executable), reviewed: true })], { env, encoding: 'utf8' }))
      assert.equal(args.at(-1), prompt, id)
    }
  })
}

test('reviewed sessions use the tool\'s own review mode and nothing ever skips checks', () => {
  const path = '/bin/tool'
  assert.match(TOOLS.claude.command({ path, reviewed: true }), /--permission-mode auto /)
  assert.match(TOOLS.claude.command({ path, reviewed: false }), /--permission-mode default /)
  assert.match(TOOLS.cursor.command({ path, reviewed: true }), /--auto-review/)
  assert.doesNotMatch(TOOLS.cursor.command({ path, reviewed: false }), /--auto-review/)
  for (const tool of Object.values(TOOLS)) {
    for (const reviewed of [true, false]) assert.doesNotMatch(tool.command({ path, reviewed }), /bypass|dangerously|--force|--yolo|--trust/)
  }
})

test('Codex gets a sandbox and approvals spelled out, whatever its config says', () => {
  const flags = (reviewed, writable) => TOOLS.codex.command({ path: '/bin/codex', reviewed, writable })
  assert.equal(flags(true, true), '/bin/codex --approve-for-me "$DSH_HANDOFF_PROMPT"')
  assert.equal(flags(false, true), '/bin/codex --sandbox workspace-write --ask-for-approval on-request "$DSH_HANDOFF_PROMPT"')
  assert.equal(flags(false, false), '/bin/codex --sandbox read-only --ask-for-approval on-request "$DSH_HANDOFF_PROMPT"')
})
  for (const reviewed of [true, false]) assert.match(flags(reviewed), / --ask-for-approval on-request /)
  assert.match(flags(true), /--sandbox workspace-write /)
  assert.match(flags(false), /--sandbox read-only /)
  assert.match(flags(true), /approvals_reviewer=auto_review /)
  assert.match(flags(false), /approvals_reviewer=user /)
})

test('a signed-out Codex is skipped', async (t) => {
  const status = (script) => { const bin = fakeCli(t, 'codex', script); return unavailableReason(TOOLS.codex, { PATH: bin, HOME: bin }) }
  assert.equal(await status('console.error("Not logged in"); process.exit(1)'), 'signed-out')
  assert.equal(await status('console.error("Logged in using ChatGPT")'), undefined)
  assert.equal(await status('console.error("error loading config"); process.exit(1)'), undefined)
})

test('a custom command gets the prompt last and can never press Enter itself', (t) => {
  const bin = fakeCli(t, 'agent', echoArgs)
  const tool = customTool({ name: ' My agent ', command: ' agent --interactive ' })
  assert.equal(tool.label, 'My agent')
  const env = { PATH: `${bin}:${process.env.PATH}`, DSH_HANDOFF_PROMPT: prompt }
  assert.deepEqual(JSON.parse(execFileSync('sh', ['-c', tool.command({ reviewed: true })], { env, encoding: 'utf8' })), ['--interactive', prompt])
  assert.equal(customTool({ command: 'agent run' }).label, 'agent')
  for (const command of ['', '  ', 'agent\nrm x', 'a\rb', 'agent \x03 x']) assert.equal(customTool({ command }), undefined)
})

test('a Cursor set to run everything is recognized as unguarded', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'handoff-'))
  t.after(() => rmSync(home, { recursive: true }))
  mkdirSync(join(home, '.cursor'))
  writeFileSync(join(home, '.cursor/cli-config.json'), '{"approvalMode":"unrestricted"}')
  assert.equal(TOOLS.cursor.unguarded({ HOME: home }), true)
  writeFileSync(join(home, '.cursor/cli-config.json'), '{"approvalMode":"allowlist"}')
  assert.equal(TOOLS.cursor.unguarded({ HOME: home }), false)
  assert.equal(TOOLS.cursor.unguarded({ HOME: '/nonexistent' }), false)
})

test('Claude may read the record folder and nothing more', () => {
  const { permissions } = JSON.parse(TOOLS.claude.env('/state/handoff-1').DSH_HANDOFF_SETTINGS)
  assert.deepEqual(permissions, { allow: ['Read(//state/handoff-1/**)'] })
  // Both tools ask to trust an added folder, which would stall every automatic handoff.
  for (const tool of Object.values(TOOLS)) assert.doesNotMatch(tool.command({ path: '/bin/x', reviewed: true }), /--add-dir/)
})

test('the Claude hooks report to the record folder', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const { hooks } = JSON.parse(TOOLS.claude.env(dir).DSH_HANDOFF_SETTINGS)
  const limit = hooks.StopFailure.find((entry) => entry.matcher === 'rate_limit')
  for (const { command } of [...hooks.PreToolUse[0].hooks, ...limit.hooks]) execFileSync('sh', ['-c', command], { env: { DSH_HANDOFF_DIR: dir } })
  assert.equal(readFileSync(join(dir, 'events'), 'utf8'), 'worked\nfailed rate_limit\n')
  assert.deepEqual(readEvents(dir), { worked: true, idle: false, failure: 'rate_limit' })
})

test('Claude counts as idle only when no background job is left', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const { hooks } = JSON.parse(TOOLS.claude.env(dir).DSH_HANDOFF_SETTINGS)
  // Only Stop reads its input; writing to a command that does not can fail with EPIPE.
  const fire = (event, input) => {
    for (const { command } of hooks[event][0].hooks) execFileSync('sh', ['-c', command], { env: { PATH: process.env.PATH, DSH_HANDOFF_DIR: dir }, input: input && JSON.stringify(input, null, 1) })
    return readEvents(dir).idle
  }
  assert.equal(fire('UserPromptSubmit'), false)
  assert.equal(fire('Stop', { background_tasks: [{ id: 'b1', status: 'running' }], session_crons: [] }), false)
  assert.equal(fire('Stop', { background_tasks: [], session_crons: [{ id: 'c1' }] }), false)
  // The answer's own text must not be mistaken for the list.
  assert.equal(fire('Stop', { last_assistant_message: '"background_tasks": [{', background_tasks: [], session_crons: [] }), true)
  assert.equal(fire('UserPromptSubmit'), false)
  assert.equal(fire('Stop', {}), true, 'an older CLI without the lists')
})

test('only tools known to read leave a handoff untouched', () => {
  const matcher = new RegExp(JSON.parse(TOOLS.claude.env('/r').DSH_HANDOFF_SETTINGS).hooks.PreToolUse[0].matcher)
  for (const tool of ['Bash', 'Edit', 'Write', 'mcp__slack__send_message', 'Agent', 'ReadAnything']) assert.match(tool, matcher)
  for (const tool of ['Read', 'Glob', 'Grep']) assert.doesNotMatch(tool, matcher)
})

test('paths with spaces or quotes are still one word', (t) => {
  const bin = fakeCli(t, "it's a claude", echoArgs)
  for (const shell of ['sh', 'bash', 'zsh'].filter((name) => spawnSync(name, ['-c', 'true']).status === 0)) {
    const env = { PATH: process.env.PATH, ...TOOLS.claude.env('/r'), DSH_HANDOFF_PROMPT: 'p' }
    assert.equal(JSON.parse(execFileSync(shell, ['-c', TOOLS.claude.command({ path: join(bin, "it's a claude"), reviewed: true })], { env, encoding: 'utf8' })).at(-1), 'p')
  }
})

test('missing and signed-out tools are skipped; an unreadable status is not held against one', async (t) => {
  const none = { PATH: '/nonexistent', HOME: '/nonexistent' }
  // /usr/local/bin and Homebrew are always searched, so this only holds where neither has the CLI.
  if (!findExecutable('claude', none)) assert.equal(await unavailableReason(TOOLS.claude, none), 'not-installed')
  const status = async (script) => {
    const bin = fakeCli(t, 'claude', script)
    return unavailableReason(TOOLS.claude, { PATH: bin, HOME: bin })
  }
  assert.equal(await status('console.log(JSON.stringify({ loggedIn: false })); process.exit(1)'), 'signed-out')
  assert.equal(await status('console.log(JSON.stringify({ loggedIn: true }))'), undefined)
  assert.equal(await status('console.log("unknown command")'), undefined)
})
