import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInThisContext } from 'node:vm'

const clientPath = new URL('../client.js', import.meta.url)
const results = []
function pass(name) {
  results.push(name)
  console.log(`PASS ${name}`)
}

const stubRequire = (name) => {
  if (name !== 'react') throw new Error(`unexpected require ${name}`)
  return {
    createElement: () => null,
    useState: () => [undefined, () => {}],
    useEffect: () => {},
    useCallback: callback => callback,
  }
}

// ---------------------------------------------------------------------------
// Browser environment doubles: the module loader window, one document whose
// focus the tests switch, and a fetch double that records requests and lets the
// test deliver toast clicks.
// ---------------------------------------------------------------------------
let plugin = undefined
const posted = []
const dismissed = []
let queuedAcks = []
let ackWaiters = []
let fetchFailure = false

function jsonResponse(value) {
  return { ok: true, status: 200, json: async () => value }
}

function settle(ms = 25) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

const windowListeners = new Map()
const documentListeners = new Map()

function addListener(registry, type, listener) {
  const set = registry.get(type) ?? new Set()
  set.add(listener)
  registry.set(type, set)
}

function removeListener(registry, type, listener) {
  registry.get(type)?.delete(listener)
}

function emit(registry, type) {
  for (const listener of [...(registry.get(type) ?? [])]) listener()
}

globalThis.window = {
  __ModuleLoader__: {
    load(config) {
      plugin = config.factory(stubRequire)
    },
  },
  focus() {},
  addEventListener(type, listener) { addListener(windowListeners, type, listener) },
  removeEventListener(type, listener) { removeListener(windowListeners, type, listener) },
}
globalThis.document = {
  hidden: false,
  addEventListener(type, listener) { addListener(documentListeners, type, listener) },
  removeEventListener(type, listener) { removeListener(documentListeners, type, listener) },
  hasFocus: () => false,
}
let agentContentState = { enabled: false, templates: {} }
let agentCompletionLines = null
globalThis.fetch = (input, init = {}) => {
  const url = String(input)
  const method = (init.method ?? 'GET').toUpperCase()
  if (fetchFailure) return Promise.reject(new Error('offline'))
  if (url.endsWith('/capabilities')) return Promise.resolve(jsonResponse({ platform: 'win32', supported: true }))
  if (url.includes('/completion-content')) {
    const lines = agentCompletionLines
    agentCompletionLines = null
    return Promise.resolve(jsonResponse({ lines }))
  }
  if (url.endsWith('/agent-content')) {
    if (method === 'POST') {
      const body = JSON.parse(init.body)
      agentContentState = {
        enabled: typeof body.enabled === 'boolean' ? body.enabled : agentContentState.enabled,
        templates: body.reset === true ? {} : (body.templates ?? agentContentState.templates),
      }
    }
    return Promise.resolve(jsonResponse(agentContentState))
  }
  if (url.endsWith('/notify')) {
    posted.push(JSON.parse(init.body))
    return Promise.resolve(jsonResponse({ ok: true }))
  }
  if (url.endsWith('/dismiss')) {
    dismissed.push(JSON.parse(init.body))
    return Promise.resolve(jsonResponse({ ok: true }))
  }
  if (url.includes('/acks')) {
    const wait = url.includes('wait=1')
    if (queuedAcks.length > 0 || !wait) {
      const acks = queuedAcks
      queuedAcks = []
      return Promise.resolve(jsonResponse({ acks }))
    }
    return new Promise((resolve) => {
      ackWaiters.push(() => {
        const acks = queuedAcks
        queuedAcks = []
        resolve(jsonResponse({ acks }))
      })
    })
  }
  return Promise.reject(new Error(`unexpected fetch ${method} ${url}`))
}

function deliverAck(ack) {
  queuedAcks.push(ack)
  const waiters = ackWaiters
  ackWaiters = []
  for (const wake of waiters) wake()
}

