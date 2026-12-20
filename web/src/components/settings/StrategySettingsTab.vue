<script setup lang="ts">
import { computed, ref } from 'vue'
import BagSeedPriorityPanel from '@/components/settings/BagSeedPriorityPanel.vue'
import StrategyTimingPanel from '@/components/settings/StrategyTimingPanel.vue'
import AutomationSections from '@/components/ui/AutomationSections.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseSelect from '@/components/ui/BaseSelect.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'

interface SelectOption<T = string | number> {
  label: string
  value: T
  disabled?: boolean
}

interface BagSeedItem {
  seedId: number
  name: string
  count: number
  requiredLevel: number
  plantSize: number
}

interface StrategySettings {
  requestPolicy?: import('@/stores/setting').RequestPolicy
  plantingStrategy: string
  preferredSeedId: number
  prioritize2x2Crops: boolean
  bagSeedLandRule: { enabled: boolean, landTypes: string[], fillEmpty: boolean }
  bagSeedPriority: number[]
  bagSeedSkip: number[]
  shopWhenBagSeedsSkipped: boolean
  bagSeedFallbackStrategy: string
  stealDelaySeconds: number
  plantOrderRandom: boolean
  plantDelaySeconds: number
  intervals: {
    farmMin: number
    farmMax: number
    helpMin: number
    helpMax: number
    stealMin: number
    stealMax: number
  }
  friendQuietHours: {
    enabled: boolean
    start: string
    end: string
    minSleepMinutes: number
    maxSleepMinutes: number
    wakeBeforeMinutes: number
    watchlistWakeBeforeMinutes: number
    pauseUntil: string
    idleProtectionEnabled: boolean
  }
}

withDefaults(defineProps<{
  currentAccountName: string | null
  currentAccountId: string | number | null | undefined
  loading: boolean
  templateMode?: boolean
  dirty?: boolean
  autoSeedOrder?: boolean
  saving: boolean
  plantingStrategyOptions: SelectOption[]
  preferredSeedOptions: SelectOption<number>[]
  bagFallbackStrategyOptions: SelectOption[]
  strategyPreviewLabel: string | null
  bagSeeds: BagSeedItem[]
  sortedBagSeeds: BagSeedItem[]
  unplannedBagSeeds: BagSeedItem[]
  bagSeedsLoading: boolean
  bagSeedsError: string | null
  title?: string
  saveLabel?: string
}>(), {
  title: '策略设置',
  saveLabel: '保存策略设置',
})

const emit = defineEmits<{
  resetBagSeedPriority: []
  moveBagSeed: [seedId: number, direction: -1 | 1 | 'first']
  removeBagSeed: [seedId: number]
  addBagSeed: [seedId: number]
  addAllBagSeeds: []
  startBagSeedDrag: [seedId: number, event: DragEvent]
  dragOverBagSeed: [seedId: number, event: DragEvent]
  dropBagSeed: [seedId: number, event: DragEvent]
  save: []
}>()

const settings = defineModel<StrategySettings>('settings', { required: true })

function setLandRule(enabled = false) {
  settings.value.bagSeedLandRule = { ...(settings.value.bagSeedLandRule || { landTypes: ['blue'], fillEmpty: false }), enabled }
}

const landOptions = [
  { key: 'blue', label: '蓝晶' },
  { key: 'purple', label: '紫晶' },
  { key: 'gold', label: '金' },
  { key: 'black', label: '黑' },
  { key: 'red', label: '红' },
  { key: 'normal', label: '普通' },
]

function isSeedSkipped(seedId: number) {
  return (settings.value.bagSeedSkip || []).includes(Number(seedId))
}
function toggleSeedSkip(seedId: number) {
  const id = Number(seedId)
  if (!id)
    return
  const current = settings.value.bagSeedSkip || []
  settings.value.bagSeedSkip = current.includes(id)
    ? current.filter(row => row !== id)
    : [...current, id]
}
function clearSeedSkip() {
  settings.value.bagSeedSkip = []
}

const section = ref('plant')
const sections = computed(() => {
  const q = settings.value.friendQuietHours
  const patrol = settings.value.intervals
  const farmInterval = Number.isFinite(patrol?.farmMin) && Number.isFinite(patrol?.farmMax)
    ? `农场 ${patrol.farmMin}–${patrol.farmMax} 秒`
    : '间隔与延迟'
  return [
    { key: 'plant', label: '种植', icon: 'i-carbon-sprout', detail: '选种与土地' },
    { key: 'bag', label: '种子', icon: 'i-carbon-list-numbered', detail: '优先与跳过' },
    { key: 'timing', label: '巡查', icon: 'i-carbon-timer', detail: farmInterval },
    { key: 'quiet', label: '静默', icon: 'i-carbon-moon', detail: q?.enabled && q.start && q.end ? `${q.start}–${q.end}` : '每日与临时' },
    { key: 'limits', label: '限流', icon: 'i-carbon-meter', detail: settings.value.requestPolicy?.enabled === false ? '已选解除限流' : '通信预算' },
  ]
})
</script>

