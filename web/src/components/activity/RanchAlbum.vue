<script setup lang="ts">
import BaseButton from '@/components/ui/BaseButton.vue'

interface Shade {
  color: number
  name: string
  count: number
  score: number
  tier: string
}

interface AlbumEntry {
  id: string
  name: string
  image: string
  collected: number
  partial?: boolean
  reportedCollected?: number
  shades: Shade[]
}

interface Album {
  unlocked: boolean
  level?: number
  points?: number
  next?: number
  canClaim?: boolean
  reward?: { levels: number[], items: { id: string, name: string, count: string }[] }
  entries?: AlbumEntry[]
}

defineProps<{ album?: Album, busy: boolean, blocked: boolean, automatic: boolean }>()
defineEmits<{ back: [], claim: [] }>()
const gems = ['', 'bg-amber-300', 'bg-violet-400', 'bg-sky-400', 'bg-white', 'bg-slate-800']
</script>

<template>
  <section aria-label="闪耀五色图鉴" class="space-y-4">
    <header class="rounded-2xl bg-gradient-to-br from-teal-950 via-teal-900 to-emerald-700 p-4 text-white">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="inline-flex items-center gap-2 text-xl font-bold">
          <span class="i-carbon-book text-amber-200" aria-hidden="true" />
          五色图鉴
        </h3>
        <button type="button" class="min-h-10 rounded-full bg-white/15 px-3 text-sm hover:bg-white/25" :disabled="busy" @click="$emit('back')">
          返回培育所
        </button>
      </div>
      <template v-if="album?.unlocked">
        <div class="mt-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <strong class="text-2xl tabular-nums">{{ album.level }} 级</strong>
          <span class="text-sm">积分 {{ album.points }}<span v-if="album.next"> · 下一级 {{ album.next }}</span></span>
        </div>
        <p class="mt-2 text-xs leading-relaxed text-teal-50">
          每种动物有五种颜色。这里保留历次收集记录，展示位和礼包请在培育所查看。
        </p>
      </template>
    </header>
    <p v-if="album && !album.unlocked" class="text-sm">牧场达到 26 级后可查看。</p>
    <template v-else-if="album?.unlocked">
      <div v-if="album.canClaim && album.reward" class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/20 bg-amber-400/10 p-3 text-sm">
        <div class="min-w-0 space-y-2">
          <p class="flex flex-wrap items-center gap-1 font-semibold">
            <span class="i-carbon-trophy shrink-0 text-lg text-amber-500" aria-hidden="true" />
            图鉴等级奖励 · {{ album.reward.levels.length }} 档
            <span v-if="automatic" class="rounded-full bg-teal-500/15 px-2 py-0.5 text-xs">已开启自动领取</span>
          </p>
          <div class="flex flex-wrap gap-2">
            <span v-for="item in album.reward.items" :key="item.id" class="break-all rounded-md bg-white/70 px-2 py-1 text-xs tabular-nums dark:bg-black/20">
              {{ item.name }} × {{ item.count }}
            </span>
          </div>
        </div>
        <BaseButton :disabled="busy || blocked" @click="$emit('claim')">
          领取图鉴奖励
        </BaseButton>
      </div>
      <p v-else-if="album.canClaim" class="rounded-xl bg-amber-400/10 p-3 text-sm">
        图鉴与等级明细未能对应，已保留奖励。刷新图鉴即可重新核对。
      </p>
      <p v-else-if="automatic" class="text-xs opacity-75">已开启图鉴自动领取，当前没有可领的等级奖励。</p>
      <div class="grid gap-3 lg:grid-cols-2">
        <article v-for="entry in album.entries" :key="entry.id" class="min-w-0 rounded-2xl border border-teal-600/20 bg-teal-500/5 p-3">
          <div class="mb-3 flex items-center gap-2">
            <img v-if="entry.image" :src="entry.image" class="h-10 w-10 object-contain" alt="">
            <h4 class="font-semibold">{{ entry.name }}</h4>
            <span v-if="entry.partial" class="ml-auto shrink-0 text-sm tabular-nums">明细 {{ entry.collected }} 色</span>
            <span v-else class="ml-auto shrink-0 text-sm tabular-nums">{{ entry.collected }} / 5 色</span>
          </div>
          <div class="grid grid-cols-5 gap-1 text-center text-xs">
            <div v-for="shade in entry.shades" :key="shade.color" class="flex min-w-0 flex-col items-center gap-1 rounded-lg py-2" :class="shade.count ? 'bg-teal-500/10' : ''">
              <span class="mb-1 h-4 w-4 rotate-45 rounded ring-1 ring-slate-400/50" aria-hidden="true" :class="shade.count ? gems[shade.color] : 'border border-dashed border-current opacity-40'" />
              <span>{{ shade.name }}</span>
              <strong v-if="shade.count" class="max-w-full break-all tabular-nums">×{{ shade.count }}</strong>
              <span v-else-if="entry.partial" role="img" aria-label="没有次数明细">—</span>
              <span v-else class="opacity-70">未收集</span>
            </div>
          </div>
          <p v-if="entry.partial" class="mt-2 text-xs leading-relaxed text-teal-800 dark:text-teal-200">
            <span v-if="entry.reportedCollected">图鉴汇总 {{ entry.reportedCollected }} 色。</span>
            “—” 表示没有次数明细。
          </p>
          <div v-if="entry.collected" class="mt-3 border-t border-teal-600/15 pt-2 text-xs space-y-1">
            <template v-for="shade in entry.shades" :key="shade.color">
              <div v-if="shade.count && (shade.score || shade.tier)" class="flex flex-wrap justify-between gap-1">
                <span>{{ shade.name }} {{ shade.tier }}</span>
                <span v-if="shade.score" class="tabular-nums">{{ shade.score }} 分</span>
              </div>
            </template>
          </div>
        </article>
      </div>
      <p v-if="!album.entries?.length" class="py-4 text-center text-sm opacity-75">本次图鉴没有动物条目。</p>
    </template>
  </section>
</template>
