<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import ConfirmModal from '@/components/ConfirmModal.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { defaultRequestPolicy } from '@/utils/request-policy'

interface StrategyTimingSettings {
  requestPolicy?: import('@/stores/setting').RequestPolicy
  plantOrderRandom: boolean
  plantDelaySeconds: number
  stealDelaySeconds: number
  intervals: {
    farmMin: number
    farmMax: number
    helpMin: number
    helpMax: number
    stealMin: number
    stealMax: number
    stealRediscoveryMinutes?: number | null
  }
  friendQuietHours: {
    enabled: boolean
    start: string
    end: string
    maxSleepMinutes: number
    minSleepMinutes: number
    wakeBeforeMinutes: number
    watchlistWakeBeforeMinutes: number
    pauseUntil: string
    idleProtectionEnabled: boolean
  }
}

const props = defineProps<{
  section?: string
  accountId?: string
  templateMode?: boolean
}>()

const settings = defineModel<StrategyTimingSettings>('settings', { required: true })

const showDisableConfirmation = ref(false)
let active = true
onBeforeUnmount(() => { active = false; showDisableConfirmation.value = false })
const policy = computed({
  get: () => ({ ...defaultRequestPolicy(), ...settings.value.requestPolicy }),
  set: value => { settings.value = { ...settings.value, requestPolicy: value } },
})
function budgetModel(key: 'total60s' | 'friend60s' | 'method60s' | 'rosterBonusPer100') {
  return computed({ get: () => policy.value[key], set: (value: number | string) => {
    if (value !== '')
      policy.value = { ...policy.value, [key]: Number(value) }
  } })
}
const totalBudget = budgetModel('total60s')
const friendBudget = budgetModel('friend60s')
const methodBudget = budgetModel('method60s')
const rosterBonus = budgetModel('rosterBonusPer100')
function disableBudgets() {
  if (!active) return
  policy.value = { ...policy.value, enabled: false }
  showDisableConfirmation.value = false
}
type IntervalKey = 'farmMin' | 'farmMax' | 'helpMin' | 'helpMax'

function intervalModel(key: IntervalKey) {
  return computed({
    get: () => settings.value.intervals[key],
    set: (value: number | string) => {
      const parsed = Number.parseInt(String(value), 10)
      settings.value = {
        ...settings.value,
        intervals: {
          ...settings.value.intervals,
          [key]: Number.isFinite(parsed) ? parsed : 1,
        },
      }
    },
  })
}

const farmMin = intervalModel('farmMin')
const farmMax = intervalModel('farmMax')
const helpMin = intervalModel('helpMin')
const helpMax = intervalModel('helpMax')
const rediscoveryMinutes = computed({
  get: () => settings.value.intervals.stealRediscoveryMinutes ?? '',
  set: (value: number | string) => {
    const minutes = Number(value)
    const interval = Number.isSafeInteger(minutes) && minutes > 0 ? minutes : null
    settings.value = { ...settings.value, intervals: { ...settings.value.intervals, stealRediscoveryMinutes: interval } }
  },
})

function addPauseMinutes(minutes: number) {
  const current = Date.parse(settings.value.friendQuietHours.pauseUntil || '')
  const base = Number.isFinite(current) && current > Date.now()
    ? current
    : Date.now()
  const next = new Date(base + minutes * 60 * 1000)
  next.setSeconds(0, 0)
  settings.value.friendQuietHours.pauseUntil = next.toISOString()
}

