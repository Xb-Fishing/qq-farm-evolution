import type { RequestPolicy } from '@/utils/request-policy'
import { defineStore } from 'pinia'
import { ref } from 'vue'
import api from '@/api'
import { useAccountStore } from '@/stores/account'
import { defaultRequestPolicy } from '@/utils/request-policy'

export interface MilkTeaSeedPolicy {
  targetSeedIds: number[]
  targetStock: number
  coinReserve: string
  coinDailyLimit: string
  ticketReserve: string
  ticketDailyLimit: string
}
export interface MilkTeaHirePolicy {
  durationId: number
  ticketDailyLimit: string
  ticketReserve: string
}

export type SellFruitScope = 'normal' | 'golden' | 'both'

export function normalizeSellFruitScope(value: unknown): SellFruitScope {
  return value === 'golden' || value === 'both' ? value : 'normal'
}

export interface AutomationConfig {
  farm?: boolean
  harvest?: boolean
  plant?: boolean
  farm_push?: boolean
  land_upgrade?: boolean
  friend?: boolean
  dog_auto_feed?: boolean
  dog_auto_supply?: boolean
  task?: boolean
  milk_tea_auto_rewards?: boolean
  milk_tea_auto_seeds?: boolean
  milk_tea_auto_work?: boolean
  milk_tea_auto_upgrade?: boolean
  milk_tea_auto_craft?: boolean
  milk_tea_auto_hire?: boolean
  milk_tea_auto_open?: boolean
  milk_tea_auto_boost?: boolean
  milk_tea_hire_policy?: MilkTeaHirePolicy
  milk_tea_work_interaction_type?: number
  milk_tea_seed_policy?: MilkTeaSeedPolicy
  sell?: boolean
  sell_fruit_scope?: SellFruitScope
  fertilizer_gift?: boolean
  gold_bean_gift?: boolean
  fertilizer_buy_organic?: boolean
  fertilizer_buy_normal?: boolean
  mystery_shop_auto_buy?: boolean
  mystery_shop_allow_gold?: boolean
  mystery_shop_allow_coupon?: boolean
  mystery_shop_allow_gold_bean?: boolean
  fertilizer?: string
  fertilizer_multi_season?: boolean
  fertilizer_land_types?: string[]
  fertilizer_smart_seconds?: number
  friend_steal?: boolean
  friend_help?: boolean
  friend_bad?: boolean
  friend_golden_bug?: boolean
  friend_help_exp_limit?: boolean
  golden_bug_clear?: boolean
  farm_clear_props?: boolean
  farm_light_fireworks?: boolean
  skip_own_weed_bug?: boolean
}

export interface IntervalsConfig {
  farm?: number
  friend?: number
  farmMin?: number
  farmMax?: number
  friendMin?: number
  friendMax?: number
  helpMin?: number
  helpMax?: number
  stealMin?: number
  stealMax?: number
  stealRediscoveryMinutes?: number | null
}

export interface FriendQuietHoursConfig {
  enabled?: boolean
  start?: string
  end?: string
  minSleepMinutes?: number
  maxSleepMinutes?: number
  wakeBeforeMinutes?: number
  watchlistWakeBeforeMinutes?: number
  pauseUntil?: string
  idleProtectionEnabled?: boolean
}

export interface KickoutReloginConfig {
  delayMinutes?: number
  validUntil?: string
  maxAttempts?: number
}

export interface OfflineConfig {
  goCqHttpBotQq: string
  goCqHttpTarget: string
  webhookTokenMode: string
  channel: string
  reloginUrlMode: string
  endpoint: string
  token: string
  title: string
  msg: string
  offlineDeleteSec: number
  smtpHost: string
  smtpPort: number
  smtpUser: string
  smtpPass: string
  senderName: string
  recipientEmail: string
  emailContent: string
}

export type ReminderScope = 'user' | 'account' | 'inherit'

export interface OfflineConfigSavePayload extends OfflineConfig {
  scope: ReminderScope
  accountId: string
  confirmed?: boolean
  confirmText?: string
}