runInThisContext(readFileSync(clientPath, 'utf8'), { filename: 'client.js' })
assert.ok(plugin !== undefined, 'client module registered itself')
assert.deepEqual(plugin.inject, ['sessions', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace', 'locale', 'slots'])
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
assert.equal(manifest.version, '0.3.0')
assert.equal(manifest.engines.dsh, '^0.3.0-rc.2')
assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-session-status'), 'the status service provider is ordered before this client plugin')
pass('manifest targets DSH 0.3 and orders the Session status provider')

// ---------------------------------------------------------------------------
// Client context double: Session list rows, the status observable the plugin
// subscribes to, workspace actions, and a small locale service.
// ---------------------------------------------------------------------------
let rows = {}
const openedSessions = []
const answered = []
const injectedSlots = []
let statusSnapshot = new Map()
const statusListeners = new Set()
const disposers = []
const dictionaries = new Map()

function translateFor(namespace) {
  return (key, params) => {
    const active = dictionaries.get(namespace)?.zh ?? dictionaries.get(namespace)?.en ?? {}
    let text = active[key] ?? key
    if (params !== undefined && params !== null) {
      text = text.replace(/\{(\w+)\}/gu, (match, name) => (name in params ? String(params[name]) : match))
    }
    return text
  }
}

const fakeCtx = {
  sessions: {
    list: { getSnapshot: () => ({ ids: Object.keys(rows), byId: rows, phase: 'ready', projectionsBySession: {} }) },
  },
  uiSession: {
    sessionStatus: {
      getSnapshot: () => statusSnapshot,
      subscribe: (listener) => {
        statusListeners.add(listener)
        return () => { statusListeners.delete(listener) }
      },
    },
  },
  uiWorkspace: {
    openSession: (target) => { openedSessions.push(target) },
  },
  locale: {
    register: (namespace, dicts) => {
      dictionaries.set(namespace, dicts)
      return () => {}
    },
    bind: (namespace) => translateFor(namespace),
    resolveText: (text) => text.zh ?? text.en ?? '',
  },
  slots: {
    inject: (ownerKey) => {
      injectedSlots.push(ownerKey)
      return () => {}
    },
    register: () => () => {},
  },
  effect: (fn) => {
    const dispose = fn()
    disposers.push(dispose)
    return dispose
  },
}

plugin.apply(fakeCtx)
await settle()
assert.ok(injectedSlots.includes('plugins.bundle.config'), 'the bundle configuration page is registered')
assert.ok(!injectedSlots.includes('plugins.item'), 'the plugin config is not registered as an official item')

function setStatus(entries) {
  statusSnapshot = new Map(Object.entries(entries))
  for (const listener of [...statusListeners]) listener()
}

function statusOf(value = {}) {
  return { running: false, pendingInteraction: undefined, completionUnread: false, ...value }
}

// ---------------------------------------------------------------------------
// 1. A running Session stops while the window is in the background.
// ---------------------------------------------------------------------------
document.hidden = true
rows = {
  s1: { id: 's1', displayTitle: '会话标题 S1', running: true, retainedBy: { mainView: 0 }, blank: false, updatedAt: 1 },
}
setStatus({
  s1: statusOf({ running: true }),
})
await settle()
assert.equal(posted.length, 0, 'the baseline snapshot announces nothing')

setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
})
await settle()
assert.equal(posted.length, 1, 'one completion toast was requested')
assert.deepEqual(posted[0].lines, ['会话标题 S1', 'AI 回答已结束'])
assert.deepEqual(posted[0].actions.map(action => action.id), ['view'])
assert.deepEqual(posted[0].actions.map(action => action.label), ['查看'])
assert.equal(posted[0].duration, 'short')
pass('completion toast names the session and offers view')

deliverAck({ requestId: posted[0].id, actionId: 'view', at: Date.now() })
await settle()
assert.deepEqual(openedSessions, ['s1'])
pass('view action opens the session')

