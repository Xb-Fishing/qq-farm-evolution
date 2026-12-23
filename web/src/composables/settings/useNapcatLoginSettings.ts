import { ref } from 'vue'
import api from '@/api'

type AlertType = 'primary' | 'danger'

export interface NapcatLoginConfig {
  enabled: boolean
  napcatBase: string
  napcatToken: string
  packetBase: string
  packetToken: string
  gatewayEnabled: boolean
  gatewayEndpoint: string
  gatewaySignature: string
}

const EMPTY_CONFIG: NapcatLoginConfig = {
  enabled: false,
  napcatBase: '',
  napcatToken: '',
  packetBase: '',
  packetToken: '',
  gatewayEnabled: false,
  gatewayEndpoint: '',
  gatewaySignature: '',
}

function normalizeConfig(value: unknown): NapcatLoginConfig | null {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return null
  const input = value as Record<string, unknown>
  return {
    enabled: input.enabled === true,
    napcatBase: typeof input.napcatBase === 'string' ? input.napcatBase : '',
    napcatToken: typeof input.napcatToken === 'string' ? input.napcatToken : '',
    packetBase: typeof input.packetBase === 'string' ? input.packetBase : '',
    packetToken: typeof input.packetToken === 'string' ? input.packetToken : '',
    gatewayEnabled: input.gatewayEnabled === true,
    gatewayEndpoint: typeof input.gatewayEndpoint === 'string' ? input.gatewayEndpoint : '',
    gatewaySignature: typeof input.gatewaySignature === 'string' ? input.gatewaySignature : '',
  }
}

function mergeGatewayConfig(base: NapcatLoginConfig, value: unknown): NapcatLoginConfig | null {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return null
  const input = value as Record<string, unknown>
  return {
    ...base,
    gatewayEnabled: input.enabled === true,
    gatewayEndpoint: typeof input.endpoint === 'string' ? input.endpoint : '',
    gatewaySignature: typeof input.signature === 'string' ? input.signature : '',
  }
}

export function useNapcatLoginSettings(
  showAlert: (message: string, type?: AlertType) => void,
) {
  const loading = ref(false)
  const ready = ref(false)
  const saving = ref(false)
  const adminOnly = ref(false)
  const config = ref<NapcatLoginConfig>({ ...EMPTY_CONFIG })

  async function fetchConfig() {
    if (loading.value || saving.value)
      return
    loading.value = true
    ready.value = false
    try {
      const { data } = await api.get('/api/qq-login/napcat/config')
      if (data?.ok === true && data.data?.adminOnly === true) {
        adminOnly.value = true
        ready.value = true
        return
      }
      const loaded = normalizeConfig(data?.data?.config)
      if (data?.ok !== true || !loaded)
        return
      const { data: gatewayData } = await api.get('/api/qq-login/gateway/config')
      if (gatewayData?.ok === true && gatewayData.data?.adminOnly === true) {
        adminOnly.value = true
        ready.value = true
        return
      }
      const merged = mergeGatewayConfig(loaded, gatewayData?.data?.config)
      if (gatewayData?.ok !== true || !merged)
        return
      adminOnly.value = false
      config.value = merged
      ready.value = true
    }
    catch {
      ready.value = false
    }
    finally {
      loading.value = false
    }
  }

  async function saveConfig() {
    if (!ready.value || adminOnly.value || loading.value || saving.value)
      return
    saving.value = true
    try {
      const { data } = await api.post('/api/qq-login/napcat/config', {
        enabled: config.value.enabled,
        napcatBase: config.value.napcatBase,
        napcatToken: config.value.napcatToken,
        packetBase: config.value.packetBase,
        packetToken: config.value.packetToken,
      })
      const savedNapcat = normalizeConfig(data?.data?.config)
      if (data?.ok !== true || !savedNapcat) {
        showAlert(`保存失败: ${data?.error || '未知错误'}`, 'danger')
        return
      }
      const { data: gatewayData } = await api.post('/api/qq-login/gateway/config', {
        enabled: config.value.gatewayEnabled,
        endpoint: config.value.gatewayEndpoint,
        signature: config.value.gatewaySignature,
      })
      const savedGateway = mergeGatewayConfig(savedNapcat, gatewayData?.data?.config)
      if (gatewayData?.ok !== true || !savedGateway) {
        config.value = savedNapcat
        showAlert(`QQ 扫码取码配置部分保存失败: ${gatewayData?.error || '未知错误'}`, 'danger')
        return
      }
      config.value = savedGateway
      showAlert('QQ 扫码取码配置已保存', 'primary')
    }
    catch (e: any) {
      showAlert(`保存失败: ${e?.response?.data?.error || e?.message || '请求失败'}`, 'danger')
    }
    finally {
      saving.value = false
    }
  }

  return {
    loading,
    ready,
    saving,
    adminOnly,
    config,
    fetchConfig,
    saveConfig,
  }
}