<script setup lang="ts">
import type { TravelProgress } from '@/components/activity/TravelRewards.vue'
import BaseButton from '@/components/ui/BaseButton.vue'

defineProps<{
  progress: TravelProgress
  level: number
  exp: string
  foods: { id: number, name: string, count: number, unlocked: boolean }[]
  busy: boolean
}>()
const emit = defineEmits<{ pack: [id: number] }>()
</script>

<template>
  <section aria-label="探索地图" class="text-sm space-y-5">
    <div>
      <h3 class="text-base font-bold">
        川蜀足迹 · {{ progress.cities ?? '—' }} / {{ progress.atlas?.length || 11 }}
      </h3>
      <p class="mt-1 text-xs text-slate-500 leading-relaxed dark:text-slate-300">
        食物会提高前往对应城市的概率。优先选择还缺明信片或没去过的城市。
      </p>
    </div>
    <div class="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
      <article
        v-for="city in progress.atlas" :key="city.id" class="min-w-0 flex flex-wrap items-center gap-2 border rounded-xl p-3"
        :class="city.visits ? 'bg-emerald-50/70 border-emerald-200 dark:bg-emerald-950/30 dark:border-emerald-800' : 'border-slate-200 dark:border-slate-600'"
      >
        <div class="flex-1 basis-32">
          <h4 class="flex items-center gap-1 font-bold">
            <span :class="city.visits ? 'i-carbon-location-filled text-emerald-600' : 'i-carbon-location'" />
            {{ city.name }}
          </h4>
          <p class="mt-1 text-xs">
            {{ city.visits == null ? '足迹暂不可读' : city.visits ? `到访 ${city.visits} 次` : '未到访' }} · {{ city.total ? `明信片 ${city.collected ?? '—'}/${city.total}` : '秘密地点' }}
          </p>
        </div>
        <template v-if="city.food">
          <template v-for="food in foods.filter(f => f.id === city.food)" :key="food.id">
            <BaseButton v-if="food.unlocked && food.count" :disabled="busy" variant="outline" @click="emit('pack', food.id)">
              选用{{ food.name }}
            </BaseButton>
            <span v-else class="text-xs">{{ food.name }} · {{ food.unlocked ? '无库存' : '未解锁' }}</span>
          </template>
        </template>
        <span v-else class="text-xs">推荐玩具 · 绣花</span>
      </article>
    </div>
    <div>
      <h3 class="font-bold">
        隐藏地点收藏
      </h3>
      <p class="mt-1 text-xs leading-relaxed">
        进入熊猫基地有机会带回{{ progress.keepsakes?.map(item => item.name).join('、') }}。
      </p>
    </div>
    <div class="rounded-2xl bg-slate-50 p-4 dark:bg-slate-700/50">
      <h3 class="mb-3 font-bold">
        探险 Lv.{{ level }} · {{ progress.nextExp === -1 ? '已满级' : `经验 ${exp}${progress.nextExp ? ` / ${progress.nextExp}` : ''}` }}
      </h3>
      <ol class="grid gap-2 text-xs md:grid-cols-2">
        <li v-for="skill in progress.skills" :key="skill.level" class="flex flex-wrap items-baseline gap-x-2 gap-y-1" :class="skill.level > level ? 'text-slate-500 dark:text-slate-300' : 'text-emerald-800 dark:text-emerald-300'">
          <span class="min-w-12">{{ level >= skill.level ? '已掌握' : `Lv.${skill.level}` }}</span>
          <b>{{ skill.name }}</b>
          <span>{{ skill.effect }}</span>
        </li>
      </ol>
    </div>
  </section>
</template>
