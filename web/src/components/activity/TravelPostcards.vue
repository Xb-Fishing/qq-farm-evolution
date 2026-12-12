<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'

interface Postcard {
  id: number
  name: string
  stars: number
  cost: number
  exchange: boolean
  cities: string[]
  fresh: boolean
  count: number
  owned: boolean
  unlock: string
}
interface Contact { ref: string, name: string, count: number | null, ask: boolean, give: boolean }
interface Mail { ref: string, id: number, name: string, kind: 1 | 2, claim: boolean, decline: boolean, agree: boolean }
export interface Book {
  quiet: boolean
  funds: number | null
  mark: string
  total: number
  selected: number
  inventory: Postcard[]
  remaining: { gifts: number, requests: number } | null
  mail: Mail[]
  peers: Contact[]
  countsKnown: boolean
  inboxKnown: boolean
}
export interface CardReview { title: string, text: string, body: { action: string, ref: string, card?: number, cost?: number } }
const props = defineProps<{ book: Book, busy: boolean }>()
const emit = defineEmits<{ review: [review: CardReview], select: [id: number], settings: [] }>()
const filters = ['全部', '待收集', '有多余', '可解锁', '新获得']
const filter = ref('全部')
const detail = ref<HTMLElement | null>(null)
const search = ref('')
watch(() => props.book.selected, (id) => {
  if (id)
    detail.value?.scrollIntoView?.({ block: 'nearest' })
}, { flush: 'post' })
const limit = ref(12)
const selected = computed(() => props.book.inventory.find(c => c.id === props.book.selected))
const visible = computed(() => props.book.inventory.filter((c) => {
  if (![c.name, ...c.cities].some(s => s.includes(search.value.trim())))
    return false
  switch (filter.value) {
    case '待收集': return !c.owned
    case '有多余': return c.exchange && c.count > 1
    case '可解锁': return !!c.unlock
    case '新获得': return c.fresh
    default: return true
  }
}))
function cardName(id: number) {
  return props.book.inventory.find(c => c.id === id)?.name || '明信片'
}
function reviewMail(row: Mail, action: 'claimCard' | 'agreeCard' | 'declineCard') {
  const caption = { claimCard: '收取赠卡', agreeCard: '同意赠卡', declineCard: '谢绝求卡' }[action]
  const name = cardName(row.id)
  const text = action === 'claimCard'
    ? `收下 ${row.name} 送来的《${name}》。`
    : action === 'agreeCard'
      ? `送给 ${row.name} 一张《${name}》，将消耗 1 次赠送额度。`
      : `谢绝 ${row.name} 对《${name}》的请求。操作后该请求会从收件箱移除。`
  emit('review', { title: caption, text, body: { action, ref: row.ref } })
}
function exchange(row: Contact) {
  const card = selected.value
  if (!card || (!row.ask && !row.give))
    return
  emit('review', {
    title: row.ask ? '确认求卡' : '确认赠送',
    text: row.ask
      ? `向 ${row.name} 求一张《${card.name}》，消耗 1 次求卡额度。`
      : `送给 ${row.name} 一张《${card.name}》，赠送后保留 ${card.count - 1} 张。消耗 1 次赠送额度。`,
    body: { action: row.ask ? 'askCard' : 'giftCard', card: card.id, ref: row.ref },
  })
}
function unlock(card: Postcard) {
  emit('review', {
    title: '用碎片解锁',
    text: `消耗 ${card.cost} 枚川蜀碎片解锁《${card.name}》。本次手动操作另计，不占用每日自动额度。`,
    body: { action: 'unlockCard', card: card.id, cost: card.cost, ref: card.unlock },
  })
}
</script>

