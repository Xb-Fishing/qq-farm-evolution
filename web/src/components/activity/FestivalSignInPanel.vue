<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import { panelTransport } from '@/composables/useGamePanel'

const props = defineProps<{
  accountId: string
}>()
const calendar = ref<any>(null)
const loading = ref(false)
const operating = ref(false)
const error = ref('')
const notice = ref('')
const resultRewards = ref<any[]>([])
const options = ref<Record<number, number>>({})
const pending = ref<{
  action: string
  input: Record<string, unknown>
  text: string
} | null>(null)
const dialog = ref<HTMLElement | null>(null)
let returnFocus: HTMLElement | null = null
let generation = 0
let alive = true
const currentEvents = computed(() => (calendar.value?.events || []).filter((event: any) => event.open === true))
const upcoming = computed(() => (calendar.value?.events || [])
  .filter((event: any) => event.startTime > calendar.value.serverTime && event.endTime > event.startTime)
  .sort((a: any, b: any) => a.startTime - b.startTime || a.id - b.id))
const nextEvent = computed(() => upcoming.value[0])
const management = computed(() => calendar.value?.automation)
const mode = computed(() => {
  const p = management.value?.policy
  if (!p || !(p.claim || p.answer || p.season))
    return 'off'
  return p.claim && p.season ? p.answer ? 'all' : 'rewards' : 'custom'
})
const modeLabel = { off: '未开启', rewards: '只领奖励', all: '签到、答题与图鉴', custom: '部分开启' }
const presets = [
  { key: 'all', label: '一键托管', detail: '自动领取签到和季度图鉴奖励，题目、选项和奖励都核对一致时自动作答。' },
  { key: 'rewards', label: '只领奖励', detail: '自动领取签到和季度图鉴奖励，保留手动答题。' },
  { key: 'off', label: '关闭托管', detail: '停止当前账号的节令自动操作，已获得的奖励会保留。' },
] as const
function preparePolicy(preset: typeof presets[number]) {
  if (!management.value?.revision || loading.value || operating.value || mode.value === preset.key)
    return
  const collect = preset.key !== 'off'
  const policy = { claim: collect, season: collect, answer: preset.key === 'all' }
  pending.value = { action: 'policy', input: { revision: management.value.revision, policy, confirm: true }, text: preset.detail }
  focusConfirmation()
}
function shortDate(value: number) {
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric' }).format(value * 1000)
}
function startHour(value: number) {
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(value * 1000)
}
function operationName(action: string) {
  return action === 'answer' ? '答题' : action === 'season' ? '图鉴' : '签到'
}
watch(() => props.accountId, () => {
  ++generation
  calendar.value = null
  pending.value = null
  options.value = {}
  resultRewards.value = []
  loading.value = false
  operating.value = false
  error.value = ''
  notice.value = ''
})
onBeforeUnmount(() => {
  alive = false
  ++generation
})
watch(options, () => {
  if (pending.value?.action === 'answer')
    closeConfirmation()
}, { deep: true })
function closeConfirmation() {
  pending.value = null
  void nextTick(() => {
    if (returnFocus?.isConnected)
      returnFocus.focus()
  })
}
async function refresh() {
  if (!props.accountId || loading.value || operating.value)
    return
  const id = props.accountId
  const turn = ++generation
  pending.value = null
  options.value = {}
  loading.value = true
  error.value = ''
  try {
    const { data } = await api.get('/api/activity/festival', panelTransport(id, () => alive && turn === generation && props.accountId === id))
    if (!alive || turn !== generation || id !== props.accountId)
      return
    if (data?.ok !== true || !data.calendar)
      throw new Error(data?.error || '节日签到读取失败')
    calendar.value = data.calendar
  }
  catch (failure: any) {
    if (alive && turn === generation) {
      calendar.value = null
      error.value = failure?.response?.data?.error || failure?.message || '读取失败'
    }
  }
  finally {
    if (alive && turn === generation)
      loading.value = false
  }
}
function prepare(action: string, target: any) {
  if (loading.value || operating.value || !calendar.value)
    return
  if (action === 'answer' ? !target.canAnswer : !target.canClaim)
    return
  const input: Record<string, unknown> = { id: target.id }
  if (management.value) {
    const stamp = action === 'answer' ? target.answerStamp : target.claimStamp
    if (!stamp)
      return
    input.stamp = stamp
  }
  if (action === 'answer') {
    const index = options.value[target.id]
    if (!Number.isInteger(index) || index! < 0 || index! >= target.options.length || target.wrongOptions.includes(index))
      return
    input.optionIndex = index
    input.expectedQuestion = target.question
  }
  pending.value = { action, input, text: action === 'answer' ? `提交答案「${target.options[Number(input.optionIndex)]}」？答错可能需要等到次日再答。` : `领取${target.name}的${action === 'season' ? '季度' : '签到'}奖励？` }
  focusConfirmation()
}
function focusConfirmation() {
  returnFocus = typeof document === 'undefined' ? null : document.activeElement as HTMLElement | null
  void nextTick(() => {
    if (dialog.value?.querySelector)
      dialog.value.querySelector<HTMLButtonElement>('button')?.focus()
  })
}
async function confirm() {
  if (!pending.value || loading.value || operating.value)
    return
  const request = pending.value
  const id = props.accountId
  const turn = generation
  closeConfirmation()
  operating.value = true
  notice.value = ''
  resultRewards.value = []
  try {
    const { data } = await api.post('/api/activity/festival', { action: request.action, input: request.input }, panelTransport(id, () => alive && turn === generation && props.accountId === id))
    if (!alive || turn !== generation || id !== props.accountId)
      return
    notice.value = data?.message || data?.error || '操作未确认，请重新查询核对'
    if (data?.ok === true && Array.isArray(data.rewards))
      resultRewards.value = data.rewards
    operating.value = false
    // A single read reconciles success and unknown outcomes; never replay a write.
    await refresh()
  }
  catch (failure: any) {
    if (alive && turn === generation) {
      notice.value = failure?.response?.data?.error || '结果未确认，请重新查询核对'
      pending.value = null
      calendar.value = null
    }
  }
  finally {
    if (alive && turn === generation)
      operating.value = false
  }
}
const time = (value: number) => value > 0 ? `${new Date(Number(value) * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}（北京时间）` : '时间未提供'
</script>

