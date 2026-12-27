// The coding agents a session can move to. Each one is the vendor's own CLI,
// run in a terminal under the user's own login.
import { execFile } from 'node:child_process'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'

// Claude Code reports why a turn failed through this hook, so a used-up plan is
// recognized without reading its screen. PreToolUse marks that it may have
// changed something: every tool counts except those known only to read. Stop
// and UserPromptSubmit tell a finished answer from one still being worked on;
// Stop also fires while background jobs run, and lists them in its input.
const CLAUDE_FAILURES = [
  'rate_limit', 'billing_error', 'authentication_failed', 'oauth_org_not_allowed',
  'account_on_hold', 'server_error', 'cloud_credential_error',
]
const append = (line) => ({ type: 'command', command: `printf '%s\\n' '${line}' >> "$DSH_HANDOFF_DIR/events"` })
const unlessInBackground = ({ type, command }) => ({
  type, command: `tr -d '[:space:]' | grep -Eq '"(background_tasks|session_crons)":\\[[^]]' || ${command}`,
})
// Neither tool gets --add-dir: both ask whether to trust that folder, and it is
// a new one on every handoff. The Read rule also allows less.
const claudeSettings = (dir, log) => JSON.stringify({
  permissions: { allow: [`Read(/${dir}/**)`, ...(log ? [`Read(/${log})`, `Edit(/${log})`] : [])] },
  hooks: {
    UserPromptSubmit: [{ hooks: [append('busy')] }],
    Stop: [{ hooks: [unlessInBackground(append('idle'))] }],
    StopFailure: CLAUDE_FAILURES.map((error) => ({ matcher: error, hooks: [append(`failed ${error}`)] })),
    PreToolUse: [{ matcher: '^(?!(?:Read|Glob|Grep|LS|TodoWrite|ToolSearch|Skill|AskUserQuestion|EnterPlanMode|ExitPlanMode)$)', hooks: [append('worked')] }],
  },
})

/**
 * Cursor set to "Run Everything" stays that way whatever flags it is given
 * (seen with 2026.12.23 and --auto-review), so it must not start by itself.
 */
function cursorAsksNothing(env) {
  try {
    const config = JSON.parse(readFileSync(join(env.CURSOR_CONFIG_DIR || join(env.HOME || homedir(), '.cursor'), 'cli-config.json'), 'utf8'))
    return config.approvalMode === 'unrestricted'
  } catch { return false }
}

/** The full path, so a shell alias cannot add flags such as one that skips permission checks. */
const quote = (path) => (/^[\w./@+-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`)

export const TOOLS = {
  claude: {
    label: 'Claude Code',
    executable: 'claude',
    status: ['auth', 'status'],
    signedOut: (stdout) => JSON.parse(stdout).loggedIn === false,
    env: (dir, log) => ({ DSH_HANDOFF_SETTINGS: claudeSettings(dir, log) }),
    unguarded: () => false,
    command: ({ path, reviewed }) =>
      `${quote(path)} --settings "$DSH_HANDOFF_SETTINGS" --permission-mode ${reviewed ? 'auto' : 'default'} "$DSH_HANDOFF_PROMPT"`,
  },
  cursor: {
    label: 'Cursor',
    executable: 'cursor-agent',
    status: ['status', '--format', 'json'],
    signedOut: (stdout) => JSON.parse(stdout).isAuthenticated === false,
    env: () => ({}),
    unguarded: (env = process.env) => cursorAsksNothing(env),
    command: ({ path, reviewed }) =>
      `${quote(path)}${reviewed ? ' --auto-review' : ''} "$DSH_HANDOFF_PROMPT"`,
  },
  codex: {
    label: 'Codex',
    executable: 'codex',
    status: ['login', 'status'],
    signedOut: (stdout, stderr) => /^not logged in/im.test(`${stdout}\n${stderr}`),
    // Codex also says this with a model provider of the user's own, which needs no login.
    signInOptional: true,
    env: () => ({}),
    unguarded: () => false,
    // Spelled out, so a config.toml that skips approvals does not apply here. Codex
    // asks nothing without a sandbox, so it always gets one, no wider than DSH's was;
    // --approve-for-me brings the workspace-write sandbox (seen with 0.180.0).
    command: ({ path, reviewed, writable }) =>
      `${quote(path)} ${reviewed ? '--approve-for-me' : `--sandbox ${writable ? 'workspace-write' : 'read-only'} --ask-for-approval on-request`} "$DSH_HANDOFF_PROMPT"`,
  },
}

/**
 * A command from the settings, for any other CLI that takes a prompt as its last
 * argument. What it does without asking is unknown, so it always waits for Enter;
 * a control character could press Enter for the user, so such a command is ignored.
 */
export function customTool({ name = '', command = '' }) {
  const line = command.trim()
  if (line === '' || /[\x00-\x1f\x7f]/.test(line)) return undefined
  return {
    label: name.trim().slice(0, 60) || line.split(/\s/)[0], custom: true,
    env: () => ({}), unguarded: () => false, command: () => `${line} "$DSH_HANDOFF_PROMPT"`,
  }
}

/** Install locations a desktop app's PATH often lacks but a login shell has. */
function searchPath(env) {
  const home = env.HOME || homedir()
  return [
    ...(env.PATH ?? '').split(delimiter),
    join(home, '.local/bin'), join(home, '.claude/local'), '/usr/local/bin', '/opt/homebrew/bin',
  ].filter(Boolean)
}

export function findExecutable(name, env = process.env) {
  for (const dir of searchPath(env)) {
    const path = join(dir, name)
    try {
      accessSync(path, constants.X_OK)
      if (statSync(path).isFile()) return path
    } catch { /* not here */ }
  }
  return undefined
}

function run(path, args, env) {
  return new Promise((resolve) => {
    execFile(path, args, { env, timeout: 10_000, maxBuffer: 256 * 1024 }, (_error, stdout, stderr) => resolve([stdout, stderr]))
  })
}

/** Why a tool cannot take over, or undefined. An unreadable status is not held against it. */
export async function unavailableReason(tool, env = process.env) {
  if (tool.custom) return undefined
  const path = findExecutable(tool.executable, env)
  if (!path) return 'not-installed'
  try {
    if (tool.signedOut(...await run(path, tool.status, env))) return 'signed-out'
  } catch { /* older CLI or slow network: let the tool say so itself */ }
  return undefined
}
