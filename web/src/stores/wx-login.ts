import { defineStore } from 'pinia'
import { onScopeDispose, ref, watch } from 'vue'
import { useUserStore } from './user'

// Confirmed native sessions outlive the unconfirmed QR refresh interval.
const CONFIRMED_SESSION_TTL_MS = 300_000

export interface WxLoginConfig {
  enabled: boolean
  autoAddAccount: boolean
  userIsolation: boolean
}

// An explicit native rejection takes priority over legacy compatibility fields.
function successfulData(result: Record<string, any>) {
  if (result?.Success === true)
    return result.Data
  if (result?.Success === undefined && result?.code === 0)
    return result.data ?? result.Data
}

export const useWxLoginStore = defineStore('wx-login', () => {
  const userStore = useUserStore()
  const defaultConfig: WxLoginConfig = {
    enabled: true,
    autoAddAccount: false,
    userIsolation: true,
  }
  const config = ref<WxLoginConfig>({ ...defaultConfig })

  // 扫码登录状态
  const isLoading = ref(false)
  const qrCode = ref<string | null>(null)
  const qrCreatedAt = ref(0)
  const waitingForPhone = ref(false)
  const uuid = ref('')
  const wxid = ref('')
  const status = ref<'idle' | 'qr_loading' | 'qr_ready' | 'scanning' | 'confirming' | 'code_loading' | 'success' | 'error'>('idle')
  const statusMessage = ref('')
  const errorMessage = ref('')
  const farmCodeRetryable = ref(false)
  function canRetryFarmCode() {
    return farmCodeRetryable.value && status.value === 'error' && !isLoading.value
      && !!wxid.value && !!uuid.value && !!qrCreatedAt.value && Date.now() - qrCreatedAt.value < CONFIRMED_SESSION_TTL_MS
  }

  let cancellable = false
  const resumeUntil = ref(0)
  let resumeTimer: ReturnType<typeof setTimeout> | undefined

  function canResumeLogin() {
    return status.value === 'error' && !isLoading.value && !!uuid.value && !wxid.value
      && !!qrCreatedAt.value && Date.now() < resumeUntil.value
  }

  function clearResume() {
    clearTimeout(resumeTimer)
    resumeTimer = undefined
    resumeUntil.value = 0
  }

  function offerResume(result: Record<string, any>) {
    const ms = result.resumeForMs
    if (!cancellable || result.Success !== false || result.definitive !== false
      || result.wxStage !== 'login_buffer' || result.httpStatus != null
      || !Number.isSafeInteger(ms) || ms <= 0 || ms > CONFIRMED_SESSION_TTL_MS) {
      return
    }
    const now = Date.now()
    const until = Math.min(qrCreatedAt.value + CONFIRMED_SESSION_TTL_MS, now + ms)
    if (until <= now)
      return
    resumeUntil.value = until
    const timer = setTimeout(() => {
      if (resumeTimer !== timer)
        return
      clearResume()
      errorMessage.value = '本次扫码会话已过期，请刷新二维码重新扫码'
    }, until - now)
    resumeTimer = timer
  }

  let generation = 0
  const requests = new Set<AbortController>()

  // 重置登录状态
  function resetState() {
    generation++
    clearResume()
    if (cancellable && uuid.value && !wxid.value && userStore.token) {
      // Best effort. The server also expires abandoned sessions independently.
      void fetch('/api/proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-token': userStore.token },
        body: JSON.stringify({ action: 'cancelqr', uuid: uuid.value }),
      }).catch(() => {})
    }
    cancellable = false
    farmCodeRetryable.value = false
    for (const controller of requests)
      controller.abort()
    requests.clear()
    isLoading.value = false
    qrCode.value = null
    waitingForPhone.value = false
    qrCreatedAt.value = 0
    uuid.value = ''
    wxid.value = ''
    status.value = 'idle'
    statusMessage.value = ''
    errorMessage.value = ''
  }

  function invalidateSession() {
    cancellable = false
    resetState()
    config.value = { ...defaultConfig }
  }

  watch(() => userStore.token, invalidateSession, { flush: 'sync' })
  onScopeDispose(invalidateSession)

  async function requestJson(url: string, init: RequestInit, timeoutMs: number) {
    const controller = new AbortController()
    requests.add(controller)
    const timer = setTimeout(() => controller.abort(new Error('请求超时，请重试')), timeoutMs)
    try {
      const response = await fetch(url, { ...init, signal: controller.signal })
      const result = await response.json()
      if (!response.ok)
        throw Object.assign(new Error(result?.Message || result?.msg || result?.error || `请求失败（${response.status}）`), { definitive: result?.definitive === true })
      return result
    }
    finally {
      clearTimeout(timer)
      requests.delete(controller)
    }
  }

  async function requestProxy(body: Record<string, any>) {
    return requestJson('/api/proxy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-token': userStore.token },
      body: JSON.stringify(body),
    }, body.action === 'getqr' ? 90_000 : 120_000)
  }

  // Read only the three capabilities exposed by the current server. A failed
  // configuration read never opts a new account into automatic registration.
  async function readCapabilities(): Promise<WxLoginConfig> {
    try {
      const result = await requestJson('/api/user/wxlogin-config', {
        headers: { 'x-admin-token': userStore.token },
      }, 10_000)
      if (result.ok && result.config) {
        return {
          enabled: result.config.enabled !== false,
          autoAddAccount: result.config.autoAddAccount === true,
          userIsolation: result.config.userIsolation !== false,
        }
      }
    }
    catch {
      // The server enforces account access even when preferences are unavailable.
    }
    return { ...defaultConfig }
  }

  // 获取二维码
  async function getQRCode(): Promise<boolean> {
    resetState()
    const requestGeneration = generation
    isLoading.value = true
    status.value = 'qr_loading'
    statusMessage.value = '正在获取二维码...'
    errorMessage.value = ''

    try {
      const [capabilities, result] = await Promise.all([readCapabilities(), requestProxy({ action: 'getqr' })])
      if (requestGeneration !== generation)
        return false
      config.value = capabilities
      const data = successfulData(result)
      const id = data?.Uuid || data?.uuid
      const image = data?.QrBase64 || data?.qrBase64
      if (typeof id === 'string' && id.trim() && typeof image === 'string' && image.trim()) {
        cancellable = data.CanCancel === true
        uuid.value = id
        qrCode.value = image
        qrCreatedAt.value = Date.now()
        status.value = 'qr_ready'
        statusMessage.value = '请使用微信扫码登录'
        return true
      }
      else {
        status.value = 'error'
        statusMessage.value = ''
        qrCreatedAt.value = 0
        errorMessage.value = result.Message || result.msg || '获取二维码失败，请刷新后重试'
        return false
      }
    }
    catch (e: any) {
      if (requestGeneration !== generation)
        return false
      status.value = 'error'
      statusMessage.value = ''
      qrCreatedAt.value = 0
      errorMessage.value = `请求失败: ${e.message}`
      return false
    }
    finally {
      if (requestGeneration === generation)
        isLoading.value = false
    }
  }

  // 检查登录状态
  async function checkLogin(): Promise<{ success: boolean, wxid?: string, nickname?: string, avatar?: string }> {
    if (!uuid.value || isLoading.value || status.value === 'scanning' || wxid.value) {
      return { success: false }
    }

    const requestGeneration = generation
    const resuming = canResumeLogin()
    clearResume()
    status.value = 'scanning'
    if (resuming)
      statusMessage.value = '微信已确认，正在继续登录…'
    else if (!waitingForPhone.value)
      statusMessage.value = '正在检查登录状态...'
    errorMessage.value = ''

    try {
      const result = await requestProxy({ action: 'checkqr', uuid: uuid.value })
      if (requestGeneration !== generation)
        return { success: false }
      const legacy = result.Success === undefined
      const data = successfulData(result)
      const account = legacy ? data : data?.acctSectResp || data?.AcctSectResp
      const userName = account?.userName || account?.UserName || account?.wxid || account?.Wxid
      const nickName = account?.nickName || account?.NickName || account?.nickname || account?.Nickname || '微信用户'
      const avatar = account?.avatar || account?.Avatar || account?.avatarUrl || account?.AvatarUrl || account?.headImgUrl || account?.HeadImgUrl || ''
      const qrStatus = legacy
        ? (result.code === -2 ? 1 : [-1, 0].includes(result.code) ? 0 : undefined)
        : data?.status

      if (typeof userName === 'string' && userName.trim()) {
        // 手机确认后图片不能再用。换码和临时失败重试仍需原会话与创建时间。
        waitingForPhone.value = false
        qrCode.value = null
        wxid.value = userName
        status.value = 'success'
        statusMessage.value = '微信已确认'
        return { success: true, wxid: userName, nickname: nickName, avatar }
      }
      else if (qrStatus === 1 || qrStatus === 0) {
        waitingForPhone.value = qrStatus === 1
        status.value = qrStatus === 1 ? 'confirming' : 'qr_ready'
        statusMessage.value = qrStatus === 1 ? '已扫码，请在手机确认登录' : '等待扫码中'
        return { success: false }
      }
      else {
        status.value = 'error'
        statusMessage.value = ''
        waitingForPhone.value = false
        qrCode.value = null
        if (result.definitive === true) {
          qrCreatedAt.value = 0
          cancellable = false
        }
        errorMessage.value = result.Message || result.msg || '登录检查失败'
        offerResume(result)
        return { success: false }
      }
    }
    catch (e: any) {
      if (requestGeneration !== generation)
        return { success: false }
      status.value = 'error'
      statusMessage.value = ''
      waitingForPhone.value = false
      qrCode.value = null
      errorMessage.value = `请求失败: ${e.message}`
      return { success: false }
    }
  }

  // 获取QQ农场Code
  async function getFarmCode(wxidParam?: string): Promise<{ success: boolean, code?: string }> {
    const targetWxid = wxidParam || wxid.value
    if (!uuid.value || !targetWxid || isLoading.value || status.value === 'scanning' || (wxid.value && wxid.value !== targetWxid)) {
      return { success: false }
    }

    const requestGeneration = generation
    isLoading.value = true
    farmCodeRetryable.value = false
    status.value = 'code_loading'
    statusMessage.value = '正在获取农场登录码…'
    errorMessage.value = ''

    try {
      const result = await requestProxy({ action: 'jslogin', wxid: targetWxid, sessionId: uuid.value })
      if (requestGeneration !== generation)
        return { success: false }
      const data = successfulData(result)
      const code = data?.code || data?.Code
      if (typeof code === 'string' && code.trim()) {
        status.value = 'success'
        statusMessage.value = ''
        return { success: true, code }
      }
      else {
        const errMsg = result.Data?.jsapiBaseresponse?.errmsg || result.Message || result.msg || '获取Code失败'
        status.value = 'error'
        statusMessage.value = ''
        farmCodeRetryable.value = result.definitive !== true
        errorMessage.value = result.definitive === true ? `${errMsg}，请刷新二维码重新授权` : errMsg
        return { success: false }
      }
    }
    catch (e: any) {
      if (requestGeneration !== generation)
        return { success: false }
      status.value = 'error'
      statusMessage.value = ''
      farmCodeRetryable.value = e.definitive !== true
      errorMessage.value = `请求失败: ${e.message}${e.definitive === true ? '，请刷新二维码重新授权' : ''}`
      return { success: false }
    }
    finally {
      if (requestGeneration === generation)
        isLoading.value = false
    }
  }

  return {
    config,
    isLoading,
    qrCode,
    qrCreatedAt,
    waitingForPhone,
    uuid,
    wxid,
    status,
    statusMessage,
    errorMessage,
    resetState,
    getQRCode,
    checkLogin,
    getFarmCode,
    canResumeLogin,
    canRetryFarmCode,
  }
})
