<script setup lang="ts">
import type { SellFruitScope } from '@/stores/setting'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import api from '@/api'
import ConfirmModal from '@/components/ConfirmModal.vue'
import AutomationSettingsTab from '@/components/settings/AutomationSettingsTab.vue'
import StrategySettingsTab from '@/components/settings/StrategySettingsTab.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { fertilizerPurchaseIssue } from '@/utils/fertilizer-purchase'
import { defaultRequestPolicy } from '@/utils/request-policy'

interface BagSeedItem {
  seedId: number
  name: string
  count: number
  requiredLevel: number
  plantSize: number
}

const props = defineProps<{
  currentAccountId: string | number | null | undefined
  currentAccountName: string | null
  plantingStrategyOptions: { label: string, value: string }[]
  preferredSeedOptions: { label: string, value: number }[]
  bagFallbackStrategyOptions: { label: string, value: string }[]
  bagSeeds: BagSeedItem[]
  bagSeedsLoading: boolean
  bagSeedsError: string | null
  fertilizerLandTypeOptions: { label: string, value: string }[]
  fertilizerOptions: { label: string, value: string | number }[]
}>()

const emit = defineEmits<{
  draft: [dirty: boolean]
  notify: [message: string, type?: 'primary' | 'danger']
}>()

const activeSection = ref<'strategy' | 'automation'>('strategy')
const loading = ref(false)
const saving = ref(false)
const importing = ref(false)
const resetting = ref(false)
const showResetConfirm = ref(false)
const importSource = ref<{ id: string, name: string } | null>(null)
const exists = ref(false)
const enabled = ref(true)
const updatedAt = ref(0)
const savedDraft = ref('')
const loadFailed = ref(false)
const working = computed(() => loading.value || saving.value || importing.value || resetting.value)
const draft = computed(() => JSON.stringify({ enabled: enabled.value, config: buildConfig() }))
const dirty = computed(() => !!savedDraft.value && savedDraft.value !== draft.value)
watch(dirty, value => emit('draft', value))
watch(() => props.currentAccountId, () => {
  if (!importing.value)
    importSource.value = null
})
let draggedSeedId: number | null = null
let disposed = false
onBeforeUnmount(() => {
  disposed = true
})

const strategySettings = ref(createStrategySettings())
const automationSettings = ref(createAutomationSettings())
const includeKickoutRelogin = ref(false)
const autoCodeRefresh = ref({ enabled: false, intervalMinutes: 60 })

function createStrategySettings() {
  return {
    plantingStrategy: 'max_exp',
    preferredSeedId: 0,
    prioritize2x2Crops: false,
    bagSeedLandRule: { enabled: false, landTypes: ['blue'], fillEmpty: false },
    bagSeedPriority: [] as number[],
    bagSeedSkip: [] as number[],
    shopWhenBagSeedsSkipped: true,
    bagSeedFallbackStrategy: 'level',
    stealDelaySeconds: 1,
    plantOrderRandom: true,
    plantDelaySeconds: 2,
    intervals: { farmMin: 8, farmMax: 12, helpMin: 30, helpMax: 35, stealMin: 25, stealMax: 30 },
    requestPolicy: defaultRequestPolicy(),
    friendQuietHours: { enabled: false, start: '23:00', end: '07:00', minSleepMinutes: 1, maxSleepMinutes: 120, wakeBeforeMinutes: 66, watchlistWakeBeforeMinutes: 122, pauseUntil: '', idleProtectionEnabled: false },
  }
}

function createAutomationSettings() {
  return {
    automation: {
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
      farm_clear_props: false,
      farm_light_fireworks: false,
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
      fertilizer_land_types: ['purple', 'gold', 'black', 'red', 'normal'],
      fertilizer_smart_seconds: 300,
    },
    autoAcceptFriendMinLevel: 0,
    kickoutRelogin: { delayMinutes: 0, validUntil: '', maxAttempts: 0 },
    fertilizerBuyOrganicCount: 1,
    fertilizerBuyOrganicThresholdHours: 10,
    fertilizerBuyNormalCount: 1,
    fertilizerBuyNormalThresholdHours: 10,
    fertilizerBuyCheckIntervalMinutes: 60,
    goldenBugKeepCount: 0,
    goldenBugRoundLimit: 24,
  }
}