<template>
  <section class="postcards text-sm space-y-4" aria-label="我的明信片">
    <header class="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-teal-50 p-4 text-teal-950 dark:bg-teal-950/40 dark:text-teal-50">
      <div>
        <h3 class="text-base font-bold">
          川蜀图册 <span class="tabular-nums">{{ book.total }} / {{ book.inventory.length }}</span>
        </h3>
        <p class="mt-1 text-xs leading-relaxed">
          碎片 {{ book.funds ?? '暂不可读' }} · 今日可赠 {{ book.remaining?.gifts ?? '—' }} 次 · 可求 {{ book.remaining?.requests ?? '—' }} 次
        </p>
      </div>
      <BaseButton variant="outline" :disabled="busy" @click="emit('settings')">
        互助设置
      </BaseButton>
    </header>
    <article class="space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="font-bold">
          明信片收件箱 <span v-if="book.inboxKnown">· {{ book.mail.length }}</span>
        </h3>
        <button
          v-if="book.mark" type="button" class="rounded-lg bg-slate-100 px-3 text-xs dark:bg-slate-700"
          :disabled="busy" @click="emit('review', { title: '标为已读', text: '将图册内新获得的明信片全部标为已读。', body: { action: 'markCards', ref: book.mark } })"
        >
          新卡标为已读
        </button>
      </div>
      <p v-if="book.quiet || !book.inboxKnown || !book.mail.length" class="text-xs text-slate-500 dark:text-slate-300">
        {{ book.quiet ? '好友免打扰期间暂停收发明信片。' : !book.inboxKnown ? '暂时无法读取消息，请刷新。' : '暂无待处理消息。' }}
      </p>
      <div v-for="row in book.mail" :key="row.ref" class="flex flex-wrap items-center gap-2 rounded-lg bg-amber-50 p-3 dark:bg-amber-900/20">
        <div class="min-w-0 flex-1 basis-36 break-words">
          <b>{{ row.name }}</b> {{ row.kind === 1 ? '赠送' : '求一张' }}《{{ cardName(row.id) }}》
          <p v-if="row.decline && !row.agree" class="mt-1 text-xs">
            需要可赠的多余卡片和剩余额度。
          </p>
          <p v-if="!row.decline && !row.agree && !row.claim" class="mt-1 text-xs">
            已处理或正在核对，暂不重复提交。
          </p>
        </div>
        <BaseButton v-if="row.claim" :disabled="busy" @click="reviewMail(row, 'claimCard')">
          收下
        </BaseButton>
        <BaseButton v-if="row.decline" :disabled="busy" variant="outline" @click="reviewMail(row, 'declineCard')">
          谢绝
        </BaseButton>
        <BaseButton v-if="row.agree" :disabled="busy" @click="reviewMail(row, 'agreeCard')">
          赠一张
        </BaseButton>
      </div>
    </article>
    <div class="flex flex-wrap gap-1.5">
      <button
        v-for="key in filters" :key="key" type="button" :aria-pressed="key === filter"
        class="rounded-xl px-3 text-xs font-semibold" :class="key === filter ? 'bg-teal-700 text-white' : 'bg-slate-100 dark:bg-slate-700'"
        @click="filter = key"
      >
        {{ key }}
      </button>
    </div>
    <input v-model="search" class="w-full border border-slate-200 rounded-xl bg-transparent p-3 dark:border-slate-600" type="search" placeholder="搜索卡名或城市" aria-label="搜索明信片">
    <section v-if="selected" ref="detail" aria-label="明信片详情" class="rounded-xl bg-slate-50 p-3 dark:bg-slate-700/50">
      <div class="flex flex-wrap items-center gap-2">
        <div class="min-w-0 flex-1 basis-36">
          <h4 class="font-bold">
            {{ selected.name }} · 持有 {{ selected.count }} 张
          </h4>
          <p class="mt-1 text-xs">
            {{ selected.cities.join(' / ') }} · {{ selected.exchange ? '支持互赠' : '不支持互赠' }}
          </p>
        </div>
        <BaseButton v-if="selected.unlock" :disabled="busy" @click="unlock(selected)">
          解锁 · {{ selected.cost }} 碎片
        </BaseButton>
        <button type="button" :disabled="busy" class="rounded-xl px-2 text-xs" @click="emit('select', 0)">
          收起
        </button>
      </div>
      <p v-if="!selected.owned && !selected.unlock" class="mt-2 text-xs">
        {{ book.funds !== null && book.funds < selected.cost ? `还差 ${selected.cost - book.funds} 枚碎片` : '正在核实图册和碎片，暂不能解锁。' }}
      </p>
      <template v-if="selected.exchange && !book.quiet">
        <p v-if="!book.countsKnown" class="mt-2 text-xs">
          好友持卡情况暂不可读，请稍后刷新。
        </p>
        <p v-else-if="!book.peers.length" class="mt-2 text-xs">
          暂无可查看的好友。
        </p>
        <p v-else class="mt-2 text-xs">
          赠送和求卡都优先补缺，持有人至少保留一张。
        </p>
        <div v-for="peer in book.peers.slice(0, limit)" :key="peer.ref" class="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-white p-2 dark:bg-slate-800">
          <span class="min-w-0 flex-1 basis-20 break-words">{{ peer.name }}</span>
          <span class="text-xs">{{ peer.count == null ? '数量不可读' : `${peer.count} 张` }}</span>
          <BaseButton v-if="peer.give || peer.ask" :disabled="busy" @click="exchange(peer)">
            {{ peer.ask ? '求一张' : '赠送' }}
          </BaseButton>
        </div>
        <button v-if="book.peers.length > limit" type="button" class="w-full text-xs" @click="limit += 24">
          更多好友
        </button>
      </template>
    </section>
    <div class="folio">
      <button
        v-for="card in visible" :key="card.id" :disabled="busy" type="button" class="stamp"
        :class="{ owned: card.owned, current: card.id === selected?.id }" :aria-pressed="card.id === selected?.id"
        :aria-label="`查看${card.name}明信片`" @click="emit('select', card.id)"
      >
        <span class="flex items-center justify-between gap-1 text-xs">
          <span class="tracking-tight" :aria-label="`${card.stars} 星`">{{ '★'.repeat(card.stars) }}</span>
          <span v-if="card.fresh" class="rounded-md bg-amber-100 px-1 text-amber-900">新</span>
        </span>
        <strong class="mt-3 block">{{ card.name }}</strong>
        <span class="my-1 block text-xs opacity-80">{{ card.cities.join(' · ') }}</span>
        <span class="text-xs font-semibold">{{ card.owned ? `已收录 × ${card.count}` : `${card.cost} 碎片` }}</span>
      </button>
    </div>
    <p v-if="!visible.length" class="text-xs">
      暂无符合筛选条件的明信片。
    </p>
  </section>
</template>

<style scoped>
.folio {
  display: grid;
  gap: 0.65rem;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 7.6rem), 1fr));
}
.stamp {
  position: relative;
  min-width: 0;
  overflow: hidden;
  text-align: left;
  padding: 0.8rem;
  border-radius: 0.8rem;
  border: 1px dashed #94a3b8;
  color: inherit;
  background: rgb(148 163 184 / 0.07);
  transition:
    border-color 0.15s,
    background 0.15s;
}
.stamp::before {
  content: '';
  position: absolute;
  right: 6px;
  top: 6px;
  opacity: 0.13;
  width: 34px;
  height: 34px;
  border: 4px double currentColor;
  border-radius: 50%;
  pointer-events: none;
}
.stamp.owned {
  background: linear-gradient(150deg, #ccfbf1, #f0fdfa);
  border: 1px solid #99d9cf;
  color: #115e59;
}
:global(.dark .stamp.owned) {
  background: #134e4a;
  color: #ccfbf1;
  border-color: #267c74;
}
.stamp.current,
.stamp:hover {
  border-color: #0d9488;
  box-shadow: inset 0 0 0 2px #0d9488;
}
@media (max-width: 400px) {
  .folio {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .stamp {
    padding: 0.65rem;
  }
}
</style>
