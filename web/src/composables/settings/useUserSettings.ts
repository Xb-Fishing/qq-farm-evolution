import type { OfflineConfigSavePayload } from '@/stores/setting'
import { storeToRefs } from 'pinia'
import { computed, ref, watch } from 'vue'
import api from '@/api'
import { useAccountStore } from '@/stores/account'
import { createDefaultOfflineReminder, useSettingStore } from '@/stores/setting'
import { useUserStore } from '@/stores/user'

interface DeviceProtocolConfig {
  enabled: boolean
  userAgent: string
  deviceModel: string
  deviceBrand: string
  deviceMac: string
  deviceId: string
  imei: string
}

type AlertType = 'primary' | 'danger'

const DEFAULT_DEVICE_PROTOCOL: DeviceProtocolConfig = {
  enabled: false,
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13)',
  deviceModel: 'iPhone 15 Pro Max',
  deviceBrand: 'Apple',
  deviceMac: '',
  deviceId: '',
  imei: '',
}

const DEVICE_PROTOCOL_PRESETS = [
  {
    label: 'iPhone 17',
    value: 'iphone_17',
    config: {
      userAgent: '',
      deviceBrand: 'Apple',
      deviceModel: 'iPhone 17',
    },
  },
  {
    label: 'iPhone 17 Pro',
    value: 'iphone_17_pro',
    config: {
      userAgent: '',
      deviceBrand: 'Apple',
      deviceModel: 'iPhone 17 Pro',
    },
  },
  {
    label: 'iPhone 15 Pro Max',
    value: 'iphone_15_pm',
    config: {
      userAgent: DEFAULT_DEVICE_PROTOCOL.userAgent,
      deviceBrand: 'Apple',
      deviceModel: 'iPhone 15 Pro Max',
    },
  },
  {
    label: 'Huawei Mate 60 Pro',
    value: 'mate_60_pro',
    config: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; HUAWEI Mate 60 Pro Build/HUAWEIMate60Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.47.2560(0x28002F39) NetType/WIFI Language/zh_CN',
      deviceBrand: 'Huawei',
      deviceModel: 'Mate 60 Pro',
    },
  },
  {
    label: 'Xiaomi 14 Ultra',
    value: 'xiaomi_14_ultra',
    config: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14; 24031PN0DC Build/UKQ1.231003.002) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Mobile Safari/537.36 MicroMessenger/8.0.47.2560(0x28002F39) NetType/WIFI Language/zh_CN',
      deviceBrand: 'Xiaomi',
      deviceModel: 'Xiaomi 14 Ultra',
    },
  },
] as const

const CHANNEL_DOCS: Record<string, string> = {
  webhook: '',
  qmsg: 'https://qmsg.zendee.cn/',
  serverchan: 'https://sct.ftqq.com/',
  pushplus: 'https://www.pushplus.plus/',
  pushplushxtrip: 'https://pushplus.hxtrip.com/',
  dingtalk: 'https://open.dingtalk.com/document/group/custom-robot-access',
  wecom: 'https://guole.fun/posts/626/',
  wecombot: 'https://developer.work.weixin.qq.com/document/path/91770',
  bark: 'https://github.com/Finb/Bark',
  gocqhttp: 'https://docs.go-cqhttp.org/api/',
  onebot: 'https://docs.go-cqhttp.org/api/',
  atri: 'https://blog.tianli0.top/',
  pushdeer: 'https://www.pushdeer.com/',
  igot: 'https://push.hellyw.com/',
  telegram: 'https://core.telegram.org/bots',
  feishu: 'https://www.feishu.cn/hc/zh-CN/articles/360024984973',
  ifttt: 'https://ifttt.com/maker_webhooks',
  discord: 'https://discord.com/developers/docs/resources/webhook#execute-webhook',
  wxpusher: 'https://wxpusher.zjiecode.com/docs/#/',
}