<template>
  <section id="festival-sign-in" class="festival-panel" aria-label="节日签到与节令日历">
    <header>
      <div><h2>节日签到 · 节令日历</h2><p>查看节令、领取种子，按账号设置自动签到与答题。</p></div>
      <BaseButton :loading="loading" :disabled="loading || operating || !accountId" variant="secondary" @click="refresh">
        查询节日签到
      </BaseButton>
    </header>
    <p v-if="!calendar && !error" class="muted">
      点击查询，查看当前可领种子、节令问题和季度图鉴奖励。
    </p>
    <p v-if="error" role="alert">
      {{ error }}
    </p><p v-if="notice" role="status">
      {{ notice }}
    </p>
    <div v-if="resultRewards.length" class="reward-list" aria-label="本次获得奖励">
      <span v-for="item in resultRewards" :key="item.id"><img v-if="item.image" :src="item.image" :alt="item.name">获得 {{ item.name }} × {{ item.count }}</span>
    </div>
    <div v-if="!currentEvents.length && nextEvent" class="next-event" aria-label="下期节令">
      <div class="event-intro">
        <div class="date-card">
          <span>下期</span>
          <strong>{{ nextEvent.name }}</strong>
        </div>
        <div>
          <h3>{{ shortDate(nextEvent.startTime) }} {{ startHour(nextEvent.startTime) }} 开放</h3>
          <p>至 {{ shortDate(nextEvent.endTime) }} · 北京时间</p>
        </div>
      </div>
      <div v-if="nextEvent.rewards.length" class="reward-list">
        <span v-for="item in nextEvent.rewards" :key="item.id">
          <img v-if="item.image" :src="item.image" alt="">{{ item.name }} × {{ item.count }}
        </span>
      </div>
      <div v-if="upcoming.length > 1" class="later-events">
        <span v-for="event in upcoming.slice(1, 4)" :key="event.id">{{ shortDate(event.startTime) }} · {{ event.name }}</span>
      </div>
    </div>
    <p v-else-if="calendar && !currentEvents.length" class="muted">
      当前没有开放的节令签到，仍可查看季度图鉴。
    </p>
    <div v-if="management" class="festival-policy">
      <div>
        <h3>节令托管 <small>{{ modeLabel[mode] }}</small></h3>
        <p class="muted">
          只领免费奖励。托管答题仅限已核对的题目，其他题目留给你作答。
        </p>
      </div>
      <div class="policy-options" role="group" aria-label="托管方式">
        <BaseButton
          v-for="preset in presets" :key="preset.key" :variant="preset.key === 'all' ? 'primary' : 'secondary'"
          :aria-pressed="mode === preset.key" :disabled="loading || operating || mode === preset.key"
          @click="preparePolicy(preset)"
        >
          {{ preset.label }}
        </BaseButton>
      </div>
      <p v-for="(entry, index) in management.blocked" :key="index" role="status" class="muted">
        {{ entry.name }} · {{ operationName(entry.action) }}{{ entry.status === 'claimed' ? '奖励已获得，等待游戏同步。' : entry.status === 'sent' ? '已提交，系统会核对领取状态，不会重发。' : '上次操作未获奖励，已停止自动重试，可手动处理。' }}
      </p>
    </div>
    <p v-if="calendar" class="muted">
      更新于 {{ time(calendar.serverTime) }}
    </p>
    <div v-if="calendar?.missingEvents?.length" role="status" class="muted">
      <p v-for="event in calendar.missingEvents" :key="event.id">
        {{ event.name }}：配置已更新，当前账号的服务端尚未下发状态，暂不能领取或答题。
      </p>
    </div>
    <div class="festival-grid">
      <article v-for="event in currentEvents" :key="event.id" class="live-event">
        <div class="event-sign">
          <h3>{{ event.name }} <small>进行中</small></h3>
          <p class="muted">
            {{ time(event.startTime) }} ～ {{ time(event.endTime) }}
          </p>
          <p>{{ event.description }}</p>
          <div class="reward-list">
            <span v-for="item in event.rewards" :key="item.id"><img v-if="item.image" :src="item.image" :alt="item.name">{{ item.name }} × {{ item.count }}</span>
          </div>
          <BaseButton :disabled="loading || operating || !event.canClaim" @click="prepare('claim', event)">
            {{ event.directClaimed ? '签到奖励已领取' : '领取签到奖励' }}
          </BaseButton>
        </div>
        <div v-if="event.question || event.questionRewards?.length" class="event-quiz">
          <fieldset v-if="event.question" :disabled="loading || operating || !event.canAnswer">
            <legend>{{ event.question }}</legend>
            <p v-if="management?.policy.answer && event.canAnswer" class="muted">
              {{ event.quizVerified ? '题目已核对，托管时会自动作答。' : '本题保留手动选择。' }}
            </p>
            <label v-for="(option, index) in event.options" :key="index"><input v-model="options[event.id]" type="radio" :name="`festival-${event.id}`" :value="index" :disabled="event.wrongOptions.includes(index)">{{ option }}</label>
          </fieldset>
          <div class="reward-list">
            <span v-for="item in event.questionRewards" :key="item.id"><img v-if="item.image" :src="item.image" :alt="item.name">答对可得 {{ item.name }} × {{ item.count }}</span>
          </div>
          <BaseButton v-if="event.question" :disabled="loading || operating || !event.canAnswer || options[event.id] == null" variant="secondary" @click="prepare('answer', event)">
            {{ event.quizClaimed ? '答题奖励已领取' : event.quizWrongToday ? '今日已答，明日再试' : '提交节令答案' }}
          </BaseButton>
        </div>
      </article>
    </div>
    <div v-if="calendar?.seasons?.length" class="festival-grid album-grid">
      <article v-for="season in calendar.seasons" :key="season.id">
        <h3>{{ season.name.endsWith('图鉴') ? season.name : `${season.name}图鉴` }}</h3>
        <p>已点亮 {{ season.litCount }} / {{ season.totalCount }}</p>
        <progress v-if="season.totalCount > 0" :value="season.litCount" :max="season.totalCount" :aria-label="`${season.name}点亮进度`" />
        <div class="reward-list">
          <span v-for="item in season.rewards" :key="item.id"><img v-if="item.image" :src="item.image" :alt="item.name">{{ item.name }} × {{ item.count }}</span>
        </div>
        <p v-if="!season.claimed && !season.canClaim" class="muted">
          当前无可领取的季度奖励
        </p>
        <BaseButton v-else :disabled="loading || operating || !season.canClaim" variant="secondary" @click="prepare('season', season)">
          {{ season.claimed ? '季度奖励已领取' : '领取季度奖励' }}
        </BaseButton>
      </article>
    </div>
    <div v-if="pending" ref="dialog" class="festival-confirm" role="dialog" aria-modal="false" aria-label="确认节日操作" tabindex="-1" @keydown.esc="closeConfirmation">
      <p>{{ pending.text }}</p><div>
        <BaseButton variant="secondary" @click="closeConfirmation">
          取消
        </BaseButton><BaseButton @click="confirm">
          确认节日操作
        </BaseButton>
      </div>
    </div>
  </section>
