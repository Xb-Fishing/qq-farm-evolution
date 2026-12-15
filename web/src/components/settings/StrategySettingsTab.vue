<script setup lang="ts">
import BagSeedPriorityPanel from '@/components/settings/BagSeedPriorityPanel.vue'
import StrategyTimingPanel from '@/components/settings/StrategyTimingPanel.vue'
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
  moveBagSeed: [seedId: number, direction: -1 | 1]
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
</script>

<template>
  <div class="space-y-4">
    <div class="flex items-center justify-between">
      <h3 class="flex items-center gap-2 text-lg text-gray-900 font-bold dark:text-gray-100">
        <div class="i-fas-cog text-lg" />
        {{ title }}
        <span v-if="currentAccountName" class="ml-2 text-sm text-gray-500 font-normal dark:text-gray-400">
          ({{ currentAccountName }})
        </span>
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

    <div v-else class="space-y-4">
      <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
        <BaseSelect
          v-model="settings.plantingStrategy"
          label="种植策略"
          :options="plantingStrategyOptions"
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
          <label class="text-sm text-gray-700 font-medium dark:text-gray-300">
            {{ settings.plantingStrategy === 'bag_priority' ? '第二优先策略预览' : '策略选种预览' }}
          </label>
          <div
            class="w-full flex items-center justify-between border border-gray-200 rounded-lg bg-gray-50 px-3 py-2 text-gray-500 dark:border-gray-600 dark:bg-gray-800/50 dark:text-gray-400"
          >
            <span class="truncate">{{ strategyPreviewLabel ?? '加载中...' }}</span>
            <div class="i-carbon-chevron-down shrink-0 text-lg text-gray-400" />
          </div>
        </div>
      </div>

      <div class="border border-emerald-200 rounded-lg bg-emerald-50/70 p-3 dark:border-emerald-800/50 dark:bg-emerald-900/20">
        <BaseSwitch
          v-model="settings.prioritize2x2Crops"
          label="优先种植 2×2 作物"
        />
        <p class="mt-2 text-xs text-emerald-700/90 leading-5 dark:text-emerald-300/90">
          开启后会根据背包中的四格种子优先种植完整 2×2 区域；残株预计 60 秒内清空时最多预留一个方块等待（等待上限 60 秒），超时或无法在 60 秒内清空的空地立即回到普通种植。四格种子不会从商城购买。
        </p>
      </div>

      <section class="border border-sky-200 rounded-lg bg-sky-50/60 p-3 space-y-3 dark:border-sky-800/60 dark:bg-sky-900/15">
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
      </section>

      <div v-if="settings.plantingStrategy === 'bag_priority' || settings.bagSeedLandRule?.enabled" class="space-y-3">
        <p v-if="!settings.bagSeedLandRule?.enabled" class="text-sm text-gray-600 dark:text-gray-300">
          下方优先列表中的单格种子按顺序先种在空闲蓝晶地，再用其他空地。保留四格区域，缺种时按原策略补种，不固定地块。
        </p>
        <BaseSelect
          v-if="settings.plantingStrategy === 'bag_priority'"
          v-model="settings.bagSeedFallbackStrategy"
          label="第二优先策略"
          :options="bagFallbackStrategyOptions"
        />
        <BaseSwitch v-if="settings.plantingStrategy === 'bag_priority'" v-model="settings.shopWhenBagSeedsSkipped" label="只剩跳过的种子时，到商店补种" />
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

      <section class="rounded-xl border border-gray-200 p-4 dark:border-gray-700">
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
            class="inline-flex min-h-9 items-center gap-1.5 rounded-lg border px-2.5 text-sm transition"
            :class="isSeedSkipped(seed.seedId)
              ? 'border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300'
              : 'border-gray-200 bg-white text-gray-700 hover:border-emerald-300 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200'"
            :aria-pressed="isSeedSkipped(seed.seedId)"
            @click="toggleSeedSkip(seed.seedId)"
          >
            <span :class="isSeedSkipped(seed.seedId) ? 'i-fas-check-square' : 'i-fas-square'" />
            {{ seed.name }} × {{ seed.count }}
            <span v-if="seed.plantSize === 2" class="rounded bg-amber-100 px-1 text-[10px] text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">2x2</span>
          </button>
        </div>
      </section>

      <StrategyTimingPanel :key="String(currentAccountId)" v-model:settings="settings" />

      <div class="flex justify-end gap-2 border-t pt-3 dark:border-gray-700">
        <BaseButton
          variant="primary"
          size="sm"
          :loading="saving"
          @click="emit('save')"
        >
          {{ saveLabel }}
        </BaseButton>
      </div>
    </div>
  </div>
</template>
