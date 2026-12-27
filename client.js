// dsh-outage-handoff, browser half: two session menu items and a notice above
// the composer. Hand-written in the module-loader form DSH client bundles use;
// there is no build step.
window.__ModuleLoader__.load({
  id: 'dsh-outage-handoff',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dshOutageHandoff'
    const PATH = '/api/dsh-outage-handoff'
    const POLL_MS = 2000
    const COUNTDOWN_S = 15
    const TOOLS = { claude: 'Claude Code', cursor: 'Cursor', codex: 'Codex' }

    const en = {
      'menu.start': 'Continue in {tool}',
      'notice.aria': 'Session handoff',
      'offer.outage': '{provider} is not responding.',
      'offer.rate-limit': '{provider} is rate limiting this session.',
      'offer.quota': '{provider} is out of budget or quota.',
      'provider.unknown': 'The model provider',
      'offer.countdown': 'Continuing in {tool} in {seconds} s.',
      'starting': 'Opening a terminal…',
      'handoff.running': 'This session continues in {tool}, in the terminal tab. DSH has stopped working on it.',
      'handoff.waiting': 'Press Enter in the {tool} terminal tab to continue there. DSH has stopped working on this session.',
      'handoff.unguarded': '{tool} is set to run everything without asking, so it waits for you.',
      'handoff.failed': '{tool} stopped: {failure}.',
      'handoff.ended': '{tool} is no longer running in the terminal tab.',
      'action.start': 'Continue in {tool}',
      'action.next': 'Switch to {tool}',
      'action.cancel': 'Cancel',
      'action.dismiss': 'Dismiss',
      'error.not-installed': 'That tool is not installed.',
      'error.signed-out': 'That tool is not signed in. Sign in from a terminal, then try again.',
      'error.no-tool': 'No tool is ready to take over: {detail}',
      'error.subagent': 'Hand off the main session, not a subagent.',
      'error.unsupported': 'This DSH version does not support handing off a session.',
      'error.busy': 'A handoff is already starting.',
      'error.working': '{detail} already has this session. Carry on in its terminal tab, or close that tab to start over.',
      'error.interrupted': 'Handoff stopped, because you wrote to DSH.',
      'error.unknown-tool': 'That tool is no longer set up.',
      'error.failed': 'Handoff failed: {detail}',
      'settings.automatic': 'Hand off automatically',
      'settings.automaticHint': 'When the model provider fails in the session you have open, continue in the first tool below after a 15-second notice. Auto review and Full access sessions start right away; others wait for Enter. DSH plugins that guard commands or approvals do not apply in the other tool, only its own checks do.',
      'settings.order': 'Tools, first to last',
      'settings.orderHint': 'The next tool is tried if the first is not installed or not signed in, or if Claude Code reports a used-up plan before it has changed anything. Untick a tool to leave it out.',
      'settings.up': 'Move {tool} up',
      'settings.custom': 'Another command-line agent',
      'settings.customName': 'Name',
      'settings.customCommand': 'Command',
      'settings.customHint': 'Any CLI that takes a prompt as its last argument, for example "copilot -i". DSH cannot tell what it does without asking, so it always waits for you to press Enter.',
      'settings.minutes': 'Minutes of retries before a provider counts as down',
      'settings.refused': 'DSH did not save that change.',
    }
    const zh = {
      'menu.start': '在 {tool} 中继续',
      'notice.aria': '会话接力',
      'offer.outage': '{provider} 没有响应。',
      'offer.rate-limit': '{provider} 正在限制请求频率。',
      'offer.quota': '{provider} 的预算或额度已用完。',
      'provider.unknown': '模型提供方',
      'offer.countdown': '{seconds} 秒后在 {tool} 中继续。',
      'starting': '正在打开终端…',
      'handoff.running': '此会话已在终端标签页的 {tool} 中继续，DSH 已停止处理。',
      'handoff.waiting': '请在 {tool} 终端标签页按回车继续，DSH 已停止处理此会话。',
      'handoff.unguarded': '{tool} 设置为不经询问执行所有操作，因此等待你确认。',
      'handoff.failed': '{tool} 已停止：{failure}。',
      'handoff.ended': '{tool} 已不在终端标签页中运行。',
      'action.start': '在 {tool} 中继续',
      'action.next': '改用 {tool}',
      'action.cancel': '取消',
      'action.dismiss': '关闭',
      'error.not-installed': '该工具未安装。',
      'error.signed-out': '该工具未登录。请先在终端登录后重试。',
      'error.no-tool': '没有可接手的工具：{detail}',
      'error.subagent': '请从主会话接力，而不是子智能体会话。',
      'error.unsupported': '此 DSH 版本不支持会话接力。',
      'error.busy': '接力正在启动。',
      'error.working': '{detail} 已接手此会话。请在其终端标签页中继续，或关闭该标签页后重新开始。',
      'error.interrupted': '你向 DSH 发送了消息，接力已停止。',
      'error.unknown-tool': '该工具已不再配置。',
      'error.failed': '接力失败：{detail}',
      'settings.automatic': '自动接力',
      'settings.automaticHint': '当前打开的会话因模型提供方故障而中断时，提示 15 秒后在下方第一个工具中继续。自动审查和完全访问的会话会立即开始，其他模式等待你按回车。DSH 中用于拦截命令或审批的插件在其他工具中不生效，只有该工具自身的检查有效。',
      'settings.order': '工具顺序',
      'settings.orderHint': '第一个工具未安装或未登录，或 Claude Code 在作出任何更改之前报告额度已用完时，会尝试下一个。取消勾选即可排除某个工具。',
      'settings.up': '上移 {tool}',
      'settings.custom': '其他命令行智能体',
      'settings.customName': '名称',
      'settings.customCommand': '命令',
      'settings.customHint': '任何以提示词作为最后一个参数的命令行工具，例如 "copilot -i"。DSH 无法判断它会不经询问执行哪些操作，因此始终等待你按回车。',
      'settings.minutes': '重试多少分钟后视为提供方故障',
      'settings.refused': 'DSH 未保存此更改。',
    }

    const styles = {
      dock: {
        width: 'calc(100% - 2 * var(--dsh-composer-side-clearance, 0px) - 4 * var(--dsh-composer-dock-inset, 0px))',
        margin: '0 auto',
      },
      bar: {
        display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, boxSizing: 'border-box',
        maxWidth: 'calc(var(--dsh-composer-card-max-width, 800px) - 4 * var(--dsh-composer-dock-inset, 0px))',
        margin: '0 auto', padding: '8px 12px', borderRadius: 'var(--dsw-radius-md)',
        border: '0.5px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-specific-menu)',
        color: 'var(--dsw-alias-label-primary)', fontSize: 13, lineHeight: '20px',
      },
      text: { flex: '1 1 240px', minWidth: 0, overflowWrap: 'anywhere' },
      button: {
        flex: 'none', padding: '3px 10px', borderRadius: 'var(--dsw-radius-md)', cursor: 'pointer', font: 'inherit',
        border: '0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.4))', background: 'transparent', color: 'inherit',
      },
    }

    const formStyles = {
      form: { display: 'grid', gap: 20, padding: '8px 0 20px', maxWidth: 560, fontSize: 14, lineHeight: '22px' },
      row: { display: 'flex', alignItems: 'center', gap: 8 },
      hint: { margin: '4px 0 0', color: 'var(--dsw-alias-label-secondary)', fontSize: 13, lineHeight: '20px' },
      text: { flex: '1 1 160px', minWidth: 0, padding: '3px 8px', font: 'inherit', color: 'inherit', background: 'transparent', borderRadius: 'var(--dsw-radius-md)', border: '0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.4))' },
      number: { width: 72, padding: '3px 8px', font: 'inherit', color: 'inherit', background: 'transparent', borderRadius: 'var(--dsw-radius-md)', border: '0.5px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.4))' },
    }

    /** Saved when the field is left, so a half-typed command is never used. */
    function TextField({ label, saved, disabled, onSave }) {
      const [draft, setDraft] = React.useState(null)
      return h('input', {
        type: 'text', style: formStyles.text, 'aria-label': label, placeholder: label, disabled, spellCheck: false,
        value: draft ?? saved, onChange: (event) => setDraft(event.target.value),
        onBlur: async () => {
          if (draft === null) return
          // A pasted tab or line break would make DSH ignore the command.
          const next = draft.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
          // A refused text stays in the field, to be tried again.
          if (next === saved || await onSave(next)) setDraft((now) => (now === draft ? null : now))
        },
      })
    }

    /** The plugin's card under Plugins. Every change is saved at once and applies without a restart. */
    function HandoffSettings({ form, t, view }) {
      const { value, writable } = React.useSyncExternalStore((listener) => form.subscribe(listener), () => form.getSnapshot())
      const [minutes, setMinutes] = React.useState(null)
      const [refused, setRefused] = React.useState([])
      if (view === 'summary' || !value) return null
      const save = (field, next) => {
        const done = (accepted) => {
          setRefused((fields) => [...fields.filter((other) => other !== field), ...(accepted ? [] : [field])])
          return accepted
        }
        return form.set(field, next).then(done, () => done(false))
      }
      const order = value.order ?? []
      const customName = value.customName ?? ''
      const customCommand = value.customCommand ?? ''
      const names = customCommand ? { ...TOOLS, custom: customName || customCommand.split(/\s/)[0] } : TOOLS
      // A custom tool without a command keeps its place in the order but is not shown.
      const shown = order.filter((tool) => tool in names)
      const rows = [...shown, ...Object.keys(names).filter((tool) => !order.includes(tool))]
      const moveUp = (tool) => {
        const above = shown[shown.indexOf(tool) - 1]
        save('order', order.map((id) => (id === tool ? above : id === above ? tool : id)))
      }
      const saveMinutes = () => {
        const next = Number(minutes)
        if (minutes !== null && minutes.trim() !== '' && next >= 0 && next <= 1440) save('outageMinutes', next)
        setMinutes(null)
      }
      return h('div', { style: formStyles.form, 'data-dsh-outage-handoff-settings': '' },
        h('div', null,
          h('label', { style: formStyles.row },
            h('input', { type: 'checkbox', checked: value.automatic === true, disabled: !writable, onChange: (event) => save('automatic', event.target.checked) }),
            t('settings.automatic')),
          h('p', { style: formStyles.hint }, t('settings.automaticHint'))),
        h('div', { role: 'group', 'aria-label': t('settings.order') },
          h('div', null, t('settings.order')),
          ...rows.map((tool) => {
            const at = shown.indexOf(tool)
            return h('div', { key: tool, style: { ...formStyles.row, marginTop: 6 } },
              h('label', { style: { ...formStyles.row, minWidth: 140 } },
                h('input', {
                  type: 'checkbox', checked: at !== -1, disabled: !writable,
                  onChange: (event) => save('order', event.target.checked ? [...order, tool] : order.filter((id) => id !== tool)),
                }), names[tool]),
              at > 0 && h('button', {
                type: 'button', style: styles.button, disabled: !writable, 'aria-label': t('settings.up', { tool: names[tool] }),
                onClick: () => moveUp(tool),
              }, '↑'))
          }),
          h('p', { style: formStyles.hint }, t('settings.orderHint'))),
        h('div', { role: 'group', 'aria-label': t('settings.custom') },
          h('div', null, t('settings.custom')),
          h('div', { style: { ...formStyles.row, marginTop: 6 } },
            h(TextField, { label: t('settings.customName'), saved: customName, disabled: !writable, onSave: (next) => save('customName', next) }),
            h(TextField, { label: t('settings.customCommand'), saved: customCommand, disabled: !writable, onSave: (next) => save('customCommand', next) })),
          h('p', { style: formStyles.hint }, t('settings.customHint'))),
        h('label', { style: formStyles.row },
          h('input', {
            type: 'number', min: 0, max: 1440, step: 'any', style: formStyles.number, disabled: !writable,
            value: minutes ?? String(value.outageMinutes ?? ''), onChange: (event) => setMinutes(event.target.value), onBlur: saveMinutes,
          }), t('settings.minutes')),
        refused.length > 0 && h('p', { role: 'alert', style: formStyles.hint }, t('settings.refused')))
    }

    async function request(path, options) {
      const send = globalThis.__DSH_TRANSPORT__?.fetch ?? globalThis.fetch
      const response = await send(new URL(path, document.baseURI).href, options)
      const value = await response.json().catch(() => ({}))
      if (!response.ok) throw Object.assign(new Error(value.detail ?? `HTTP ${response.status}`), { code: value.error ?? 'failed' })
      return value
    }

    /** Notices by session, shared by the menu and the dock so a menu click shows at once. */
    function createStore() {
      const notices = new Map()
      const listeners = new Set()
      let tools = Object.entries(TOOLS).map(([id, label]) => ({ id, label, pickable: true }))
      const ask = async (path, options) => {
        const value = await request(path, options)
        if (value.tools && JSON.stringify(value.tools) !== JSON.stringify(tools)) {
          tools = value.tools
          for (const listener of listeners) listener()
        }
        return value.notice ?? null
      }
      const set = (sessionId, notice) => {
        // Polling returns an equal notice most of the time; keep the old object so nothing re-renders.
        if (JSON.stringify(notices.get(sessionId) ?? null) === JSON.stringify(notice)) return
        notices.set(sessionId, notice)
        for (const listener of listeners) listener()
      }
      return {
        subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
        get: (sessionId) => notices.get(sessionId) ?? null,
        label: (id) => tools.find((tool) => tool.id === id)?.label ?? id,
        /** As of the last poll, so the menu never waits for DSH. */
        getSnapshot: () => tools,
        async poll(sessionId) {
          const before = notices.get(sessionId)
          const notice = await ask(`${PATH}?sessionId=${encodeURIComponent(sessionId)}`)
          // An error stays until dismissed; a click that landed meanwhile wins.
          if (notices.get(sessionId) === before && before?.kind !== 'error') set(sessionId, notice)
        },
        async act(sessionId, action) {
          // An error covers the notice it came from; dismissing it must not dismiss that one too.
          if (action.action === 'dismiss' && notices.get(sessionId)?.kind === 'error') { set(sessionId, null); return }
          if (action.action !== 'dismiss') set(sessionId, { kind: 'starting' })
          try {
            set(sessionId, await ask(PATH, {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, ...action }),
            }))
          } catch (error) {
            // Another window started it first, or the provider recovered: the next poll has the truth.
            const superseded = action.action === 'automatic' && ['stale', 'busy'].includes(error.code)
            set(sessionId, action.action === 'dismiss' || superseded
              ? null : { kind: 'error', code: error.code, detail: error.message })
          }
        },
      }
    }

    function useCountdown(key, seconds, onEnd) {
      const [left, setLeft] = React.useState(seconds)
      const end = React.useRef(onEnd)
      end.current = onEnd
      React.useEffect(() => {
        if (key === null) return undefined
        const deadline = Date.now() + seconds * 1000
        setLeft(seconds)
        const timer = setInterval(() => {
          const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
          setLeft(remaining)
          if (remaining === 0) { clearInterval(timer); end.current() }
        }, 250)
        return () => { clearInterval(timer) }
      }, [key, seconds])
      return left
    }

    function HandoffDock({ sessionId, store, t }) {
      const notice = React.useSyncExternalStore(store.subscribe, () => store.get(sessionId))
      React.useEffect(() => {
        if (!sessionId) return undefined
        const poll = () => { store.poll(sessionId).catch(() => { /* DSH is restarting; try again next time */ }) }
        poll()
        const timer = setInterval(poll, POLL_MS)
        return () => { clearInterval(timer) }
      }, [sessionId, store])
      const act = (action) => { void store.act(sessionId, action) }
      const automatic = notice?.kind === 'offer' && notice.automatic
      const left = useCountdown(automatic ? `${sessionId}/${notice.failureId}` : null, COUNTDOWN_S,
        () => act({ action: 'automatic', failureId: notice.failureId }))
      if (!notice) return null

      const button = (key, label, action) => h('button', { key, type: 'button', style: styles.button, onClick: () => act(action) }, label)
      const dismiss = (label = t('action.dismiss')) => button('dismiss', label, { action: 'dismiss' })
      const start = (tool, label = 'action.start') => button(tool, t(label, { tool: store.label(tool) }), { action: 'start', tool })
      let text
      let buttons = []
      if (notice.kind === 'starting') text = t('starting')
      else if (notice.kind === 'error') {
        const key = `error.${notice.code}`
        text = t(key in en ? key : 'error.failed', { detail: notice.detail })
        buttons = [dismiss()]
      } else if (notice.kind === 'offer') {
        text = t(`offer.${notice.reason}`, { provider: notice.provider ?? t('provider.unknown') })
        if (automatic) text += ` ${t('offer.countdown', { tool: store.label(notice.next), seconds: left })}`
        buttons = [...notice.tools.map((tool) => start(tool)), dismiss(automatic ? t('action.cancel') : undefined)]
      } else {
        text = t(`handoff.${notice.phase}`, { tool: notice.label, failure: String(notice.failure).replaceAll('_', ' ') })
        if (notice.phase === 'waiting' && notice.unguarded) text = `${t('handoff.unguarded', { tool: notice.label })} ${text}`
        buttons = [notice.next && start(notice.next, 'action.next'), dismiss()]
      }
      return h('div', { style: styles.dock, 'data-dsh-outage-handoff': notice.kind },
        h('div', { style: styles.bar, role: 'status', 'aria-label': t('notice.aria') },
          h('span', { style: styles.text }, text), ...buttons))
    }

    return {
      inject: ['slots', 'locale', 'contextMenus'],
      apply(ctx) {
        const store = createStore()
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'dsh-outage-handoff: dictionaries')
        ctx.effect(() => ctx.contextMenus.register({
          id: 'dsh-outage-handoff', target: 'sessionHeader', order: 110,
          observe: () => [ctx.locale, store],
          resolve: ({ sessionId }) => store.getSnapshot().filter(({ pickable }) => pickable).map(({ id: tool, label }) => ({
            id: tool, label: t('menu.start', { tool: label }), run: () => { void store.act(sessionId, { action: 'start', tool }) },
          })),
        }), 'dsh-outage-handoff: menu')
        // Optional: a composition without the settings pages still gets the menu and notice.
        ctx.inject(['configForms'], (scope) => {
          const form = scope.configForms.get('outage-handoff')
          scope.slots.inject('plugins.bundle.config', () => scope.slots.register({
            name: 'plugins.bundle.config', key: 'dsh-outage-handoff', locale: NS, inject: () => ({ form }),
          }, HandoffSettings))
        })
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock', id: 'dsh-outage-handoff', order: 4, locale: NS, inject: () => ({ store }),
        }, HandoffDock))
      },
    }
  },
})
