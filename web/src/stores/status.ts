import type { Socket } from 'socket.io-client'
import { useStorage } from '@vueuse/core'
import { defineStore } from 'pinia'
import { io } from 'socket.io-client'
import { computed, ref } from 'vue'
import api from '@/api'
import { useAccountStore } from '@/stores/account'

// Define interfaces for better type checking
interface DailyGift {
  key: string
  label: string
  enabled?: boolean
  doneToday: boolean
  adRequired?: boolean
  adManualOnly?: boolean
  lastAt?: number
  completedCount?: number
  totalCount?: number
  tasks?: any[]
}

interface DailyGiftsResponse {
  date: string
  growth: DailyGift
  gifts: DailyGift[]
}

export const useStatusStore = defineStore('status', () => {
  const status = ref<any>(null)
  const statusReceivedAt = ref(0)
  const logs = ref<any[]>([])
  const accountLogs = ref<any[]>([])
  const dailyGifts = ref<DailyGiftsResponse | null>(null)
  const statusAccountId = ref('')
  const loading = ref(false)
  const error = ref('')
  const realtimeConnected = ref(false)
  const realtimeLogsEnabled = ref(true)
  const currentRealtimeAccountId = ref('')
  const tokenRef = useStorage('admin_token', '')

  let socket: Socket | null = null

  // 状态缓存代次：clearAccountScopedData 换代；HTTP 请求序号 + realtime
  // 修订号保证旧回包不覆盖更新的实时状态、旧 finally 不结束新 loading
  let statusScopeEpoch = 0
  let fetchStatusSeq = 0
  let logsRequest = 0
  let accountLogsRequest = 0
  let realtimeStatusRevision = 0

  function getCurrentAccountId() {
    const accountStore = useAccountStore()
    return String((accountStore.currentAccountId as { value?: string })?.value ?? accountStore.currentAccountId ?? '')
  }

  function isCurrentAccount(accountId: string) {
    return getCurrentAccountId() === String(accountId)
  }

  const currentStatusReady = computed(() => {
    const currentId = getCurrentAccountId()
    return !!currentId && !!status.value && statusAccountId.value === currentId
  })

  function normalizeStatusPayload(input: any) {
    statusReceivedAt.value = Date.now()
    return (input && typeof input === 'object') ? { ...input } : {}
  }

  function clearAccountScopedData() {
    // 新授权/新作用域：bump 代次使旧账号在途 fetchStatus 的回包、错误与
    // finally 都不能再回填状态或结束新的 loading（仅 isCurrentAccount 同 id
    // 不足以挡住同账号扫码后的迟到回填）
    statusScopeEpoch += 1
    logsRequest++
    accountLogsRequest++
    fetchStatusSeq = 0
    status.value = null
    statusReceivedAt.value = 0
    statusAccountId.value = ''
    logs.value = []
    accountLogs.value = []
    dailyGifts.value = null
    error.value = ''
    loading.value = false
  }

  function normalizeLogEntry(input: any) {
    const entry = (input && typeof input === 'object') ? { ...input } : {}
    const ts = Number(entry.ts) || Date.parse(String(entry.time || '')) || Date.now()
    return {
      ...entry,
      ts,
      time: entry.time || new Date(ts).toISOString().replace('T', ' ').slice(0, 19),
    }
  }

  function shouldHideLogEntryInFrontend(entry: any) {
    const text = [
      entry?.tag,
      entry?.msg,
      entry?.reason,
      entry?.action,
      entry?.meta ? JSON.stringify(entry.meta) : '',
    ].filter(Boolean).join(' ')
    return /\b(?:ACE|TSDK)\b/i.test(text)
  }

  function pushRealtimeLog(entry: any) {
    const next = normalizeLogEntry(entry)
    if (shouldHideLogEntryInFrontend(next))
      return
    logs.value.push(next)
    if (logs.value.length > 1000)
      logs.value = logs.value.slice(-1000)
  }

  function pushRealtimeAccountLog(entry: any) {
    const next = (entry && typeof entry === 'object') ? entry : {}
    if (shouldHideLogEntryInFrontend(next))
      return
    accountLogs.value.push(next)
    if (accountLogs.value.length > 300)
      accountLogs.value = accountLogs.value.slice(-300)
  }

  function handleRealtimeStatus(payload: any) {
    const body = (payload && typeof payload === 'object') ? payload : {}
    const accountId = String(body.accountId || '')
    if (currentRealtimeAccountId.value && accountId !== currentRealtimeAccountId.value)
      return
    if (body.status && typeof body.status === 'object') {
      // 每次应用 realtime 状态都提升修订号：发出后已有更新实时数据的
      // 迟到 HTTP 回包不得覆盖它
      realtimeStatusRevision += 1
      status.value = normalizeStatusPayload(body.status)
      statusAccountId.value = accountId || currentRealtimeAccountId.value || getCurrentAccountId()
      error.value = ''
    }
  }

  // ===== 好友在线证据独立订阅通道（2026-09-26）=====
  // Dashboard 的日志展示筛选（setRealtimeLogsEnabled(false)）不得连坐业务
  // 在线信号：已识别 friend_activity_evidence 在日志展示过滤之前、账号
  // 过滤之后同步分发（Set 回调逐条分发，不丢同批多好友事件；不强行开
  // 日志展示、不新增 HTTP/游戏 RPC/服务端消息）。源白名单/异账号/过期
  // 由消费方 friendStore.applyOnlineEvidenceLog 复验，本通道不存原始包。
  const onlineEvidenceListeners = new Set<(entry: any) => void>()
  function onOnlineEvidence(cb: (entry: any) => void) {
    onlineEvidenceListeners.add(cb)
    return () => {
      onlineEvidenceListeners.delete(cb)
    }
  }
  function dispatchOnlineEvidence(entry: any) {
    if (onlineEvidenceListeners.size === 0)
      return
    const meta = entry?.meta
    if (!meta || meta.event !== 'friend_activity_evidence')
      return
    for (const cb of onlineEvidenceListeners) {
      try {
        cb(entry)
      }
      catch { /* 单订阅者异常不阻断其他订阅与日志流 */ }
    }
  }

  function handleRealtimeLog(payload: any) {
    const body = (payload && typeof payload === 'object') ? payload : {}
    const accountId = String(body.accountId || body.id || '')
    if (currentRealtimeAccountId.value && accountId && accountId !== currentRealtimeAccountId.value)
      return
    // 在线证据直连通道：日志展示关闭也分发（业务在线与日志筛选解耦）
    dispatchOnlineEvidence(normalizeLogEntry(payload))
    if (!realtimeLogsEnabled.value)
      return
    pushRealtimeLog(payload)
  }

  function handleRealtimeAccountLog(payload: any) {
    const body = (payload && typeof payload === 'object') ? payload : {}
    const accountId = String(body.accountId || '')
    if (currentRealtimeAccountId.value && accountId && accountId !== currentRealtimeAccountId.value)
      return
    pushRealtimeAccountLog(payload)
  }

  function handleRealtimeLogsSnapshot(payload: any) {
    const body = (payload && typeof payload === 'object') ? payload : {}
    const accountId = String(body.accountId || '')
    if (currentRealtimeAccountId.value && accountId !== currentRealtimeAccountId.value)
      return
    const list = Array.isArray(body.logs) ? body.logs : []
    if (!realtimeLogsEnabled.value)
      return
    logsRequest++
    logs.value = list
      .map((item: any) => normalizeLogEntry(item))
      .filter((item: any) => !shouldHideLogEntryInFrontend(item))
  }

  function handleRealtimeAccountLogsSnapshot(payload: any) {
    const body = (payload && typeof payload === 'object') ? payload : {}
    if (currentRealtimeAccountId.value && body.accountId && String(body.accountId) !== currentRealtimeAccountId.value)
      return
    const list = Array.isArray(body.logs) ? body.logs : []
    accountLogsRequest++
    accountLogs.value = currentRealtimeAccountId.value
      ? list
          .filter((item: any) => String(item?.accountId || item?.id || '') === currentRealtimeAccountId.value)
          .filter((item: any) => !shouldHideLogEntryInFrontend(item))
      : list.filter((item: any) => !shouldHideLogEntryInFrontend(item))
  }

  function ensureRealtimeSocket() {
    if (socket)
      return socket

    socket = io('/', {
      path: '/socket.io',
      autoConnect: false,
      transports: ['websocket', 'polling'],
      upgrade: true,
      timeout: 10000,
      // 持续重连：token 可能在重连期间更新（重新登录后），auth 用回调取最新值
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
      auth: (cb: (data: { token: string }) => void) => {
        cb({ token: tokenRef.value })
      },
    })

    socket.on('connect', () => {
      realtimeConnected.value = true
      if (currentRealtimeAccountId.value) {
        socket?.emit('subscribe', { accountId: currentRealtimeAccountId.value })
      }
      else {
        socket?.emit('subscribe', { accountId: 'all' })
      }
    })

    socket.on('disconnect', () => {
      realtimeConnected.value = false
    })

    socket.on('connect_error', (err) => {
      realtimeConnected.value = false
      console.error('[realtime] 连接失败:', err.message)
    })

    socket.on('status:update', handleRealtimeStatus)
    socket.on('log:new', handleRealtimeLog)
    socket.on('account-log:new', handleRealtimeAccountLog)
    socket.on('logs:snapshot', handleRealtimeLogsSnapshot)
    socket.on('account-logs:snapshot', handleRealtimeAccountLogsSnapshot)
    return socket
  }

  function connectRealtime(accountId: string) {
    const next = String(accountId || '').trim()
    if (currentRealtimeAccountId.value && currentRealtimeAccountId.value !== next)
      clearAccountScopedData()
    currentRealtimeAccountId.value = next
    if (!tokenRef.value)
      return

    const client = ensureRealtimeSocket()
    client.auth = {
      token: tokenRef.value,
      accountId: currentRealtimeAccountId.value || 'all',
    }

    if (client.connected) {
      client.emit('subscribe', { accountId: currentRealtimeAccountId.value || 'all' })
      return
    }
    client.connect()
  }

  function disconnectRealtime() {
    if (!socket)
      return
    socket.off('connect')
    socket.off('disconnect')
    socket.off('connect_error')
    socket.off('status:update', handleRealtimeStatus)
    socket.off('log:new', handleRealtimeLog)
    socket.off('account-log:new', handleRealtimeAccountLog)
    socket.off('logs:snapshot', handleRealtimeLogsSnapshot)
    socket.off('account-logs:snapshot', handleRealtimeAccountLogsSnapshot)
    socket.disconnect()
    socket = null
    realtimeConnected.value = false
  }

  async function fetchStatus(accountId: string) {
    if (!accountId)
      return
    const requestedId = String(accountId)
    const scopeEpoch = statusScopeEpoch
    const requestSeq = ++fetchStatusSeq
    const realtimeRevisionAtStart = realtimeStatusRevision
    // 两个维度分开：scopeActive = 请求仍属于当前作用域（换代/反序/切账号），
    // canWriteStatus = 在此之上还要求其后没有更新的 realtime 状态。finally 只看
    // scopeActive——若把 realtime 修订也算进 finally 的失效条件，请求期间收到
    // 实时推送会让 loading 永久停在 true。
    const scopeActive = () => scopeEpoch === statusScopeEpoch
      && requestSeq === fetchStatusSeq
      && isCurrentAccount(requestedId)
    const canWriteStatus = () => scopeActive()
      && realtimeRevisionAtStart === realtimeStatusRevision
    loading.value = true
    try {
      const { data } = await api.get('/api/status', {
        headers: { 'x-account-id': accountId },
      })
      if (!canWriteStatus())
        return
      if (data.ok) {
        status.value = normalizeStatusPayload(data.data)
        statusAccountId.value = requestedId
        error.value = ''
      }
      else {
        error.value = data.error
      }
    }
    catch (e: any) {
      if (canWriteStatus())
        error.value = e.message
    }
    finally {
      if (scopeActive())
        loading.value = false
    }
  }

  async function fetchLogs(accountId: string, options: any = {}) {
    if (!accountId && options.accountId !== 'all')
      return
    const requestedId = String(accountId || options.accountId || '')
    const request = ++logsRequest
    const params: any = { limit: 100, ...options }
    const headers: any = {}
    if (accountId && accountId !== 'all') {
      headers['x-account-id'] = accountId
    }
    else {
      params.accountId = 'all'
    }

    try {
      const { data } = await api.get('/api/logs', { headers, params })
      if (request !== logsRequest || (requestedId && requestedId !== 'all' && !isCurrentAccount(requestedId)))
        return
      if (data.ok) {
        logs.value = Array.isArray(data.data)
          ? data.data
              .map((item: any) => normalizeLogEntry(item))
              .filter((item: any) => !shouldHideLogEntryInFrontend(item))
          : []
        error.value = ''
      }
    }
    catch (e: any) {
      console.error(e)
    }
  }

  async function fetchDailyGifts(accountId: string) {
    if (!accountId)
      return
    const requestedId = String(accountId)
    try {
      const { data } = await api.get('/api/daily-gifts', {
        headers: { 'x-account-id': accountId },
      })
      if (!isCurrentAccount(requestedId))
        return
      if (data.ok) {
        dailyGifts.value = data.data
      }
    }
    catch (e) {
      console.error('获取每日奖励失败', e)
    }
  }

  async function fetchAccountLogs(accountId = '', limit = 100) {
    const requestedId = String(accountId || '')
    const request = ++accountLogsRequest
    try {
      const headers: Record<string, string> = {}
      if (requestedId)
        headers['x-account-id'] = requestedId
      const res = await api.get(`/api/account-logs?limit=${Math.max(1, Number(limit) || 100)}`, { headers })
      if (Array.isArray(res.data)) {
        if (request !== accountLogsRequest || (requestedId && !isCurrentAccount(requestedId)))
          return
        accountLogs.value = requestedId
          ? res.data
              .filter((item: any) => String(item?.accountId || item?.id || '') === requestedId)
              .filter((item: any) => !shouldHideLogEntryInFrontend(item))
          : res.data.filter((item: any) => !shouldHideLogEntryInFrontend(item))
      }
    }
    catch (e) {
      console.error(e)
    }
  }

  function setRealtimeLogsEnabled(enabled: boolean) {
    if (realtimeLogsEnabled.value !== !!enabled)
      logsRequest++
    realtimeLogsEnabled.value = !!enabled
  }

  return {
    status,
    statusReceivedAt,
    statusAccountId,
    currentStatusReady,
    logs,
    accountLogs,
    dailyGifts,
    loading,
    error,
    realtimeConnected,
    realtimeLogsEnabled,
    clearAccountScopedData,
    fetchStatus,
    fetchLogs,
    fetchAccountLogs,
    fetchDailyGifts,
    setRealtimeLogsEnabled,
    onOnlineEvidence,
    connectRealtime,
    disconnectRealtime,
    // 测试专用：直接喂 log:new 载荷，验证在线证据通道与日志筛选解耦
    __handleRealtimeLogForTests: handleRealtimeLog,
    __handleRealtimeStatusForTests: handleRealtimeStatus,
  }
})
