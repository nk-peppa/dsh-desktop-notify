/**
 * Host half of the desktop notifications bundle.
 *
 * On Windows this half registers a per-user AppUserModelID for the toasts and a
 * protocol handler for their action buttons, then serves seven loopback routes
 * used by the browser half (`client.js`):
 *
 *   GET  /dsh-desktop-notify/capabilities          platform support probe
 *   GET  /dsh-desktop-notify/diagnostics          helper outcomes for support
 *   POST /dsh-desktop-notify/notify                show one Windows toast
 *   POST /dsh-desktop-notify/dismiss               remove one toast from the Action Center
 *   GET  /dsh-desktop-notify/acks?wait=1&token=…   long-poll for clicked toast actions
 *   GET  /dsh-desktop-notify/agent-content         agent-editable content switch + templates
 *   POST /dsh-desktop-notify/agent-content
 *   GET  /dsh-desktop-notify/completion-content?session=…   agent-written finish text
 *
 * The same Host plugin registers the model-facing `desktop_notification_content`
 * tool (visible only while the user's "allow agent-edited notification content"
 * switch is on), which authors per-session completion text and edits the shared
 * templates.
 *
 * Toast buttons are protocol activations (`dshnotify://ack?...`). The protocol
 * shell command runs the compiled click helper, which writes one JSON ack file
 * into a spool directory; this half watches that directory and hands the clicks
 * to the browser half over the long-poll route, so a click never depends on the
 * page's background timer budget. Acks are tagged with the page token that asked
 * for the toast, so two open pages never consume each other's clicks.
 *
 * Every file below lives in the plugin package; the only system state written is
 * under HKCU (AppUserModelID, notification settings backup, and the protocol
 * handler) plus the Action Center entries themselves.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const ROUTE_PREFIX = '/dsh-desktop-notify'
const AUMID = 'DeepSeek.Harness.Notify'
const PROTOCOL = 'dshnotify'
const TOAST_GROUP = 'dsh-notify'
const DISPLAY_NAME = 'DeepSeek Harness'
const POWERSHELL = join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
)
const MAX_BODY_BYTES = 64 * 1024
const ACK_POLL_MS = 200
const ACK_QUEUE_TTL_MS = 10 * 60 * 1000
const ACK_WAIT_MS = 20 * 1000
const MAX_PENDING_ACKS = 200
const MAX_LINES = 3
const MAX_ACTIONS = 3
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/
const PAGE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const ACTION_IDS = new Set(['view', 'allow-once', 'approve', 'opt0', 'opt1'])

/** Notification content kinds an agent may rewrite. */
const EDITABLE_TEMPLATE_KINDS = ['completion', 'approval', 'question', 'planReview']
/** Agent-editable template limits. */
const TEMPLATE_MAX_LINES = 3
const TEMPLATE_MAX_LINE_LENGTH = 200
const TEMPLATE_MAX_LABEL_LENGTH = 20
const TEMPLATE_MAX_BYTES = 8 * 1024
/** Agent-authored completion notification limits. */
const COMPLETION_MAX_LINES = 2
const COMPLETION_MAX_LINE_LENGTH = 160
const COMPLETION_CONTENT_TTL_MS = 6 * 60 * 60 * 1000
/** Default template examples shown to the model and used by the preview action. */
const TEMPLATE_GUIDE = {
  completion: { lines: ['{session}', 'AI 回答已结束'] },
  approval: { lines: ['{session}', '需要审批：{summary}'] },
  question: { lines: ['{session}', 'Agent 提问：{question}'] },
  planReview: { lines: ['{session}', '计划待确认'] },
  buttons: { view: '查看', allowOnce: '允许一次' },
}
const TEMPLATE_PLACEHOLDERS = ['{session}', '{summary}', '{question}', '{tool}', '{count}']

/**
 * Validate one agent-supplied template document.
 * @param input - parsed JSON value from the model.
 * @returns normalized templates plus any validation errors.
 */
function validateTemplates(input) {
  const errors = []
  const templates = {}
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, templates: {}, errors: ['templates must be a JSON object'] }
  }
  for (const [kind, value] of Object.entries(input)) {
    if (kind === 'buttons') {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        errors.push('buttons must be an object')
        continue
      }
      const buttons = {}
      for (const [labelKey, labelValue] of Object.entries(value)) {
        if (!['view', 'allowOnce'].includes(labelKey)) {
          errors.push(`unknown button label "${labelKey}"`)
          continue
        }
        const label = typeof labelValue === 'string' ? labelValue.trim() : ''
        if (label === '' || label.length > TEMPLATE_MAX_LABEL_LENGTH) {
          errors.push(`buttons.${labelKey} must be 1-${TEMPLATE_MAX_LABEL_LENGTH} characters`)
          continue
        }
        buttons[labelKey] = label
      }
      if (Object.keys(buttons).length > 0) templates.buttons = buttons
      continue
    }
    if (!EDITABLE_TEMPLATE_KINDS.includes(kind)) {
      errors.push(`unknown template kind "${kind}"`)
      continue
    }
    if (typeof value !== 'object' || value === null || !Array.isArray(value.lines)) {
      errors.push(`${kind}.lines must be a JSON array`)
      continue
    }
    if (value.lines.length === 0 || value.lines.length > TEMPLATE_MAX_LINES) {
      errors.push(`${kind}.lines must contain 1-${TEMPLATE_MAX_LINES} lines`)
      continue
    }
    const lines = []
    let valid = true
    for (const line of value.lines) {
      const text = typeof line === 'string' ? line.trim() : ''
      if (text === '' || text.length > TEMPLATE_MAX_LINE_LENGTH) {
        errors.push(`${kind}.lines entries must be 1-${TEMPLATE_MAX_LINE_LENGTH} characters`)
        valid = false
        break
      }
      lines.push(text)
    }
    if (valid) templates[kind] = { lines }
  }
  return { ok: errors.length === 0, templates, errors }
}