export function useUserSettings(showAlert: (message: string, type?: AlertType) => void) {
  const userStore = useUserStore()
  const settingStore = useSettingStore()
  const { settings } = storeToRefs(settingStore)

  const passwordSaving = ref(false)
  const offlineSaving = ref(false)
  const offlineTesting = ref(false)
  const deviceProtocolLoading = ref(false)
  const deviceProtocolReady = ref(false)
  const deviceProtocolSaving = ref(false)

  const passwordForm = ref({
    old: '',
    new: '',
    confirm: '',
  })

  const deviceProtocolPresetOptions = computed(() =>
    DEVICE_PROTOCOL_PRESETS.map(item => ({ label: item.label, value: item.value })),
  )

  const selectedDevicePreset = ref('')
  const deviceProtocolForm = ref<DeviceProtocolConfig>({ ...DEFAULT_DEVICE_PROTOCOL })

  const accountStore = useAccountStore()
  const localOffline = ref<OfflineConfigSavePayload>({
    ...createDefaultOfflineReminder(),
    accountId: '',
    scope: 'user',
  })

  const channelOptions = [
    { label: 'SMTP 邮件', value: 'smtp' },
    { label: 'Webhook(自定义接口)', value: 'webhook' },
    { label: 'Qmsg 酱', value: 'qmsg' },
    { label: 'Server 酱', value: 'serverchan' },
    { label: 'Push Plus', value: 'pushplus' },
    { label: 'Push Plus Hxtrip', value: 'pushplushxtrip' },
    { label: '钉钉', value: 'dingtalk' },
    { label: '企业微信', value: 'wecom' },
    { label: 'Bark', value: 'bark' },
    { label: 'Go-cqhttp', value: 'gocqhttp' },
    { label: 'OneBot', value: 'onebot' },
    { label: 'Atri', value: 'atri' },
    { label: 'PushDeer', value: 'pushdeer' },
    { label: 'iGot', value: 'igot' },
    { label: 'Telegram', value: 'telegram' },
    { label: '飞书', value: 'feishu' },
    { label: 'IFTTT', value: 'ifttt' },
    { label: '企业微信群机器人', value: 'wecombot' },
    { label: 'Discord', value: 'discord' },
    { label: 'WxPusher', value: 'wxpusher' },
  ]

  const reloginUrlModeOptions = [
    { label: '不附带', value: 'none' },
    { label: 'QQ 直链', value: 'qq_link' },
    { label: '二维码链接', value: 'qr_link' },
  ]

  const currentChannelDocUrl = computed(() => {
    const key = String(localOffline.value.channel || '').trim().toLowerCase()
    return CHANNEL_DOCS[key] || ''
  })

  function openChannelDocs() {
    const url = currentChannelDocUrl.value
    if (!url)
      return
    window.open(url, '_blank', 'noopener,noreferrer')
  }

  function applyDeviceProtocolConfig(config?: Partial<DeviceProtocolConfig>) {
    deviceProtocolForm.value = {
      ...DEFAULT_DEVICE_PROTOCOL,
      ...config,
      enabled: config?.enabled === true,
    }
  }

  function randomDigits(length: number) {
    let result = ''
    while (result.length < length) {
      const bytes = crypto.getRandomValues(new Uint8Array(length - result.length))
      for (const byte of bytes) {
        // Discard the upper six values so modulo 10 remains unbiased.
        if (byte < 250)
          result += String(byte % 10)
      }
    }
    return result
  }

  function formatHexByte(value: number) {
    return value.toString(16).padStart(2, '0').toUpperCase()
  }

  function generateRandomMac() {
    const bytes = crypto.getRandomValues(new Uint8Array(6))
    // Locally administered (bit 1), unicast (bit 0 cleared): no real vendor OUI.
    bytes[0] = ((bytes[0] ?? 0) & 0xFC) | 0x02
    return Array.from(bytes, formatHexByte).join(':')
  }

  function generateRandomDeviceId() {
    const bytes = crypto.getRandomValues(new Uint8Array(8))
    return Array.from(bytes, formatHexByte).join('')
  }

  function generateRandomImei() {
    const digits = randomDigits(14).split('').map(Number)
    let sum = 0
    digits.forEach((digit, index) => {
      const value = index % 2 === 1 ? digit * 2 : digit
      sum += value > 9 ? value - 9 : value
    })
    const checkDigit = (10 - (sum % 10)) % 10
    return `${digits.join('')}${checkDigit}`
  }

  function fillRandomDeviceMac() {
    deviceProtocolForm.value.deviceMac = generateRandomMac()
  }

  function fillRandomDeviceId() {
    deviceProtocolForm.value.deviceId = generateRandomDeviceId()
  }

  function fillRandomImei() {
    deviceProtocolForm.value.imei = generateRandomImei()
  }

  function applyDevicePreset(value: string | number | undefined) {
    if (value === undefined)
      return
    const preset = DEVICE_PROTOCOL_PRESETS.find(item => item.value === value)
    if (!preset)
      return
    deviceProtocolForm.value.userAgent = preset.config.userAgent
    deviceProtocolForm.value.deviceBrand = preset.config.deviceBrand
    deviceProtocolForm.value.deviceModel = preset.config.deviceModel
  }

  function completeDeviceConfig(config: unknown): config is DeviceProtocolConfig {
    if (!config || typeof config !== 'object' || Array.isArray(config))
      return false
    const fields = config as Record<string, unknown>
    return Object.entries(DEFAULT_DEVICE_PROTOCOL).every(([name, fallback]) => typeof fields[name] === typeof fallback)
  }

  async function fetchDeviceProtocol() {
    if (deviceProtocolLoading.value || deviceProtocolSaving.value)
      return
    deviceProtocolLoading.value = true
    deviceProtocolReady.value = false
    try {
      const { data } = await api.get('/api/user/device-protocol')
      if (data?.ok === true && completeDeviceConfig(data.config)) {
        applyDeviceProtocolConfig(data.config)
        deviceProtocolReady.value = true
      }
    }
    catch {
      deviceProtocolReady.value = false
    }
    finally {
      deviceProtocolLoading.value = false
    }
  }

  async function handleSaveDeviceProtocol() {
    if (deviceProtocolLoading.value || deviceProtocolSaving.value || !deviceProtocolReady.value)
      return
    deviceProtocolSaving.value = true
    try {
      const payload = {
        enabled: !!deviceProtocolForm.value.enabled,
        userAgent: String(deviceProtocolForm.value.userAgent || '').trim(),
        deviceBrand: String(deviceProtocolForm.value.deviceBrand || '').trim(),
        deviceModel: String(deviceProtocolForm.value.deviceModel || '').trim(),
        deviceMac: String(deviceProtocolForm.value.deviceMac || '').trim(),
        deviceId: String(deviceProtocolForm.value.deviceId || '').trim(),
        imei: String(deviceProtocolForm.value.imei || '').trim(),
      }
      const { data } = await api.post('/api/user/device-protocol', payload)
      if (data?.ok && !completeDeviceConfig(data.config)) {
        deviceProtocolReady.value = false
        showAlert('设备设置回执不完整，请重新读取后核对', 'danger')
        return
      }
      if (data?.ok === true) {
        applyDeviceProtocolConfig(data.config)
        showAlert('设备协议配置已保存', 'primary')
      }
      else {
        showAlert(`保存失败: ${data?.error || '未知错误'}`, 'danger')
      }
    }
    catch (e: any) {
      const msg = e?.response?.data?.error || e?.message || '请求失败'
      showAlert(`保存失败: ${msg}`, 'danger')
    }
    finally {
      deviceProtocolSaving.value = false
    }
  }

  function syncLocalOfflineSettings() {
    const { offlineLoadedFor, offlineAccountReminder, offlineReminder } = settings.value
    const accountId = String(accountStore.currentAccountId || '')
    const ready = accountId === offlineLoadedFor
    const selected = ready ? offlineAccountReminder || offlineReminder : createDefaultOfflineReminder()
    localOffline.value = { ...selected, scope: ready && offlineAccountReminder ? 'account' : 'user', accountId }
  }

  watch(() => [settings.value.offlineReminder, settings.value.offlineAccountReminder, settings.value.offlineLoadedFor], syncLocalOfflineSettings, { immediate: true })

  async function handleChangePassword() {
    if (!passwordForm.value.old || !passwordForm.value.new) {
      showAlert('请填写完整', 'danger')
      return
    }
    if (passwordForm.value.new !== passwordForm.value.confirm) {
      showAlert('两次密码输入不一致', 'danger')
      return
    }
    if (passwordForm.value.new.length < 4) {
      showAlert('密码长度至少4位', 'danger')
      return
    }

    passwordSaving.value = true
    try {
      const res = await userStore.changePassword(passwordForm.value.old, passwordForm.value.new)

      if (res.ok) {
        showAlert('密码修改成功，请重新登录', 'primary')
        passwordForm.value = { old: '', new: '', confirm: '' }
        setTimeout(() => {
          userStore.logout()
          window.location.href = '/login'
        }, 1500)
      }
      else {
        showAlert(`修改失败: ${res.error || '未知错误'}`, 'danger')
      }
    }
    finally {
      passwordSaving.value = false
    }
  }

  async function submitOffline(test: boolean) {
    if (offlineTesting.value || offlineSaving.value)
      return
    const config = { ...localOffline.value }
    if (!test && config.scope === 'user' && Number(config.offlineDeleteSec) > 0) {
      if (!window.confirm(`所有本人账号离线达到 ${config.offlineDeleteSec} 秒后将自动删除。确认保存吗？`))
        return
      config.confirmed = true
    }
    const busy = test ? offlineTesting : offlineSaving
    busy.value = true
    try {
      const res = await settingStore.saveOfflineConfig(config, test)
      if (res.stale)
        return
      if (!res.ok) {
        showAlert(res.error || '操作失败', 'danger')
        return
      }
      const saved = { account: '当前账号已使用独立提醒', inherit: '当前账号已恢复默认提醒', user: '默认提醒已保存' }
      showAlert(test ? '测试消息发送成功' : saved[config.scope], 'primary')
    }
    catch (e: any) {
      if (String(accountStore.currentAccountId || '') === config.accountId)
        showAlert(e?.response?.data?.error || '请求失败，请检查推送设置', 'danger')
    }
    finally {
      busy.value = false
    }
  }

  const handleSaveOffline = () => submitOffline(false)
  const handleTestOffline = () => submitOffline(true)

  return {
    passwordSaving,
    offlineSaving,
    offlineTesting,
    deviceProtocolLoading,
    deviceProtocolReady,
    deviceProtocolSaving,
    passwordForm,
    deviceProtocolPresetOptions,
    selectedDevicePreset,
    deviceProtocolForm,
    localOffline,
    channelOptions,
    reloginUrlModeOptions,
    currentChannelDocUrl,
    openChannelDocs,
    fillRandomDeviceMac,
    fillRandomDeviceId,
    fillRandomImei,
    applyDevicePreset,
    fetchDeviceProtocol,
    syncLocalOfflineSettings,
    handleSaveDeviceProtocol,
    handleChangePassword,
    handleSaveOffline,
    handleTestOffline,
  }
}