export interface UIConfig {
  theme?: string
}

export interface AutoCodeRefreshConfig {
  enabled: boolean
  intervalMinutes: number
}

export type { RequestPolicy } from '@/utils/request-policy'

export interface SettingsState {
  requestPolicy: RequestPolicy
  plantingStrategy: string
  preferredSeedId: number
  prioritize2x2Crops: boolean
  bagSeedLandRule: { enabled: boolean, landTypes: string[], fillEmpty: boolean }
  bagSeedPriority: number[]
  bagSeedKnownIds: number[]
  bagSeedSkip: number[]
  shopWhenBagSeedsSkipped: boolean
  bagSeedFallbackStrategy: string
  autoAcceptFriendMinLevel: number
  intervals: IntervalsConfig
  friendQuietHours: FriendQuietHoursConfig
  kickoutRelogin: KickoutReloginConfig
  automation: AutomationConfig
  autoCodeRefresh: AutoCodeRefreshConfig
  ui: UIConfig
  offlineReminder: OfflineConfig
  offlineAccountReminder: OfflineConfig | null
  offlineAccountId: string
  offlineLoadedFor: string | null
  stealDelaySeconds: number
  plantOrderRandom: boolean
  plantDelaySeconds: number
  fertilizerBuyOrganicCount: number
  fertilizerBuyOrganicThresholdHours: number
  fertilizerBuyNormalCount: number
  fertilizerBuyNormalThresholdHours: number
  fertilizerBuyCheckIntervalMinutes: number
  friendBadTarget?: string
  goldenBugKeepCount: number
  goldenBugRoundLimit: number
}

export function createDefaultOfflineReminder(): OfflineConfig {
  return {
    goCqHttpBotQq: '',
    goCqHttpTarget: '',
    webhookTokenMode: 'body',
    channel: 'smtp',
    reloginUrlMode: 'none',
    endpoint: '',
    token: '',
    title: '账号下线提醒',
    msg: '账号下线',
    offlineDeleteSec: 0,
    smtpHost: '',
    smtpPort: 465,
    smtpUser: '',
    smtpPass: '',
    senderName: '',
    recipientEmail: '',
    emailContent: '',
  }
}

function createDefaultAutoCodeRefresh(): AutoCodeRefreshConfig {
  return {
    enabled: false,
    intervalMinutes: 60,
  }
}

function createDefaultKickoutRelogin(): KickoutReloginConfig {
  return {
    delayMinutes: 0,
    validUntil: '',
    maxAttempts: 0,
  }
}

function normalizeOfflineReminder(input: Partial<OfflineConfig> | null | undefined): OfflineConfig {
  return {
    ...createDefaultOfflineReminder(),
    ...(input || {}),
  }
}

