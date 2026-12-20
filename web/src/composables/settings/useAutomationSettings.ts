import type { Ref } from 'vue'
import type { SellFruitScope } from '@/stores/setting'
import { storeToRefs } from 'pinia'
import { onBeforeUnmount, ref, watch } from 'vue'
import api from '@/api'
import { normalizeSellFruitScope, useSettingStore } from '@/stores/setting'

type AlertType = 'primary' | 'danger'

const defaultFertilizerLandTypes = ['purple', 'gold', 'black', 'red', 'normal']
const allFertilizerLandTypes = ['blue', ...defaultFertilizerLandTypes]

const defaultAutomation = {
  farm: false,
  harvest: false,
  plant: false,
  task: false,
  dog_auto_feed: false,
  dog_auto_supply: false,
  milk_tea_auto_rewards: false,
  milk_tea_auto_seeds: false,
  milk_tea_auto_work: false,
  milk_tea_auto_upgrade: false,
  milk_tea_auto_craft: false,
  milk_tea_auto_hire: false,
  milk_tea_auto_open: false,
  milk_tea_auto_boost: false,
  milk_tea_hire_policy: { durationId: 1, ticketDailyLimit: '480', ticketReserve: '8000' },
  milk_tea_work_interaction_type: 1,
  milk_tea_seed_policy: {
    targetSeedIds: [] as number[],
    targetStock: 24,
    coinReserve: '1000000',
    coinDailyLimit: '240000',
    ticketReserve: '8000',
    ticketDailyLimit: '0',
  },
  sell: false,
  sell_fruit_scope: 'normal' as SellFruitScope,
  friend: false,
  farm_push: false,
  land_upgrade: false,
  friend_steal: false,
  friend_help: false,
  friend_bad: false,
  friend_golden_bug: false,
  friend_help_exp_limit: false,
  golden_bug_clear: true,
  fertilizer_gift: false,
  gold_bean_gift: false,
  fertilizer_buy_organic: false,
  fertilizer_buy_normal: false,
  mystery_shop_auto_buy: false,
  mystery_shop_allow_gold: true,
  mystery_shop_allow_coupon: false,
  mystery_shop_allow_gold_bean: false,
  fertilizer: 'none',
  skip_own_weed_bug: false,
  fertilizer_multi_season: false,
  fertilizer_land_types: [...defaultFertilizerLandTypes],
  fertilizer_smart_seconds: 300,
}