function toLocalInputValue(d: Date) {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const pauseUntilLocal = computed({
  get: () => {
    const ts = Date.parse(settings.value.friendQuietHours.pauseUntil || '')
    return Number.isFinite(ts) ? toLocalInputValue(new Date(ts)) : ''
  },
  set: (value: string) => {
    if (!value) {
      settings.value.friendQuietHours.pauseUntil = ''
      return
    }
    const ts = new Date(value).getTime()
    settings.value.friendQuietHours.pauseUntil = Number.isFinite(ts)
      ? new Date(ts).toISOString()
      : ''
  },
})

const pauseRemainText = computed(() => {
  const ts = Date.parse(settings.value.friendQuietHours.pauseUntil || '')
  if (!Number.isFinite(ts) || ts <= Date.now())
    return ''
  const min = Math.ceil((ts - Date.now()) / 60000)
  if (min < 60)
    return `${min} 分钟`
  return `${Math.round((min / 60) * 10) / 10} 小时`
})
const restartOpen = ref(false)
const restarting = ref(false)
const restartNote = ref('')

async function restartAccount() {
  const id = props.accountId
  if (!active || !id || props.templateMode || !restartOpen.value || restarting.value)
    return
  restarting.value = true
  restartOpen.value = false
  restartNote.value = ''
  const previous = settings.value.friendQuietHours.pauseUntil
  try {
    const { useAccountStore } = await import('@/stores/account')
    const { default: api } = await import('@/api')
    const accounts = useAccountStore()
    const current = () => active && !props.templateMode && props.accountId === id && String(accounts.currentAccountId) === id
    if (!current())
      return
    const { data } = await api.post(`/api/accounts/${encodeURIComponent(id)}/restart`, {}, {
      headers: { 'x-account-id': id },
    })
    if (!current())
      return
    if (!data?.ok)
      throw new Error('未收到重启确认')
    if (settings.value.friendQuietHours.pauseUntil === previous)
      settings.value.friendQuietHours.pauseUntil = ''
    restartNote.value = data.queued ? '重启已排队，原连接退出后会重新启动。' : '已提交重启，连接状态见账号管理。'
  }
  catch {
    if (active)
      restartNote.value = '未收到重启确认，请在账号管理查看当前连接和静默状态。'
  }
  finally {
    restarting.value = false
  }
}
</script>

<template>
  <div :hidden="!!section && !['limits', 'timing', 'quiet'].includes(section)" class="auto-stack">
    <section :hidden="!!section && section !== 'limits'" class="auto-block space-y-4" data-auto-pane="limits">
      <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 class="auto-title">
            通信预算
          </h4>
          <p class="text-xs text-slate-500 dark:text-slate-400">每账号共享 60 秒窗口。总预算按好友数比例增加，最高 10000。增量为 0 时使用基础总预算。</p>
        </div>
        <span :class="policy.enabled ? 'text-emerald-800 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'" class="text-sm font-medium">{{ policy.enabled ? '设置：本地限流开启' : '设置：本地限流关闭' }}</span>
      </div>
      <div class="auto-fields">
        <BaseInput v-model.number="totalBudget" type="number" min="1" max="10000" label="基础总请求 / 60 秒" />
        <BaseInput v-model.number="rosterBonus" type="number" min="0" max="10000" step="1" label="每 100 位好友新增请求" />
        <BaseInput v-model.number="friendBudget" type="number" min="1" max="10000" label="好友请求 / 60 秒" />
        <BaseInput v-model.number="methodBudget" type="number" min="1" max="10000" label="单接口 / 60 秒" />
      </div>
      <div class="mt-3 flex flex-wrap gap-2">
        <BaseButton v-if="policy.enabled" variant="danger" size="sm" @click="showDisableConfirmation = true">完全解除本地限速</BaseButton>
        <BaseButton v-else variant="secondary" size="sm" @click="policy = { ...policy, enabled: true }">恢复本地限流</BaseButton>
      </div>
      <p class="auto-note">
        保存后应用。若概览提示连接版本较旧，微信重新扫码，QQ 更新登录码并重启。调高阈值会增加请求量。
      </p>
    </section>
    <ConfirmModal :show="showDisableConfirmation" type="danger" title="完全解除本地限速" confirm-text="确认解除" message="将关闭本账号的总请求、好友请求、单接口预算和异常降速。这可能不可量化地提高账号被限制或封禁的风险。游戏服务器限制、每日额度、静默、权限及成熟收获优先级仍然生效。确认后还需保存设置。" @confirm="disableBudgets" @cancel="showDisableConfirmation = false" @close="showDisableConfirmation = false" />

    <div :hidden="!!section && section !== 'timing'" class="auto-stack" data-auto-pane="timing">
      <div class="auto-columns">
        <section class="auto-block space-y-3">
          <h4 class="auto-title">
            <span class="auto-icon"><span class="i-carbon-timer" aria-hidden="true" /></span>
            巡查间隔
          </h4>
          <div class="intervals">
            <BaseInput
              v-model.number="farmMin"
              label="农场巡查最小 (秒)"
              type="number"
              min="1"
            />
            <BaseInput
              v-model.number="farmMax"
              label="农场巡查最大 (秒)"
              type="number"
              min="1"
            />
            <BaseInput
              v-model.number="helpMin"
              label="帮助巡查最小 (秒)"
              type="number"
              min="1"
            />
            <BaseInput
              v-model.number="helpMax"
              label="帮助巡查最大 (秒)"
              type="number"
              min="1"
            />
          </div>
        </section>
        <section class="auto-block space-y-3">
          <h4 class="auto-title">
            <span class="auto-icon"><span class="i-carbon-hourglass" aria-hidden="true" /></span>
            种植与偷菜延迟设置
          </h4>
          <div class="intervals">
            <BaseInput
              v-model.number="settings.plantDelaySeconds"
              label="种植延迟 (秒)"
              type="number"
              min="0"
            />
            <BaseInput
              v-model.number="settings.stealDelaySeconds"
              label="偷菜延迟 (秒)"
              type="number"
              min="0"
            />
          </div>
          <BaseSwitch
            v-model="settings.plantOrderRandom"
            label="种植顺序随机"
          />
        </section>
      </div>
      <section class="auto-block space-y-3">
        <BaseInput
          v-model="rediscoveryMinutes"
          label="未知成熟时间的重新发现间隔（分钟）"
          placeholder="留空使用随机 5–8 分钟"
          type="number"
          min="1"
          step="1"
          clearable
        />
        <p class="auto-muted">
          农场和牧场各自按好友成熟时间检查。暂无成熟时间时，可填 1 或其他整分钟数，留空则每次随机等待 5–8 分钟。重点好友仍按在线状态和成熟时间检查。
        </p>
      </section>
    </div>

    <div :hidden="!!section && section !== 'quiet'" class="auto-stack" data-auto-pane="quiet">
      <div class="auto-columns">
        <section class="auto-block space-y-3">
          <h4 class="auto-title">
            <span class="auto-icon"><span class="i-carbon-moon" aria-hidden="true" /></span>
            每日静默
          </h4>
          <BaseSwitch
            v-model="settings.friendQuietHours.enabled"
            label="启用静默时段"
          />
          <div class="intervals">
            <label>
              开始时间
              <input v-model="settings.friendQuietHours.start" type="time" class="mt-1 w-full px-2" :disabled="!settings.friendQuietHours.enabled">
            </label>
            <label>
              结束时间
              <input v-model="settings.friendQuietHours.end" type="time" class="mt-1 w-full px-2" :disabled="!settings.friendQuietHours.enabled">
            </label>
          </div>
          <p class="auto-muted">
            每日静默时段按北京时间（UTC+8）执行，不受服务器时区影响。
          </p>
          <p class="auto-note">
            静默期间暂停常规巡查和好友互动。自己的成熟收获与收后补种照常。牧场按已开启的设置收取自家成熟产物，只用背包牧草和幼崽供草、补栏，不购买、不加速。保留连接心跳和手动查询。
            宠物页可单独开启静默个人游历，期间不互动。换岗和金币补购默认关闭，需分别开启并确认。
          </p>
        </section>

        <section class="auto-block space-y-3">
          <h4 class="auto-title">
            <span class="auto-icon"><span class="i-carbon-time" aria-hidden="true" /></span>
            临时静默
          </h4>
          <label class="block">
            静默到（本机时间）
            <input v-model="pauseUntilLocal" type="datetime-local" class="mt-1 w-full px-3">
          </label>
          <div class="flex flex-wrap gap-2">
            <button
              type="button" class="auto-button"
              @click="addPauseMinutes(60)"
            >
              +1小时
            </button>
            <button
              type="button" class="auto-button"
              @click="addPauseMinutes(180)"
            >
              +3小时
            </button>
            <button
              type="button" class="auto-button"
              @click="settings.friendQuietHours.pauseUntil = ''"
            >
              取消静默
            </button>
          </div>
          <p v-if="pauseRemainText" class="auto-muted">
            当前静默剩余 {{ pauseRemainText }}
          </p>
          <template v-if="!templateMode && accountId">
            <p class="auto-muted">
              保存只更新设置。立即重启会断开当前游戏连接并清除临时静默。
            </p>
            <BaseButton variant="secondary" :loading="restarting" @click="restartOpen = true">
              <span class="i-carbon-restart mr-2" aria-hidden="true" />
              立即重启账号
            </BaseButton>
            <p v-if="restartNote" role="status" class="auto-note">
              {{ restartNote }}
            </p>
            <ConfirmModal
              :show="restartOpen" title="重启当前游戏账号" type="danger" confirm-text="确认重启"
              message="这会立即断开游戏连接、清除临时静默并重新启动。其他未保存的设置不会生效。"
              @confirm="restartAccount" @cancel="restartOpen = false" @close="restartOpen = false"
            />
          </template>
        </section>
      </div>
      <section class="idle-rest-settings auto-block space-y-3">
        <h4 class="auto-title">
          <span class="auto-icon"><span class="i-carbon-asleep" aria-hidden="true" /></span>
          空闲休息
        </h4>
        <div class="auto-fields">
          <BaseInput
            v-model.number="settings.friendQuietHours.minSleepMinutes"
            label="每次最短休息（分钟）"
            type="number"
            min="1"
            :max="settings.friendQuietHours.maxSleepMinutes"
          />
          <BaseInput
            v-model.number="settings.friendQuietHours.maxSleepMinutes"
            label="每次最长休息（分钟）"
            type="number"
            :min="settings.friendQuietHours.minSleepMinutes"
            max="720"
          />
          <BaseInput
            v-model.number="settings.friendQuietHours.wakeBeforeMinutes"
            label="普通好友盯梢窗口 (分钟)"
            type="number"
            min="5"
            max="180"
          />
        </div>
        <p class="auto-muted">
          每次在设定范围内随机休息。最短和最长填相同的数值可固定时长。接近提前观察窗口时会缩短休息，不足最短时长时照常巡查。
          重点好友保留在线监控、成熟推送和到点布控，不再进行施肥趋势追踪。
        </p>
        <BaseSwitch
          v-model="settings.friendQuietHours.idleProtectionEnabled"
          label="重点防护"
          class="min-h-11"
        />
        <p class="auto-note">
          开启后，空闲休息期间也暂停常规巡查和好友动作，自己的成熟收获与收后补种照常。关闭此开关会保留手动静默时间。
        </p>
      </section>
    </div>
  </div>
</template>

<style scoped>
.intervals {
  display: grid;
  gap: 0.8rem;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: end;
}

@media (max-width: 23rem) {
  .intervals {
    grid-template-columns: 1fr;
  }
}
</style>