function applyPlan(data: any) {
  const { kickoutRelogin, ...config } = data?.config || {}
  exists.value = data?.exists === true
  includeKickoutRelogin.value = exists.value && !!kickoutRelogin
  enabled.value = data?.enabled !== false
  updatedAt.value = Number(data?.updatedAt) || 0
  strategySettings.value = {
    ...createStrategySettings(),
    ...config,
    requestPolicy: { ...createStrategySettings().requestPolicy, ...(config.requestPolicy || {}) },
    intervals: { ...createStrategySettings().intervals, ...(config.intervals || {}) },
    friendQuietHours: { ...createStrategySettings().friendQuietHours, ...(config.friendQuietHours || {}) },
    bagSeedLandRule: { ...createStrategySettings().bagSeedLandRule, ...(config.bagSeedLandRule || {}) },
    bagSeedPriority: Array.isArray(config.bagSeedPriority) ? [...config.bagSeedPriority] : [],
    bagSeedSkip: Array.isArray(config.bagSeedSkip) ? [...config.bagSeedSkip] : [],
  }
  const automationDefaults = createAutomationSettings()
  const sellFruitScope = config.automation?.sell_fruit_scope
  automationSettings.value = {
    ...automationDefaults,
    ...config,
    automation: {
      ...automationDefaults.automation,
      ...(config.automation || {}),
      sell_fruit_scope: sellFruitScope === 'golden' || sellFruitScope === 'both' ? sellFruitScope : 'normal',
    },
    kickoutRelogin: { ...automationDefaults.kickoutRelogin, ...kickoutRelogin },
  }
  autoCodeRefresh.value = {
    enabled: config.autoCodeRefresh?.enabled === true,
    intervalMinutes: Number(config.autoCodeRefresh?.intervalMinutes) || 60,
  }
  savedDraft.value = draft.value
}

const sortedBagSeeds = computed(() => {
  const byId = new Map(props.bagSeeds.map(seed => [seed.seedId, seed]))
  return strategySettings.value.bagSeedPriority
    .map(id => byId.get(id) ?? (strategySettings.value.bagSeedLandRule.enabled
      ? { seedId: id, name: `种子 #${id}`, count: 0, requiredLevel: 0, plantSize: 0 }
      : undefined))
    .filter((seed): seed is BagSeedItem => !!seed)
})

// 背包中存在、但默认方案优先列表没有的种子：全量可见，可一键加入。
const unplannedBagSeeds = computed(() => {
  const planned = new Set(strategySettings.value.bagSeedPriority.map(id => Number(id)))
  return props.bagSeeds
    .filter(seed => seed.seedId > 0 && !planned.has(seed.seedId))
    .sort((a, b) => (a.requiredLevel - b.requiredLevel) || (a.seedId - b.seedId))
})

function addBagSeedToPriority(seedId: number) {
  if (seedId > 0 && !strategySettings.value.bagSeedPriority.includes(seedId))
    strategySettings.value.bagSeedPriority = [...strategySettings.value.bagSeedPriority, seedId]
}

function addAllBagSeedsToPriority() {
  const currentIds = props.bagSeeds.map(seed => seed.seedId).filter(seedId => seedId > 0)
  strategySettings.value.bagSeedPriority = [...new Set([...strategySettings.value.bagSeedPriority, ...currentIds])]
}

const strategyPreviewLabel = computed(() => {
  const { plantingStrategy, bagSeedFallbackStrategy, preferredSeedId } = strategySettings.value
  if (plantingStrategy === 'bag_priority') {
    if (bagSeedFallbackStrategy === 'preferred')
      return props.preferredSeedOptions.find(seed => seed.value === preferredSeedId)?.label || '未选择优先种子'
    return props.bagFallbackStrategyOptions.find(item => item.value === bagSeedFallbackStrategy)?.label || '按账号可用种子选择'
  }
  const option = props.plantingStrategyOptions.find(item => item.value === plantingStrategy)
  return option?.label || '默认策略'
})

