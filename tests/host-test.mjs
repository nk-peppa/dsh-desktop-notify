import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'

const root = new URL('..', import.meta.url)
const stubUrl = new URL('./child-process-stub.mjs', import.meta.url).href
const localAppData = mkdtempSync(join(tmpdir(), 'dsh-notify-host-'))
process.env.LOCALAPPDATA = localAppData
const spoolDir = join(localAppData, 'dsh-desktop-notify')

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'node:child_process') return { url: stubUrl, shortCircuit: true }
    return nextResolve(specifier, context)
  },
})

const { spawnCalls } = await import('./child-process-stub.mjs')
const { apply } = await import(new URL('index.js', root).href)

const routes = new Map()
const effects = []
let notificationContentTool
let completionPromptSection
const fakeCtx = {
  logger: () => ({ info() {}, warn() {} }),
  inject(services, callback) {
    if (services.length === 1 && services[0] === 'webServer') {
      callback({
        effect(fn) {
          const dispose = fn()
          effects.push(dispose)
          return dispose
        },
        webServer: {
          register(route) {
            assert.equal(routes.has(route.path), false, `duplicate route ${route.path}`)
            routes.set(route.path, route)
            return () => routes.delete(route.path)
          },
        },
      })
      return
    }
    if (services.length === 2 && services[0] === 'tools' && services[1] === 'systemPrompt') {
      callback({
        effect(fn) {
          const dispose = fn()
          effects.push(dispose)
          return dispose
        },
        tools: {
          register(definition) {
            assert.equal(notificationContentTool, undefined, 'the tool is registered once')
            notificationContentTool = definition
            return () => { notificationContentTool = undefined }
          },
        },
        systemPrompt: {
          section(options) {
            assert.equal(completionPromptSection, undefined, 'the prompt section is registered once')
            completionPromptSection = options
            return () => { completionPromptSection = undefined }
          },
        },
      })
      return
    }
    assert.fail(`unexpected inject ${services.join(',')}`)
  },
}

apply(fakeCtx)
assert.equal(routes.size, 7, 'seven routes are mounted')
for (const [path, route] of routes) assert.equal(route.auth, 'required', `${path} requires an authenticated peer`)
assert.ok(routes.has('/dsh-desktop-notify/capabilities'))
assert.ok(routes.has('/dsh-desktop-notify/notify'))
assert.ok(routes.has('/dsh-desktop-notify/agent-content'))
assert.ok(routes.has('/dsh-desktop-notify/completion-content'))
assert.equal(notificationContentTool, undefined, 'the tool is absent while the switch is off')
assert.equal(completionPromptSection, undefined, 'the prompt section is absent while the switch is off')
assert.ok(routes.has('/dsh-desktop-notify/acks'))
assert.ok(routes.has('/dsh-desktop-notify/dismiss'))
assert.ok(routes.has('/dsh-desktop-notify/diagnostics'))