// A session stopped while its conversation is the focused main view: quiet.
document.hidden = false
document.hasFocus = () => true
rows.s1.retainedBy = { mainView: 1 }
setStatus({
  s1: statusOf({ running: true }),
})
await settle()
setStatus({
  s1: statusOf({ running: false, completionUnread: false }),
})
await settle()
assert.equal(posted.length, 1, 'a watched conversation stays quiet')
pass('watching the conversation suppresses the completion toast')

// ---------------------------------------------------------------------------
// 2. A pending approval while the window is in the background.
// ---------------------------------------------------------------------------
document.hidden = true
document.hasFocus = () => false
let approvalAnswers = []
const approval = {
  kind: 'approval',
  key: 'approval:1',
  sessionId: 's2',
  toolName: 'pwsh',
  reason: 'run a command outside the workspace',
  displayReason: { en: 'run a command outside the workspace', zh: '在工作区外运行命令' },
  answerable: true,
  answer: (outcome) => {
    approvalAnswers.push(outcome)
    return Promise.resolve()
  },
}
rows.s2 = { id: 's2', displayTitle: '审批会话', running: true, retainedBy: { mainView: 0 }, blank: false, updatedAt: 2 }
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true }),
})
await settle()
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true, pendingInteraction: approval }),
})
await settle()
assert.equal(posted.length, 2, 'an approval toast was requested')
const approvalToast = posted[1]
assert.deepEqual(approvalToast.lines, ['审批会话', '需要审批：在工作区外运行命令'])
assert.deepEqual(approvalToast.actions.map(action => action.id), ['allow-once', 'view'])
assert.deepEqual(approvalToast.actions.map(action => action.label), ['允许一次', '查看'])
assert.equal(approvalToast.duration, 'long')
pass('approval toast carries the session, the summary, and allow once + view')

deliverAck({ requestId: approvalToast.id, actionId: 'allow-once', at: Date.now() })
await settle()
assert.deepEqual(approvalAnswers, ['allowed-once'])
assert.equal(openedSessions.includes('s2'), false, 'an answer click must not steal focus by opening the Session')
pass('allow once answers the pending approval in place')

// A second approval arrives, then it is answered in the app: the toast goes away.
const approval2 = { ...approval, key: 'approval:2', answer: () => Promise.resolve() }
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true, pendingInteraction: approval2 }),
})
await settle()
assert.equal(posted.length, 3, 'the replacement approval was announced')
assert.equal(dismissed.length, 0)
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true, pendingInteraction: undefined }),
})
await settle()
assert.equal(dismissed.length, 1, 'the answered approval toast is dismissed')
assert.equal(dismissed[0].id, posted[2].id)
pass('an approval answered in the app removes its toast')

// ---------------------------------------------------------------------------
// 3. A yes/no question offers the two offered answers.
// ---------------------------------------------------------------------------
let questionAnswers = []
const question = {
  kind: 'question',
  key: 'question:1',
  sessionId: 's3',
  questions: [
    {
      id: 'q1',
      question: '要继续执行下一步吗？',
      options: [{ label: '是' }, { label: '否' }],
    },
  ],
  answerable: true,
  answer: (answer) => {
    questionAnswers.push(answer)
    return Promise.resolve()
  },
}
rows.s3 = { id: 's3', displayTitle: '提问会话', running: true, retainedBy: { mainView: 0 }, blank: false, updatedAt: 3 }
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true, pendingInteraction: undefined }),
  s3: statusOf({ running: true }),
})
await settle()
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true, pendingInteraction: undefined }),
  s3: statusOf({ running: true, pendingInteraction: question }),
})
await settle()
const questionToast = posted[posted.length - 1]
assert.equal(posted.length, 4, 'a question toast was requested')
assert.deepEqual(questionToast.lines, ['提问会话', 'Agent 提问：要继续执行下一步吗？'])
assert.deepEqual(questionToast.actions.map(action => action.id), ['opt0', 'opt1', 'view'])
assert.deepEqual(questionToast.actions.map(action => action.label), ['是', '否', '查看'])
pass('yes/no question toast offers both answers plus view')

