import type { Ref } from 'vue'
import { onBeforeUnmount, ref, shallowRef } from 'vue'
import api from '@/api'

// Axios runs the shared account interceptor after a button handler. Confirm
// the final target before serialization so an old form cannot follow a switch.
export function panelTransport(account: string, current: () => boolean) {
  return {
    headers: { 'x-account-id': account },
    transformRequest: [(body: unknown, headers: Record<string, string>) => {
      if (!account || !current() || String(headers['x-account-id']) !== account)
        throw Object.assign(new Error('账号已变化，请重新打开面板'), { code: 'ERR_CANCELED' })
      if (body === undefined)
        return undefined
      headers['Content-Type'] = 'application/json'
      return JSON.stringify(body)
    }],
    errorFeedback: 'consumer' as const,
  }
}

// The parent keys the panel by account. Ignore all callbacks after that panel closes.
export function useGamePanel<T>(account: string, path: string) {
  const data = shallowRef<T | null>(null) as Ref<T | null>
  const busy = ref(false)
  const error = ref('')
  const message = ref('')
  let closed = false
  const controller = new AbortController()
  onBeforeUnmount(() => {
    closed = true
    controller.abort()
  })
  async function request<U = T>(suffix = '', body?: object): Promise<U | null> {
    if (!account || busy.value || closed)
      return null
    error.value = ''
    message.value = ''
    busy.value = true
    const config = {
      ...panelTransport(account, () => !closed),
      signal: controller.signal,
      timeout: path.endsWith('/pet-travel') && (body || suffix.startsWith('/cards') || suffix === '/friends')
        ? (body ? 105000 : 85000)
        : (body ? 60000 : 35000),
    }
    try {
      const response = body ? await api.post(path + suffix, body, config) : await api.get(path + suffix, config)
      if (closed)
        return null
      if (response.data?.ok !== true || !response.data.data || typeof response.data.data !== 'object' || Array.isArray(response.data.data))
        throw new Error(response.data?.error || '暂时无法获取最新状态，请稍后刷新')
      return response.data.data
    }
    catch (cause: any) {
      if (!closed)
        error.value = cause?.response?.data?.error || (cause?.code === 'ECONNABORTED' ? '响应超时，请刷新读取最新状态' : cause?.message || '操作失败，请稍后刷新')
      return null
    }
    finally {
      busy.value = false
    }
  }
  return { data, busy, error, message, request }
}
