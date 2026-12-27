import { useStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { computed } from 'vue'
import api from '@/api'

export interface UserCard {
  code: string
  description: string
  days: number
  durationValue?: number
  durationUnit?: 'hour' | 'day'
  durationMs?: number | null
  isPermanent?: boolean
  expiresAt: number | null
  enabled: boolean
}

export interface User {
  username: string
  role: 'admin' | 'super_admin' | 'user'
  card: UserCard | null
  status?: 'active' | 'pending' | 'rejected' | 'disabled'
  expiresAt?: number | null
  accountLimit: number
  avatar?: string
  mustChangePassword?: boolean
}

export interface LoginResult {
  ok: boolean
  error?: string
  errorType?: 'rate_limit' | 'locked' | 'invalid_credentials'
  remainingMs?: number
  data?: {
    token: string
    role: User['role']
    card: UserCard | null
    status?: User['status']
    expiresAt?: number | null
    accountLimit: number
    user: { username: string }
    mustChangePassword?: boolean
  }
}

export interface Card {
  code: string
  description: string
  days: number
  value?: number
  durationValue?: number
  durationUnit?: 'hour' | 'day'
  durationMs?: number | null
  isPermanent?: boolean
  type: 'time' | 'quota'
  enabled: boolean
  usedBy: string | null
  usedAt: number | null
  createdAt: number
}

export const useUserStore = defineStore('user', () => {
  const token = useStorage('admin_token', '')
  const userInfo = useStorage<User | null>('user_info', null)
  const isLoggedIn = computed(() => !!token.value)
  const isAdmin = computed(() => userInfo.value?.role === 'admin' || userInfo.value?.role === 'super_admin')
  const isSuperAdmin = computed(() => userInfo.value?.role === 'super_admin')
  const username = computed(() => userInfo.value?.username || '')
  const accountLimit = computed(() => userInfo.value?.accountLimit ?? 2)
  const avatar = computed(() => userInfo.value?.avatar || '')

  // 检查用户是否过期
  const isExpired = computed(() => {
    const expiresAt = userInfo.value?.expiresAt ?? userInfo.value?.card?.expiresAt
    if (!expiresAt)
      return false
    return Date.now() > expiresAt
  })

  let sessionChange = 0
  async function login(username: string, password: string): Promise<LoginResult> {
    const attempt = ++sessionChange
    const previousToken = token.value
    try {
      const res = await api.post('/api/login', { username, password })
      if (attempt !== sessionChange || token.value !== previousToken)
        return { ok: false, error: '登录会话已变化' }
      if (res.data.ok) {
        token.value = res.data.data.token
        userInfo.value = {
          username: res.data.data.user.username,
          role: res.data.data.role,
          card: res.data.data.card,
          status: res.data.data.status,
          expiresAt: res.data.data.expiresAt ?? null,
          accountLimit: res.data.data.accountLimit ?? 2,
          mustChangePassword: res.data.data.mustChangePassword,
        }
      }
      return res.data
    }
    catch (error: any) {
      const data = error.response?.data
      if (data) {
        return {
          ok: false,
          error: data.error,
          errorType: data.errorType,
          remainingMs: data.remainingMs,
        }
      }
      return { ok: false, error: error.message || '网络错误' }
    }
  }

  async function logout() {
    const attempt = ++sessionChange
    const previousToken = token.value
    try {
      await api.post('/api/logout')
    }
    finally {
      if (attempt === sessionChange && token.value === previousToken) {
        token.value = ''
        userInfo.value = null
      }
    }
  }

  async function fetchUserInfo() {
    const requestToken = token.value
    const attempt = sessionChange
    try {
      const res = await api.get('/api/user/me')
      if (attempt !== sessionChange || token.value !== requestToken)
        return { ok: false }
      if (res.data.ok) {
        userInfo.value = res.data.data
      }
      return res.data
    }
    catch {
      return { ok: false }
    }
  }

  async function changePassword(oldPassword: string, newPassword: string) {
    const res = await api.post('/api/user/change-password', { oldPassword, newPassword })
    return res.data
  }

  async function register(username: string, password: string, inviteCode?: string) {
    try {
      const res = await api.post('/api/register', { username, password, inviteCode })
      return res.data
    }
    catch (error: any) {
      const data = error.response?.data
      return data || { ok: false, error: error.message || '网络错误' }
    }
  }

  async function getLoginLogs(limit = 100, offset = 0) {
    const res = await api.get('/api/admin/login-logs', { params: { limit, offset } })
    return res.data
  }

  async function clearLoginLogs(payload?: { confirmed?: boolean, confirmText?: string }) {
    const res = await api.delete('/api/admin/login-logs', { data: payload })
    return res.data
  }

  return {
    token,
    userInfo,
    isLoggedIn,
    isAdmin,
    isSuperAdmin,
    username,
    accountLimit,
    avatar,
    isExpired,
    login,
    logout,
    fetchUserInfo,
    changePassword,
    register,
    getLoginLogs,
    clearLoginLogs,
  }
})
