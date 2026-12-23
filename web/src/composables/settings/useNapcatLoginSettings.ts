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
    napcatToken: '',
    packetBase: typeof input.packetBase === 'string' ? input.packetBase : '',
    packetToken: '',
    gatewayEnabled: input.gatewayEnabled === true,
    gatewayEndpoint: typeof input.gatewayEndpoint === 'string' ? input.gatewayEndpoint : '',
    gatewaySignature: '',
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
    gatewaySignature: '',
  }
}

export function useNapcatLoginSettings(
  showAlert: (message: string, type?: AlertType) => void,
) {
  let previous = { ...EMPTY_CONFIG }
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
      previous = { ...merged }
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
      const next = { ...config.value }
      const fields = ['enabled', 'napcatBase', 'napcatToken', 'packetBase', 'packetToken'] as const
      if (fields.some(key => next[key] !== previous[key])) {
        const { data } = await api.post('/api/qq-login/napcat/config', Object.fromEntries(fields.map(key => [key, next[key]])))
        const saved = normalizeConfig(data?.data?.config)
        if (data?.ok !== true || !saved)
          throw new Error(data?.error || '无法保存 NapCat 设置')
        for (const key of fields) {
          Object.assign(previous, { [key]: saved[key] })
          Object.assign(config.value, { [key]: saved[key] })
        }
      }
      // An untouched gateway must keep using its environment configuration.
      if (next.gatewayEnabled !== previous.gatewayEnabled || next.gatewayEndpoint !== previous.gatewayEndpoint || next.gatewaySignature) {
        const { data } = await api.post('/api/qq-login/gateway/config', {
          enabled: next.gatewayEnabled,
          endpoint: next.gatewayEndpoint,
          signature: next.gatewaySignature,
        })
        const saved = mergeGatewayConfig(config.value, data?.data?.config)
        if (data?.ok !== true || !saved)
          throw new Error(data?.error || '无法保存授权网关设置')
        previous = { ...saved }
        config.value = saved
      }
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