const updatedAtLabel = computed(() => {
  if (!updatedAt.value)
    return '尚未保存'
  return new Date(updatedAt.value).toLocaleString('zh-CN', { hour12: false })
})

function buildConfig() {
  const automationKeys = Object.keys(createAutomationSettings()) as (keyof ReturnType<typeof createAutomationSettings>)[]
  return {
    ...strategySettings.value,
    // Both drafts contain the loaded config; only automation fields may override current strategy edits.
    ...Object.fromEntries(automationKeys
      .filter(key => key !== 'kickoutRelogin' || includeKickoutRelogin.value)
      .map(key => [key, automationSettings.value[key]])),
    autoCodeRefresh: autoCodeRefresh.value,
  }
}

async function fetchPlan() {
  if (working.value)
    return
  loading.value = true
  loadFailed.value = false
  try {
    const { data } = await api.get('/api/settings/default-plan')
    if (disposed)
      return
    if (!data?.ok || !data.data?.config)
      throw new Error(data?.error || '默认方案状态未取得')
    applyPlan(data.data)
  }
  catch (error: any) {
    loadFailed.value = true
    if (!disposed)
      emit('notify', error.response?.data?.error || error.message || '默认方案加载失败', 'danger')
  }
  finally {
    loading.value = false
  }
}

async function savePlan() {
  if (working.value || !savedDraft.value || loadFailed.value)
    return
  const issue = fertilizerPurchaseIssue(automationSettings.value)
  if (issue) {
    activeSection.value = 'automation'
    emit('notify', issue.message, 'danger')
    return
  }
  const submitted = draft.value
  saving.value = true
  try {
    const { data } = await api.put('/api/settings/default-plan', JSON.parse(submitted))
    if (disposed)
      return
    if (!data?.ok || !data.data?.config)
      throw new Error(data?.error || '未收到完整的方案，请重新读取')
    if (draft.value !== submitted) {
      // The owner kept editing during this request. Only acknowledge the submitted version.
      savedDraft.value = submitted
      exists.value = data.data.exists === true
      updatedAt.value = Number(data.data.updatedAt) || 0
      emit('notify', '已保存提交时的方案，新修改还未保存')
      return
    }
    applyPlan(data.data)
    emit('notify', '默认方案已保存')
  }
  catch (error: any) {
    if (!disposed)
      emit('notify', error.response?.data?.error || error.message || '默认方案保存失败', 'danger')
  }
  finally {
    saving.value = false
  }
}

function reviewImport() {
  if (!working.value && !loadFailed.value && props.currentAccountId) {
    importSource.value = {
      id: String(props.currentAccountId),
      name: props.currentAccountName || '当前账号',
    }
  }
}

async function importCurrentAccount() {
  const source = importSource.value
  if (working.value || !source || source.id !== String(props.currentAccountId))
    return
  importing.value = true
  try {
    const { data } = await api.post('/api/settings/default-plan/import', {}, {
      headers: { 'x-account-id': source.id },
    })
    if (disposed)
      return
    if (!data?.ok || !data.data?.config)
      throw new Error(data?.error || '未收到完整的导入结果')
    applyPlan(data.data)
    importSource.value = null
    emit('notify', `已从 ${source.name} 导入默认方案`)
  }
  catch (error: any) {
    if (!disposed)
      emit('notify', error.response?.data?.error || error.message || '导入默认方案失败', 'danger')
  }
  finally {
    importing.value = false
    if (source.id !== String(props.currentAccountId))
      importSource.value = null
  }
}

async function resetPlan() {
  if (working.value || !showResetConfirm.value)
    return
  resetting.value = true
  try {
    const { data } = await api.post('/api/settings/default-plan/reset')
    if (disposed)
      return
    if (!data?.ok || !data.data?.config)
      throw new Error(data?.error || '未收到完整的恢复结果')
    applyPlan(data.data)
    showResetConfirm.value = false
    emit('notify', '默认方案已恢复为系统默认')
  }
  catch (error: any) {
    if (!disposed)
      emit('notify', error.response?.data?.error || error.message || '恢复系统默认失败', 'danger')
  }
  finally {
    resetting.value = false
  }
}

function resetBagSeedPriority() {
  strategySettings.value.bagSeedPriority = props.bagSeeds.map(seed => seed.seedId)
}

