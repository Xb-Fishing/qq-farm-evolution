<script setup lang="ts">
interface BagSeedItem {
  seedId: number
  name: string
  count: number
  requiredLevel: number
  image?: string
  plantSize: number
}

defineProps<{
  restricted?: boolean
  seeds: BagSeedItem[]
  sortedSeeds: BagSeedItem[]
  unplannedSeeds: BagSeedItem[]
  loading: boolean
  error: string | null
}>()

const emit = defineEmits<{
  reset: []
  move: [seedId: number, direction: -1 | 1 | 'first']
  remove: [seedId: number]
  add: [seedId: number]
  addAll: []
  dragStart: [seedId: number, event: DragEvent]
  dragOver: [seedId: number, event: DragEvent]
  drop: [seedId: number, event: DragEvent]
}>()
</script>

<template>
  <section class="auto-block auto-stack">
    <div class="auto-row">
      <h3 class="auto-title">
        <span class="auto-icon"><span class="i-carbon-list-numbered" aria-hidden="true" /></span>
        背包种子优先顺序
      </h3>
      <div v-if="!loading && !error && (seeds.length || sortedSeeds.length)" class="flex flex-wrap gap-2">
        <button type="button" class="auto-button" @click="emit('reset')">
          重置顺序
        </button>
        <button v-if="unplannedSeeds.length" type="button" class="auto-button" @click="emit('addAll')">
          全部加入优先
        </button>
      </div>
    </div>

    <div v-if="loading" role="status" class="auto-muted">
      正在读取背包…
    </div>
    <div v-else-if="error" role="alert" class="text-red-600 dark:text-red-400">
      {{ error }}
    </div>
    <p v-else-if="!seeds.length && !sortedSeeds.length" class="auto-muted">
      背包中暂无种子
    </p>
    <template v-else>
      <p v-if="restricted" class="auto-muted">
        只有加入列表的单格种子受土地限制。库存用完后保留顺序，新种子需要手动加入。
      </p>
      <p v-else class="auto-muted">
        单格种子优先种在空闲蓝晶地，再用其他空地。开启 2×2 优先时，四格种子先用预留地。缺种时按第二优先策略补种。
      </p>
      <p v-if="!sortedSeeds.length" class="auto-note">
        优先列表为空。可逐个加入，或重置顺序恢复背包种子。
      </p>
      <div v-else class="seed-grid">
        <div
          v-for="(seed, index) in sortedSeeds"
          :key="seed.seedId"
          class="seed-row cursor-grab"
          draggable="true"
          @dragstart="emit('dragStart', seed.seedId, $event)"
          @dragover="emit('dragOver', seed.seedId, $event)"
          @drop="emit('drop', seed.seedId, $event)"
        >
          <span class="seed-rank">{{ index + 1 }}</span>
          <img v-if="seed.image" :src="seed.image" alt="" draggable="false" class="h-9 w-9 shrink-0 object-contain">
          <div class="min-w-0 flex-1">
            <div class="font-medium">
              {{ seed.name }}
              <span v-if="seed.plantSize === 0" class="ml-1 text-xs text-amber-700 dark:text-amber-300">占地待确认</span>
              <span v-if="seed.plantSize === 2" class="ml-1 text-xs text-emerald-800 dark:text-emerald-300">2×2</span>
            </div>
            <div class="auto-caption">
              数量: {{ seed.count }}<span v-if="seed.requiredLevel > 0"> · 土地等级: {{ seed.requiredLevel }}</span>
            </div>
          </div>
          <div role="group" :aria-label="`${seed.name}，第 ${index + 1} 位`" class="seed-controls">
            <button type="button" :disabled="index === 0" :aria-label="`置顶${seed.name}`" title="置顶" @click="emit('move', seed.seedId, 'first')">
              <span class="i-carbon-up-to-top" aria-hidden="true" />
            </button>
            <button type="button" :disabled="index === 0" :aria-label="`上移${seed.name}`" title="上移" @click="emit('move', seed.seedId, -1)">
              <span class="i-carbon-arrow-up" aria-hidden="true" />
            </button>
            <button type="button" :disabled="index === sortedSeeds.length - 1" :aria-label="`下移${seed.name}`" title="下移" @click="emit('move', seed.seedId, 1)">
              <span class="i-carbon-arrow-down" aria-hidden="true" />
            </button>
            <button type="button" class="seed-remove" title="移出优先列表" aria-label="移出优先列表" @click="emit('remove', seed.seedId)">
              <span class="i-carbon-close" aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      <div v-if="unplannedSeeds.length" class="space-y-2">
        <div class="auto-muted">
          背包中还有 {{ unplannedSeeds.length }} 种未加入优先列表的种子{{ restricted ? '，可选择要限定土地的种子。' : '，缺种时仍会按兜底顺序使用。' }}
        </div>
        <div class="seed-grid">
          <div v-for="seed in unplannedSeeds" :key="seed.seedId" class="seed-row is-unplanned" role="group" :aria-label="seed.name">
            <img v-if="seed.image" :src="seed.image" alt="" draggable="false" class="h-9 w-9 shrink-0 object-contain">
            <div class="min-w-0 flex-1">
              <div class="font-medium">
                {{ seed.name }}
                <span v-if="seed.plantSize === 0" class="ml-1 text-xs text-amber-700 dark:text-amber-300">占地待确认</span>
                <span v-if="seed.plantSize === 2" class="ml-1 text-xs text-emerald-800 dark:text-emerald-300">2×2</span>
              </div>
              <div class="auto-caption">
                数量: {{ seed.count }}<span v-if="seed.requiredLevel > 0"> · 土地等级: {{ seed.requiredLevel }}</span>
              </div>
            </div>
            <button type="button" class="auto-button" aria-label="加入优先列表" @click="emit('add', seed.seedId)">
              加入
            </button>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.seed-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 24rem), 1fr));
  gap: 0.625rem;
  container-type: inline-size;
}
.seed-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
  padding: 0.625rem;
  border: 1px solid var(--surface-border);
  border-radius: 0.875rem;
}
.seed-row.is-unplanned {
  border-style: dashed;
}
.seed-rank {
  padding: 0.25rem;
  min-width: 1.875rem;
  text-align: center;
  border-radius: 0.5rem;
  background: var(--auto-tint);
  color: var(--auto-accent);
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.seed-controls {
  display: flex;
}
.seed-controls button {
  min-width: 2.75rem;
  height: 2.75rem;
  display: inline-grid;
  place-items: center;
  flex-grow: 1;
  border-radius: 0.625rem;
  font-size: 1.1rem;
  color: var(--auto-muted);
}
.seed-controls button:enabled:hover {
  background: var(--auto-tint);
  color: var(--auto-accent);
}
.seed-controls button:disabled {
  opacity: 0.35;
  cursor: default;
}
.seed-controls .seed-remove:enabled:hover {
  background: #de3b3b12;
  color: #dd4545;
}
@container (max-width: 23.99rem) {
  .seed-controls {
    flex-basis: 100%;
    border-top: 1px solid var(--surface-border);
  }
}
</style>
