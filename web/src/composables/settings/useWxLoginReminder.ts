import { ref } from 'vue'
import api from '@/api'

type AlertType = 'primary' | 'danger'

export interface WxLoginReminderConfig {
  enabled: boolean
  barkServer: string
  deviceKey: string
  serverUrl: string
  advanceEnabled: boolean
  maintenanceCycleHours: number
  advanceMinutes: number
}

export interface NeedsRescanAccount {
  id: string
  name: string
}

const DEFAULT_CONFIG: WxLoginReminderConfig = {
  enabled: false,
  barkServer: 'https://api.day.app',
  deviceKey: '',
  serverUrl: '',
  advanceEnabled: true,
  maintenanceCycleHours: 24,
  advanceMinutes: 60,
}

export function useWxLoginReminder(
  showAlert: (message: string, type?: AlertType) => void,
  getAccounts: () => Array<{ id: string, name: string, platform?: string, needsWxRescan?: boolean, username?: string }>,
) {
  const configLoading = ref(false)
  const configReady = ref(false)
  const configSaving = ref(false)
  const testing = ref(false)
  const reminderConfig = ref<WxLoginReminderConfig>({ ...DEFAULT_CONFIG })

  function complete(config: unknown): config is WxLoginReminderConfig {
    if (!config || typeof config !== 'object' || Array.isArray(config))
      return false
    const fields = config as Record<string, unknown>
    return Object.entries(DEFAULT_CONFIG).every(([name, fallback]) => typeof fields[name] === typeof fallback)
  }

  async function fetchReminderConfig() {
    if (configLoading.value || configSaving.value || testing.value)
      return
    configLoading.value = true
    configReady.value = false
    try {
      const { data } = await api.get('/api/user/wx-login-reminder/config')
      if (data?.ok === true && complete(data.config)) {
        reminderConfig.value = { ...DEFAULT_CONFIG, ...data.config }
        configReady.value = true
      }
    }
    catch {
      configReady.value = false
    }
    finally {
      configLoading.value = false
    }
  }

  async function handleSaveReminder() {
    if (!configReady.value || configLoading.value || configSaving.value || testing.value)
      return
    configSaving.value = true
    try {
      const { data } = await api.post('/api/user/wx-login-reminder/config', reminderConfig.value)
      if (data?.ok && !complete(data.config)) {
        configReady.value = false
        showAlert('提醒设置回执不完整，请重新读取后核对', 'danger')
        return
      }
      if (data?.ok === true) {
        reminderConfig.value = { ...DEFAULT_CONFIG, ...data.config }
        const dispatched = Array.isArray(data.dispatched) ? data.dispatched.length : 0
        showAlert(dispatched > 0
          ? `微信重扫提醒设置已保存，并补发了 ${dispatched} 条待发提醒`
          : '微信重扫提醒设置已保存', 'primary')
      }
      else {
        const fields = data?.fields || {}
        const firstFieldError = Object.values(fields)[0]
        showAlert(`保存失败: ${firstFieldError || data?.error || '未知错误'}`, 'danger')
      }
    }
    catch (e: any) {
      const fields = e?.response?.data?.fields || {}
      const firstFieldError = Object.values(fields)[0]
      showAlert(`保存失败: ${firstFieldError || e?.response?.data?.error || e?.message || '请求失败'}`, 'danger')
    }
    finally {
      configSaving.value = false
    }
  }

  async function handleTestReminder() {
    if (!configReady.value || configLoading.value || configSaving.value || testing.value)
      return
    testing.value = true
    try {
      const { data } = await api.post('/api/user/wx-login-reminder/test', {})
      if (data?.ok) {
        showAlert('测试通知已发送，请查看你的设备', 'primary')
      }
      else {
        showAlert(`测试失败: ${data?.error || '未知错误'}`, 'danger')
      }
    }
    catch (e: any) {
      showAlert(`测试失败: ${e?.response?.data?.error || e?.message || '请求失败'}`, 'danger')
    }
    finally {
      testing.value = false
    }
  }

  // 待重扫账号来自账号列表的 needsWxRescan 标记（服务端凭据判定结果）。
  const needsRescanAccounts = ref<NeedsRescanAccount[]>([])
  function syncNeedsRescanAccounts() {
    needsRescanAccounts.value = getAccounts()
      .filter(account => account.platform === 'wx' && account.needsWxRescan === true)
      .map(account => ({ id: String(account.id), name: String(account.name || account.id) }))
  }

  return {
    configLoading,
    configReady,
    configSaving,
    testing,
    reminderConfig,
    needsRescanAccounts,
    fetchReminderConfig,
    handleSaveReminder,
    handleTestReminder,
    syncNeedsRescanAccounts,
  }
}