const openedBeforeQuestionAck = openedSessions.length
deliverAck({ requestId: questionToast.id, actionId: 'opt1', at: Date.now() })
await settle()
assert.deepEqual(questionAnswers, [{ answers: [{ id: 'q1', selected: ['否'] }] }])
assert.equal(openedSessions.length, openedBeforeQuestionAck, 'the forced-avoid answer must not steal focus')
pass('choosing an answer submits it in place')

// ---------------------------------------------------------------------------
// 4. A plan review offers the plan's own approve label.
// ---------------------------------------------------------------------------
let planAnswers = []
const planQuestion = {
  id: 'plan-1',
  question: '是否按此计划实施？',
  intent: { kind: 'plan-review', approve: '实施', approveLabel: '实施' },
  options: [{ label: '实施' }, { label: '先不实施' }],
}
const plan = {
  kind: 'plan-review',
  key: 'question:plan-1',
  sessionId: 's4',
  questions: [planQuestion],
  answerable: true,
  answer: (answer) => {
    planAnswers.push(answer)
    return Promise.resolve()
  },
}
rows.s4 = { id: 's4', displayTitle: '计划会话', running: true, retainedBy: { mainView: 0 }, blank: false, updatedAt: 4 }
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true, pendingInteraction: undefined }),
  s3: statusOf({ running: true, pendingInteraction: undefined }),
  s4: statusOf({ running: true }),
})
await settle()
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true, pendingInteraction: undefined }),
  s3: statusOf({ running: true, pendingInteraction: undefined }),
  s4: statusOf({ running: true, pendingInteraction: plan }),
})
await settle()
const planToast = posted[posted.length - 1]
assert.deepEqual(planToast.lines, ['计划会话', '计划已就绪，等待你确认'])
assert.deepEqual(planToast.actions.map(action => action.id), ['approve', 'view'])
assert.deepEqual(planToast.actions.map(action => action.label), ['实施', '查看'])
pass('plan review toast uses the plan approve label')

const openedBeforePlanAck = openedSessions.length
deliverAck({ requestId: planToast.id, actionId: 'approve', at: Date.now() })
await settle()
assert.deepEqual(planAnswers, [{ answers: [{ id: 'plan-1', selected: ['实施'] }] }])
assert.equal(openedSessions.length, openedBeforePlanAck, 'the plan approve click must not steal focus')
pass('plan review approve answers the question in place')

// ---------------------------------------------------------------------------
// 5. An interaction in the conversation the user is reading stays quiet.
// ---------------------------------------------------------------------------
document.hidden = false
document.hasFocus = () => true
emit(documentListeners, 'visibilitychange')
emit(windowListeners, 'focus')
rows.s5 = { id: 's5', displayTitle: '当前会话', running: true, retainedBy: { mainView: 1 }, blank: false, updatedAt: 5 }
const watched = { ...approval, key: 'approval:watched', sessionId: 's5', answer: () => Promise.resolve() }
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true, pendingInteraction: undefined }),
  s3: statusOf({ running: true, pendingInteraction: undefined }),
  s4: statusOf({ running: true, pendingInteraction: undefined }),
  s5: statusOf({ running: true }),
})
await settle()
const beforeWatched = posted.length
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true, pendingInteraction: undefined }),
  s3: statusOf({ running: true, pendingInteraction: undefined }),
  s4: statusOf({ running: true, pendingInteraction: undefined }),
  s5: statusOf({ running: true, pendingInteraction: watched }),
})
await settle()
assert.equal(posted.length, beforeWatched, 'a watched main conversation is not announced')
pass('watching the interaction conversation suppresses the toast')

