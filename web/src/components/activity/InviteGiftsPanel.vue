<script setup lang="ts">
import { computed, onMounted } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { useGamePanel } from '@/composables/useGamePanel'

interface Offer {
  id: number
  name: string
  image: string
  hours: number
  count: number
  tickets: number
  totalHours: number
}
interface Gifts {
  available: boolean
  balance: string | null
  physical: boolean
  items: Offer[]
  observedAt: number
}

const props = defineProps<{ accountId: string }>()
const { data, busy, error, request } = useGamePanel<Gifts>(props.accountId, '/api/activity/invite-gifts')
const visible = computed(() => data.value?.available === true || Boolean(error.value))
const observed = computed(() => data.value?.observedAt && new Date(data.value.observedAt)
  .toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }))
const comparison = computed(() => {
  const rows = data.value?.items || []
  if (rows.length < 2)
    return ''
  if (rows.every(row => row.tickets === 1 && row.totalHours === rows[0]!.totalHours))
    return '按标价，1 张券对应 ' + rows[0]!.totalHours + ' 小时，按需要补充化肥或罐头。'
  return ''
})

async function refresh() {
  if (busy.value)
    return
  const result = await request()
  data.value = result?.available === true && Array.isArray(result.items) ? result : null
}
onMounted(refresh)
defineExpose({ visible, refresh })
</script>

<template>
  <section v-if="visible" id="invite-gifts" class="invite-gifts" aria-labelledby="invite-title">
    <header>
      <div class="title-block">
        <span class="ticket i-fas-ticket-alt" aria-hidden="true" />
        <div>
          <h2 id="invite-title">邀友兑好礼</h2>
          <p class="deadline">活动券有效至 12 月 20 日 24:00</p>
        </div>
      </div>
      <BaseButton variant="outline" size="sm" :loading="busy" @click="refresh">
        刷新报价
      </BaseButton>
    </header>
    <p v-if="error" role="alert" class="mt-3 text-sm">
      报价读取失败，请检查账号连接后刷新。
    </p>
    <template v-else-if="data?.available">
      <div class="summary">
        <strong v-if="data.balance === null">未读到背包券数</strong>
        <strong v-else-if="data.balance === '0'">背包未见活动兑换券</strong>
        <strong v-else>背包有 {{ data.balance }} 张活动兑换券</strong>
        <span>{{ comparison || '在游戏内查看个人兑换次数和库存。' }}</span>
      </div>
      <ul v-if="data.items.length" aria-label="游戏道具报价">
        <li v-for="row in data.items" :key="row.id">
          <img v-if="row.image" :src="row.image" width="40" height="40" alt="" loading="lazy">
          <div class="details">
            <b>{{ row.name }}</b>
            <span>{{ row.hours }} 小时 × {{ row.count }} 份</span>
          </div>
          <strong>{{ row.tickets }} 券 · {{ row.totalHours }} 小时</strong>
        </li>
      </ul>
      <p v-else class="my-3 text-sm">本期没有可比较的道具报价。</p>
      <div class="footnotes">
        <p><b>邀请加赠</b>每位有效新用户或回流好友得 1 券。累计满 3 人加赠 1 券，满 6 人再赠 2 券。</p>
        <p v-if="data.physical"><b>实物兑换</b>每人每款限兑 1 次。补货时间见游戏商店，兑换后去仓库使用礼包，实物券在活动结束 7 天后失效。</p>
      </div>
      <p class="as-of">北京时间 {{ observed }} 读取 · 在游戏内邀请和兑换，个人额度和库存以游戏为准。</p>
    </template>
  </section>
</template>

<style scoped>
.invite-gifts {
  --accent: #126451;
  --soft: #e4f4ea;
  --quiet: #546877;
  min-width: 0;
  scroll-margin-top: 5rem;
  padding: clamp(14px, 2vw, 24px);
  border: 1px solid var(--surface-border, #dce4e2);
  border-radius: 18px;
  background: var(--surface-1, #fff);
  overflow-wrap: anywhere;
}
:global(.dark .invite-gifts) {
  --accent: #94dec2;
  --soft: #1a3835;
  --quiet: #b6c8d5;
}
header, .title-block, .summary, li {
  display: flex;
  gap: 12px;
  align-items: center;
}
header, .summary { flex-wrap: wrap; }
header { justify-content: space-between; }
.title-block { flex: 1; min-width: min(210px, 100%); }
.ticket { color: var(--accent); font-size: 26px; flex: none; }
h2 { font-size: 18px; font-weight: 700; }
.deadline, .as-of, li span { font-size: 12px; color: var(--quiet); }
.summary {
  color: var(--accent);
  background: var(--soft);
  border-radius: 12px;
  margin: 14px 0;
  padding: 10px 14px;
  gap: 4px 14px;
  font-size: 14px;
}
ul, .footnotes {
  display: grid;
  gap: 9px;
  grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
}
li { flex-direction: column; padding: 12px 6px; gap: 6px; border: 1px solid var(--surface-border, #dce4e2); border-radius: 12px; }
img { object-fit: contain; flex: none; }
.details { display: grid; gap: 2px; text-align: center; font-size: 14px; }
li strong { color: var(--accent); font-size: 13px; }
.footnotes { margin: 15px 0 10px; gap: 10px 22px; grid-template-columns: repeat(auto-fit, minmax(min(280px, 100%), 1fr)); font-size: 13px; line-height: 1.7; }
.footnotes b { margin-right: 8px; }
@media (max-width: 680px) {
  ul { grid-template-columns: 1fr; }
  li { flex-direction: row; flex-wrap: wrap; gap: 10px; padding: 9px; }
  .details { text-align: left; flex: 1; min-width: 85px; }
}
</style>