/** Send one JSON response. */
function sendJson(response, status, value) {
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.end(JSON.stringify(value))
}

/** Answer a request whose method the route does not support. */
function sendMethodNotAllowed(response, allow) {
  response.statusCode = 405
  response.setHeader('allow', allow)
  response.end()
}

/**
 * Normalize a `host[:port]` authority to `loopback:port` for the three loopback
 * spellings, or null for anything else.
 */
function loopbackAuthority(authority) {
  try {
    const parsed = new URL(`http://${authority}`)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname.toLowerCase())) return null
    return `loopback:${parsed.port === '' ? '80' : parsed.port}`
  } catch {
    return null
  }
}

/**
 * Accept writes only from the local page: the Host header must be loopback, the
 * Origin absent (native carriers omit it) or the same loopback authority, and
 * the desktop shell's custom protocol is permitted as the browser origin.
 */
function isTrustedOrigin(request) {
  const hostKey = request.headers.host === undefined ? null : loopbackAuthority(request.headers.host)
  if (hostKey === null) return false
  const origin = request.headers.origin
  if (origin === undefined || origin === '') return true
  try {
    const parsed = new URL(origin)
    if (parsed.protocol === 'dsh-app:') return true
    return loopbackAuthority(parsed.host) === hostKey
  } catch {
    return false
  }
}

/** Collect a bounded request body as UTF-8 text; null past the ceiling. */
async function readBoundedBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.byteLength
    if (size > MAX_BODY_BYTES) {
      request.resume()
      return null
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/** Clip one payload text field; empty means "drop this line". */
function normalizeText(value, maxLength) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/gu, ' ').trim()
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

/** Reduce one client notification request to the fields the toast script reads. */
function normalizeNotification(input) {
  if (typeof input !== 'object' || input === null) return null
  const id = typeof input.id === 'string' && ID_PATTERN.test(input.id) ? input.id : null
  if (id === null) return null
  const sessionId = typeof input.sessionId === 'string' && input.sessionId.length > 0 && input.sessionId.length <= 200
    ? input.sessionId
    : null
  const token = typeof input.page === 'string' && PAGE_TOKEN_PATTERN.test(input.page) ? input.page : null
  const lines = Array.isArray(input.lines)
    ? input.lines.map(line => normalizeText(line, 300)).filter(line => line !== '').slice(0, MAX_LINES)
    : []
  if (lines.length === 0) return null
  const actions = Array.isArray(input.actions)
    ? input.actions.slice(0, MAX_ACTIONS).flatMap((entry) => {
      if (typeof entry !== 'object' || entry === null) return []
      const label = normalizeText(entry.label, 40)
      const actionId = typeof entry.id === 'string' && ACTION_IDS.has(entry.id) ? entry.id : null
      return label !== '' && actionId !== null ? [{ id: actionId, label }] : []
    })
    : []
  return {
    id,
    sessionId,
    token,
    lines,
    actions,
    duration: input.duration === 'long' ? 'long' : 'short',
  }
}

/** Turn one click target into its protocol URI. */
function actionUri(requestId, actionId) {
  return `${PROTOCOL}://ack?r=${encodeURIComponent(requestId)}&a=${encodeURIComponent(actionId)}`
}

/** Convert one absolute Windows path to the file URI the shell icon field wants. */
function fileUri(path) {
  return new URL(`file:///${path.replace(/\\/gu, '/')}`).href
}

