// The whole path in a real DSH: a scripted model provider fails, the notice
// appears in the browser, and a fake `claude`/`cursor-agent` starts in a real
// sidebar terminal. Needs DSH_BIN (the dsh CLI's lib/bin.js), CHROMIUM (a
// Chromium or Chrome binary), playwright-core (PLAYWRIGHT_CORE) and pnpm.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

const { DSH_BIN, CHROMIUM, PLAYWRIGHT_CORE } = process.env
const skip = DSH_BIN && CHROMIUM && PLAYWRIGHT_CORE ? false : 'set DSH_BIN, CHROMIUM and PLAYWRIGHT_CORE'
const repo = new URL('..', import.meta.url).pathname

// Asynchronous, because the model provider DSH talks to runs in this process.
const dsh = (...args) => promisify(execFile)(process.execPath, [DSH_BIN, ...args], { env, cwd: work, timeout: 90_000 })
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })
async function until(what, check, limitMs = 30_000) {
  const deadline = Date.now() + limitMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(100)
  }
}

/** An OpenAI-compatible provider whose next replies the test chooses. */
function startProvider() {
  const provider = { reply: { text: 'READY' }, requests: 0 }
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      if (req.method === 'GET') { res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-model' }] })); return }
      provider.requests += 1
      const reply = typeof provider.reply === 'function' ? provider.reply(JSON.parse(body)) : provider.reply
      const { error, text, tool } = reply
      if (error) {
        res.writeHead(error.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: error.message, code: error.status } }))
        return
      }
      const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'mock-model', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const delta = tool
        ? { role: 'assistant', tool_calls: [{ index: 0, id: `call-${provider.requests}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
        : { role: 'assistant', content: text }
      res.end(`${chunk(delta)}${chunk({}, tool ? 'tool_calls' : 'stop')}data: [DONE]\n\n`)
    })
  })
  return new Promise((resolve) => { server.listen(0, '127.0.0.1', () => { resolve(Object.assign(provider, { server, url: `http://127.0.0.1:${server.address().port}/v1` })) }) })
}

/**
 * A stand-in CLI: signed in, records its arguments and what it could read, then
 * stays open like a real one. While `limit-<name>` exists it runs its
 * StopFailure hook the way Claude Code does when a plan is used up.
 */
const fakeCli = (name, home) => `#!${process.execPath}
const fs = require('node:fs'), { execFileSync } = require('node:child_process')
const args = process.argv.slice(2)
if (args[0] === 'login') { console.error('Logged in using ChatGPT'); process.exit(0) }
if (args[0] === 'auth' || args[0] === 'status') { console.log('{"loggedIn":true,"isAuthenticated":true}'); process.exit(0) }
const dir = process.env.DSH_HANDOFF_DIR
fs.appendFileSync(${JSON.stringify(join(home, `${name}.jsonl`))}, JSON.stringify({ args, cwd: process.cwd(), tty: process.stdin.isTTY, conversation: fs.readFileSync(dir + '/conversation.md', 'utf8') + fs.readFileSync(dir + '/brief.md', 'utf8') }) + '\\n')
fs.writeFileSync(process.env.DSH_HANDOFF_LOG, '- ${name} sent the release note\\n')
console.log('FAKE ${name} RUNNING')
fs.writeFileSync(${JSON.stringify(join(home, `${name}.pid`))}, String(process.pid))
if (fs.existsSync(${JSON.stringify(join(home, `limit-${name}`))}) && args.includes('--settings')) {
  const { hooks } = JSON.parse(args[args.indexOf('--settings') + 1])
  for (const hook of hooks.StopFailure.find((entry) => entry.matcher === 'rate_limit').hooks) execFileSync('sh', ['-c', hook.command], { input: '{}' })
}
setInterval(() => {}, 1000)
`

let home, work, env, provider, web, browser, page, origin
const read = (name) => (existsSync(join(home, `${name}.jsonl`)) ? readFileSync(join(home, `${name}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse) : [])
const notice = (kind) => page.locator(kind ? `[data-dsh-outage-handoff="${kind}"]` : '[data-dsh-outage-handoff]')

const shot = async (name) => {
  if (!process.env.E2E_SHOTS) return
  mkdirSync(process.env.E2E_SHOTS, { recursive: true })
  await page.screenshot({ path: join(process.env.E2E_SHOTS, `${name}.png`) })
}

function writePatch(config) {
  writeFileSync(join(home, '.dsh/profiles/handoff/cordis.patch.yml'), `
- id: agent-default-model
  config: { provider: mock, model: mock-model }
- id: llm-pi-ai
  config:
    providers:
      mock:
        apiKeyEnv: MOCK_API_KEY
        api: openai-completions
        baseURL: ${provider.url}
        models: [{ id: mock-model }]
        retryPolicy: { mode: normal, maxRetries: ${config.maxRetries ?? 0}, backoff: { initialDelayMs: 500, maxDelayMs: 1000, jitterRatio: 0 } }
- id: outage-handoff
  config: ${JSON.stringify(config.plugin)}
`)
}

async function startWeb() {
  web = spawn(process.execPath, [DSH_BIN, '--profile', 'handoff', '--no-open', '--host', '127.0.0.1', '--port', '0'], { env, cwd: work, stdio: ['ignore', 'pipe', 'pipe'] })
  web.log = ''
  for (const stream of [web.stdout, web.stderr]) stream.on('data', (data) => { web.log += data })
  const url = await until('the web server', () => web.log.match(/http:\/\/127\.0\.0\.1:\d+\/\S*/)?.[0], 60_000)
  origin = new URL(url).origin
  page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  await page.goto(url)
}

async function stopWeb() {
  await page?.close()
  if (!web || web.exitCode !== null) return
  const gone = new Promise((resolve) => { web.once('exit', resolve) })
  web.kill()
  await gone
}

/** Make a session through headless DSH, then open it in the browser. */
async function openSession(name) {
  provider.reply = { text: `READY ${name}` }
  await dsh('--profile', 'handoff-seed', `remember ${name}`)
  await page.reload()
  for (const label of ['Continue', 'Close']) {
    const button = page.getByRole('button', { name: label, exact: true }).first()
    if (await button.waitFor({ timeout: 2500 }).then(() => true, () => false)) await button.click()
  }
  // Newest first; a folder outside every workspace is listed under Ungrouped.
  const row = page.locator('[data-row-key^="session:"]').first()
  if (!await row.isVisible()) await page.getByText('Ungrouped', { exact: true }).click()
  await row.click({ timeout: 10_000 })
  await page.getByText(`READY ${name}`).first().waitFor()
}

async function send(text) {
  const box = page.locator('[data-composer-input="true"]')
  await box.focus() // a first-run tip can cover the box
  await page.keyboard.type(text)
  await page.keyboard.press('Enter')
}

async function setAccess(preset) {
  const label = { 'danger-full-access': /Full access/i, 'workspace-write': /Workspace Write/i }[preset]
  await page.getByRole('button', { name: /Access mode/ }).first().click()
  await page.getByRole('menuitemradio', { name: label }).or(page.getByRole('option', { name: label })).or(page.getByRole('menuitem', { name: label })).first().click()
  if (preset === 'danger-full-access') {
    await page.getByText('I understand the risks and want to continue').click()
    await page.getByRole('button', { name: 'Enable Full access' }).click()
  }
  await until('the access mode', async () => label.test(await page.getByRole('button', { name: /Access mode/ }).first().getAttribute('aria-label')))
}

before(async () => {
  if (skip) return
  home = mkdtempSync(join(tmpdir(), 'handoff-e2e-'))
  work = join(home, 'project')
  const bin = join(home, 'bin')
  for (const dir of [work, bin, join(home, 'tmp')]) mkdirSync(dir)
  for (const name of ['claude', 'cursor-agent', 'codex', 'my-agent']) {
    writeFileSync(join(bin, name), fakeCli(name, home))
    chmodSync(join(bin, name), 0o755)
  }
  // A login shell may rebuild PATH, so the fakes also come first in its startup files.
  for (const file of ['.bashrc', '.zshrc', '.profile']) writeFileSync(join(home, file), `export PATH="${bin}:$PATH"\n[ ! -e "${join(home, 'slow')}" ] || sleep 4\n`)
  env = {
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, HOME: home, SHELL: process.env.E2E_SHELL ?? '/bin/bash', LANG: 'C.UTF-8',
    DSH_HOME: join(home, '.dsh'), XDG_STATE_HOME: join(home, 'state'), XDG_CONFIG_HOME: join(home, 'config'), XDG_DATA_HOME: join(home, 'data'), XDG_CACHE_HOME: join(home, 'cache'),
    TMPDIR: join(home, 'tmp'), MOCK_API_KEY: 'mock', DSH_TELEMETRY_DISABLED: '1',
  }
  provider = await startProvider()
  await dsh('handoff', '--from-default-profile', 'web', '--help')
  await dsh('handoff-seed', '--from-default-profile', 'headless', '--help')
  await dsh('plugin', '--profile', 'handoff', 'add', repo)
  writePatch({ plugin: { automatic: true } })
  const patch = readFileSync(join(home, '.dsh/profiles/handoff/cordis.patch.yml'), 'utf8')
  writeFileSync(join(home, '.dsh/profiles/handoff-seed/cordis.patch.yml'), patch.slice(0, patch.indexOf('- id: outage-handoff')))
  const { chromium } = createRequire(join(PLAYWRIGHT_CORE, 'package.json'))('.')
  browser = await chromium.launch({ executablePath: CHROMIUM, headless: true })
}, { timeout: 180_000 })

after(async () => {
  if (skip) return
  await stopWeb()
  await browser?.close()
  provider?.server.closeAllConnections()
  provider?.server.close()
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})

/** Keep evidence when a step fails. */
const step = (name, options, body) => test(name, { skip, timeout: 120_000 }, async (t) => {
  for (const file of ['claude', 'cursor-agent', 'codex', 'my-agent']) rmSync(join(home, `${file}.jsonl`), { force: true })
  for (const marker of ['limit-claude', 'slow']) rmSync(join(home, marker), { force: true })
  writePatch(options)
  await startWeb()
  try { await body(t) } catch (error) {
    if (process.env.E2E_EVIDENCE) {
      mkdirSync(process.env.E2E_EVIDENCE, { recursive: true })
      await page.screenshot({ path: join(process.env.E2E_EVIDENCE, 'failure.png') }).catch(() => {})
      writeFileSync(join(process.env.E2E_EVIDENCE, 'page.txt'), await page.evaluate(() => `${document.body.innerText}\n--- buttons\n${[...document.querySelectorAll('button,[role^=menuitem],[role=option]')].map((e) => `${e.getAttribute('role') ?? 'button'}: ${(e.getAttribute('aria-label') ?? e.innerText).trim().slice(0, 60)}`).join('\n')}`).catch(String))
      writeFileSync(join(process.env.E2E_EVIDENCE, 'dsh.log'), web.log.replace(/token=\S+/g, 'token=…'))
    }
    throw error
  } finally { await stopWeb() }
})

step('the session menu hands over by hand and waits for Enter in Workspace Write', { plugin: {} }, async () => {
  await openSession('menu')
  await setAccess('workspace-write')
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Continue in Claude Code' }).click()
  await notice('handoff').waitFor()
  assert.match(await notice().innerText(), /Press Enter in the Claude Code terminal tab/)
  await sleep(1500)
  assert.deepEqual(read('claude'), [], 'nothing may run before Enter')
  await page.locator('.xterm').last().click()
  await page.keyboard.press('Enter')
  const [run] = await until('claude', () => read('claude').length > 0 && read('claude'))
  assert.equal(run.args[run.args.indexOf('--permission-mode') + 1], 'default')
  await until('the running notice', async () => /continues in Claude Code/.test(await notice().innerText()))
  const alive = (name) => { try { return process.kill(Number(readFileSync(join(home, `${name}.pid`), 'utf8')), 0) } catch { return false } }
  assert.ok(alive('claude'))
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Continue in Claude Code' }).click()
  await until('the refusal', async () => /already has this session/.test(await notice().innerText()))
  await notice().getByRole('button', { name: 'Dismiss' }).click()
  await until('the notice behind it', async () => await notice().count() > 0 && /continues in Claude Code/.test(await notice().innerText()))
  assert.ok(alive('claude'))
  await notice().getByRole('button', { name: 'Switch to Cursor' }).click()
  await until('the Cursor notice', async () => /Cursor terminal tab/.test(await notice().innerText()))
  assert.equal(alive('claude'), false, 'two agents must never have the same files')
})

step('an outage counts down, stops DSH, and starts Claude Code in the session folder', { plugin: { automatic: true, outageMinutes: 0.02 }, maxRetries: 10_000 }, async () => {
  await openSession('outage')
  await setAccess('danger-full-access')
  provider.reply = { error: { status: 503, message: 'upstream unavailable' } }
  await send('finish the outage task')
  await notice('offer').waitFor()
  assert.match(await notice().innerText(), /mock is not responding\. Continuing in Claude Code in \d+ s\./)
  assert.deepEqual(read('claude'), [], 'the countdown must run first')
  await shot('countdown')
  const [run] = await until('claude', () => read('claude').length > 0 && read('claude'), 30_000)
  assert.equal(run.cwd, work)
  assert.equal(run.tty, true)
  assert.equal(run.args[run.args.indexOf('--permission-mode') + 1], 'auto')
  assert.match(run.args.at(-1), /stopped responding/)
  assert.match(run.conversation, /remember outage/)
  assert.match(run.conversation, /finish the outage task/)
  await page.getByText('FAKE claude RUNNING').first().waitFor()
  await sleep(1000)
  await shot('running')
  const seen = provider.requests
  await sleep(3000)
  assert.equal(provider.requests, seen, 'DSH must stop retrying once another tool has the work')
  const root = join(home, 'state/dsh-outage-handoff')
  assert.equal(statSync(root).mode & 0o777, 0o700)
  assert.ok(readdirSync(root).length > 0)
})

step('a used-up budget goes to Cursor when Claude Code is out of quota too', { plugin: { automatic: true } }, async () => {
  writeFileSync(join(home, 'limit-claude'), '')
  await openSession('budget')
  await setAccess('danger-full-access')
  provider.reply = { error: { status: 403, message: 'Workspace monthly budget of $100.00 exceeded' } }
  await send('finish the budget task')
  await notice('offer').waitFor()
  assert.match(await notice().innerText(), /out of budget or quota/)
  const [run] = await until('cursor', () => read('cursor-agent').length > 0 && read('cursor-agent'), 45_000)
  assert.equal(read('claude').length, 1)
  assert.ok(run.args.includes('--auto-review'))
  assert.match(run.args.at(-1), /Claude Code was asked to continue it first/)
  assert.match(run.conversation, /finish the budget task/)
  await until('the Cursor notice', async () => /continues in Cursor/.test(await notice().innerText()))
})

step('Cancel stops the countdown, and a failure without automatic only offers', { plugin: { automatic: true } }, async () => {
  await openSession('cancel')
  await setAccess('danger-full-access')
  provider.reply = { error: { status: 503, message: 'upstream unavailable' } }
  await send('do not hand this off')
  await notice('offer').waitFor()
  await notice().getByRole('button', { name: 'Cancel' }).click()
  await notice().waitFor({ state: 'detached' })
  await sleep(17_000)
  assert.deepEqual([read('claude'), read('cursor-agent')], [[], []])
  provider.reply = { text: 'BACK AGAIN' }
  await send('are you back')
  await page.getByText('BACK AGAIN').first().waitFor()
  assert.equal(await notice().count(), 0)
})

step('the settings card applies without a restart and is saved', { plugin: {} }, async () => {
  await openSession('settings')
  await setAccess('danger-full-access')
  await page.getByRole('button', { name: 'Plugins', exact: true }).click()
  await page.getByText('dsh-outage-handoff').first().click()
  const card = page.locator('[data-dsh-outage-handoff-settings]')
  const automatic = card.getByLabel('Hand off automatically')
  assert.equal(await automatic.isChecked(), false, 'automatic handoff must be off by default')
  assert.equal(await card.getByLabel('Codex').isChecked(), false, 'an update must not send conversations to a new vendor')
  await shot('settings')
  await automatic.click()
  await until('automatic to be on', () => automatic.isChecked())
  await card.getByRole('button', { name: 'Move Cursor up' }).click()
  await card.getByRole('button', { name: 'Move Claude Code up' }).waitFor()
  const saved = readFileSync(join(home, '.dsh/profiles/handoff/cordis.patch.yml'), 'utf8')
  assert.match(saved, /automatic: true/)
  assert.match(saved, /- cursor\s+- claude/)

  await page.locator('[data-row-key^="session:"]').first().click()
  provider.reply = { error: { status: 503, message: 'upstream unavailable' } }
  await send('use the new order')
  await notice('offer').waitFor()
  assert.match(await notice().innerText(), /Continuing in Cursor in/)
  await until('cursor', () => read('cursor-agent').length > 0, 30_000)
  assert.deepEqual(read('claude'), [])
})

step('Codex takes over by itself, and a custom command set in the card waits for Enter', { plugin: { automatic: true, order: ['codex'] } }, async () => {
  await openSession('more tools')
  await setAccess('danger-full-access')
  provider.reply = { error: { status: 503, message: 'upstream unavailable' } }
  await send('finish the codex task')
  const [codex] = await until('codex', () => read('codex').length > 0 && read('codex'), 30_000)
  assert.ok(codex.args.includes('--approve-for-me'))
  assert.match(codex.args.at(-1), /brief\.md/)
  assert.match(codex.conversation, /finish the codex task/)
  await until('the running notice', async () => /continues in Codex/.test(await notice().innerText()))

  await page.getByRole('button', { name: 'Plugins', exact: true }).click()
  await page.getByText('dsh-outage-handoff').first().click()
  const card = page.locator('[data-dsh-outage-handoff-settings]')
  await card.getByLabel('Name').fill('My agent')
  await card.getByLabel('Command', { exact: true }).fill('my-agent --go')
  await card.getByLabel('Name').click()
  await card.getByLabel('My agent').waitFor()
  await shot('settings-custom')
  assert.match(readFileSync(join(home, '.dsh/profiles/handoff/cordis.patch.yml'), 'utf8'), /customCommand: my-agent --go/)

  await page.locator('[data-row-key^="session:"]').first().click()
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Continue in Codex' }).waitFor()
  await shot('menu')
  await page.getByRole('menuitem', { name: 'Continue in My agent' }).click()
  await until('the waiting notice', async () => /Press Enter in the My agent terminal tab/.test(await notice().innerText()))
  await sleep(1500)
  assert.deepEqual(read('my-agent'), [], 'nothing may run before Enter, even in Full access')
  await page.locator('.xterm').last().click()
  await page.keyboard.press('Enter')
  const [custom] = await until('the custom tool', () => read('my-agent').length > 0 && read('my-agent'))
  assert.equal(custom.args[0], '--go')
  assert.match(custom.args.at(-1), /Codex was asked to continue it first/)
})

step('what the other tool did reaches DSH with the next message, once, also after a restart', { plugin: {} }, async () => {
  await openSession('hand back')
  await setAccess('danger-full-access')
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Continue in Claude Code' }).click()
  await until('claude', () => read('claude').length > 0)
  await until('the running notice', async () => /continues in Claude Code/.test(await notice().innerText()))
  await notice().getByRole('button', { name: 'Switch to Cursor' }).click()
  const [cursor] = await until('cursor', () => read('cursor-agent').length > 0 && read('cursor-agent'))
  assert.match(cursor.conversation, /Outside DSH[^]*claude sent the release note/)

  await stopWeb()
  await startWeb()
  await page.getByText('Ungrouped', { exact: true }).click()
  await page.locator('[data-row-key^="session:"]').last().click()
  const requests = []
  provider.reply = (body) => { requests.push(JSON.stringify(body.messages)); return { text: `ANSWER ${requests.length}` } }
  await send('what is left?')
  await page.getByText('ANSWER').first().waitFor()
  const told = await until('the note', () => requests.find((messages) => messages.includes('what is left?')))
  assert.match(told, /claude sent the release note/)
  assert.match(told, /cursor-agent sent the release note/)
  await shot('hand-back')
  await sleep(1000)
  await send('and now?')
  const later = await until('the next request', () => requests.find((messages) => messages.includes('and now?')))
  assert.equal(later.split('cursor-agent sent the release note').length, 2, 'told once')

  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Continue in Codex' }).click()
  const [codex] = await until('codex', () => read('codex').length > 0 && read('codex'))
  assert.match(codex.conversation, /claude sent the release note[^]*cursor-agent sent the release note/, 'told to DSH before, and still needed here')
})

step('a background job cannot wake DSH beside the other tool, but the user can', { plugin: {} }, async () => {
  await openSession('wake')
  await setAccess('danger-full-access')
  let calls = 0
  provider.reply = ({ tools }) => {
    if (!tools || calls === 2) return { text: 'JOB STARTED' }
    calls += 1
    if (calls === 1) return { tool: { name: 'bash', args: { description: 'wait for this one', command: 'echo waited' } } }
    return { tool: { name: 'bash', args: { description: 'wait', command: `while [ ! -e ${join(home, 'finish')} ]; do sleep 0.2; done`, run_in_background: true } } }
  }
  await send('start a background job')
  await page.getByText('JOB STARTED').first().waitFor()
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Continue in Claude Code' }).click()
  await until('claude', () => read('claude').length > 0)
  const jobs = read('claude')[0].conversation.match(/listed in (\S+jobs\.md),/)[1]
  assert.match(readFileSync(jobs, 'utf8'), /^- bash-\w+ started [^\n]*sleep 0\.2[^\n]*\n$/, 'a command DSH waited for would be listed too if it counted')
  provider.reply = { text: 'DSH WOKE UP' }
  writeFileSync(join(home, 'finish'), '')
  await until('DSH to wake and be stopped', () => /stopped a turn DSH started by itself/.test(web.log))
  await until('the end of the job to reach the other tool', () => /\n- bash-\w+ ended \S+: completed/.test(readFileSync(jobs, 'utf8')))
  await sleep(2000)
  assert.equal(await page.getByText('DSH WOKE UP').count(), 0)
  provider.reply = { text: 'HELLO AGAIN' }
  await send('I am back')
  await page.getByText('HELLO AGAIN').first().waitFor()
  await until('the notice to go', async () => await notice().count() === 0)
})

step('a queued message survives a handoff that fails late, and reaches the next one', { plugin: { outageMinutes: 0.02 }, maxRetries: 10_000 }, async () => {
  await openSession('queue')
  await setAccess('danger-full-access')
  provider.reply = { error: { status: 503, message: 'upstream unavailable' } }
  await send('first request')
  await notice('offer').waitFor()
  await send('second request')
  // The user types in the new tab before the plugin does, so its command is refused.
  writeFileSync(join(home, 'slow'), '')
  await notice().getByRole('button', { name: 'Continue in Claude Code' }).click()
  await page.locator('.xterm').last().click()
  await page.keyboard.type('x')
  await notice('error').waitFor()
  assert.match(await notice().innerText(), /Handoff failed/)
  assert.deepEqual(read('claude'), [])
  rmSync(join(home, 'slow'))
  await notice().getByRole('button', { name: 'Dismiss' }).click()
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByRole('menuitem', { name: 'Continue in Claude Code' }).click()
  const [run] = await until('claude', () => read('claude').length > 0 && read('claude'))
  assert.match(run.conversation, /first request[\s\S]*second request/)
  await shot('queue')
})