// ---------------------------------------------------------------------------
// 6. A click on a toast whose request mapping is gone (earlier page lifetime)
//    still returns to the Session the Host remembered.
// ---------------------------------------------------------------------------
const openedBeforeStale = openedSessions.length
deliverAck({ requestId: 'stale-request', actionId: 'view', sessionId: 's1', at: Date.now() })
await settle()
assert.equal(openedSessions.length, openedBeforeStale + 1)
assert.equal(openedSessions[openedSessions.length - 1], 's1')
pass('a stale view click still opens the remembered Session')

// ---------------------------------------------------------------------------
// 7. A click on an old toast can still answer the current pending request.
// ---------------------------------------------------------------------------
const reloadAnswers = []
const reloadQuestion = {
  kind: 'question',
  key: 'question:reload',
  sessionId: 's6',
  questions: [{ id: 'q6', question: '继续吗？', options: [{ label: '是' }, { label: '否' }] }],
  answerable: true,
  answer: (answer) => {
    reloadAnswers.push(answer)
    return Promise.resolve()
  },
}
rows.s6 = { id: 's6', displayTitle: '重载后的会话', running: true, retainedBy: { mainView: 0 }, blank: false, updatedAt: 6 }
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true, pendingInteraction: undefined }),
  s3: statusOf({ running: true, pendingInteraction: undefined }),
  s4: statusOf({ running: true, pendingInteraction: undefined }),
  s5: statusOf({ running: true, pendingInteraction: undefined }),
  s6: statusOf({ running: true }),
})
await settle()
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s2: statusOf({ running: true, pendingInteraction: undefined }),
  s3: statusOf({ running: true, pendingInteraction: undefined }),
  s4: statusOf({ running: true, pendingInteraction: undefined }),
  s5: statusOf({ running: true, pendingInteraction: undefined }),
  s6: statusOf({ running: true, pendingInteraction: reloadQuestion }),
})
await settle()
const openedBeforeStaleAnswer = openedSessions.length
deliverAck({ requestId: 'stale-question', actionId: 'opt1', sessionId: 's6', at: Date.now() })
await settle()
assert.deepEqual(reloadAnswers, [{ answers: [{ id: 'q6', selected: ['否'] }] }])
assert.equal(openedSessions.length, openedBeforeStaleAnswer, 'a stale answer click must not steal focus')
pass('a stale answer click still answers the current pending question')

// ---------------------------------------------------------------------------
// 8. Agent-edited notification content replaces the built-in text.
// ---------------------------------------------------------------------------
agentContentState = {
  enabled: true,
  templates: {
    completion: { lines: ['{session} · 已结束', '自定义模板 {session}'] },
    buttons: { view: '去看看' },
  },
}
emit(windowListeners, 'focus')
await settle()
document.hidden = true
document.hasFocus = () => false
rows.s7 = { id: 's7', displayTitle: '模板会话', running: true, retainedBy: { mainView: 0 }, blank: false, updatedAt: 7 }
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s7: statusOf({ running: true }),
})
await settle()
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s7: statusOf({ running: false, completionUnread: true }),
})
await settle()
const templateToast = posted[posted.length - 1]
assert.deepEqual(templateToast.lines, ['模板会话 · 已结束', '自定义模板 模板会话'])
assert.deepEqual(templateToast.actions.map(action => action.label), ['去看看'])
pass('agent-edited templates replace the built-in notification text')

agentContentState = { enabled: false, templates: {} }
emit(windowListeners, 'focus')
await settle()
rows.s8 = { id: 's8', displayTitle: '默认会话', running: true, retainedBy: { mainView: 0 }, blank: false, updatedAt: 8 }
setStatus({ s1: statusOf({ running: false, completionUnread: true }), s8: statusOf({ running: true }) })
await settle()
setStatus({ s1: statusOf({ running: false, completionUnread: true }), s8: statusOf({ running: false, completionUnread: true }) })
await settle()
const defaultToast = posted[posted.length - 1]
assert.deepEqual(defaultToast.lines, ['默认会话', 'AI 回答已结束'])
assert.deepEqual(defaultToast.actions.map(action => action.label), ['查看'])
pass('the switch being off keeps the built-in text')