export const useSettingStore = defineStore('setting', () => {
  const settings = ref<SettingsState>({
    plantingStrategy: 'max_exp',
    preferredSeedId: 0,
    prioritize2x2Crops: false,
    bagSeedLandRule: { enabled: false, landTypes: ['blue'], fillEmpty: false },
    bagSeedPriority: [],
    bagSeedKnownIds: [],
    bagSeedSkip: [],
    shopWhenBagSeedsSkipped: true,
    bagSeedFallbackStrategy: 'level',
    autoAcceptFriendMinLevel: 0,
    intervals: {},
    requestPolicy: defaultRequestPolicy(),
    friendQuietHours: { enabled: false, start: '23:00', end: '07:00', minSleepMinutes: 1, maxSleepMinutes: 120, wakeBeforeMinutes: 66, watchlistWakeBeforeMinutes: 122, pauseUntil: '', idleProtectionEnabled: false },
    kickoutRelogin: createDefaultKickoutRelogin(),
    automation: {},
    autoCodeRefresh: createDefaultAutoCodeRefresh(),
    ui: {},
    offlineReminder: createDefaultOfflineReminder(),
    offlineAccountReminder: null,
    offlineAccountId: '',
    offlineLoadedFor: null,
    stealDelaySeconds: 0,
    plantOrderRandom: false,
    plantDelaySeconds: 0,
    fertilizerBuyOrganicCount: 10,
    fertilizerBuyOrganicThresholdHours: 10,
    fertilizerBuyNormalCount: 10,
    fertilizerBuyNormalThresholdHours: 10,
    fertilizerBuyCheckIntervalMinutes: 30,
    goldenBugKeepCount: 0,
    goldenBugRoundLimit: 24,
  })
  const loading = ref(false)
  let fetchRequestId = 0

  function isCurrentAccount(accountId: string) {
    const accountStore = useAccountStore()
    const currentId = String((accountStore.currentAccountId as { value?: string })?.value ?? accountStore.currentAccountId ?? '')
    return currentId === String(accountId)
  }

  function clearSettingsState() {
    settings.value = {
      plantingStrategy: 'max_exp',
      preferredSeedId: 0,
      prioritize2x2Crops: false,
      bagSeedLandRule: { enabled: false, landTypes: ['blue'], fillEmpty: false },
      bagSeedPriority: [],
      bagSeedKnownIds: [],
      bagSeedSkip: [],
      shopWhenBagSeedsSkipped: true,
      bagSeedFallbackStrategy: 'level',
      autoAcceptFriendMinLevel: 0,
      intervals: {},
      requestPolicy: defaultRequestPolicy(),
      friendQuietHours: { enabled: false, start: '23:00', end: '07:00', minSleepMinutes: 1, maxSleepMinutes: 120, wakeBeforeMinutes: 66, watchlistWakeBeforeMinutes: 122, pauseUntil: '', idleProtectionEnabled: false },
      kickoutRelogin: createDefaultKickoutRelogin(),
      automation: {},
      autoCodeRefresh: createDefaultAutoCodeRefresh(),
      ui: {},
      offlineReminder: createDefaultOfflineReminder(),
      offlineAccountReminder: null,
      offlineAccountId: '',
      offlineLoadedFor: null,
      stealDelaySeconds: 0,
      plantOrderRandom: false,
      plantDelaySeconds: 0,
      fertilizerBuyOrganicCount: 10,
      fertilizerBuyOrganicThresholdHours: 10,
      fertilizerBuyNormalCount: 10,
      fertilizerBuyNormalThresholdHours: 10,
      fertilizerBuyCheckIntervalMinutes: 30,
      goldenBugKeepCount: 0,
      goldenBugRoundLimit: 24,
    }
    loading.value = false
  }

  async function fetchSettings(accountId: string, requireComplete = false) {
    if (!accountId)
      return
    const requestedId = String(accountId)
    const requestId = ++fetchRequestId
    loading.value = true
    try {
      const { data } = await api.get('/api/settings', {
        headers: { 'x-account-id': accountId },
      })
      if (requestId !== fetchRequestId || !isCurrentAccount(requestedId))
        return
      if (data?.ok === true && data.data && typeof data.data === 'object' && !Array.isArray(data.data)) {
        const d = data.data
        const strategy = d.plantingStrategy || d.strategy
        if (requireComplete && (typeof strategy !== 'string' || !strategy
          || !d.automation || typeof d.automation !== 'object' || Array.isArray(d.automation))) {
          return false
        }
        settings.value.plantingStrategy = d.plantingStrategy || d.strategy || 'max_exp'
        settings.value.preferredSeedId = d.preferredSeedId || d.preferredSeed || 0
        settings.value.prioritize2x2Crops = d.prioritize2x2Crops === true
        settings.value.intervals = d.intervals || {}
        settings.value.requestPolicy = { ...defaultRequestPolicy(), ...(d.requestPolicy || {}) }
        settings.value.friendQuietHours = {
          enabled: false,
          start: '23:00',
          end: '07:00',
          minSleepMinutes: 1,
          maxSleepMinutes: 120,
          wakeBeforeMinutes: 66,
          watchlistWakeBeforeMinutes: 122,
          pauseUntil: '',
          idleProtectionEnabled: false,
          ...(d.friendQuietHours || {}),
        }
        settings.value.kickoutRelogin = {
          ...createDefaultKickoutRelogin(),
          ...(d.kickoutRelogin || {}),
        }
        settings.value.automation = d.automation || {}
        settings.value.autoCodeRefresh = {
          ...createDefaultAutoCodeRefresh(),
          ...(d.autoCodeRefresh || {}),
        }
        settings.value.ui = d.ui || {}
        settings.value.autoAcceptFriendMinLevel = d.autoAcceptFriendMinLevel ?? 0
        settings.value.offlineReminder = normalizeOfflineReminder(d.offlineReminder)
        settings.value.offlineAccountId = String(d.offlineAccountId || '')
        settings.value.offlineAccountReminder = d.offlineAccountReminder && settings.value.offlineAccountId === requestedId
          ? normalizeOfflineReminder(d.offlineAccountReminder)
          : null
        settings.value.offlineLoadedFor = requestedId
        settings.value.stealDelaySeconds = d.stealDelaySeconds ?? 0
        settings.value.plantOrderRandom = d.plantOrderRandom ?? false
        settings.value.plantDelaySeconds = d.plantDelaySeconds ?? 0
        settings.value.fertilizerBuyOrganicCount = d.fertilizerBuyOrganicCount ?? 10
        settings.value.fertilizerBuyOrganicThresholdHours = d.fertilizerBuyOrganicThresholdHours ?? 10
        settings.value.fertilizerBuyNormalCount = d.fertilizerBuyNormalCount ?? 10
        settings.value.fertilizerBuyNormalThresholdHours = d.fertilizerBuyNormalThresholdHours ?? 10
        settings.value.fertilizerBuyCheckIntervalMinutes = d.fertilizerBuyCheckIntervalMinutes ?? 30
        settings.value.friendBadTarget = d.friendBadTarget === undefined ? '' : String(d.friendBadTarget)
        settings.value.goldenBugKeepCount = d.goldenBugKeepCount ?? 0
        settings.value.goldenBugRoundLimit = d.goldenBugRoundLimit ?? 24
        settings.value.bagSeedLandRule = d.bagSeedLandRule ?? { enabled: false, landTypes: ['blue'], fillEmpty: false }
        settings.value.bagSeedPriority = d.bagSeedPriority ?? []
        settings.value.bagSeedKnownIds = d.bagSeedKnownIds ?? []
        settings.value.bagSeedSkip = d.bagSeedSkip ?? []
        settings.value.shopWhenBagSeedsSkipped = d.shopWhenBagSeedsSkipped ?? true
        settings.value.bagSeedFallbackStrategy = d.bagSeedFallbackStrategy ?? 'level'
        return true
      }
      return false
    }
    finally {
      if (requestId === fetchRequestId)
        loading.value = false
    }
  }

  async function saveSettings(accountId: string, newSettings: any, isStillActive: () => boolean = () => true) {
    if (!accountId)
      return { ok: false, error: '未选择账号' }
    // Freeze the user's complete authorization at the save click. Editing the
    // form while the first request is pending must not authorize unsaved policy.
    const settingsSnapshot = JSON.parse(JSON.stringify(newSettings))
    const automationSnapshot = settingsSnapshot.automation || null
    const requestId = ++fetchRequestId
    loading.value = true
    const accountRequest = {
      headers: { 'x-account-id': accountId },
      transformRequest: [(body: unknown, headers: Record<string, string>) => {
        if (requestId !== fetchRequestId || !isCurrentAccount(accountId) || !isStillActive())
          throw Object.assign(new Error('账号或设置页面已变化，已取消尚未发送的保存'), { code: 'ERR_CANCELED' })
        headers['x-account-id'] = accountId
        headers['Content-Type'] = 'application/json'
        return JSON.stringify(body)
      }],
    }
    try {
      const settingsPayload = {
        plantingStrategy: settingsSnapshot.plantingStrategy,
        preferredSeedId: settingsSnapshot.preferredSeedId,
        prioritize2x2Crops: settingsSnapshot.prioritize2x2Crops === true,
        bagSeedLandRule: settingsSnapshot.bagSeedLandRule,
        bagSeedPriority: settingsSnapshot.bagSeedPriority,
        bagSeedKnownIds: settingsSnapshot.bagSeedKnownIds,
        bagSeedSkip: settingsSnapshot.bagSeedSkip,
        shopWhenBagSeedsSkipped: settingsSnapshot.shopWhenBagSeedsSkipped,
        bagSeedFallbackStrategy: settingsSnapshot.bagSeedFallbackStrategy,
        autoAcceptFriendMinLevel: settingsSnapshot.autoAcceptFriendMinLevel ?? 0,
        autoCodeRefresh: settingsSnapshot.autoCodeRefresh,
        requestPolicy: settingsSnapshot.requestPolicy,
        intervals: settingsSnapshot.intervals,
        friendQuietHours: settingsSnapshot.friendQuietHours,
        kickoutRelogin: settingsSnapshot.kickoutRelogin,
        stealDelaySeconds: settingsSnapshot.stealDelaySeconds ?? 0,
        plantOrderRandom: settingsSnapshot.plantOrderRandom ?? false,
        plantDelaySeconds: settingsSnapshot.plantDelaySeconds ?? 0,
        fertilizerBuyOrganicCount: settingsSnapshot.fertilizerBuyOrganicCount ?? 10,
        fertilizerBuyOrganicThresholdHours: settingsSnapshot.fertilizerBuyOrganicThresholdHours ?? 10,
        fertilizerBuyNormalCount: settingsSnapshot.fertilizerBuyNormalCount ?? 10,
        fertilizerBuyNormalThresholdHours: settingsSnapshot.fertilizerBuyNormalThresholdHours ?? 10,
        fertilizerBuyCheckIntervalMinutes: settingsSnapshot.fertilizerBuyCheckIntervalMinutes ?? 30,
        goldenBugKeepCount: settingsSnapshot.goldenBugKeepCount ?? 0,
        goldenBugRoundLimit: settingsSnapshot.goldenBugRoundLimit ?? 24,
      }

      // Each settings tab owns its fields. An older automation draft must not overwrite
      // a planting policy saved in another tab or by the default plan.
      const patch = Object.fromEntries(Object.entries(settingsPayload).filter(([key]) => settingsSnapshot[key] !== undefined))
      const settingsResult = await api.post('/api/settings/save', patch, accountRequest)

      if (settingsResult.data?.ok !== true)
        return { ok: false, error: settingsResult.data?.error || '设置保存失败' }
      if (!isCurrentAccount(accountId) || !isStillActive())
        return { ok: false, error: '账号已切换，请在原账号核对已提交设置' }

      if (automationSnapshot) {
        const automationPayload = Object.fromEntries(
          Object.entries(automationSnapshot).filter(([key]) => !key.startsWith('milk_tea_')),
        )
        if (settingsSnapshot.friendBadTarget !== undefined && automationPayload.friend_bad !== undefined) {
          automationPayload.friend_bad_control = {
            friend: automationPayload.friend === true,
            friend_bad: automationPayload.friend_bad === true,
            target: settingsSnapshot.friendBadTarget,
          }
          delete automationPayload.friend
          delete automationPayload.friend_bad
        }
        if (automationPayload.sell !== undefined && automationPayload.sell_fruit_scope !== undefined) {
          const { sell, sell_fruit_scope: scope } = automationPayload
          delete automationPayload.sell
          delete automationPayload.sell_fruit_scope
          automationPayload.sell_fruit_control = {
            sell: sell === true,
            sell_fruit_scope: normalizeSellFruitScope(scope),
          }
        }
        const automationResult = await api.post('/api/automation', automationPayload, accountRequest)
        if (automationResult.data?.ok !== true)
          return { ok: false, error: automationResult.data?.error || '自动控制保存失败' }
      }

      if (!isCurrentAccount(accountId) || !isStillActive())
        return { ok: false, error: '账号已切换，请在原账号核对已提交设置' }
      await fetchSettings(accountId)
      return { ok: true }
    }
    finally {
      if (requestId === fetchRequestId)
        loading.value = false
    }
  }

  async function fetchOfflineDefaults() {
    const requestId = ++fetchRequestId
    const { data } = await api.get('/api/settings', { headers: { 'x-account-id': '' } })
    const reminder = data?.data?.offlineReminder
    if (requestId !== fetchRequestId || !isCurrentAccount('') || data?.ok !== true
      || !reminder || typeof reminder !== 'object' || Array.isArray(reminder)) {
      return false
    }
    settings.value.offlineReminder = normalizeOfflineReminder(reminder)
    settings.value.offlineAccountId = ''
    settings.value.offlineAccountReminder = null
    settings.value.offlineLoadedFor = ''
    return true
  }

  async function saveOfflineConfig(config: OfflineConfigSavePayload, test = false) {
    const { accountId, scope } = config
    const active = () => isCurrentAccount(accountId) && settings.value.offlineLoadedFor === accountId
      && (scope === 'user' || (!!accountId && settings.value.offlineAccountId === accountId))
    if (!active())
      return { ok: false, error: '所选账号已变化，请重新选择提醒范围' }
    const payload = scope === 'inherit' ? { accountId, scope } : { ...config }
    const { data } = await api.post(`/api/settings/offline-reminder${test ? '/test' : ''}`, payload, {
      headers: { 'x-account-id': accountId },
      transformRequest: [(body: unknown, headers: Record<string, string>) => {
        if (!active())
          throw new Error('所选账号已变化，已取消发送')
        headers['x-account-id'] = accountId
        headers['Content-Type'] = 'application/json'
        return JSON.stringify(body)
      }],
    })
    if (!active())
      return { ok: false, stale: true }
    if (!data?.ok)
      return { ok: false, error: data?.error || '请求失败' }
    if (!test) {
      if (scope === 'user')
        settings.value.offlineReminder = normalizeOfflineReminder(data.data)
      else
        settings.value.offlineAccountReminder = scope === 'inherit' ? null : normalizeOfflineReminder(data.data)
    }
    return { ok: true }
  }

  async function saveAutoCodeRefresh(accountId: string, config: AutoCodeRefreshConfig) {
    if (!accountId)
      return { ok: false, error: '未选择账号' }
    loading.value = true
    try {
      const { data } = await api.post('/api/settings/auto-code-refresh', config, {
        headers: { 'x-account-id': accountId },
      })
      if (data && data.ok) {
        settings.value.autoCodeRefresh = {
          ...createDefaultAutoCodeRefresh(),
          ...(data.data?.autoCodeRefresh || config),
        }
        return { ok: true }
      }
      return { ok: false, error: data?.error || '保存失败' }
    }
    catch (e: any) {
      return { ok: false, error: e.response?.data?.error || e.message }
    }
    finally {
      loading.value = false
    }
  }

  async function runAutoCodeRefresh(accountId: string) {
    if (!accountId)
      return { ok: false, error: '未选择账号' }
    try {
      const { data } = await api.post('/api/settings/auto-code-refresh/run', {}, {
        headers: { 'x-account-id': accountId },
      })
      if (data && data.ok)
        return { ok: true }
      return { ok: false, error: data?.error || '刷新失败' }
    }
    catch (e: any) {
      return { ok: false, error: e.response?.data?.error || e.message }
    }
  }

  return {
    settings,
    loading,
    clearSettingsState,
    fetchSettings,
    saveSettings,
    saveOfflineConfig,
    fetchOfflineDefaults,
    saveAutoCodeRefresh,
    runAutoCodeRefresh,
  }
})
