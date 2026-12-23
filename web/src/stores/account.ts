import { useStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import api from '@/api'

export interface Account {
  id: string
  name: string
  code?: string
  nick?: string
  uin?: number
  qq?: string | number
  wxid?: string
  gid?: string | number
  openId?: string
  avatar?: string
  avatarUrl?: string
  username?: string
  platform?: string
  running?: boolean
  connected?: boolean
  needsWxRescan?: boolean
  recovery?: {
    state: 'waiting' | 'retrying'
    nextAt: number | null
    kind: 'disconnect' | 'kickout'
  }
  /** false = 不自动登录，重启 bot 也不会拉起 */
  autoLogin?: boolean
  /** 单账号 HTTPAPI 取码配置 */
  httpApiEnabled?: boolean
  httpApiConfigured?: boolean
  httpApiEditable?: boolean
}

export interface RefreshWxCodesResult {
  total: number
  success: number
  failed: number
  skipped: number
  results: Array<{
    accountId: string
    name: string
    ok: boolean
    error?: string
  }>
}

export interface AccountLog {
  time: string
  action: string
  msg: string
  reason?: string
}

export function getPlatformLabel(p?: string) {
  if (p === 'qq')
    return 'QQ'
  if (p === 'wx')
    return '微信'
  return ''
}

export function getPlatformClass(p?: string) {
  if (p === 'qq')
    return 'bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300'
  if (p === 'wx')
    return 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300'
  return ''
}

export const useAccountStore = defineStore('account', () => {
  const accounts = ref<Account[]>([])
  const currentAccountId = useStorage('current_account_id', '')
  const loading = ref(false)
  const logs = ref<AccountLog[]>([])

  function applyAccounts(nextAccounts: Account[]) {
    accounts.value = nextAccounts

    if (accounts.value.length === 0) {
      currentAccountId.value = ''
      return
    }

    const found = accounts.value.find(a => String(a.id) === currentAccountId.value)
    if (!found && accounts.value[0]) {
      currentAccountId.value = String(accounts.value[0].id)
    }
  }

  const currentAccount = computed(() =>
    accounts.value.find(a => String(a.id) === currentAccountId.value),
  )

  let accountsRead = 0

  async function fetchAccounts() {
    const read = ++accountsRead
    loading.value = true
    try {
      // api interceptor adds x-admin-token
      const res = await api.get('/api/accounts')
      if (read !== accountsRead)
        return
      if (res.data.ok && res.data.data && res.data.data.accounts) {
        applyAccounts(Array.isArray(res.data.data.accounts) ? res.data.data.accounts : [])
      }
      else {
        console.warn('[account] fetchAccounts returned unexpected payload, keeping previous account state')
      }
    }
    catch (e) {
      if (read === accountsRead)
        console.error('获取账号失败', e)
      // Keep the last usable account selection to avoid blanking the app on transient failures.
    }
    finally {
      if (read === accountsRead)
        loading.value = false
    }
  }

  function selectAccount(id: string) {
    currentAccountId.value = id
  }

  function setCurrentAccount(acc: Account) {
    selectAccount(acc.id)
  }

  async function startAccount(id: string) {
    await api.post(`/api/accounts/${id}/start`)
    await fetchAccounts()
  }

  // 先恢复现有游戏连接；确认离线后才刷新凭据，需要扫码时返回明确标记。
  async function reloginAccount(id: string, options?: { resumeLogin?: boolean }) {
    const res = await api.post(`/api/accounts/${id}/relogin`,
      options?.resumeLogin === true ? { resumeLogin: true } : {},
      { timeout: 660000, errorFeedback: 'consumer' })
    return res.data as { ok: boolean, mode?: string, connected?: boolean, recoveryPending?: boolean, needScan?: boolean, error?: string }
  }

  async function stopAccount(id: string) {
    await api.post(`/api/accounts/${id}/stop`)
    await fetchAccounts()
  }

  async function holdAccountOffline(id: string) {
    await api.post(`/api/accounts/${id}/hold-offline`)
    await fetchAccounts()
  }

  async function refreshWxCodes() {
    const res = await api.post('/api/accounts/refresh-wx-codes', {}, { timeout: 120000 })
    await fetchAccounts()
    return res.data as { ok: boolean, error?: string, data?: RefreshWxCodesResult }
  }

  async function deleteAccount(id: string) {
    await api.delete(`/api/accounts/${id}`)
    if (currentAccountId.value === id) {
      currentAccountId.value = ''
    }
    await fetchAccounts()
  }

  async function deleteStoppedAccount(id: string) {
    const { data } = await api.delete(`/api/accounts/${encodeURIComponent(id)}`, {
      params: { ifStopped: '1' },
      errorFeedback: 'consumer',
      validateStatus: status => status === 200 || status === 409,
    })
    if (data?.ok === true)
      return 'deleted'
    if (data?.skipped === true)
      return 'skipped'
    throw new Error(data?.error || '清理账号失败')
  }

  async function fetchLogs() {
    try {
      const res = await api.get('/api/account-logs?limit=100')
      if (Array.isArray(res.data)) {
        logs.value = res.data
      }
    }
    catch (e) {
      console.error('获取账号日志失败', e)
    }
  }

  async function addAccount(payload: any) {
    try {
      await api.post('/api/accounts', payload)
      await fetchAccounts()
    }
    catch (e) {
      console.error('添加账号失败', e)
      throw e
    }
  }

  async function updateAccount(id: string, payload: any) {
    try {
      // core uses POST /api/accounts for both add and update (if id is present)
      await api.post('/api/accounts', { ...payload, id })
      await fetchAccounts()
    }
    catch (e) {
      console.error('更新账号失败', e)
      throw e
    }
  }

  return {
    accounts,
    currentAccountId,
    currentAccount,
    loading,
    logs,
    fetchAccounts,
    selectAccount,
    startAccount,
    reloginAccount,
    stopAccount,
    holdAccountOffline,
    refreshWxCodes,
    deleteAccount,
    deleteStoppedAccount,
    fetchLogs,
    addAccount,
    updateAccount,
    setCurrentAccount,
  }
})
