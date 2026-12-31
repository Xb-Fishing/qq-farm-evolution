import { useStorage } from '@vueuse/core'
import axios from 'axios'
import { useToastStore } from '@/stores/toast'
import { currentFeedbackTrace, recordClientFailure } from '@/utils/daily-feedback'
import { requestOperation } from '@/utils/request-diagnostics'
import { resolveSafeRedirect } from '@/utils/safe-redirect'

declare module 'axios' {
  interface AxiosRequestConfig {
    errorFeedback?: 'global' | 'consumer'
  }
}

const tokenRef = useStorage('admin_token', '')
const accountIdRef = useStorage('current_account_id', '')
// Only keep the local session generation for the lifetime of each Axios request.
const requestSessions = new WeakMap<object, number>()

// A request may start before Pinia is ready. A mismatched or removed
// credential is never a startup request and cannot expire a later login.
let resolvePanelSession: ((token: string) => symbol | undefined) | undefined
const requestOwners = new WeakMap<object, symbol | null>()

export function bindPanelSession(resolve: (token: string) => symbol | undefined) {
  resolvePanelSession = resolve
}

function panelOwner(token: string) {
  try {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('admin_token') !== token)
      return null
  }
  catch {
    return null
  }
  return resolvePanelSession ? resolvePanelSession(token) ?? null : undefined
}

function ownsPanelSession(config: object, sent: string) {
  if (!sent || sent !== tokenRef.value)
    return false
  const started = requestOwners.get(config)
  const current = panelOwner(sent)
  return current !== null && (started === undefined || started === current)
}

const api = axios.create({
  baseURL: '/',
  timeout: 20000,
})

let lastNetworkToastAt = 0
const deferredPanelReadCodes = new Set(['LOCAL_BUSINESS_PAUSED', 'RANCH_SCENE_RECOVERING', 'PANEL_READ_COOLDOWN'])

export function getPanelReadDeferral(error: unknown) {
  if (!axios.isAxiosError<{ code?: string, error?: string }>(error) || error.response?.status !== 409)
    return ''
  const data = error.response.data
  return data?.code && deferredPanelReadCodes.has(data.code) && typeof data.error === 'string' ? data.error : ''
}

function showNetworkToast(message: string) {
  const now = Date.now()
  if (now - lastNetworkToastAt < 5000)
    return
  lastNetworkToastAt = now
  useToastStore().error(message)
}

api.interceptors.request.use((config) => {
  const token = tokenRef.value
  const feedbackTrace = currentFeedbackTrace(token, session => requestSessions.set(config, session))
  if (feedbackTrace)
    config.headers['x-feedback-id'] = feedbackTrace
  if (token) {
    const owner = panelOwner(token)
    if (owner !== undefined)
      requestOwners.set(config, owner)
    config.headers['x-admin-token'] = token
  }
  const accountId = accountIdRef.value
  // AxiosHeaders treats names case-insensitively. Explicit account targets
  // belong to the caller, even if another page has changed the selection.
  if (accountId)
    config.headers.set('x-account-id', accountId, false)
  return config
}, (error) => { throw error }, { synchronous: true })

api.interceptors.response.use((response) => {
  return response
}, (error) => {
  if (axios.isCancel(error) || error?.code === 'ERR_CANCELED') {
    return Promise.reject(error)
  }
  if (['get', 'head'].includes(error.config?.method) && getPanelReadDeferral(error)) {
    return Promise.reject(error)
  }

  const toast = useToastStore()

  const consumerFeedback = error.config?.errorFeedback === 'consumer'
  const operation = requestOperation(error.config?.method, error.config?.url)
  // A request can outlive the click window or finish after another interaction.
  const session = requestSessions.get(error.config)
  const headers = error.config?.headers
  const sent = headers?.get?.('x-admin-token') ?? headers?.['x-admin-token'] ?? ''
  const sentTrace = headers?.get?.('x-feedback-id') ?? headers?.['x-feedback-id']
  const trace = typeof sentTrace === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(sentTrace) ? sentTrace : ''
  if (error.response) {
    const backendError = String(error.response.data?.error || error.response.data?.message || '')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 300)
    if (error.response.status === 401) {
      // A response from the previous panel session must not sign out its successor.
      // An expired game QR code or an upstream 401 belongs to its own request.
      const ended = error.response.data?.code === 'ADMIN_SESSION_INVALID'
      if (!ended || error.config?.url === '/api/logout' || !ownsPanelSession(error.config, sent))
        return Promise.reject(error)
      if (!window.location.pathname.includes('/login')) {
        tokenRef.value = ''
        // 会话过期时保留当前页（如自助重扫深链），登录后回到原页面；
        // 只接受站内相对路径，不产生新的外跳。
        const returnTo = resolveSafeRedirect(window.location.pathname + window.location.search) || '/'
        window.location.href = `/login?redirect=${encodeURIComponent(returnTo)}`
        toast.warning('登录已过期，请重新登录')
      }
    }
    else if (error.response.status >= 500) {
      if (sent && sent === tokenRef.value)
        recordClientFailure('http_error', { operation, trace, session, failurePhase: 'http_response' })
      if (backendError === '账号未运行' || backendError === 'API Timeout' || backendError === 'Request Timeout') {
        return Promise.reject(error)
      }
      if (!consumerFeedback)
        toast.error(`服务器错误 ${error.response.status} ${error.response.statusText}`)
    }
    else {
      if (!consumerFeedback)
        toast.error(backendError || `请求失败（${error.response.status}）`)
    }
  }
  else if (error.request) {
    if (sent && sent === tokenRef.value)
      recordClientFailure(error.code === 'ECONNABORTED' ? 'request_timeout' : 'network_error', { operation, trace, session, failurePhase: 'transport' })
    if (consumerFeedback)
      return Promise.reject(error)
    if (error.code === 'ECONNABORTED') {
      showNetworkToast('请求超时，请稍后重试')
    }
    else {
      showNetworkToast('网络错误，无法连接到服务器')
    }
  }
  else {
    if (!consumerFeedback)
      toast.error(`错误: ${error.message}`)
  }

  return Promise.reject(error)
})

export default api