<template>
  <div class="auto-surface auto-stack">
    <div class="auto-row">
      <h3 class="auto-title">
        {{ title }}
        <span v-if="currentAccountName" class="auto-muted">{{ currentAccountName }}</span>
      </h3>
    </div>

    <div v-if="loading" class="py-4 text-center text-gray-500">
      <div class="i-svg-spinners-ring-resize mx-auto mb-2 text-2xl" />
      <p>加载中...</p>
    </div>

    <div v-else-if="!currentAccountId" class="py-8 text-center text-gray-500">
      <div class="i-carbon-settings-adjust mx-auto mb-2 text-3xl text-gray-400" />
      <p>请先选择账号</p>
    </div>

    <div v-else class="auto-stack">
      <AutomationSections v-model="section" :sections="sections" scope="strategy" label="策略设置分组" />

      <div :hidden="section !== 'plant'" class="auto-stack" data-auto-pane="plant">
        <section class="auto-block space-y-4">
          <h4 class="auto-title">
            <span class="auto-icon"><span class="i-carbon-sprout" aria-hidden="true" /></span>
            自动选种
          </h4>
          <div class="auto-fields">
            <BaseSelect
              v-model="settings.plantingStrategy"
              label="种植策略"
              :options="plantingStrategyOptions"
            />
            <BaseSelect
              v-if="settings.plantingStrategy === 'bag_priority'"
              v-model="settings.bagSeedFallbackStrategy"
              label="第二优先策略"
              :options="bagFallbackStrategyOptions"
            />
            <BaseSelect
              v-if="settings.plantingStrategy === 'preferred'"
              v-model="settings.preferredSeedId"
              label="优先种植种子"
              :options="preferredSeedOptions"
            />
            <BaseSelect
              v-else-if="settings.plantingStrategy === 'bag_priority' && settings.bagSeedFallbackStrategy === 'preferred'"
              v-model="settings.preferredSeedId"
              label="优先种植种子"
              :options="preferredSeedOptions"
            />
            <div v-else class="flex flex-col gap-1.5">
              <span class="font-medium">
                {{ settings.plantingStrategy === 'bag_priority' ? '第二优先策略预览' : '策略选种预览' }}
              </span>
              <output class="seed-preview">
                <span aria-hidden="true" class="i-carbon-view shrink-0 text-lg" />
                {{ strategyPreviewLabel ?? '正在读取选种结果…' }}
              </output>
            </div>
          </div>
          <BaseSwitch v-if="settings.plantingStrategy === 'bag_priority'" v-model="settings.shopWhenBagSeedsSkipped" label="只剩跳过的种子时，到商店补种" />
        </section>

        <div class="auto-columns">
          <section class="auto-block">
            <h4 class="auto-title auto-heading">
              <span class="auto-icon"><span class="i-carbon-grid" aria-hidden="true" /></span>
              四格作物
            </h4>
            <BaseSwitch
              v-model="settings.prioritize2x2Crops"
              label="优先种植 2×2 作物"
            />
            <p class="auto-muted">
              优先在完整的 2×2 空地上播种背包里的四格种子。残株预计在 60 秒内清空时，只预留一块区域等待，超时即普通播种。不会从商城购买四格种子。
            </p>
          </section>
          <section class="auto-block">
            <h4 class="auto-title auto-heading">
              <span class="auto-icon"><span class="i-carbon-map" aria-hidden="true" /></span>
              单格作物
            </h4>
            <BaseSwitch :model-value="settings.bagSeedLandRule?.enabled" label="优先列表中的单格种子仅种在所选土地" @update:model-value="setLandRule" />
            <template v-if="settings.bagSeedLandRule?.enabled">
              <fieldset class="flex flex-wrap gap-x-5 gap-y-2 text-sm">
                <legend class="mb-2 text-xs text-gray-600 dark:text-gray-300">
                  可多选，优先使用等级高的空地
                </legend>
                <label v-for="item in landOptions" :key="item.key" class="inline-flex cursor-pointer items-center gap-2">
                  <input v-model="settings.bagSeedLandRule.landTypes" type="checkbox" :value="item.key">
                  {{ item.label }}
                </label>
              </fieldset>
              <BaseSwitch v-model="settings.bagSeedLandRule.fillEmpty" label="列表种子用完后，按当前策略补种所选土地" />
              <p class="text-xs text-sky-800 leading-5 dark:text-sky-200">
                开启 2×2 优先时先安排四格作物。再按列表顺序播种，剩余种子保留在背包，其他种植策略会跳过这些种子。
                {{ settings.bagSeedLandRule.fillEmpty ? '所选土地还有空位时，使用列表外的种子补种。' : '所选土地缺种时留空，等下一批种子。' }}
              </p>
              <p v-if="!settings.bagSeedLandRule.landTypes.length" class="text-sm text-amber-700 dark:text-amber-300">
                未选土地，列表中的单格种子将暂停播种。
              </p>
              <p v-else-if="!settings.bagSeedPriority.length && !settings.bagSeedLandRule.fillEmpty" class="text-sm text-amber-700 dark:text-amber-300">
                列表为空，所选土地将保持空闲。
              </p>
              <button v-if="settings.bagSeedPriority.length" type="button" class="text-sm text-sky-700 underline dark:text-sky-200" @click="settings.bagSeedPriority = []">
                清空优先列表（{{ settings.bagSeedPriority.length }}）
              </button>
            </template>
            <p v-else class="auto-muted">
              开启后，可为优先列表指定土地类型。四格作物始终先安排。
            </p>
          </section>
        </div>
        <div v-if="settings.plantingStrategy === 'bag_priority' || settings.bagSeedLandRule?.enabled" class="auto-row auto-note">
          <span>已排入优先列表 {{ settings.bagSeedPriority.length }} 种，跳过 {{ settings.bagSeedSkip?.length || 0 }} 种</span>
          <button type="button" class="auto-button" @click="section = 'bag'">
            调整种子顺序<span class="i-carbon-arrow-right" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div :hidden="section !== 'bag'" class="auto-stack" data-auto-pane="bag">
        <div v-if="settings.plantingStrategy === 'bag_priority' || settings.bagSeedLandRule?.enabled" class="space-y-3">
          <BagSeedPriorityPanel
            :restricted="settings.bagSeedLandRule?.enabled"
            :seeds="bagSeeds"
            :sorted-seeds="sortedBagSeeds"
            :unplanned-seeds="unplannedBagSeeds"
            :loading="bagSeedsLoading"
            :error="bagSeedsError"
            @reset="emit('resetBagSeedPriority')"
            @move="(seedId, direction) => emit('moveBagSeed', seedId, direction)"
            @remove="seedId => emit('removeBagSeed', seedId)"
            @add="seedId => emit('addBagSeed', seedId)"
            @add-all="emit('addAllBagSeeds')"
            @drag-start="(seedId, event) => emit('startBagSeedDrag', seedId, event)"
            @drag-over="(seedId, event) => emit('dragOverBagSeed', seedId, event)"
            @drop="(seedId, event) => emit('dropBagSeed', seedId, event)"
          />
        </div>
        <section class="auto-block space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 class="flex items-center gap-2 font-semibold">
                <span class="i-fas-ban text-rose-500" />
                不播种的种子
                <span v-if="(settings.bagSeedSkip || []).length" class="rounded-full bg-rose-100 px-2 py-0.5 text-xs text-rose-700 dark:bg-rose-900/40 dark:text-rose-300">
                  {{ settings.bagSeedSkip.length }}
                </span>
              </h4>
              <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">
                背包优先播种和第二优先策略都会跳过勾选的种子。
              </p>
            </div>
            <BaseButton v-if="(settings.bagSeedSkip || []).length" variant="secondary" size="sm" @click="clearSeedSkip">
              全部恢复
            </BaseButton>
          </div>
          <p v-if="bagSeedsLoading" class="mt-3 text-sm text-gray-500">
            正在读取背包种子…
          </p>
          <p v-else-if="bagSeedsError" role="alert" class="mt-3 text-sm text-amber-700 dark:text-amber-300">
            {{ bagSeedsError }}
          </p>
          <p v-else-if="!bagSeeds.length" class="mt-3 text-sm text-gray-500">
            背包里暂无可识别的种子。
          </p>
          <div v-else class="mt-3 flex flex-wrap gap-2">
            <button
              v-for="seed in bagSeeds"
              :key="seed.seedId"
              type="button"
              class="min-h-11 inline-flex items-center gap-1.5 border rounded-lg px-2.5 text-sm transition"
              :class="isSeedSkipped(seed.seedId)
                ? 'border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300'
                : 'border-gray-200 bg-white text-gray-700 hover:border-emerald-300 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200'"
              :aria-pressed="isSeedSkipped(seed.seedId)"
              @click="toggleSeedSkip(seed.seedId)"
            >
              <span :class="isSeedSkipped(seed.seedId) ? 'i-carbon-checkbox-checked-filled' : 'i-carbon-checkbox'" />
              {{ seed.name }} × {{ seed.count }}
              <span v-if="seed.plantSize === 2" class="rounded bg-amber-100 px-1 text-[10px] text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">2x2</span>
            </button>
          </div>
        </section>
      </div>

      <StrategyTimingPanel
        :key="String(currentAccountId)"
        v-model:settings="settings"
        :section="section"
        :account-id="String(currentAccountId)"
        :template-mode="templateMode"
      />

      <footer class="auto-savebar">
        <span v-if="dirty" class="auto-pending" role="status">有未保存的修改</span>
        <span v-else-if="autoSeedOrder" class="auto-muted" role="status">保存时一并记住新种子</span>
        <span v-else class="auto-muted">{{ templateMode ? '只修改默认方案' : '一次保存全部分组' }}</span>
        <BaseButton
          variant="primary"
          size="sm"
          :loading="saving"
          @click="emit('save')"
        >
          {{ saveLabel }}
        </BaseButton>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.seed-preview {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-height: 2.75rem;
  padding: 0.5rem 0.75rem;
  background: var(--surface-3);
  border-radius: 0.7rem;
  color: var(--auto-muted);
}
</style>
