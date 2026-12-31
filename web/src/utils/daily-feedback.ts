// Only fixed action categories and random correlation IDs leave the browser.
// Never collect text, values, account IDs, URLs, error messages, stacks or tokens as log data.
interface FeedbackEvent {
  kind: 'click' | 'client_error'
  page: string
  trace?: string
  target?: string
  category?: string
  operation?: string
  failurePhase?: string
}
const pageNames = new Set(['dashboard', 'farm', 'friends', 'bag', 'shop', 'task', 'warehouse', 'activity', 'settings', 'accounts', 'admin'])
let queue: FeedbackEvent[] = []
let trace = ''
let traceAt = 0
let timer: ReturnType<typeof setTimeout> | undefined
let sending = false
let installed = false
let lastErrorAt = 0
let sessionFor: ((token: string) => symbol | undefined) | undefined
let owner: symbol | undefined
let generation = 0
function page() {
  const name = window.location.pathname.split('/')[1] || 'dashboard'
  return pageNames.has(name) ? name : 'other'
}
function readSessionToken() {
  let token = ''
  let next: symbol | undefined
  try {
    token = localStorage.getItem('admin_token') || ''
    if (token)
      next = sessionFor?.(token)
  }
  catch { /* Discard pending events if the session cannot be verified. */ }
  if (next !== owner) {
    owner = next
    generation++
    queue = []
    trace = ''
    traceAt = 0
    lastErrorAt = 0
    clearTimeout(timer)
    timer = undefined
    sending = false
  }
  return next ? token : ''
}
function scheduleFlush() {
  if (timer)
    return
  timer = setTimeout(() => {
    timer = undefined
    void flushFeedback()
  }, 1500)
}
function enqueue(event: FeedbackEvent) {
  if (queue.length >= 200)
    queue.shift()
  queue.push(event)
  scheduleFlush()
}
export function currentFeedbackTrace(token?: string, bind?: (session: number) => void) {
  const active = readSessionToken()
  if (!active || (bind && token !== active))
    return ''
  // Bind even background requests, which may have no recent click.
  bind?.(generation)
  return Date.now() - traceAt <= 5000 ? trace : ''
}
export function recordClientFailure(category: 'vue_error' | 'unhandled_rejection' | 'script_error' | 'network_error' | 'request_timeout' | 'http_error', detail?: { operation: string, trace: string, session: number | undefined, failurePhase: 'transport' | 'http_response' }) {
  if (!readSessionToken() || (detail && detail.session !== generation) || Date.now() - lastErrorAt < 500)
    return
  lastErrorAt = Date.now()
  enqueue({ kind: 'client_error', category, page: page(), trace: detail ? detail.trace : currentFeedbackTrace(), operation: detail?.operation, failurePhase: detail?.failurePhase })
}
export async function flushFeedback() {
  const token = readSessionToken()
  if (!token || sending || !queue.length)
    return
  const started = generation
  sending = true
  const batch = queue.splice(0, 50)
  const abort = new AbortController()
  const timeout = setTimeout(() => abort.abort(), 5000)
  let delivered = false
  let retry = false
  try {
    // Use fetch directly so telemetry never recursively records or retries API failures.
    const response = await fetch('/api/diagnostics/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': token },
      body: JSON.stringify({ events: batch }),
      signal: abort.signal,
      keepalive: true,
    })
    delivered = response.ok
    retry = !response.ok && response.status !== 401 && response.status !== 429
  }
  catch { retry = true }
  finally {
    clearTimeout(timeout)
    if (started === generation)
      sending = false
  }
  if (!readSessionToken() || started !== generation)
    return
  if (retry)
    queue = [...batch, ...queue].slice(-200)
  else if (delivered && queue.length)
    scheduleFlush()
  // A later click/online event retries retained feedback; no failure retry loop.
}
export function installDailyFeedback(resolveSession: (token: string) => symbol | undefined) {
  if (installed)
    return
  installed = true
  sessionFor = resolveSession
  const captureClick = (event: MouseEvent) => {
    if (!(event.target instanceof Element))
      return
    const element = event.target.closest('button,a,input,select,[role="button"],[role="tab"]')
    if (!element || element.hasAttribute('disabled') || !readSessionToken())
      return
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    bytes[6] = (bytes[6]! & 0x0F) | 0x40
    bytes[8] = (bytes[8]! & 0x3F) | 0x80
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
    trace = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    traceAt = Date.now()
    const tag = element.tagName.toLowerCase()
    const target = element.getAttribute('role') === 'tab' ? 'tab' : tag === 'a' ? 'link' : ['button', 'input', 'select'].includes(tag) ? tag : 'control'
    enqueue({ kind: 'click', page: page(), target, trace })
  }
  document.addEventListener('click', (event) => {
    try {
      captureClick(event)
    }
    catch { /* Feedback must never break the user's action. */ }
  }, true)
  window.addEventListener('online', () => {
    void flushFeedback()
  })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden')
      void flushFeedback()
  })
}