const server = createServer((request, response) => {
  const pathname = new URL(String(request.url), 'http://localhost').pathname
  const route = routes.get(pathname)
  if (route === undefined) {
    response.statusCode = 404
    response.end()
    return
  }
  Promise.resolve(route.handler(request, response)).catch((error) => {
    response.statusCode = 500
    response.end(String(error))
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
const results = []
function pass(name) {
  results.push(name)
  console.log(`PASS ${name}`)
}

async function json(method, path, body, headers = {}) {
  const response = await fetch(base + path, {
    method,
    headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  let value
  try { value = text === '' ? undefined : JSON.parse(text) } catch { value = text }
  return { status: response.status, value }
}

// --- agent-editable notification content ------------------------------------
const initialContent = await json('GET', '/dsh-desktop-notify/agent-content')
assert.equal(initialContent.status, 200)
assert.deepEqual(initialContent.value, { enabled: false, templates: {} })
pass('agent content starts disabled with no template overrides')

assert.equal(notificationContentTool, undefined, 'no tool is registered while the switch is off')
pass('the tool is hidden while the switch is off')

const enabledResponse = await json('POST', '/dsh-desktop-notify/agent-content', { enabled: true })
assert.equal(enabledResponse.status, 200)
assert.equal(enabledResponse.value.enabled, true)
assert.ok(notificationContentTool !== undefined, 'the notification content tool is registered')
assert.equal(notificationContentTool.name, 'desktop_notification_content')
assert.equal(typeof notificationContentTool.execute, 'function')
assert.ok(String(notificationContentTool.description).includes('{session}'))
assert.ok(String(notificationContentTool.description).includes('{summary}'))
assert.ok(completionPromptSection !== undefined, 'the completion-content prompt section is registered')
assert.ok(String(completionPromptSection.text).includes('desktop_notification_content'))
pass('turning the switch on registers the tool and its prompt section')

const completionSaved = await notificationContentTool.execute(
  { action: 'completion', lines: ['完成 A', '完成 B'] },
  { agent: { id: 'session-completion-1' } },
)
assert.match(String(completionSaved), /Saved the completion notification/)
const completionRead = await json('GET', '/dsh-desktop-notify/completion-content?session=session-completion-1')
assert.deepEqual(completionRead.value.lines, ['完成 A', '完成 B'])
const completionAgain = await json('GET', '/dsh-desktop-notify/completion-content?session=session-completion-1')
assert.equal(completionAgain.value.lines, null, 'the agent-written completion text is consumed once')
const completionWithoutAgent = await notificationContentTool.execute({ action: 'completion', lines: ['x'] })
assert.match(String(completionWithoutAgent), /not attached to a session/)
const completionInvalid = await notificationContentTool.execute(
  { action: 'completion', lines: ['ok', 'bad', 'too many'] },
  { agent: { id: 'session-completion-2' } },
)
assert.match(String(completionInvalid), /Rejected/)
pass('the completion action stores per-session agent-written text and is consumed once')

const savedResult = await notificationContentTool.execute({
  action: 'set',
  content: JSON.stringify({
    approval: { lines: ['{session}', '请审批：{summary}'] },
    buttons: { view: '去看看', allowOnce: '放行' },
  }),
})
assert.match(String(savedResult), /Saved/)
const afterSave = await json('GET', '/dsh-desktop-notify/agent-content')
assert.deepEqual(afterSave.value.templates.approval.lines, ['{session}', '请审批：{summary}'])
assert.equal(afterSave.value.templates.buttons.view, '去看看')
assert.equal(afterSave.value.templates.buttons.allowOnce, '放行')
pass('the tool saves templates once the switch is on')

const fetchedState = JSON.parse(String(await notificationContentTool.execute({ action: 'get' })))
assert.equal(fetchedState.enabled, true)
assert.deepEqual(fetchedState.defaults.completion.lines, ['{session}', 'AI 回答已结束'])
assert.ok(fetchedState.placeholders.includes('{question}'))
pass('the tool get action returns state, defaults, and placeholders')

const invalidTemplateResponse = await json('POST', '/dsh-desktop-notify/agent-content', {
  templates: { completion: { lines: ['ok', 42] } },
})
assert.equal(invalidTemplateResponse.status, 400)
pass('agent content rejects invalid template shapes')

const unknownKindResponse = await json('POST', '/dsh-desktop-notify/agent-content', {
  templates: { nope: { lines: ['x'] } },
})
assert.equal(unknownKindResponse.status, 400)
pass('agent content rejects unknown template kinds')

const previewResult = await notificationContentTool.execute({ action: 'preview' })
assert.match(String(previewResult), /Preview toast sent/)
const previewCall = spawnCalls.filter(call => call.args.some(arg => String(arg).endsWith('toast.ps1'))).at(-1)
assert.ok(previewCall, 'preview spawns the toast helper')
const previewPayload = JSON.parse(readFileSync(previewCall.args[previewCall.args.indexOf('-PayloadPath') + 1], 'utf8'))
assert.equal(previewPayload.actions[0].label, '去看看', 'preview uses the saved button label')
pass('the tool preview action shows the current templates')

const resetResult = await notificationContentTool.execute({ action: 'reset' })
assert.match(String(resetResult), /reset/i)
const afterReset = await json('GET', '/dsh-desktop-notify/agent-content')
assert.deepEqual(afterReset.value.templates, {})
pass('the tool reset action clears overrides')

const disabledResponse = await json('POST', '/dsh-desktop-notify/agent-content', { enabled: false })
assert.equal(disabledResponse.status, 200)
assert.equal(notificationContentTool, undefined, 'turning the switch off unregisters the tool')
assert.equal(completionPromptSection, undefined, 'turning the switch off removes the prompt section')
pass('turning the switch off removes the tool and its prompt section')

// --- capabilities -----------------------------------------------------------
const capabilities = await json('GET', '/dsh-desktop-notify/capabilities')
assert.equal(capabilities.status, 200)
assert.equal(capabilities.value.platform, process.platform)
assert.equal(capabilities.value.supported, process.platform === 'win32')
pass('capabilities reports platform support')

const wrongMethod = await json('POST', '/dsh-desktop-notify/capabilities', {})
assert.equal(wrongMethod.status, 405)
pass('capabilities rejects non-GET')

const badHost = await new Promise((resolve) => {
  const request = new URL(base + '/dsh-desktop-notify/capabilities')
  import('node:http').then(({ request: httpRequest }) => {
    const client = httpRequest({ hostname: request.hostname, port: request.port, path: request.pathname, headers: { host: 'evil.example' } }, (response) => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    })
    client.end()
  })
})
assert.equal(badHost, 403)
pass('non-loopback Host is refused')

const crossOrigin = await json('GET', '/dsh-desktop-notify/capabilities', undefined, { origin: 'http://evil.example' })
assert.equal(crossOrigin.status, 403)
pass('cross-site Origin is refused')

// --- notify validation ------------------------------------------------------
const badBody = await json('POST', '/dsh-desktop-notify/notify', { lines: ['x'] })
assert.equal(badBody.status, 400)
pass('notify rejects a request without an id')

const noLines = await json('POST', '/dsh-desktop-notify/notify', { id: 'n-bad', lines: [] })
assert.equal(noLines.status, 400)
pass('notify rejects a request without lines')

// --- notify success path (stubbed PowerShell) -------------------------------
const notificationId = 'n-host-test-1'
const created = await json('POST', '/dsh-desktop-notify/notify', {
  id: notificationId,
  sessionId: 'session-host-test-1',
  page: 'page-a',
  lines: ['会话标题', '需要审批：运行命令'],
  actions: [
    { id: 'allow-once', label: '允许一次' },
    { id: 'view', label: '查看' },
    { id: 'not-an-action', label: 'Drop me' },
  ],
  duration: 'long',
})
assert.equal(created.status, 200, JSON.stringify(created.value))
assert.deepEqual(created.value, { ok: true, id: notificationId })
const setupCall = spawnCalls.find(call => call.args.some(arg => String(arg).endsWith('setup.ps1')))
assert.ok(setupCall, 'setup helper was spawned once')
const toastCall = spawnCalls.filter(call => call.args.some(arg => String(arg).endsWith('toast.ps1'))).at(-1)
assert.ok(toastCall, 'toast helper was spawned')
const payloadArgIndex = toastCall.args.indexOf('-PayloadPath') + 1
const payloadPath = toastCall.args[payloadArgIndex]
const payload = JSON.parse(readFileSync(payloadPath, 'utf8'))
assert.equal(payload.mode, 'show')
assert.equal(payload.aumid, 'DeepSeek.Harness.Notify')
assert.equal(payload.tag, notificationId)
assert.equal(payload.duration, 'long')
assert.deepEqual(payload.lines, ['会话标题', '需要审批：运行命令'])
assert.equal(payload.actions.length, 2, 'unknown action ids are dropped')
assert.deepEqual(payload.actions.map(action => action.label), ['允许一次', '查看'])
assert.equal(payload.actions[0].uri, 'dshnotify://ack?r=n-host-test-1&a=allow-once')
assert.equal(payload.launchUri, 'dshnotify://ack?r=n-host-test-1&a=view')
pass('notify spawns the toast helper with a normalized payload')

const untrustedNotify = await json('POST', '/dsh-desktop-notify/notify', { id: 'n-x', lines: ['x'] }, { origin: 'http://evil.example' })
assert.equal(untrustedNotify.status, 403)
pass('notify refuses a cross-site Origin')

// --- ack queue and long poll ------------------------------------------------
mkdirSync(spoolDir, { recursive: true })
const initialAcks = await json('GET', '/dsh-desktop-notify/acks')
assert.equal(initialAcks.status, 200)
assert.deepEqual(initialAcks.value.acks, [])
pass('acks returns an empty queue immediately')

const ackFile = join(spoolDir, `ack-${Date.now()}-host-test.json`)
writeFileSync(ackFile, JSON.stringify({ requestId: notificationId, actionId: 'allow-once', at: Date.now(), uri: 'dshnotify://ack?r=n-host-test-1&a=allow-once' }))
const polledAck = await json('GET', '/dsh-desktop-notify/acks?wait=1')
assert.equal(polledAck.value.acks.length, 1)
assert.equal(polledAck.value.acks[0].requestId, notificationId)
assert.equal(polledAck.value.acks[0].actionId, 'allow-once')
assert.equal(polledAck.value.acks[0].sessionId, 'session-host-test-1', 'the click carries the Session identity')
assert.equal(polledAck.value.acks[0].token, 'page-a', 'the click carries the asking page token')
assert.equal(existsSync(ackFile), false, 'consumed ack file is removed')
pass('acks consumes a clicked action file')

const longPollPromise = fetch(base + '/dsh-desktop-notify/acks?wait=1').then(response => response.json())
setTimeout(() => {
  writeFileSync(join(spoolDir, `ack-${Date.now()}-host-test2.json`), JSON.stringify({ requestId: 'n-host-test-2', actionId: 'view', at: Date.now() }))
}, 250)
const longPolled = await longPollPromise
assert.equal(longPolled.acks.length, 1)
assert.equal(longPolled.acks[0].requestId, 'n-host-test-2')
assert.equal(longPolled.acks[0].actionId, 'view')
pass('acks long poll wakes on a click')

const unknownActionFile = join(spoolDir, `ack-${Date.now()}-unknown.json`)
writeFileSync(unknownActionFile, JSON.stringify({ requestId: 'n-host-test-3', actionId: 'not-an-action', at: Date.now() }))
await new Promise(resolve => setTimeout(resolve, 400))
const unknownAction = await json('GET', '/dsh-desktop-notify/acks')
assert.equal(unknownAction.value.acks.length, 1)
assert.equal(unknownAction.value.acks[0].actionId, null, 'unknown action ids collapse to null')
pass('acks normalizes unknown action ids')

// --- page token isolation ---------------------------------------------------
for (const spec of [
  { id: 'n-page-a', page: 'page-a', sessionId: 'session-a' },
  { id: 'n-page-b', page: 'page-b', sessionId: 'session-b' },
]) {
  const response = await json('POST', '/dsh-desktop-notify/notify', {
    id: spec.id,
    page: spec.page,
    sessionId: spec.sessionId,
    lines: ['会话 ' + spec.page],
    actions: [{ id: 'view', label: '查看' }],
  })
  assert.equal(response.status, 200)
}
writeFileSync(join(spoolDir, `ack-${Date.now()}-page-a.json`), JSON.stringify({ requestId: 'n-page-a', actionId: 'view', at: Date.now() }))
writeFileSync(join(spoolDir, `ack-${Date.now()}-page-b.json`), JSON.stringify({ requestId: 'n-page-b', actionId: 'view', at: Date.now() }))
await new Promise(resolve => setTimeout(resolve, 500))
const acksForA = await json('GET', '/dsh-desktop-notify/acks?token=page-a')
assert.equal(acksForA.value.acks.length, 1)
assert.equal(acksForA.value.acks[0].requestId, 'n-page-a')
assert.equal(acksForA.value.acks[0].sessionId, 'session-a')
const acksForB = await json('GET', '/dsh-desktop-notify/acks?token=page-b')
assert.equal(acksForB.value.acks.length, 1)
assert.equal(acksForB.value.acks[0].requestId, 'n-page-b')
const acksLeft = await json('GET', '/dsh-desktop-notify/acks')
assert.deepEqual(acksLeft.value.acks, [])
pass('page tokens isolate toast clicks')

// --- dismiss ----------------------------------------------------------------
const dismissed = await json('POST', '/dsh-desktop-notify/dismiss', { id: 'n-host-test-1' })
assert.equal(dismissed.status, 200)
assert.deepEqual(dismissed.value, { ok: true })
const removeCall = spawnCalls.find(call => {
  if (!call.args.some(arg => String(arg).endsWith('toast.ps1'))) return false
  const index = call.args.indexOf('-PayloadPath')
  try {
    return JSON.parse(readFileSync(call.args[index + 1], 'utf8')).mode === 'remove'
  } catch {
    return false
  }
})
assert.ok(removeCall, 'dismiss spawns a remove payload')
pass('dismiss asks the host to remove the toast')

const badDismiss = await json('POST', '/dsh-desktop-notify/dismiss', {})
assert.equal(badDismiss.status, 400)
pass('dismiss rejects a missing id')

// --- teardown ---------------------------------------------------------------
for (const dispose of effects) if (typeof dispose === 'function') dispose()
const cleanupCall = spawnCalls.find(call => call.args.some(arg => String(arg).endsWith('cleanup.ps1')))
assert.ok(cleanupCall, 'unload spawns the registry cleanup helper')
assert.equal(routes.size, 0)
pass('unload removes routes and starts registry cleanup')

await new Promise(resolve => server.close(resolve))
console.log(`\nALL ${results.length} HOST CHECKS PASSED`)