</template>

<style scoped>
.festival-panel {
  container-type: inline-size;
  padding: 20px;
  border: 1px solid var(--surface-border, #dbe3ec);
  border-radius: 14px;
  background: var(--surface-1, #fff);
  color: var(--text-primary, inherit);
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}
h2,
h3 {
  font-weight: 700;
}
p,
label,
legend {
  font-size: 13px;
  line-height: 1.8;
  overflow-wrap: anywhere;
}
.muted,
small {
  color: var(--muted-text, #64748b);
  font-size: 12px;
}
.festival-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
  gap: 16px;
  margin-top: 14px;
}
article {
  padding: 14px;
  background: var(--surface-2, #f8fafc);
  border-radius: 12px;
  min-width: 0;
}
fieldset {
  display: grid;
  gap: 6px;
  margin: 14px 0;
}
label {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 36px;
}
.reward-list {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin: 10px 0;
  font-size: 13px;
}
.reward-list span {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
img {
  width: 32px;
  height: 32px;
  object-fit: contain;
}
.next-event {
  background: radial-gradient(ellipse at 97% 0, #207870, transparent 65%), linear-gradient(125deg, #173345, #10534d);
  color: #f3fffb;
  margin-block: 16px;
  padding: 18px;
  border-radius: 16px;
  font-variant-numeric: tabular-nums;
}
.event-intro,
.later-events,
.festival-policy,
.policy-options {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
}
.event-intro {
  gap: 16px;
}
.event-quiz {
  margin-top: 16px;
  padding-top: 14px;
  border-top: 1px solid var(--surface-border, #dbe3ec);
}
.event-quiz fieldset {
  margin-top: 0;
  min-width: 0;
}
.event-quiz legend {
  font-weight: 600;
  margin-bottom: 8px;
}
.event-quiz label {
  background: var(--surface-1, #fff);
  border: 1px solid var(--surface-border, #dbe3ec);
  border-radius: 10px;
  min-height: 44px;
  padding: 8px 12px;
}
.event-quiz label:has(:checked) {
  border-color: #0d9488;
  box-shadow: 0 0 0 1px #0d9488 inset;
}
.event-quiz label:has(:enabled) {
  cursor: pointer;
}
.event-quiz input {
  accent-color: #0d9488;
}
@container (min-width: 670px) {
  .next-event {
    display: grid;
    grid-template-columns: 1fr auto;
    align-items: center;
    padding: 22px 24px;
  }
  .next-event .reward-list {
    justify-content: flex-end;
    max-width: 360px;
  }
  .later-events {
    grid-column: 1 / -1;
    column-gap: 32px;
  }
  .live-event {
    grid-column: 1 / -1;
    display: grid;
    gap: 22px;
    padding: 22px;
  }
  .live-event:has(.event-quiz) {
    grid-template-columns: minmax(0, 4fr) minmax(0, 5fr);
  }
  .event-sign .muted {
    margin: 8px 0;
  }
  .event-sign h3 {
    font-size: 20px;
  }
  .event-quiz {
    border-top: 0;
    border-left: 1px solid var(--surface-border, #dbe3ec);
    padding: 0 0 0 22px;
    margin-top: 0;
  }
  .event-quiz fieldset {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .event-quiz .muted {
    grid-column: 1 / -1;
  }
}
.event-intro h3 {
  font-size: 18px;
  letter-spacing: 0.02em;
}
.event-intro p {
  color: #c9eee4;
}
.date-card {
  min-width: 62px;
  background: #e5fff1;
  color: #15564e;
  text-align: center;
  border-radius: 12px;
  overflow: hidden;
}
.date-card strong {
  display: block;
  padding: 5px 8px;
  font-size: 19px;
}
.date-card span {
  display: block;
  background: #9de4cb;
  font-size: 12px;
  padding: 3px;
}
.next-event .reward-list span {
  padding: 4px 10px;
  background: rgb(255 255 255 / 12%);
  border-radius: 10px;
}
.later-events {
  color: #d1f5eb;
  border-top: 1px solid rgb(255 255 255 / 21%);
  margin-top: 14px;
  padding-top: 11px;
  font-size: 12px;
  column-gap: 20px;
}
.festival-policy {
  margin-block: 14px;
  padding: 14px;
  border: 1px solid var(--surface-border, #dbe3ec);
  border-radius: 14px;
  justify-content: space-between;
}
.policy-options {
  gap: 6px;
}
.policy-options :deep(button) {
  min-height: 40px;
}
.festival-policy small {
  margin-left: 6px;
}
.festival-policy > p {
  flex-basis: 100%;
}
.festival-grid:empty {
  display: none;
}
.album-grid {
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 214px), 1fr));
}
progress {
  display: block;
  width: 100%;
  height: 7px;
  border-radius: 8px;
  accent-color: #0b9680;
  margin: 6px 0;
}
progress::-webkit-progress-bar {
  background: rgb(148 163 184 / 24%);
  border-radius: 8px;
}
progress::-webkit-progress-value {
  background: linear-gradient(105deg, #0b9484, #61cc94);
  border-radius: 8px;
}
@media (max-width: 520px) {
  .festival-panel {
    padding: 12px;
  }
}
@container (max-width: 480px) {
  .next-event,
  .festival-policy {
    padding: 12px;
  }
  .policy-options {
    width: 100%;
  }
  .policy-options :deep(button) {
    flex: 1;
    font-size: 12px;
    padding: 8px 5px;
  }
  .event-intro {
    gap: 10px;
  }
  .event-intro h3 {
    font-size: 16px;
  }
  .later-events {
    column-gap: 12px;
  }
}
.festival-confirm {
  padding: 14px;
  margin-top: 14px;
  border: 2px solid #3b82f6;
  border-radius: 12px;
}
.festival-confirm > div {
  display: flex;
  gap: 10px;
  margin-top: 10px;
}
</style>