export function useAutomationSettings({
  currentAccountId,
  showAlert,
}: {
  currentAccountId: Ref<string | number | null | undefined>
  showAlert: (message: string, type?: AlertType) => void
}) {
  const settingStore = useSettingStore()
  const { settings } = storeToRefs(settingStore)

  const localAutomationSettings = ref({
    automation: {
      ...defaultAutomation,
      fertilizer_land_types: [...defaultFertilizerLandTypes],
      fertilizer: 'normal',
    },
    autoAcceptFriendMinLevel: 0,
    kickoutRelogin: { delayMinutes: 0, validUntil: '', maxAttempts: 0 },
    fertilizerBuyOrganicCount: 10,
    fertilizerBuyOrganicThresholdHours: 10,
    fertilizerBuyNormalCount: 10,
    fertilizerBuyNormalThresholdHours: 10,
    fertilizerBuyCheckIntervalMinutes: 30,
    friendBadTarget: undefined as string | undefined,
    goldenBugKeepCount: 0,
    goldenBugRoundLimit: 24,
  })

  const localAutoCodeRefresh = ref({
    enabled: false,
    intervalMinutes: 60,
  })

  let saveEpoch = 0
  let disposed = false
  onBeforeUnmount(() => {
    disposed = true
    saveEpoch++
  })
  const automationSaving = ref(false)
  watch(() => String(currentAccountId.value ?? ''), () => {
    saveEpoch++
    automationSaving.value = false
    localAutomationSettings.value.friendBadTarget = undefined
  }, { flush: 'sync' })
  const autoCodeRefreshing = ref(false)

  const fertilizerLandTypeOptions = [
    { label: '蓝晶土地', value: 'blue' },
    { label: '紫土地', value: 'purple' },
    { label: '金土地', value: 'gold' },
    { label: '黑土地', value: 'black' },
    { label: '红土地', value: 'red' },
    { label: '普通土地', value: 'normal' },
  ]

  const fertilizerOptions = [
    { label: '普通 + 有机', value: 'both' },
    { label: '普通 + 快成熟有机', value: 'smart' },
    { label: '快成熟有机', value: 'smart_only' },
    { label: '快成熟普通', value: 'smart_normal' },
    { label: '最终阶段普通肥', value: 'final_normal' },
    { label: '最终阶段有机肥', value: 'final_organic' },
    { label: '仅普通化肥', value: 'normal' },
    { label: '仅有机化肥', value: 'organic' },
    { label: '不施肥', value: 'none' },
  ]

  function normalizeFertilizerLandTypes(input: unknown) {
    const source = Array.isArray(input) ? input : defaultFertilizerLandTypes
    const normalized: string[] = []
    for (const item of source) {
      const value = String(item || '').trim().toLowerCase()
      if (!allFertilizerLandTypes.includes(value))
        continue
      if (normalized.includes(value))
        continue
      normalized.push(value)
    }
    return normalized
  }

  function syncLocalAutomationSettings() {
    if (settings.value) {
      localAutomationSettings.value.automation = settings.value.automation
        ? {
            ...defaultAutomation,
            ...settings.value.automation,
          }
        : { ...defaultAutomation }

      localAutomationSettings.value.automation.sell_fruit_scope = normalizeSellFruitScope(settings.value.automation?.sell_fruit_scope)
      localAutomationSettings.value.automation.fertilizer_land_types = normalizeFertilizerLandTypes(localAutomationSettings.value.automation.fertilizer_land_types)
      // 奶茶自主动作策略深拷贝兜底：旧配置无该对象时补推荐默认值
      const policyDefaults = defaultAutomation.milk_tea_seed_policy
      const loadedPolicy: Partial<typeof policyDefaults> = settings.value.automation?.milk_tea_seed_policy || {}
      localAutomationSettings.value.automation.milk_tea_seed_policy = {
        targetSeedIds: [...(loadedPolicy.targetSeedIds || [])],
        targetStock: loadedPolicy.targetStock ?? policyDefaults.targetStock,
        coinReserve: loadedPolicy.coinReserve ?? policyDefaults.coinReserve,
        coinDailyLimit: loadedPolicy.coinDailyLimit ?? policyDefaults.coinDailyLimit,
        ticketReserve: loadedPolicy.ticketReserve ?? policyDefaults.ticketReserve,
        ticketDailyLimit: loadedPolicy.ticketDailyLimit ?? policyDefaults.ticketDailyLimit,
      }
      localAutomationSettings.value.automation.milk_tea_hire_policy = {
        ...defaultAutomation.milk_tea_hire_policy,
        ...settings.value.automation?.milk_tea_hire_policy,
      }
      if (localAutomationSettings.value.automation.fertilizer_smart_seconds === undefined) {
        localAutomationSettings.value.automation.fertilizer_smart_seconds = 300
      }
      localAutomationSettings.value.autoAcceptFriendMinLevel = settings.value.autoAcceptFriendMinLevel ?? 0
      localAutomationSettings.value.kickoutRelogin = {
        delayMinutes: 0,
        validUntil: '',
        maxAttempts: 0,
        ...(settings.value.kickoutRelogin || {}),
      }
      localAutomationSettings.value.fertilizerBuyOrganicCount = settings.value.fertilizerBuyOrganicCount ?? 10
      localAutomationSettings.value.fertilizerBuyOrganicThresholdHours = settings.value.fertilizerBuyOrganicThresholdHours ?? 10
      localAutomationSettings.value.fertilizerBuyNormalCount = settings.value.fertilizerBuyNormalCount ?? 10
      localAutomationSettings.value.fertilizerBuyNormalThresholdHours = settings.value.fertilizerBuyNormalThresholdHours ?? 10
      localAutomationSettings.value.fertilizerBuyCheckIntervalMinutes = settings.value.fertilizerBuyCheckIntervalMinutes ?? 30
      localAutomationSettings.value.friendBadTarget = settings.value.friendBadTarget
      localAutomationSettings.value.goldenBugKeepCount = settings.value.goldenBugKeepCount ?? 0
      localAutomationSettings.value.goldenBugRoundLimit = settings.value.goldenBugRoundLimit ?? 24
      localAutoCodeRefresh.value = {
        enabled: settings.value.autoCodeRefresh?.enabled === true,
        intervalMinutes: normalizeAutoCodeRefreshInterval(settings.value.autoCodeRefresh?.intervalMinutes),
      }
    }
  }

  function normalizeAutoCodeRefreshInterval(value: unknown) {
    const minutes = Number(value)
    if (!Number.isFinite(minutes))
      return 60
    return Math.max(1, Math.min(1440, Math.round(minutes)))
  }

  async function saveAutomationSettings() {
    if (automationSaving.value)
      return
    if (!currentAccountId.value)
      return
    const target = localAutomationSettings.value.friendBadTarget
    if (target === undefined)
      return showAlert('未读到当前账号的自动控制，请重新加载', 'danger')
    if (target && (!Number.isSafeInteger(Number(target)) || Number(target) <= 0 || String(Number(target)) !== target))
      return showAlert('请选择一位好友，或切回自动选择', 'danger')
    const accountId = String(currentAccountId.value)
    const epoch = ++saveEpoch
    const active = () => !disposed && epoch === saveEpoch && String(currentAccountId.value) === accountId
    automationSaving.value = true
    try {
      localAutoCodeRefresh.value.intervalMinutes = normalizeAutoCodeRefreshInterval(localAutoCodeRefresh.value.intervalMinutes)
      const automationSettings = {
        automation: localAutomationSettings.value.automation,
        autoCodeRefresh: localAutoCodeRefresh.value,
        autoAcceptFriendMinLevel: localAutomationSettings.value.autoAcceptFriendMinLevel,
        kickoutRelogin: localAutomationSettings.value.kickoutRelogin,
        fertilizerBuyOrganicCount: localAutomationSettings.value.fertilizerBuyOrganicCount,
        fertilizerBuyOrganicThresholdHours: localAutomationSettings.value.fertilizerBuyOrganicThresholdHours,
        fertilizerBuyNormalCount: localAutomationSettings.value.fertilizerBuyNormalCount,
        fertilizerBuyNormalThresholdHours: localAutomationSettings.value.fertilizerBuyNormalThresholdHours,
        fertilizerBuyCheckIntervalMinutes: localAutomationSettings.value.fertilizerBuyCheckIntervalMinutes,
        friendBadTarget: target,
        goldenBugKeepCount: localAutomationSettings.value.goldenBugKeepCount,
        goldenBugRoundLimit: localAutomationSettings.value.goldenBugRoundLimit,
      }
      const res = await settingStore.saveSettings(accountId, automationSettings, active)
      if (!active())
        return
      if (res.ok) {
        showAlert('自动控制设置已保存', 'primary')

        // 如果启用了自动购买化肥，立即检测并购买
        if (localAutomationSettings.value.automation.fertilizer_buy_organic || localAutomationSettings.value.automation.fertilizer_buy_normal) {
          try {
            const buyRes = await api.post('/api/fertilizer/check-and-buy', {
              buyOrganic: localAutomationSettings.value.automation.fertilizer_buy_organic,
              buyNormal: localAutomationSettings.value.automation.fertilizer_buy_normal,
              organicCount: localAutomationSettings.value.fertilizerBuyOrganicCount,
              organicThresholdHours: localAutomationSettings.value.fertilizerBuyOrganicThresholdHours,
              normalCount: localAutomationSettings.value.fertilizerBuyNormalCount,
              normalThresholdHours: localAutomationSettings.value.fertilizerBuyNormalThresholdHours,
            }, {
              headers: { 'x-account-id': accountId },
            })
            if (buyRes.data?.ok) {
              const totalBought = (buyRes.data.organicBought || 0) + (buyRes.data.normalBought || 0)
              if (totalBought > 0) {
                showAlert(`已自动购买 ${totalBought} 个化肥`, 'primary')
              }
            }
          }
          catch (e) {
            console.error('检测购买化肥失败', e)
          }
        }
      }
      else {
        showAlert(`保存失败: ${res.error}`, 'danger')
      }
    }
    catch (error: any) {
      if (active())
        showAlert(error?.response?.data?.error || error?.message || '自动控制保存失败', 'danger')
    }
    finally {
      if (active())
        automationSaving.value = false
    }
  }

  async function runAutoCodeRefreshNow() {
    if (!currentAccountId.value)
      return
    const accountId = String(currentAccountId.value)
    autoCodeRefreshing.value = true
    try {
      const res = await settingStore.runAutoCodeRefresh(accountId)
      if (res.ok)
        showAlert('已手动触发换 Code，账号将重连；在线时无需使用此按钮', 'primary')
      else
        showAlert(`刷新失败: ${res.error}`, 'danger')
    }
    finally {
      autoCodeRefreshing.value = false
    }
  }

  return {
    localAutomationSettings,
    localAutoCodeRefresh,
    automationSaving,
    autoCodeRefreshing,
    fertilizerLandTypeOptions,
    fertilizerOptions,
    syncLocalAutomationSettings,
    saveAutomationSettings,
    runAutoCodeRefreshNow,
  }
}