function placeBagSeed(seedId: number, targetId: number) {
  const list = strategySettings.value.bagSeedPriority
  const from = list.indexOf(seedId)
  const to = list.indexOf(targetId)
  if (from < 0 || to < 0 || from === to)
    return
  list.splice(from, 1)
  list.splice(to, 0, seedId)
}

function moveBagSeed(seedId: number, direction: -1 | 1 | 'first') {
  const visible = sortedBagSeeds.value
  const index = visible.findIndex(seed => seed.seedId === seedId)
  const target = direction === 'first' ? visible[0] : visible[index + direction]
  if (index >= 0 && target)
    placeBagSeed(seedId, target.seedId)
}

function removeBagSeedPriority(seedId: number) {
  strategySettings.value.bagSeedPriority = strategySettings.value.bagSeedPriority.filter(id => id !== seedId)
}

function startBagSeedDrag(seedId: number, event: DragEvent) {
  draggedSeedId = seedId
  event.currentTarget?.addEventListener('dragend', () => {
    draggedSeedId = null
  }, { once: true })
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', String(seedId))
  }
}

function dragOverBagSeed(_seedId: number, event: DragEvent) {
  if (draggedSeedId)
    event.preventDefault()
}

function dropBagSeed(seedId: number) {
  const source = draggedSeedId
  draggedSeedId = null
  if (source)
    placeBagSeed(source, seedId)
}

onMounted(fetchPlan)
</script>

