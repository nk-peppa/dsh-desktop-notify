/**
 * Browser half of the desktop notifications bundle.
 *
 * Watches the Session status projection for three moments worth a Windows
 * notification — a running Session stops, a Session publishes a pending
 * approval, a Session publishes a pending question — and asks the Host half to
 * show one toast for each. Toast clicks come back as protocol activations and
 * are collected by the Host; this half long-polls for them and then runs the
 * same client-side operations the in-app UI uses: open the conversation,
 * answer the approval, or answer the question.
 *
 * Nothing here renders UI. It only notifies while the window is in the
 * background, or while another Session owns the screen, so an interaction the
 * user is already looking at is not announced twice.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-desktop-notify',
  factory(require) {
    const React = require('react')
    const ROUTE = '/dsh-desktop-notify'
    const NS = 'desktop-notify'
    const REQUEST_TTL_MS = 10 * 60 * 1000
    const POLL_RETRY_MS = 1200
    const AGENT_CONTENT_TTL_MS = 1500

    const zh = {
      view: '查看',
      allowOnce: '允许一次',
      completion: 'AI 回答已结束',
      approvalNeeded: '需要审批：{summary}',
      approvalFallback: '工具 {tool} 请求执行，需要你允许一次',
      planReview: '计划已就绪，等待你确认',
      questionAsked: 'Agent 提问：{question}',
      moreQuestions: '（共 {count} 个问题，点击查看）',
      'card.summary': '允许模型读取和改写 Windows 通知的文案（标题/正文/按钮文字），使用模板占位符；开关关闭时始终使用插件默认文案。',
      'card.title': '使用模型编辑卡片内容',
      'card.hint': '打开后，模型可通过 desktop_notification_content 工具修改以下通知的文案模板：回答结束、需要审批、agent 提问、计划待确认。占位符：{session} 会话名、{summary} 审批摘要、{question} 问题、{tool} 工具名、{count} 问题数量。',
      'card.saving': '保存中…',
      'card.reset': '重置模板',
      'card.loadFailed': '无法读取通知内容设置。',
      'card.empty': '当前没有自定义模板（使用插件默认文案）。',
      'card.templates': '当前自定义模板',
    }
    const en = {
      view: 'View',
      allowOnce: 'Allow once',
      completion: 'The assistant finished responding',
      approvalNeeded: 'Approval needed: {summary}',
      approvalFallback: 'Tool {tool} asks for permission',
      planReview: 'A plan is ready for your review',
      questionAsked: 'Agent asks: {question}',
      moreQuestions: ' ({count} questions in total, open to answer)',
      'card.summary': 'Let the model read and rewrite the Windows notification text (title, body, button labels) through a tool with template placeholders; while off, the plugin always uses its built-in text.',
      'card.title': 'Edit card content with the model',
      'card.hint': 'When on, the model can change the text templates for finished replies, approvals, questions, and plan reviews with the desktop_notification_content tool. Placeholders: {session}, {summary}, {question}, {tool}, {count}.',
      'card.saving': 'Saving…',
      'card.reset': 'Reset templates',
      'card.loadFailed': 'Could not read the notification content settings.',
      'card.empty': 'No custom templates yet (built-in text is used).',
      'card.templates': 'Current custom templates',
    }

    let requestSequence = 0
    /** Identity of this page, so the Host can hand each page only its own clicks. */
    const pageToken = (() => {
      try {
        const cryptoApi = globalThis.crypto
        if (cryptoApi !== undefined && typeof cryptoApi.randomUUID === 'function') {
          return cryptoApi.randomUUID().replace(/-/gu, '').slice(0, 24)
        }
      } catch { /* Older browsers fall through to the random suffix. */ }
      return `p${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`
    })()

    /** One notification identity: short, ASCII, unique for this page. */
    function nextRequestId() {
      requestSequence += 1
      return `n${Date.now().toString(36)}-${requestSequence.toString(36)}`
    }

    /** Whether the desktop window cannot be actively read right now. */
    function windowInBackground() {
      try {
        if (document.hidden) return true
        return !document.hasFocus()
      } catch {
        return true
      }
    }

    /** Clip one agent-provided line for a toast body. */
    function clip(text, limit) {
      const value = typeof text === 'string' ? text.replace(/\s+/gu, ' ').trim() : ''
      return value.length > limit ? `${value.slice(0, limit - 1)}…` : value
    }

    function wait(ms) {
      return new Promise(resolve => { setTimeout(resolve, ms) })
    }

    /**
     * The Plugins-page card for this plugin: one switch that allows the agent to
     * edit notification content, plus a read-only view of the current template
     * overrides. The switch state is stored by the Host half.
     */
    function AgentContentCard(props) {
      const t = props.t
      const [state, setState] = React.useState({ phase: 'loading', enabled: false, templates: {}, error: null })
      const [saving, setSaving] = React.useState(false)

      const load = React.useCallback(() => {
        let active = true
        fetch(`${ROUTE}/agent-content`, { cache: 'no-store' })
          .then(response => (response.ok ? response.json() : null))
          .then((value) => {
            if (!active) return
            setState({
              phase: 'ready',
              enabled: value !== null && value.enabled === true,
              templates: value !== null && typeof value.templates === 'object' && value.templates !== null ? value.templates : {},
              error: null,
            })
          })
          .catch(() => {
            if (active) setState(current => ({ ...current, phase: 'error', error: t('card.loadFailed') }))
          })
        return () => { active = false }
      }, [t])

      React.useEffect(() => load(), [load])

      const apply = (body) => {
        setSaving(true)
        fetch(`${ROUTE}/agent-content`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
          .then(response => (response.ok ? response.json() : null))
          .then((value) => {
            if (value === null) {
              setState(current => ({ ...current, error: t('card.loadFailed') }))
              return
            }
            setState({
              phase: 'ready',
              enabled: value.enabled === true,
              templates: typeof value.templates === 'object' && value.templates !== null ? value.templates : {},
              error: null,
            })
          })
          .catch(() => setState(current => ({ ...current, error: t('card.loadFailed') })))
          .finally(() => setSaving(false))
      }

      if (props.view === 'summary') {
        return React.createElement('span', null, t('card.summary'))
      }

      const labelColor = 'var(--dsw-alias-label-primary, currentColor)'
      const hintColor = 'var(--dsw-alias-label-tertiary, #888)'
      const templatesText = Object.keys(state.templates).length > 0 ? JSON.stringify(state.templates, null, 2) : ''
      const thumbSize = 16
      const trackWidth = thumbSize * 2 + 4
      return React.createElement('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 560, fontSize: 13, lineHeight: 1.6 },
      },
        React.createElement('div', {
          style: { display: 'flex', alignItems: 'center', gap: 12 },
        },
          React.createElement('span', { style: { flex: 1, minWidth: 0, fontWeight: 500, color: labelColor } }, t('card.title')),
          saving ? React.createElement('span', { style: { fontSize: 12, color: hintColor } }, t('card.saving')) : null,
          React.createElement('button', {
            type: 'button',
            role: 'switch',
            'aria-checked': state.enabled,
            'aria-label': t('card.title'),
            disabled: saving || state.phase !== 'ready',
            onClick: () => apply({ enabled: !state.enabled }),
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              flex: 'none',
              width: trackWidth,
              height: 20,
              padding: 2,
              border: 0,
              borderRadius: 10,
              cursor: state.phase === 'ready' && !saving ? 'pointer' : 'default',
              background: state.enabled
                ? 'var(--dsw-alias-state-business-primary, #3b82f6)'
                : 'var(--dsw-alias-border-l4, #9aa0a6)',
              opacity: saving ? 0.6 : 1,
            },
          },
            React.createElement('span', {
              style: {
                display: 'block',
                width: thumbSize,
                height: thumbSize,
                borderRadius: '50%',
                background: '#fff',
                transform: state.enabled ? `translateX(${thumbSize}px)` : 'translateX(0)',
                transition: 'transform 120ms ease',
              },
            }),
          ),
        ),
        React.createElement('p', { style: { margin: 0, color: hintColor } }, t('card.hint')),
        state.phase === 'ready' && state.enabled
          ? (templatesText !== ''
              ? React.createElement('div', {
                style: {
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                  padding: '8px 12px',
                  borderRadius: 8,
                  background: 'var(--dsw-alias-bg-layer-3, rgba(127,127,127,0.08))',
                },
              },
                React.createElement('div', { style: { fontSize: 12, color: hintColor } }, t('card.templates')),
                React.createElement('pre', {
                  style: {
                    margin: 0,
                    padding: 0,
                    maxHeight: 180,
                    overflow: 'auto',
                    fontFamily: 'monospace',
                    fontSize: 11.5,
                    lineHeight: 1.5,
                    color: labelColor,
                    whiteSpace: 'pre-wrap',
                  },
                }, templatesText),
                React.createElement('button', {
                  type: 'button',
                  disabled: saving,
                  onClick: () => apply({ enabled: true, reset: true }),
                  style: {
                    alignSelf: 'flex-start',
                    padding: '3px 10px',
                    border: '0.5px solid var(--dsw-alias-border-l4, #9aa0a6)',
                    borderRadius: 6,
                    background: 'transparent',
                    color: labelColor,
                    font: 'inherit',
                    fontSize: 12,
                    cursor: saving ? 'default' : 'pointer',
                  },
                }, t('card.reset')),
              )
              : React.createElement('p', { style: { margin: 0, color: hintColor } }, t('card.empty')))
          : null,
        state.error !== null ? React.createElement('p', { style: { margin: 0, color: 'var(--dsw-alias-state-error-primary, #d33)' } }, state.error) : null,
      )
    }

    return {
      // DSH 0.3: the Session status table moved to its own service member; a
      // reader must inject both `uiSession` and `uiSession.sessionStatus`.
      inject: ['sessions', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace', 'locale', 'slots'],
      apply(ctx) {
        const translate = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'desktop-notify: dictionaries')

        const lifetime = new AbortController()
        const outstanding = new Map()
        const activeBySession = new Map()
        let previous = new Map()
        let capabilitiesPromise
        let supported = false
        let disposed = false
        let polling = false

        const logInfo = (...args) => {
          try { console.info('[desktop-notify]', ...args) } catch { /* console may be closed */ }
        }
        const logWarn = (...args) => {
          try { console.warn('[desktop-notify]', ...args) } catch { /* console may be closed */ }
        }

        /** Read the Host half's support probe once per page. */
        function capabilities() {
          if (capabilitiesPromise === undefined) {
            capabilitiesPromise = fetch(`${ROUTE}/capabilities`, { signal: lifetime.signal, cache: 'no-store' })
              .then(response => (response.ok ? response.json() : null))
              .then((value) => {
                supported = value !== null && value.supported === true
                if (!supported) logInfo('Windows toast notifications are unavailable on this host')
                return supported
              })
              .catch(() => {
                supported = false
                return false
              })
          }
          return capabilitiesPromise
        }

        // --- Agent-editable notification content ------------------------------
        //
        // The user's switch and the agent's template overrides live in the Host;
        // the browser reads them before building a notification. With the switch
        // off (or no override for a kind) the built-in localized text is used.

        let agentContent = { enabled: false, templates: {} }
        let agentContentReadAt = 0
        let agentContentPromise

        /** Read the switch state and template overrides, briefly cached. */
        function readAgentContent(force) {
          const now = Date.now()
          if (!force && now - agentContentReadAt < AGENT_CONTENT_TTL_MS) return Promise.resolve(agentContent)
          if (agentContentPromise !== undefined) return agentContentPromise
          agentContentPromise = fetch(`${ROUTE}/agent-content`, { signal: lifetime.signal, cache: 'no-store' })
            .then(response => (response.ok ? response.json() : null))
            .then((value) => {
              const templates = value !== null && typeof value.templates === 'object' && value.templates !== null ? value.templates : {}
              agentContent = { enabled: value !== null && value.enabled === true, templates }
              agentContentReadAt = Date.now()
              return agentContent
            })
            .catch(() => agentContent)
            .finally(() => { agentContentPromise = undefined })
          return agentContentPromise
        }

        /** Substitute {placeholder} names in one template line. */
        function fillTemplate(text, values) {
          return String(text).replace(/\{(\w+)\}/gu, (match, name) => (name in values ? String(values[name]) : match))
        }

        /**
         * Lines for one notification kind: the agent's lines when the switch is on
         * and this kind has an override, otherwise the built-in lines.
         */
        function templateLines(kind, fallback, values) {
          const lines = agentContent.enabled ? agentContent.templates?.[kind]?.lines : undefined
          if (!Array.isArray(lines) || lines.length === 0) return fallback
          return lines
            .filter(line => typeof line === 'string')
            .slice(0, 3)
            .map(line => clip(fillTemplate(line, values), 300))
        }

        /** One button label: the agent's override when the switch is on, else the built-in label. */
        function templateLabel(key, fallback) {
          const label = agentContent.enabled ? agentContent.templates?.buttons?.[key] : undefined
          return typeof label === 'string' && label !== '' ? clip(label, 40) : fallback
        }

        /** Session label shown in every notification. */
        function titleOf(sessionId) {
          try {
            const row = ctx.sessions.list.getSnapshot().byId[sessionId]
            if (row !== undefined && typeof row.displayTitle === 'string' && row.displayTitle !== '') {
              return row.displayTitle
            }
          } catch { /* Fall through to the short identity. */ }
          return String(sessionId).slice(0, 8)
        }

        /** Whether this Session currently owns the main conversation view. */
        function isMainSession(sessionId) {
          try {
            const row = ctx.sessions.list.getSnapshot().byId[sessionId]
            const retained = row !== undefined ? row.retainedBy : undefined
            return retained !== undefined && typeof retained.mainView === 'number' && retained.mainView > 0
          } catch {
            return false
          }
        }

        /** Bring the conversation for this Session to the front. */
        function openSession(sessionId) {
          try { window.focus() } catch { /* Focus rules may refuse this. */ }
          try {
            ctx.uiWorkspace.openSession(sessionId)
          } catch (error) {
            logWarn('could not open the Session', error)
          }
        }

        function sessionKey(kind, sessionId) {
          return `${kind}|${String(sessionId)}`
        }

        /** Drop one request from the local register. */
        function finish(entry) {
          outstanding.delete(entry.id)
          const key = sessionKey(entry.kind, entry.sessionId)
          if (activeBySession.get(key) === entry.id) activeBySession.delete(key)
          if (entry.timer !== undefined) clearTimeout(entry.timer)
        }

        /**
         * Collect toast clicks over one long poll at a time. The loop stays alive
         * while the page is visible (a click brings the window forward) or while
         * a notification still awaits an answer, so clicks are never stranded.
         */
        function ensurePolling() {
          if (polling || disposed || !supported) return
          if (outstanding.size === 0 && document.hidden) return
          polling = true
          const loop = async () => {
            while (!disposed && (outstanding.size > 0 || !document.hidden)) {
              let payload = null
              try {
                const response = await fetch(`${ROUTE}/acks?wait=1&token=${encodeURIComponent(pageToken)}`, {
                  signal: lifetime.signal,
                  cache: 'no-store',
                })
                if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
                payload = await response.json()
              } catch (error) {
                if (disposed) break
                if (lifetime.signal.aborted) break
                logWarn('ack poll failed, retrying', error)
                await wait(POLL_RETRY_MS)
                continue
              }
              const acks = Array.isArray(payload?.acks) ? payload.acks : []
              for (const ack of acks) {
                try {
                  await handleAck(ack)
                } catch (error) {
                  logWarn('toast action failed', error)
                }
              }
            }
            polling = false
          }
          void loop()
        }

        /** Post one dismiss request for a toast id. */
        function dismissToast(id) {
          fetch(`${ROUTE}/dismiss`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id }),
            signal: lifetime.signal,
          }).catch(() => { /* Removing a toast is best effort. */ })
        }

        /** Submit one option label for a still-pending question. */
        function answerOption(interaction, question, label) {
          try {
            if (typeof interaction.answer !== 'function') return
            const answer = { answers: [{ id: question.id, selected: [label] }] }
            Promise.resolve(interaction.answer(answer)).catch(() => { openSession(interaction.sessionId) })
          } catch {
            openSession(interaction.sessionId)
          }
        }

        /**
         * Perform an action whose toast-request mapping is gone (the page
         * reloaded, or the toast predates it) against the current pending
         * interaction of that Session, if one still matches.
         */
        function answerFromCurrentState(sessionId, actionId) {
          let interaction
          try {
            interaction = ctx.uiSession.sessionStatus.getSnapshot().get(sessionId)?.pendingInteraction
          } catch {
            interaction = undefined
          }
          if (interaction === undefined || interaction === null) return
          if (interaction.kind === 'approval') {
            if (actionId !== 'allow-once') return
            try {
              if (typeof interaction.answer === 'function') {
                Promise.resolve(interaction.answer('allowed-once')).catch(() => { openSession(sessionId) })
              }
            } catch {
              openSession(sessionId)
            }
            return
          }
          const questions = Array.isArray(interaction.questions) ? interaction.questions : []
          const question = questions[0]
          if (question === undefined || question === null) return
          let label
          if (actionId === 'opt0' || actionId === 'opt1') {
            const options = Array.isArray(question.options) ? question.options : []
            const option = options[actionId === 'opt0' ? 0 : 1]
            if (option !== null && typeof option === 'object' && typeof option.label === 'string') label = option.label
          } else if (actionId === 'approve') {
            const intent = question.intent
            if (intent !== null && intent !== undefined && intent.kind === 'plan-review' && typeof intent.approve === 'string') {
              label = intent.approve
            }
          }
          if (typeof label === 'string') answerOption(interaction, question, label)
        }

        /** Run the operation one clicked toast button stands for. */
        async function handleAck(ack) {
          if (typeof ack !== 'object' || ack === null) return
          const entry = outstanding.get(ack.requestId)
          if (entry === undefined) {
            // A toast from an earlier page lifetime: its request mapping is gone,
            // but the Host still knows the Session. A view click returns to the
            // conversation; an answer click still resolves a matching pending
            // request without moving focus.
            if (typeof ack.sessionId === 'string' && ack.sessionId !== '') {
              if (ack.actionId === null || ack.actionId === undefined || ack.actionId === 'view') {
                openSession(ack.sessionId)
              } else {
                answerFromCurrentState(ack.sessionId, ack.actionId)
              }
            }
            return
          }
          if (ack.actionId === null || ack.actionId === undefined) {
            finish(entry)
            return
          }
          // Only "view" returns to the conversation. Answer buttons resolve in
          // place and must not steal focus from whatever the user is doing.
          const action = ack.actionId === 'view' ? undefined : entry.actions.get(ack.actionId)
          finish(entry)
          if (ack.actionId === 'view') {
            openSession(entry.sessionId)
          } else if (action !== undefined) {
            await action()
          }
        }

        /** Ask the Host to show one toast and remember what its buttons do. */
        async function notify(request) {
          if (disposed) return undefined
          if (!(await capabilities())) return undefined
          const key = sessionKey(request.kind, request.sessionId)
          if (activeBySession.has(key)) return undefined
          const id = nextRequestId()
          const body = {
            id,
            page: pageToken,
            sessionId: String(request.sessionId),
            lines: request.lines,
            actions: request.actions.map(action => ({ id: action.id, label: action.label })),
            duration: request.duration,
          }
          try {
            const response = await fetch(`${ROUTE}/notify`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
              signal: lifetime.signal,
            })
            if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
          } catch (error) {
            logWarn('could not show a Windows notification', error)
            return undefined
          }
          const entry = {
            id,
            kind: request.kind,
            sessionId: request.sessionId,
            actions: new Map(request.actions.map(action => [action.id, action.run])),
            timer: setTimeout(() => {
              finish(entry)
              // An expired toast must not keep dead buttons in the Action Center.
              dismissToast(id)
            }, REQUEST_TTL_MS),
          }
          outstanding.set(id, entry)
          activeBySession.set(key, id)
          ensurePolling()
          return id
        }

        /** Remove the toast of one Session moment that has moved on. */
        function dismiss(kind, sessionId) {
          const id = activeBySession.get(sessionKey(kind, sessionId))
          if (id === undefined) return
          const entry = outstanding.get(id)
          if (entry !== undefined) finish(entry)
          dismissToast(id)
        }

        /** Answer one pending approval from a toast button. */
        function answerApproval(interaction, outcome) {
          try {
            if (typeof interaction.answer !== 'function') throw new Error('no answer channel')
            if (interaction.answerable === false) throw new Error('no longer answerable')
            Promise.resolve(interaction.answer(outcome)).catch(error => {
              logWarn('the approval was no longer answerable', error)
              openSession(interaction.sessionId)
            })
          } catch (error) {
            logWarn('answering the approval failed', error)
            openSession(interaction.sessionId)
          }
        }

        /** Answer one pending question option from a toast button. */
        function answerQuestion(interaction, question, label) {
          try {
            if (typeof interaction.answer !== 'function') throw new Error('no answer channel')
            if (interaction.answerable === false) throw new Error('no longer answerable')
            const answer = { answers: [{ id: question.id, selected: [label] }] }
            Promise.resolve(interaction.answer(answer)).catch(error => {
              logWarn('the question was no longer answerable', error)
              openSession(interaction.sessionId)
            })
          } catch (error) {
            logWarn('answering the question failed', error)
            openSession(interaction.sessionId)
          }
        }

        /** Approval toast: allow once or open the conversation. */
        async function notifyApproval(interaction) {
          const sessionId = interaction.sessionId
          const tool = typeof interaction.toolName === 'string' ? interaction.toolName : ''
          let summary = ''
          try {
            if (interaction.displayReason !== undefined && interaction.displayReason !== null) {
              summary = ctx.locale.resolveText(interaction.displayReason)
            }
          } catch { /* Fall back to the audit reason. */ }
          if (summary === '' && typeof interaction.reason === 'string') summary = interaction.reason
          if (summary === '') summary = translate('approvalFallback', { tool })
          await readAgentContent()
          const values = { session: titleOf(sessionId), summary: clip(summary, 160), tool, kind: 'approval' }
          const lines = templateLines('approval', [
            values.session,
            translate('approvalNeeded', { summary: values.summary }),
          ], values)
          void notify({
            kind: 'approval',
            sessionId,
            duration: 'long',
            lines,
            actions: [
              { id: 'allow-once', label: templateLabel('allowOnce', translate('allowOnce')), run: () => { answerApproval(interaction, 'allowed-once') } },
              { id: 'view', label: templateLabel('view', translate('view')), run: () => { openSession(sessionId) } },
            ],
          })
        }

        /** Question options that make good toast buttons: one single-select question with two options. */
        function binaryQuestion(interaction) {
          const questions = Array.isArray(interaction.questions) ? interaction.questions : []
          if (questions.length !== 1) return undefined
          const question = questions[0]
          if (question === undefined || question === null || question.multiSelect === true) return undefined
          const options = Array.isArray(question.options) ? question.options : []
          const labels = options
            .map(option => (option !== null && typeof option === 'object' && typeof option.label === 'string' ? option.label : null))
            .filter(label => label !== null)
          if (labels.length !== 2) return undefined
          return { question, labels }
        }

        /** Question toast: the two offered answers when unambiguous, always a view button. */
        async function notifyQuestion(interaction) {
          const sessionId = interaction.sessionId
          const questions = Array.isArray(interaction.questions) ? interaction.questions : []
          const first = questions[0]
          const text = first !== null && first !== undefined && typeof first.question === 'string' ? first.question : ''
          const more = questions.length > 1 ? translate('moreQuestions', { count: questions.length }) : ''
          await readAgentContent()
          const values = { session: titleOf(sessionId), question: clip(text, 160), count: questions.length, kind: 'question' }
          const lines = templateLines('question', [
            values.session,
            translate('questionAsked', { question: values.question }) + more,
          ], values)
          const actions = []
          const binary = binaryQuestion(interaction)
          if (binary !== undefined) {
            binary.labels.forEach((label, index) => {
              actions.push({
                id: `opt${index}`,
                label: clip(label, 30),
                run: () => { answerQuestion(interaction, binary.question, label) },
              })
            })
          }
          actions.push({ id: 'view', label: templateLabel('view', translate('view')), run: () => { openSession(sessionId) } })
          void notify({ kind: 'question', sessionId, duration: 'long', lines, actions })
        }

        /** Plan review toast: approve the plan or open it. */
        async function notifyPlanReview(interaction) {
          const sessionId = interaction.sessionId
          const questions = Array.isArray(interaction.questions) ? interaction.questions : []
          const question = questions[0]
          const intent = question !== undefined && question !== null ? question.intent : undefined
          const approveLabel = intent !== undefined && intent !== null && intent.kind === 'plan-review' && typeof intent.approve === 'string'
            ? intent.approve
            : ''
          await readAgentContent()
          const values = {
            session: titleOf(sessionId),
            question: question !== undefined && question !== null && typeof question.question === 'string' ? clip(question.question, 160) : '',
            count: questions.length,
            kind: 'planReview',
          }
          const actions = []
          if (approveLabel !== '') {
            actions.push({
              id: 'approve',
              label: clip(approveLabel, 30),
              run: () => { answerQuestion(interaction, question, approveLabel) },
            })
          }
          actions.push({ id: 'view', label: templateLabel('view', translate('view')), run: () => { openSession(sessionId) } })
          void notify({
            kind: 'question',
            sessionId,
            duration: 'long',
            lines: templateLines('planReview', [values.session, translate('planReview')], values),
            actions,
          })
        }

        /** Take the agent-authored completion lines for one Session, if any. */
        async function readCompletionContent(sessionId) {
          try {
            const response = await fetch(`${ROUTE}/completion-content?session=${encodeURIComponent(String(sessionId))}`, {
              signal: lifetime.signal,
              cache: 'no-store',
            })
            if (!response.ok) return null
            const value = await response.json()
            const lines = value !== null && Array.isArray(value.lines) ? value.lines : null
            if (lines === null) return null
            const cleaned = lines
              .filter(line => typeof line === 'string' && line.trim() !== '')
              .slice(0, 2)
              .map(line => clip(line, 200))
            return cleaned.length === 0 ? null : cleaned
          } catch {
            return null
          }
        }

        /** A running Session stopped: announce it unless the user is watching this conversation. */
        async function notifyCompletion(sessionId, status) {
          if (status.completionUnread !== true && !windowInBackground()) return
          let row
          try {
            row = ctx.sessions.list.getSnapshot().byId[sessionId]
          } catch {
            return
          }
          if (row === undefined || row.origin === 'subagent') return
          await readAgentContent()
          const values = { session: titleOf(sessionId), kind: 'completion' }
          // The session's own agent may have written this notification's text;
          // it wins over the shared template and the built-in default.
          const authored = await readCompletionContent(sessionId)
          const lines = authored !== null
            ? authored.map(line => clip(fillTemplate(line, values), 300))
            : templateLines('completion', [values.session, translate('completion')], values)
          void notify({
            kind: 'completion',
            sessionId,
            duration: 'short',
            lines,
            actions: [{ id: 'view', label: templateLabel('view', translate('view')), run: () => { openSession(sessionId) } }],
          })
        }

        /** A pending approval or question appeared. */
        function notifyInteraction(interaction, sessionId) {
          if (!windowInBackground() && isMainSession(sessionId)) return
          if (interaction.kind === 'approval') void notifyApproval(interaction)
          else if (interaction.kind === 'plan-review') void notifyPlanReview(interaction)
          else void notifyQuestion(interaction)
        }

        /** Compare two status snapshots and react to the transitions that matter. */
        function observe(snapshot) {
          if (disposed) return
          try {
            for (const [sessionId, status] of snapshot) {
              const before = previous.get(sessionId)
              if (before === undefined) {
                previous.set(sessionId, status)
                continue
              }
              if (before.running === true && status.running === false) void notifyCompletion(sessionId, status)
              const beforeInteraction = before.pendingInteraction
              const nextInteraction = status.pendingInteraction
              const beforeKey = beforeInteraction !== undefined ? beforeInteraction.key : undefined
              const nextKey = nextInteraction !== undefined ? nextInteraction.key : undefined
              if (nextKey !== beforeKey) {
                if (beforeInteraction !== undefined) {
                  dismiss(beforeInteraction.kind === 'approval' ? 'approval' : 'question', sessionId)
                }
                if (nextInteraction !== undefined) notifyInteraction(nextInteraction, sessionId)
              }
              if (before.completionUnread === true && status.completionUnread === false) dismiss('completion', sessionId)
              previous.set(sessionId, status)
            }
            for (const sessionId of [...previous.keys()]) {
              if (!snapshot.has(sessionId)) previous.delete(sessionId)
            }
          } catch (error) {
            logWarn('Session status watcher failed', error)
          }
        }

        /** Release timers, the poll, and every pending request. */
        ctx.effect(() => {
          return () => {
            disposed = true
            try { lifetime.abort() } catch { /* Already aborted. */ }
            for (const entry of [...outstanding.values()]) {
              if (entry.timer !== undefined) clearTimeout(entry.timer)
            }
            outstanding.clear()
            activeBySession.clear()
          }
        }, 'desktop-notify: lifetime')

        /** Follow the unified Session status projection. */
        ctx.effect(() => {
          const observable = ctx.uiSession.sessionStatus
          previous = new Map(observable.getSnapshot())
          const unsubscribe = observable.subscribe(() => { observe(observable.getSnapshot()) })
          return () => { unsubscribe() }
        }, 'desktop-notify: Session status')

        /**
         * A click on a toast brings the window forward, so focus and visibility
         * changes are the moment to collect clicks that were waiting while the
         * page had no polling loop (for example a toast from an earlier reload).
         */
        ctx.effect(() => {
          const wake = () => {
            ensurePolling()
            // The Plugins-page switch and the agent's template edits live on the
            // Host; refresh the cached copy whenever the page regains focus.
            void readAgentContent(true)
          }
          try {
            window.addEventListener('focus', wake)
            document.addEventListener('visibilitychange', wake)
          } catch { /* A non-DOM test environment has nothing to wake. */ }
          return () => {
            try {
              window.removeEventListener('focus', wake)
              document.removeEventListener('visibilitychange', wake)
            } catch { /* Same as registration. */ }
          }
        }, 'desktop-notify: wake polling on focus')

        /**
         * The bundle page's own configuration: the switch that lets the model
         * edit notification content. It renders on the Desktop notifications
         * bundle page, between its description and its contained components.
         */
        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: '@local/dsh-desktop-notify',
          locale: NS,
        }, AgentContentCard)), 'desktop-notify: bundle configuration page')

        void capabilities().then((available) => { if (available) ensurePolling() })
      },
    }
  },
})