// ---------------------------------------------------------------------------
// 9. The session's agent may write the completion notification text itself.
// ---------------------------------------------------------------------------
document.hidden = true
document.hasFocus = () => false
agentCompletionLines = ['{session} 的 agent 写了这条文案', '第二行由 agent 提供']
rows.s9 = { id: 's9', displayTitle: 'Agent 文案会话', running: true, retainedBy: { mainView: 0 }, blank: false, updatedAt: 9 }
setStatus({ s1: statusOf({ running: false, completionUnread: true }), s9: statusOf({ running: true }) })
await settle()
setStatus({ s1: statusOf({ running: false, completionUnread: true }), s9: statusOf({ running: false, completionUnread: true }) })
await settle()
const agentAuthoredToast = posted[posted.length - 1]
assert.deepEqual(agentAuthoredToast.lines, ['Agent 文案会话 的 agent 写了这条文案', '第二行由 agent 提供'])
pass('the session agent writes its own completion notification text')

// The agent-written text is consumed once; the next completion falls back.
rows.s10 = { id: 's10', displayTitle: '回退会话', running: true, retainedBy: { mainView: 0 }, blank: false, updatedAt: 10 }
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s9: statusOf({ running: false, completionUnread: true }),
  s10: statusOf({ running: true }),
})
await settle()
setStatus({
  s1: statusOf({ running: false, completionUnread: true }),
  s9: statusOf({ running: false, completionUnread: true }),
  s10: statusOf({ running: false, completionUnread: true }),
})
await settle()
const fallbackToast = posted[posted.length - 1]
assert.deepEqual(fallbackToast.lines, ['回退会话', 'AI 回答已结束'])
pass('without agent-written text the completion falls back to the built-in lines')

// ---------------------------------------------------------------------------
// 10. Teardown releases the watchers and the poll.
// ---------------------------------------------------------------------------
for (const dispose of disposers) {
  if (typeof dispose === 'function') dispose()
}
await settle()
const listenersAfterDispose = statusListeners.size
assert.equal(listenersAfterDispose, 0)
pass('unload releases the Session status watcher')

// ---------------------------------------------------------------------------
// 7. A host without Windows support: the client half stays inert.
// ---------------------------------------------------------------------------
globalThis.fetch = (input) => {
  const url = String(input)
  if (url.endsWith('/capabilities')) return Promise.resolve(jsonResponse({ platform: 'linux', supported: false }))
  return Promise.reject(new Error('should not be called'))
}
const secondModule = runInThisContext(readFileSync(clientPath, 'utf8'), { filename: 'client-second.js' })
const postedBefore = posted.length
const secondDisposers = []
const secondSnapshotListeners = new Set()
plugin.apply({
  sessions: { list: { getSnapshot: () => ({ ids: ['x'], byId: {}, phase: 'ready', projectionsBySession: {} }) } },
  uiSession: {
    sessionStatus: {
      getSnapshot: () => new Map(),
      subscribe: (listener) => {
        secondSnapshotListeners.add(listener)
        return () => secondSnapshotListeners.delete(listener)
      },
    },
  },
  uiWorkspace: { openSession() {} },
  locale: { register: () => () => {}, bind: () => (key) => key, resolveText: (text) => text.en },
  slots: { inject: () => () => {}, register: () => () => {} },
  effect: (fn) => {
    const dispose = fn()
    secondDisposers.push(dispose)
    return dispose
  },
})
await settle()
assert.equal(posted.length, postedBefore, 'an unsupported host posts nothing')
pass('non-Windows host keeps the plugin inert')

console.log(`\nALL ${results.length} CLIENT CHECKS PASSED`)