<template>
  <div class="auto-surface auto-stack plan-editor">
    <section class="auto-block auto-stack" aria-label="默认方案概览">
      <div class="auto-row">
        <div>
          <h3 class="auto-title">
            <span class="auto-icon"><span class="i-carbon-document" aria-hidden="true" /></span>
            默认方案
            <span v-if="dirty" class="auto-pending">未保存</span>
          </h3>
          <p class="auto-muted mt-2">
            {{ loading ? '读取中…' : loadFailed ? '默认方案读取失败' : exists ? `上次保存于 ${updatedAtLabel}` : '尚未保存默认方案' }}
          </p>
        </div>
        <BaseSwitch v-if="!loading && !loadFailed" v-model="enabled" class="plan-enabled" label="新账号自动应用" :disabled="importing || resetting" />
      </div>
      <div class="auto-row">
        <p class="auto-muted min-w-0 flex-1 basis-52">
          {{ loadFailed ? '请重新读取已保存的配置后再编辑。' : '策略和自动控制一起保存，已有账号的设置保持不变。' }}
        </p>
        <button v-if="loadFailed" type="button" class="auto-button" @click="fetchPlan">
          重新读取
        </button>
        <div v-else class="plan-actions">
          <button
            type="button" class="auto-button" :disabled="working || !currentAccountId"
            :title="currentAccountId ? `从 ${currentAccountName || '当前账号'} 导入` : '请先选择账号'" @click="reviewImport"
          >
            <span class="i-carbon-document-import" aria-hidden="true" />从当前账号导入
          </button>
          <button type="button" class="auto-button" :disabled="working" @click="showResetConfirm = true">
            <span class="i-carbon-reset" aria-hidden="true" />恢复系统默认
          </button>
        </div>
      </div>
    </section>

    <div v-if="!loadFailed" class="plan-pages" role="group" aria-label="默认方案设置类别">
      <button type="button" data-testid="default-plan-strategy-section" :aria-pressed="activeSection === 'strategy'" @click="activeSection = 'strategy'">
        <span class="i-carbon-sprout" aria-hidden="true" />策略设置
      </button>
      <button type="button" data-testid="default-plan-automation-section" :aria-pressed="activeSection === 'automation'" @click="activeSection = 'automation'">
        <span class="i-carbon-toggle-on" aria-hidden="true" />自动控制
      </button>
    </div>

    <div v-if="loading" class="py-10 text-center text-gray-500">
      <span class="i-svg-spinners-ring-resize mb-2 inline-block text-2xl" />
      <div>加载中...</div>
    </div>

    <StrategySettingsTab
      v-else-if="!loadFailed && activeSection === 'strategy'"
      v-model:settings="strategySettings"
      current-account-id="default-plan"
      :current-account-name="null"
      :loading="false"
      :saving="saving || importing || resetting"
      :dirty="dirty"
      template-mode
      title="默认策略"
      save-label="保存默认方案"
      :planting-strategy-options="plantingStrategyOptions"
      :preferred-seed-options="preferredSeedOptions"
      :bag-fallback-strategy-options="bagFallbackStrategyOptions"
      :strategy-preview-label="strategyPreviewLabel"
      :bag-seeds="bagSeeds"
      :sorted-bag-seeds="sortedBagSeeds"
      :unplanned-bag-seeds="unplannedBagSeeds"
      :bag-seeds-loading="bagSeedsLoading"
      :bag-seeds-error="bagSeedsError"
      @reset-bag-seed-priority="resetBagSeedPriority"
      @move-bag-seed="moveBagSeed"
      @remove-bag-seed="removeBagSeedPriority"
      @add-bag-seed="addBagSeedToPriority"
      @add-all-bag-seeds="addAllBagSeedsToPriority"
      @start-bag-seed-drag="startBagSeedDrag"
      @drag-over-bag-seed="dragOverBagSeed"
      @drop-bag-seed="dropBagSeed"
      @save="savePlan"
    />

    <AutomationSettingsTab
      v-else-if="!loadFailed"
      v-model:settings="automationSettings"
      v-model:include-kickout-relogin="includeKickoutRelogin"
      v-model:auto-code-refresh="autoCodeRefresh"
      current-account-id="default-plan"
      :current-account-name="null"
      :loading="false"
      :saving="saving || importing || resetting"
      :dirty="dirty"
      :auto-code-refreshing="false"
      :show-run-auto-code-refresh="false"
      :template-mode="true"
      title="默认自动控制"
      save-label="保存默认方案"
      :fertilizer-land-type-options="fertilizerLandTypeOptions"
      :fertilizer-options="fertilizerOptions"
      @save="savePlan"
    />

    <ConfirmModal
      :show="!!importSource"
      :loading="importing"
      title="从当前账号导入"
      :message="`将用「${importSource?.name || '当前账号'}」的设置覆盖默认方案并立即保存。${dirty ? '未保存的修改会被替换。' : ''}`"
      confirm-text="确认导入"
      @close="!importing && (importSource = null)"
      @cancel="!importing && (importSource = null)"
      @confirm="importCurrentAccount"
    />
    <ConfirmModal
      :show="showResetConfirm"
      :loading="resetting"
      title="恢复系统默认"
      message="确定要用系统默认设置覆盖当前默认方案吗？"
      confirm-text="确认恢复"
      @close="!resetting && (showResetConfirm = false)"
      @cancel="!resetting && (showResetConfirm = false)"
      @confirm="resetPlan"
    />
  </div>
</template>

<style scoped>
.plan-editor .plan-enabled.control-switch {
  width: auto;
}
.plan-actions,
.plan-pages {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
}
.plan-pages {
  background: var(--surface-1);
  border: 1px solid var(--surface-border);
  border-radius: 0.9rem;
  padding: 0.25rem;
  align-self: start;
  max-width: 100%;
}
.plan-pages button {
  flex: 1;
  min-height: 2.75rem;
  padding: 0.5rem clamp(0.55rem, 2vw, 1rem);
  border-radius: 0.7rem;
  font-size: 0.875rem;
  font-weight: 600;
  color: var(--auto-muted);
  display: inline-flex;
  justify-content: center;
  align-items: center;
  gap: 0.5rem;
  white-space: nowrap;
}
.plan-pages button[aria-pressed='true'] {
  background: var(--auto-tint);
  color: var(--auto-accent);
}
@media (max-width: 32rem) {
  .plan-pages,
  .plan-actions {
    width: 100%;
  }
  .plan-actions .auto-button {
    padding-inline: 0.4rem;
    flex: 1 0 auto;
  }
  .plan-editor .plan-enabled.control-switch {
    width: 100%;
  }
}
@media (max-width: 25rem) {
  .plan-actions .auto-button > span {
    display: none;
  }
  .plan-actions .auto-button {
    font-size: 0.8rem;
  }
}
</style>
