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
  const feedbackTrace = currentFeedbackTrace()
  if (feedbackTrace)
    config.headers['x-feedback-id'] = feedbackTrace
  const token = tokenRef.value
  if (token) {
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
  if (error.response) {
    const backendError = String(error.response.data?.error || error.response.data?.message || '')
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 300)
    if (error.response.status === 401) {
      // A response from the previous panel session must not sign out its successor.
      const headers = error.config?.headers
      const sent = headers?.get?.('x-admin-token') ?? headers?.['x-admin-token'] ?? ''
      // An expired game QR code or an upstream 401 belongs to its own request.
      const ended = error.response.data?.code === 'ADMIN_SESSION_INVALID'
      if (!ended || !sent || sent !== tokenRef.value || error.config?.url === '/api/logout')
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
      recordClientFailure('http_error', { operation, failurePhase: 'http_response' })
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
    recordClientFailure(error.code === 'ECONNABORTED' ? 'request_timeout' : 'network_error', { operation, failurePhase: 'transport' })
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