/** Plugin entry: mount the loopback routes and the toast plumbing they need. */
export function apply(ctx) {
  const supported = process.platform === 'win32' && existsSync(POWERSHELL)
  const spoolDir = join(
    process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
    'dsh-desktop-notify',
  )
  const loggerScope = typeof ctx.logger === 'function' ? ctx.logger('dsh-desktop-notify') : undefined
  const logWarn = (message, error) => {
    try {
      if (loggerScope !== undefined && typeof loggerScope.warn === 'function') loggerScope.warn(message, error)
      else console.warn(`[dsh-desktop-notify] ${message}`, error)
    } catch {
      // Logging is best effort; never let it break a notification path.
    }
  }
  const logInfo = (message) => {
    try {
      if (loggerScope !== undefined && typeof loggerScope.info === 'function') loggerScope.info(message)
      else console.info(`[dsh-desktop-notify] ${message}`)
    } catch {
      // Same as logWarn.
    }
  }

  const pendingAcks = []
  const waiters = new Set()
  const diagnostics = []
  /** requestId -> { sessionId, token }, so a click returns to its page and conversation. */
  const notificationSessions = new Map()
  const NOTIFICATION_SESSION_TTL_MS = 30 * 60 * 1000
  let ackTimer
  let setupTask
  let disposed = false
  /** Assigned while the tools/systemPrompt services are available; syncs the tool with the switch. */
  let syncToolRegistration = () => {}

  /** Remember which Session and page one toast belongs to, and forget stale entries. */
  const rememberSession = (requestId, sessionId, token) => {
    const now = Date.now()
    for (const [key, value] of notificationSessions) {
      if (now - value.at > NOTIFICATION_SESSION_TTL_MS) notificationSessions.delete(key)
    }
    notificationSessions.set(requestId, { sessionId: sessionId ?? null, token: token ?? null, at: now })
  }

  /** Keep the last helper outcomes for the diagnostic route. */
  const record = (entry) => {
    try {
      diagnostics.push({ at: Date.now(), ...entry })
      if (diagnostics.length > 40) diagnostics.shift()
    } catch {
      // Diagnostics must never break a notification path.
    }
  }

  /** Run one packaged PowerShell helper; resolves with its exit outcome. */
  const runPowerShell = (script, args) => new Promise((resolve) => {
    try {
      const child = spawn(
        POWERSHELL,
        ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      )
      const stdout = []
      const stderr = []
      child.stdout?.on('data', (chunk) => { if (stdout.length < 8) stdout.push(String(chunk)) })
      child.stderr?.on('data', (chunk) => { if (stderr.length < 8) stderr.push(String(chunk)) })
      const settle = (result) => {
        record({
          helper: script.split('\\').pop() ?? script,
          ...result,
          ...(stderr.length === 0 ? {} : { stderr: stderr.join('').slice(-500) }),
        })
        resolve(result)
      }
      // A wedged helper must not hold a toast request open forever.
      const deadline = setTimeout(() => { settle({ ok: false, error: 'helper timed out' }) }, 20 * 1000)
      deadline.unref?.()
      child.on('error', (error) => {
        clearTimeout(deadline)
        settle({ ok: false, error: String(error) })
      })
      child.on('exit', (code) => {
        clearTimeout(deadline)
        settle({ ok: code === 0, code })
      })
    } catch (error) {
      record({ helper: script, outcome: 'throw', error: String(error) })
      resolve({ ok: false, error: String(error) })
    }
  })

  /** Write one temp JSON file for a helper script and return its path. */
  const writeHelperPayload = (name, value) => {
    const file = join(spoolDir, `${name}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.json`)
    writeFileSync(file, JSON.stringify(value), 'utf8')
    return file
  }

  /** One-time Windows registration: toast identity, icons, and the action protocol. */
  const ensureSetup = () => {
    if (setupTask !== undefined) return setupTask
    setupTask = (async () => {
      if (!supported) throw new Error('desktop notifications are unavailable on this host')
      mkdirSync(spoolDir, { recursive: true })
      const exePath = (() => {
        const fromEnv = process.env.DSH_NODE_EXECUTABLE
        if (typeof fromEnv === 'string' && fromEnv !== '' && existsSync(fromEnv)) return fromEnv
        return process.execPath
      })()
      const exeName = exePath.split(/[\\/]/u).pop() ?? ''
      const processName = /^(node|electron)(\.exe)?$/iu.test(exeName) ? '' : exeName.replace(/\.exe$/iu, '')
      const systemRoot = process.env.SystemRoot || 'C:\\Windows'
      const cscCandidates = [
        join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
        join(systemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
      ]
      const cscPath = cscCandidates.find(candidate => existsSync(candidate)) ?? ''
      const payload = writeHelperPayload('setup', {
        aumid: AUMID,
        displayName: DISPLAY_NAME,
        protocol: PROTOCOL,
        iconUri: fileUri(join(PACKAGE_DIR, 'assets', 'icon.ico')),
        exePath,
        processName,
        spoolDir,
        powershell: POWERSHELL,
        ackScript: join(PACKAGE_DIR, 'scripts', 'ack.ps1'),
        ackHelperSource: join(PACKAGE_DIR, 'scripts', 'ack-helper.cs'),
        cscPath,
      })
      const result = await runPowerShell(join(PACKAGE_DIR, 'scripts', 'setup.ps1'), ['-PayloadPath', payload])
      try { unlinkSync(payload) } catch { /* helper removes it too */ }
      if (!result.ok) throw new Error(`notification setup failed (${result.error ?? `exit ${result.code}`})`)
    })()
    return setupTask
  }

  /** Remove and return the queued acks the given page token may consume. */
  const takeAcks = (token) => {
    if (token === null) return pendingAcks.splice(0, pendingAcks.length)
    const taken = []
    for (let index = pendingAcks.length - 1; index >= 0; index -= 1) {
      if (pendingAcks[index].token === token) taken.unshift(pendingAcks.splice(index, 1)[0])
    }
    return taken
  }

  // --- Agent-editable notification content ---------------------------------
  //
  // The user's switch in the Plugins page stores its state and the agent's
  // template overrides in one small JSON file; the browser half reads the same
  // state through the loopback route before rendering a notification, and the
  // tool below lets the model read, replace, reset, or preview those templates.

  const agentContentFile = join(spoolDir, 'settings.json')

  /** Read the persisted switch state and template overrides. */
  const readAgentContent = () => {
    try {
      const parsed = JSON.parse(readFileSync(agentContentFile, 'utf8'))
      const validated = validateTemplates(parsed?.templates ?? {})
      return { enabled: parsed?.enabled === true, templates: validated.ok ? validated.templates : {} }
    } catch {
      return { enabled: false, templates: {} }
    }
  }

  /** Persist the switch state and validated template overrides. */
  const writeAgentContent = (state) => {
    mkdirSync(spoolDir, { recursive: true })
    writeFileSync(agentContentFile, JSON.stringify({
      enabled: state.enabled === true,
      templates: validateTemplates(state.templates ?? {}).templates,
    }, null, 2), 'utf8')
  }

  // --- Agent-authored completion notifications ------------------------------
  //
  // While the switch is on, the calling session's agent may write the text of
  // the notification shown when its turn ends. The browser half consumes the
  // pending lines once, then falls back to the shared templates and defaults.

  /** sessionId -> { lines, at } written by that session's agent. */
  const completionContent = new Map()

  /** Drop very old pending completion content. */
  const pruneCompletionContent = () => {
    const now = Date.now()
    for (const [sessionId, value] of completionContent) {
      if (now - value.at > COMPLETION_CONTENT_TTL_MS) completionContent.delete(sessionId)
    }
  }

  /** Validate one agent-authored completion document. */
  const validateCompletionLines = (value) => {
    if (!Array.isArray(value) || value.length === 0 || value.length > COMPLETION_MAX_LINES) {
      return { ok: false, error: `lines must contain 1-${COMPLETION_MAX_LINES} strings` }
    }
    const lines = []
    for (const line of value) {
      const text = typeof line === 'string' ? line.trim() : ''
      if (text === '' || text.length > COMPLETION_MAX_LINE_LENGTH) {
        return { ok: false, error: `each line must be 1-${COMPLETION_MAX_LINE_LENGTH} characters` }
      }
      lines.push(text)
    }
    return { ok: true, lines }
  }

  /** Take (and clear) the agent-authored completion lines for one Session. */
  const takeCompletionContent = (sessionId) => {
    pruneCompletionContent()
    const value = completionContent.get(sessionId)
    if (value === undefined) return null
    completionContent.delete(sessionId)
    return value.lines
  }

  /** GET /completion-content?session=…: the browser half asks for agent-written lines. */
  const handleCompletionContent = (request, response) => {
    if (request.method !== 'GET') {
      sendMethodNotAllowed(response, 'GET')
      return
    }
    if (!isTrustedOrigin(request)) {
      sendJson(response, 403, { code: 'untrusted-origin', message: 'request origin is not the local app' })
      return
    }
    let sessionId = ''
    try {
      sessionId = new URL(String(request.url), 'http://localhost').searchParams.get('session') ?? ''
    } catch { /* A malformed URL reads as no session. */ }
    const state = readAgentContent()
    const lines = state.enabled && sessionId !== '' ? takeCompletionContent(sessionId) : null
    sendJson(response, 200, { lines })
  }

  /** GET/POST /agent-content: read or update the switch and template overrides. */
  const handleAgentContent = async (request, response) => {
    if (!isTrustedOrigin(request)) {
      sendJson(response, 403, { code: 'untrusted-origin', message: 'request origin is not the local app' })
      return
    }
    if (request.method === 'GET') {
      sendJson(response, 200, readAgentContent())
      return
    }
    if (request.method !== 'POST') {
      sendMethodNotAllowed(response, 'GET, POST')
      return
    }
    let text
    try {
      text = await readBoundedBody(request)
    } catch {
      sendJson(response, 400, { code: 'bad-request', message: 'request body unreadable' })
      return
    }
    if (text === null || text.length > TEMPLATE_MAX_BYTES) {
      sendJson(response, 413, { code: 'payload-too-large', message: 'request body is too large' })
      return
    }
    let body
    try { body = JSON.parse(text) } catch {
      sendJson(response, 400, { code: 'bad-request', message: 'request body must be JSON' })
      return
    }
    if (typeof body !== 'object' || body === null) {
      sendJson(response, 400, { code: 'bad-request', message: 'request body must be an object' })
      return
    }
    const current = readAgentContent()
    const next = { enabled: typeof body.enabled === 'boolean' ? body.enabled : current.enabled, templates: current.templates }
    if (body.reset === true) next.templates = {}
    if (body.templates !== undefined) {
      const validated = validateTemplates(body.templates)
      if (!validated.ok) {
        sendJson(response, 400, { code: 'invalid-templates', message: validated.errors.join('; '), errors: validated.errors })
        return
      }
      next.templates = validated.templates
    }
    writeAgentContent(next)
    // The model-facing tool and its prompt section appear only while the
    // switch is on; refresh their registration immediately.
    syncToolRegistration()
    sendJson(response, 200, readAgentContent())
  }

  /** Model-facing tool: author content, read, replace, reset, or preview templates. */
  const notificationContentTool = {
    name: 'desktop_notification_content',
    description: [
      'Read or edit the Windows notification content of the desktop notifications plugin. This tool is available only while the user\'s "使用模型编辑卡片内容 / Edit card content with the model" switch is on.',
      'Actions:',
      '"completion" writes the 1-2 lines of THIS session\'s completion notification (the toast shown when your current turn ends); call it before you finish a reply so the notification says what you actually did instead of a generic line. Pass the lines in "lines"; placeholders like {session} are substituted.',
      '"get" returns the switch state, stored overrides, default templates, and placeholders.',
      '"set" replaces the shared template overrides with the JSON passed in content; "reset" clears them.',
      '"preview" shows one sample toast with the shared templates.',
      'Template JSON shape: {"completion":{"lines":["{session}","AI 回答已结束"]},"approval":{"lines":["{session}","需要审批：{summary}"]},"question":{"lines":["{session}","Agent 提问：{question}"]},"planReview":{"lines":["{session}","计划待确认"]},"buttons":{"view":"查看","allowOnce":"允许一次"}}.',
      'Placeholders: {session} session name, {summary} approval summary, {question} question text, {tool} tool name, {count} question count.',
      'Shared templates take 1-3 lines of at most 200 characters; per-completion lines take 1-2 lines of at most 160 characters; button labels are at most 20 characters.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['completion', 'get', 'set', 'reset', 'preview'], description: 'Operation to perform' },
        content: { type: 'string', description: 'For set: the template JSON document as text' },
        lines: {
          type: 'array',
          items: { type: 'string' },
          description: 'For action "completion": 1-2 short lines for this session\'s finish notification',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args, exec) {
      if (!supported) return 'Desktop notifications are only available on a Windows host.'
      const action = typeof args?.action === 'string' ? args.action : ''
      const state = readAgentContent()
      if (!state.enabled) {
        return 'Rejected: the "Edit card content with the model" switch is off. Ask the user to enable it on the Desktop notifications bundle page in the Plugins page (the switch sits below the bundle description).'
      }
      if (action === 'completion') {
        // DSH 0.3 exposes the Session id as the Agent id; older releases nested it under `agent.session`.
        const sessionId = exec?.agent?.id ?? exec?.agent?.session?.id
        if (sessionId === undefined || sessionId === null || String(sessionId) === '') {
          return 'Rejected: this call is not attached to a session, so there is no completion notification to write.'
        }
        const validated = validateCompletionLines(args?.lines)
        if (!validated.ok) return `Rejected: ${validated.error}`
        pruneCompletionContent()
        completionContent.set(String(sessionId), { lines: validated.lines, at: Date.now() })
        return `Saved the completion notification for this session: ${JSON.stringify(validated.lines)}`
      }
      if (action === 'get') {
        return JSON.stringify({
          enabled: state.enabled,
          templates: state.templates,
          defaults: TEMPLATE_GUIDE,
          placeholders: TEMPLATE_PLACEHOLDERS,
        }, null, 2)
      }
      if (action === 'set') {
        let parsed
        try {
          parsed = typeof args?.content === 'string' ? JSON.parse(args.content) : undefined
        } catch {
          return 'Rejected: content is not valid JSON.'
        }
        const validated = validateTemplates(parsed ?? {})
        if (!validated.ok) return `Rejected: ${validated.errors.join('; ')}`
        writeAgentContent({ enabled: true, templates: validated.templates })
        return `Saved notification templates: ${JSON.stringify(validated.templates)}`
      }
      if (action === 'reset') {
        writeAgentContent({ enabled: true, templates: {} })
        return 'Notification templates reset to the plugin defaults.'
      }
      if (action === 'preview') {
        try {
          await ensureSetup()
        } catch {
          return 'Preview failed: Windows notification setup is unavailable.'
        }
        const templates = state.enabled ? state.templates : {}
        const sample = { session: 'Example session', summary: 'a tool asks to run', question: 'Continue?', tool: 'pwsh', count: 2 }
        const render = (kind, fallback) => {
          const lines = templates[kind]?.lines ?? fallback
          return lines.map(line => line.replace(/\{(\w+)\}/gu, (match, name) => (name in sample ? String(sample[name]) : match)))
        }
        const viewLabel = templates.buttons?.view ?? TEMPLATE_GUIDE.buttons.view
        const id = `preview-${Date.now().toString(36)}`
        const payload = {
          mode: 'show',
          aumid: AUMID,
          tag: id,
          group: TOAST_GROUP,
          duration: 'long',
          lines: render('completion', TEMPLATE_GUIDE.completion.lines),
          actions: [{ label: viewLabel, uri: actionUri(id, 'view') }],
          launchUri: actionUri(id, 'view'),
        }
        try {
          const payloadPath = writeHelperPayload('payload', payload)
          const result = await runPowerShell(join(PACKAGE_DIR, 'scripts', 'toast.ps1'), ['-PayloadPath', payloadPath])
          if (!result.ok) return 'Preview failed: the toast helper returned an error.'
        } catch {
          return 'Preview failed: the toast helper could not start.'
        }
        return 'Preview toast sent. Its button is inert; it only demonstrates the current template text.'
      }
      return `Unknown action: ${action}`
    },
  }

  /** Free one long-poll waiter with the acks its page token may consume. */
  const respondAckWaiter = (waiter) => {
    if (waiter.done) return
    waiter.done = true
    waiters.delete(waiter)
    clearTimeout(waiter.timer)
    sendJson(waiter.response, 200, { acks: takeAcks(waiter.token) })
  }

  /** Wake waiting long polls when a click may belong to one of them. */
  const flushAckWaiters = () => {
    for (const waiter of [...waiters]) {
      if (waiter.token === null || pendingAcks.some(ack => ack.token === waiter.token)) {
        respondAckWaiter(waiter)
      }
    }
  }

  /** Read and delete ack files, wake waiters, and expire very old clicks. */
  const scanAcks = () => {
    if (disposed) return
    let entries
    try {
      entries = readdirSync(spoolDir)
    } catch {
      return
    }
    let added = false
    for (const name of entries) {
      if (!name.startsWith('ack-') || !name.endsWith('.json')) continue
      const full = join(spoolDir, name)
      let text
      try {
        text = readFileSync(full, 'utf8')
      } catch {
        continue
      }
      try { unlinkSync(full) } catch { /* Another scan may have won the race. */ }
      let ack
      try { ack = JSON.parse(text) } catch { continue }
      if (typeof ack !== 'object' || ack === null) continue
      if (typeof ack.requestId !== 'string' || !ID_PATTERN.test(ack.requestId)) continue
      const actionId = typeof ack.actionId === 'string' && ACTION_IDS.has(ack.actionId) ? ack.actionId : null
      const known = notificationSessions.get(ack.requestId)
      pendingAcks.push({
        requestId: ack.requestId,
        actionId,
        sessionId: known?.sessionId ?? null,
        token: known?.token ?? null,
        at: Date.now(),
      })
      added = true
    }
    if (added) {
      while (pendingAcks.length > MAX_PENDING_ACKS) pendingAcks.shift()
      flushAckWaiters()
    }
    const now = Date.now()
    while (pendingAcks.length > 0 && now - pendingAcks[0].at > ACK_QUEUE_TTL_MS) pendingAcks.shift()
    for (const [requestId, entry] of notificationSessions) {
      if (now - entry.at > NOTIFICATION_SESSION_TTL_MS) notificationSessions.delete(requestId)
    }
  }

  /** Open the spool directory and start the ack watcher. */
  const startSpool = () => {
    mkdirSync(spoolDir, { recursive: true })
    try {
      // Only abandoned helper files are old enough to drop; the user's settings
      // (switch + templates) and the handler status must survive restarts.
      const cutoff = Date.now() - 60 * 60 * 1000
      const transient = /^(payload|ack|cleanup|remove|setup|toast-error|probe)-/u
      for (const name of readdirSync(spoolDir)) {
        const isTransient = transient.test(name) && name.endsWith('.json')
        if (!isTransient) continue
        const full = join(spoolDir, name)
        try {
          if (statSync(full).mtimeMs < cutoff) unlinkSync(full)
        } catch { /* Best effort cleanup of abandoned helper files. */ }
      }
    } catch { /* A missing spool directory is recreated below on demand. */ }
    ackTimer = setInterval(scanAcks, ACK_POLL_MS)
    ackTimer.unref?.()
  }

  /** POST /notify: show one toast. */
  const handleNotify = async (request, response) => {
    if (request.method !== 'POST') {
      sendMethodNotAllowed(response, 'POST')
      return
    }
    if (!isTrustedOrigin(request)) {
      sendJson(response, 403, { code: 'untrusted-origin', message: 'request origin is not the local app' })
      return
    }
    if (!supported) {
      sendJson(response, 501, { code: 'unsupported-platform', message: 'Windows toast notifications need a Windows host' })
      return
    }
    let text
    try {
      text = await readBoundedBody(request)
    } catch {
      sendJson(response, 400, { code: 'bad-request', message: 'request body unreadable' })
      return
    }
    if (text === null) {
      sendJson(response, 413, { code: 'payload-too-large', message: 'request body is too large' })
      return
    }
    let body
    try { body = JSON.parse(text) } catch {
      sendJson(response, 400, { code: 'bad-request', message: 'request body must be JSON' })
      return
    }
    const notification = normalizeNotification(body)
    if (notification === null) {
      sendJson(response, 400, { code: 'bad-request', message: 'notification needs an id and at least one line' })
      return
    }
    try {
      await ensureSetup()
    } catch (error) {
      // Let the next notification retry the registration instead of caching the failure.
      setupTask = undefined
      logWarn('Windows notification setup failed', error)
      sendJson(response, 500, { code: 'setup-failed', message: 'Windows notification setup failed' })
      return
    }
    const payload = {
      mode: 'show',
      aumid: AUMID,
      tag: notification.id,
      group: TOAST_GROUP,
      duration: notification.duration,
      lines: notification.lines,
      actions: notification.actions.map(action => ({ label: action.label, uri: actionUri(notification.id, action.id) })),
      launchUri: actionUri(notification.id, 'view'),
    }
    rememberSession(notification.id, notification.sessionId, notification.token)
    try {
      const payloadPath = writeHelperPayload('payload', payload)
      const result = await runPowerShell(join(PACKAGE_DIR, 'scripts', 'toast.ps1'), ['-PayloadPath', payloadPath])
      if (!result.ok) {
        logWarn('toast helper failed', result.error ?? `exit ${result.code}`)
        sendJson(response, 500, { code: 'toast-failed', message: 'the toast helper failed' })
        return
      }
      sendJson(response, 200, { ok: true, id: notification.id })
    } catch (error) {
      logWarn('toast delivery failed', error)
      sendJson(response, 500, { code: 'toast-failed', message: 'the toast helper could not start' })
    }
  }

  /** POST /dismiss: remove one toast from the Action Center (best effort). */
  const handleDismiss = async (request, response) => {
    if (request.method !== 'POST') {
      sendMethodNotAllowed(response, 'POST')
      return
    }
    if (!isTrustedOrigin(request)) {
      sendJson(response, 403, { code: 'untrusted-origin', message: 'request origin is not the local app' })
      return
    }
    let text
    try {
      text = await readBoundedBody(request)
    } catch {
      sendJson(response, 400, { code: 'bad-request', message: 'request body unreadable' })
      return
    }
    let body
    try { body = text === null ? null : JSON.parse(text) } catch { body = null }
    const id = typeof body?.id === 'string' && ID_PATTERN.test(body.id) ? body.id : null
    if (id === null) {
      sendJson(response, 400, { code: 'bad-request', message: 'dismiss needs a notification id' })
      return
    }
    notificationSessions.delete(id)
    if (supported) {
      try {
        const payloadPath = writeHelperPayload('remove', {
          mode: 'remove',
          aumid: AUMID,
          tag: id,
          group: TOAST_GROUP,
        })
        void runPowerShell(join(PACKAGE_DIR, 'scripts', 'toast.ps1'), ['-PayloadPath', payloadPath])
      } catch (error) {
        logWarn('toast removal failed', error)
      }
    }
    sendJson(response, 200, { ok: true })
  }

  /** GET /acks: hand clicked actions to the page, long-polling when empty. */
  const handleAcks = (request, response) => {
    if (request.method !== 'GET') {
      sendMethodNotAllowed(response, 'GET')
      return
    }
    if (!isTrustedOrigin(request)) {
      sendJson(response, 403, { code: 'untrusted-origin', message: 'request origin is not the local app' })
      return
    }
    let wait = false
    let token = null
    try {
      const query = new URL(String(request.url), 'http://localhost').searchParams
      wait = query.get('wait') === '1'
      const candidate = query.get('token')
      if (typeof candidate === 'string' && PAGE_TOKEN_PATTERN.test(candidate)) token = candidate
    } catch { /* An unparsable URL simply reads as a plain poll. */ }
    const ready = takeAcks(token)
    if (ready.length > 0 || !wait) {
      sendJson(response, 200, { acks: ready })
      return
    }
    const waiter = { response, token, done: false, timer: setTimeout(() => respondAckWaiter(waiter), ACK_WAIT_MS) }
    waiter.timer.unref?.()
    waiters.add(waiter)
    request.on('close', () => {
      if (waiter.done) return
      waiter.done = true
      waiters.delete(waiter)
      clearTimeout(waiter.timer)
    })
  }

  /** GET /capabilities: the browser half's support probe. */
  const handleCapabilities = (request, response) => {
    if (request.method !== 'GET') {
      sendMethodNotAllowed(response, 'GET')
      return
    }
    if (!isTrustedOrigin(request)) {
      sendJson(response, 403, { code: 'untrusted-origin', message: 'request origin is not the local app' })
      return
    }
    sendJson(response, 200, { platform: process.platform, supported, aumid: AUMID })
  }

  /** GET /diagnostics: helper outcomes and resolved paths for troubleshooting. */
  const handleDiagnostics = (request, response) => {
    if (request.method !== 'GET') {
      sendMethodNotAllowed(response, 'GET')
      return
    }
    if (!isTrustedOrigin(request)) {
      sendJson(response, 403, { code: 'untrusted-origin', message: 'request origin is not the local app' })
      return
    }
    let spoolFiles = []
    try { spoolFiles = readdirSync(spoolDir) } catch { /* Missing spool reads as empty. */ }
    sendJson(response, 200, {
      platform: process.platform,
      supported,
      powershell: POWERSHELL,
      powershellExists: existsSync(POWERSHELL),
      spoolDir,
      spoolFiles,
      packageDir: PACKAGE_DIR,
      setupDone: setupTask !== undefined,
      pendingAcks,
      diagnostics,
    })
  }

  ctx.inject(['webServer'], (host) => {
    host.effect(() => {
      startSpool()
      // DSH 0.3 route admission defaults to `required` (a live authenticated
      // Peer). These routes are called by the local Web page; they stay
      // anonymous and keep their own loopback/Origin fence instead.
      const routes = [
        { kind: 'exact', path: `${ROUTE_PREFIX}/capabilities`, auth: 'anonymous', handler: handleCapabilities },
        { kind: 'exact', path: `${ROUTE_PREFIX}/diagnostics`, auth: 'anonymous', handler: handleDiagnostics },
        { kind: 'exact', path: `${ROUTE_PREFIX}/notify`, auth: 'anonymous', handler: handleNotify },
        { kind: 'exact', path: `${ROUTE_PREFIX}/dismiss`, auth: 'anonymous', handler: handleDismiss },
        { kind: 'exact', path: `${ROUTE_PREFIX}/acks`, auth: 'anonymous', handler: handleAcks },
        { kind: 'exact', path: `${ROUTE_PREFIX}/agent-content`, auth: 'anonymous', handler: handleAgentContent },
        { kind: 'exact', path: `${ROUTE_PREFIX}/completion-content`, auth: 'anonymous', handler: handleCompletionContent },
      ]
      const disposers = routes.map(route => host.webServer.register(route))
      logInfo(`mounted Windows notification routes (supported=${String(supported)})`)
      return () => {
        disposed = true
        for (const dispose of disposers) {
          try { dispose() } catch { /* The route table may already be gone. */ }
        }
        clearInterval(ackTimer)
        for (const waiter of [...waiters]) {
          waiter.done = true
          clearTimeout(waiter.timer)
          try { waiter.response.statusCode = 503; waiter.response.end() } catch { /* Client already gone. */ }
        }
        waiters.clear()
        if (supported) {
          try {
            const payloadPath = writeHelperPayload('cleanup', {
              aumid: AUMID,
              protocol: PROTOCOL,
              spoolDir,
            })
            void runPowerShell(join(PACKAGE_DIR, 'scripts', 'cleanup.ps1'), ['-PayloadPath', payloadPath])
          } catch (error) {
            logWarn('notification cleanup could not start', error)
          }
        }
      }
    }, 'dsh-desktop-notify: loopback routes')
  })

  // DSH 0.3 removed the conditional `when` option from tool registration, so
  // the plugin registers and unregisters the tool (and its prompt section)
  // whenever the user's switch changes instead.
  ctx.inject(['tools', 'systemPrompt'], (host) => {
    host.effect(() => {
      let disposeTool
      let disposeSection
      const apply = () => {
        const enabled = readAgentContent().enabled
        try {
          if (enabled) {
            if (disposeTool === undefined) disposeTool = host.tools.register(notificationContentTool)
            if (disposeSection === undefined) {
              disposeSection = host.systemPrompt.section({
                name: 'dsh-desktop-notify:completion-content',
                order: 120,
                text: [
                  'Model-edited desktop notifications: when the `desktop_notification_content` tool is available, call it with action `completion`',
                  'before you finish a reply, passing 1-2 short lines (at most 160 characters each) that will become this session\'s Windows',
                  'notification when the turn ends. Describe what you finished or what the user should check; `{session}` is replaced with the session name.',
                  'Skip this when the tool is not available or the turn is trivial.',
                ].join(' '),
              })
            }
          } else {
            if (disposeTool !== undefined) {
              try { disposeTool() } catch { /* The registry may already be unloading. */ }
              disposeTool = undefined
            }
            if (disposeSection !== undefined) {
              try { disposeSection() } catch { /* The prompt registry may already be unloading. */ }
              disposeSection = undefined
            }
          }
        } catch (error) {
          logWarn('could not update the notification content tool registration', error)
        }
      }
      syncToolRegistration = apply
      apply()
      return () => {
        syncToolRegistration = () => {}
        try { disposeTool?.() } catch { /* The plugin is unloading. */ }
        try { disposeSection?.() } catch { /* The plugin is unloading. */ }
      }
    }, 'dsh-desktop-notify: notification content tool')
  })
}
