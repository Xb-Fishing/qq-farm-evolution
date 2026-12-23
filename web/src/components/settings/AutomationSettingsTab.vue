<script setup lang="ts">
import type { SellFruitScope } from '@/stores/setting'
import { computed, nextTick, ref } from 'vue'
import FriendBadTarget from '@/components/settings/FriendBadTarget.vue'
import ScheduledRipenCard from '@/components/settings/ScheduledRipenCard.vue'
import AutomationSections from '@/components/ui/AutomationSections.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSelect from '@/components/ui/BaseSelect.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { fertilizerPurchaseIssue } from '@/utils/fertilizer-purchase'

interface AutomationSettings {
  automation: {
    farm: boolean
    harvest: boolean
    plant: boolean
    dog_auto_feed?: boolean
    dog_auto_supply?: boolean
    task: boolean
    sell: boolean
    sell_fruit_scope: SellFruitScope
    friend: boolean
    farm_push: boolean
    land_upgrade: boolean
    friend_steal: boolean
    friend_help: boolean
    friend_bad: boolean
    friend_golden_bug: boolean
    friend_help_exp_limit: boolean
    golden_bug_clear: boolean
    farm_clear_props: boolean
    farm_light_fireworks: boolean
    fertilizer_gift: boolean
    gold_bean_gift: boolean
    fertilizer_buy_organic: boolean
    fertilizer_buy_normal: boolean
    mystery_shop_auto_buy: boolean
    mystery_shop_allow_gold: boolean
    mystery_shop_allow_coupon: boolean
    mystery_shop_allow_gold_bean: boolean
    fertilizer: string
    skip_own_weed_bug: boolean
    fertilizer_multi_season: boolean
    fertilizer_land_types: string[]
    fertilizer_smart_seconds: number
  }
  autoAcceptFriendMinLevel: number
  kickoutRelogin: {
    delayMinutes: number
    validUntil: string
    maxAttempts: number
  }
  fertilizerBuyOrganicCount: number
  fertilizerBuyOrganicThresholdHours: number
  fertilizerBuyNormalCount: number
  fertilizerBuyNormalThresholdHours: number
  fertilizerBuyCheckIntervalMinutes: number
  friendBadTarget?: string
  goldenBugKeepCount: number
  goldenBugRoundLimit: number
}

interface AutoCodeRefreshConfig {
  enabled: boolean
  intervalMinutes: number
}

const props = withDefaults(defineProps<{
  currentAccountName: string | null
  currentAccountId: string | number | null | undefined
  loading: boolean
  saving: boolean
  autoCodeRefreshing: boolean
  fertilizerLandTypeOptions: { label: string, value: string }[]
  fertilizerOptions: { label: string, value: string | number }[]
  title?: string
  initialSection?: 'farm' | 'supply'
  dirty?: boolean
  purchaseChanges?: string
  saveLabel?: string
  templateMode?: boolean
  showRunAutoCodeRefresh?: boolean
}>(), {
  title: '自动控制',
  initialSection: 'farm',
  saveLabel: '保存自动控制',
  showRunAutoCodeRefresh: true,
  templateMode: false,
})

const emit = defineEmits<{
  save: []
  runAutoCodeRefresh: []
}>()

const settings = defineModel<AutomationSettings>('settings', { required: true })
const autoCodeRefresh = defineModel<AutoCodeRefreshConfig>('autoCodeRefresh', { required: true })
const includeKickoutRelogin = defineModel<boolean>('includeKickoutRelogin', { default: false })

function toLocalInputValue(d: Date) {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function addKickoutValidMinutes(minutes: number) {
  const current = settings.value.kickoutRelogin.validUntil
  const base = current && new Date(current).getTime() > Date.now()
    ? new Date(current).getTime()
    : Date.now()
  const next = new Date(base + minutes * 60 * 1000)
  next.setSeconds(0, 0)
  settings.value.kickoutRelogin.validUntil = toLocalInputValue(next)
}

const kickoutValidRemainText = computed(() => {
  const ts = Date.parse(settings.value.kickoutRelogin?.validUntil || '')
  if (!Number.isFinite(ts) || ts <= Date.now())
    return ''
  const min = Math.ceil((ts - Date.now()) / 60000)
  if (min < 60)
    return `${min} 分钟`
  return `${Math.round((min / 60) * 10) / 10} 小时`
})

function isFastMatureFertilizerMode(mode: string) {
  return mode === 'smart' || mode === 'smart_only' || mode === 'smart_normal'
}

const section = ref<string>(props.initialSection)
const purchaseEditor = ref<HTMLElement | null>(null)
const purchaseIssue = computed(() => fertilizerPurchaseIssue(settings.value))

async function focusPurchaseIssue() {
  section.value = 'fertilizer'
  await nextTick()
  if (!purchaseIssue.value)
    return
  const field = purchaseEditor.value?.querySelector<HTMLInputElement>(`[data-fertilizer-field="${purchaseIssue.value.field}"] input`)
  field?.focus({ preventScroll: true })
  field?.scrollIntoView({ block: 'center' })
}

const sections = computed(() => {
  const a = settings.value.automation
  const visits = [a.farm, a.harvest, a.plant]
  const purchases = [a.fertilizer_buy_organic, a.fertilizer_buy_normal].filter(Boolean).length
  return [
    { key: 'farm', label: '日常', icon: 'i-carbon-sprout', detail: `巡查与收种 · ${visits.filter(Boolean).length}/3` },
    { key: 'supply', label: '补给', icon: 'i-carbon-shopping-bag', detail: a.dog_auto_feed && a.dog_auto_supply ? '允许点券补粮' : '狗粮与购买' },
    { key: 'fertilizer', label: '施肥', icon: 'i-carbon-humidity', detail: purchases ? `${purchases} 种自动补购` : '施肥与催熟' },
    { key: 'friends', label: '好友', icon: 'i-carbon-user-multiple', detail: a.friend ? '互动已选' : '互动关闭' },
    { key: 'login', label: '重连', icon: 'i-carbon-renew', detail: autoCodeRefresh.value.enabled ? '微信自动恢复' : '断线与重登' },
  ]
})
const allowedCurrencies = computed(() => {
  const a = settings.value.automation
  return [
    a.mystery_shop_allow_gold && '金币',
    a.mystery_shop_allow_coupon && '点券',
    a.mystery_shop_allow_gold_bean && '金豆豆',
  ].filter(Boolean).join('、')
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
      <AutomationSections v-model="section" :sections="sections" scope="farm" label="自动控制分组" />

      <div :hidden="section !== 'farm'" class="auto-columns" data-auto-pane="farm">
        <section class="auto-block">
          <h4 class="auto-title auto-heading">
            <span class="auto-icon"><span aria-hidden="true" class="i-carbon-sprout" /></span>
            农田照料
          </h4>
          <div class="auto-list">
            <BaseSwitch v-model="settings.automation.farm" label="农场巡查（浇水/除草/除虫）" />
            <BaseSwitch v-model="settings.automation.harvest" label="自动收菜" />
            <BaseSwitch v-model="settings.automation.plant" label="自动种菜" />
            <BaseSwitch v-model="settings.automation.farm_push" label="推送触发巡田" />
            <BaseSwitch v-model="settings.automation.land_upgrade" label="自动升级土地" />
            <BaseSwitch v-model="settings.automation.skip_own_weed_bug" label="不除自己草虫" />
            <BaseSwitch v-model="settings.automation.golden_bug_clear" label="自动清除黄金虫" />
            <BaseSwitch v-model="settings.automation.farm_clear_props" label="巡田时清理自家小兔子和发疯大葱" />
            <BaseSwitch v-model="settings.automation.farm_light_fireworks" label="巡田时点燃自家烟花（点燃后移除）" />
          </div>
        </section>
        <section class="auto-block">
          <h4 class="auto-title auto-heading">
            <span class="auto-icon"><span aria-hidden="true" class="i-carbon-gift" /></span>
            收益与奖励
          </h4>
          <div class="auto-list">
            <div class="min-w-0">
              <BaseSwitch v-model="settings.automation.sell" label="自动卖果实" />
              <label v-if="settings.automation.sell" class="block text-sm text-gray-700 dark:text-gray-200">
                自动出售范围
                <select
                  v-model="settings.automation.sell_fruit_scope"
                  aria-describedby="fruit-sale-scope-help"
                  class="mt-1 min-h-11 w-full border border-gray-300 rounded-md bg-white px-2 dark:border-gray-600 dark:bg-gray-800"
                >
                  <option value="normal">仅普通果实</option>
                  <option value="golden">仅黄金果实</option>
                  <option value="both">普通和黄金果实</option>
                </select>
                <span id="fruit-sale-scope-help" class="mt-1 block text-xs text-gray-600 dark:text-gray-300">
                  选中后，符合条件的黄金果实会自动卖出换取金豆豆。
                </span>
              </label>
            </div>
            <div class="min-w-0 space-y-1">
              <BaseSwitch v-model="settings.automation.task" label="自动做任务" />
              <p v-if="settings.automation.task" class="text-xs text-gray-500 leading-5 dark:text-gray-400">
                自动领取作物和变异图鉴的免费等级奖励
              </p>
            </div>
            <div>
              <BaseSwitch v-model="settings.automation.gold_bean_gift" label="自动打开金豆豆藏品礼包" />
              <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                巡田时每次打开背包中的 1 个礼包，不购买，也不打开钻石礼包或种子礼包。
              </p>
            </div>
          </div>
        </section>
      </div>

      <div :hidden="section !== 'supply'" class="auto-columns" data-auto-pane="supply">
        <section class="auto-block space-y-3">
          <h4 class="auto-title">
            <span class="auto-icon"><span aria-hidden="true" class="i-carbon-shopping-bag" /></span>
            神秘商人
          </h4>
          <BaseSwitch v-model="settings.automation.mystery_shop_auto_buy" label="自动购买神秘商人商品" />
          <fieldset class="auto-note auto-stack" :class="{ 'is-cost': settings.automation.mystery_shop_auto_buy }">
            <legend class="px-1 text-sm font-medium">
              可用货币
            </legend>
            <BaseSwitch v-model="settings.automation.mystery_shop_allow_gold" label="金币" aria-label="允许使用金币自动购买" />
            <BaseSwitch v-model="settings.automation.mystery_shop_allow_coupon" label="点券" aria-label="允许使用点券自动购买" />
            <BaseSwitch v-model="settings.automation.mystery_shop_allow_gold_bean" label="金豆豆" aria-label="允许使用金豆豆自动购买" />
            <p class="text-sm" role="status">
              {{ !settings.automation.mystery_shop_auto_buy ? '自动购买已关，保留货币选择' : allowedCurrencies ? `允许使用${allowedCurrencies}` : '未选货币，不会自动购买' }}
            </p>
          </fieldset>
        </section>
        <section class="auto-block space-y-3">
          <h4 class="auto-title">
            <span class="auto-icon"><span aria-hidden="true" class="i-carbon-security" /></span>
            护卫犬
          </h4>
          <div>
            <BaseSwitch v-model="settings.automation.dog_auto_feed" label="自动喂狗" />
            <p class="auto-muted">
              护卫时间不足 6 小时，从背包补 1 份狗粮。
            </p>
          </div>
          <div v-if="settings.automation.dog_auto_feed" class="auto-note is-cost">
            <BaseSwitch v-model="settings.automation.dog_auto_supply" label="无粮时用点券补购狗粮礼包" />
            <p class="mt-1 text-xs text-amber-900 leading-relaxed dark:text-amber-200">
              仅在护卫不足 6 小时且三种狗粮均用完时补购，每天最多 1 包，最多 33 点券，不使用钻石。
            </p>
          </div>
        </section>
      </div>

      <div :hidden="section !== 'fertilizer'" class="auto-stack" data-auto-pane="fertilizer">
        <div class="auto-columns">
          <section class="auto-block space-y-3">
            <h4 class="auto-title">
              <span class="auto-icon"><span aria-hidden="true" class="i-carbon-humidity" /></span>
              施肥规则
            </h4>
            <BaseSelect
              v-model="settings.automation.fertilizer"
              label="施肥策略"
              :options="fertilizerOptions"
              class="flex-1"
            />
            <div>
              <p class="mb-2 font-medium">
                施肥范围
              </p>
              <div class="grid gap-2" style="grid-template-columns: repeat(auto-fit, minmax(min(7rem, 100%), 1fr))">
                <label
                  v-for="option in fertilizerLandTypeOptions"
                  :key="option.value"
                  class="selected-land min-h-11 flex cursor-pointer items-center gap-2 rounded-lg px-3 text-sm"
                >
                  <input
                    v-model="settings.automation.fertilizer_land_types"
                    :value="option.value"
                    type="checkbox"
                    class="h-3.5 w-3.5"
                  >
                  <span>{{ option.label }}</span>
                </label>
              </div>
              <p class="auto-caption">
                只对选中的土地类型施肥。
              </p>
            </div>
            <BaseSwitch
              v-model="settings.automation.fertilizer_multi_season"
              label="多季补肥"
            />
            <div v-if="isFastMatureFertilizerMode(settings.automation.fertilizer)" class="auto-note">
              <div class="mb-2 text-sm text-gray-900 font-medium dark:text-gray-100">
                快成熟判定秒数
              </div>
              <div class="flex flex-wrap items-end gap-4">
                <BaseInput
                  v-model.number="settings.automation.fertilizer_smart_seconds"
                  label="秒数"
                  type="number"
                  min="30"
                  max="3600"
                  class="w-40"
                />
                <span class="pb-2 text-xs text-gray-500 dark:text-gray-400">
                  距离成熟时间 ≤ 此秒数时施肥（默认300秒=5分钟）
                </span>
              </div>
            </div>
          </section>
          <section ref="purchaseEditor" class="auto-block space-y-2">
            <h4 class="auto-title">
              <span class="auto-icon"><span aria-hidden="true" class="i-carbon-inventory-management" /></span>
              化肥库存
            </h4>
            <div class="auto-list">
              <BaseSwitch v-model="settings.automation.fertilizer_gift" label="自动填充化肥" />
              <BaseSwitch v-model="settings.automation.fertilizer_buy_organic" label="自动购买有机化肥" />
              <BaseSwitch v-model="settings.automation.fertilizer_buy_normal" label="自动购买无机化肥" />
            </div>
            <div v-if="settings.automation.fertilizer_buy_organic || settings.automation.fertilizer_buy_normal" class="space-y-3">
              <div v-if="settings.automation.fertilizer_buy_organic" class="space-y-2">
                <div class="font-medium">
                  有机化肥设置
                </div>
                <div class="auto-fields">
                  <BaseInput
                    v-model.number="settings.fertilizerBuyOrganicCount"
                    data-fertilizer-field="fertilizerBuyOrganicCount"
                    label="购买数量"
                    type="number"
                    min="1"
                    max="999"
                  />
                  <BaseInput
                    v-model.number="settings.fertilizerBuyOrganicThresholdHours"
                    data-fertilizer-field="fertilizerBuyOrganicThresholdHours"
                    label="触发阈值 (小时)"
                    type="number"
                    min="1"
                    max="720"
                  />
                </div>
              </div>
              <div v-if="settings.automation.fertilizer_buy_normal" class="space-y-2">
                <div class="font-medium">
                  无机化肥设置
                </div>
                <div class="auto-fields">
                  <BaseInput
                    v-model.number="settings.fertilizerBuyNormalCount"
                    data-fertilizer-field="fertilizerBuyNormalCount"
                    label="购买数量"
                    type="number"
                    min="1"
                    max="999"
                  />
                  <BaseInput
                    v-model.number="settings.fertilizerBuyNormalThresholdHours"
                    data-fertilizer-field="fertilizerBuyNormalThresholdHours"
                    label="触发阈值 (小时)"
                    type="number"
                    min="1"
                    max="720"
                  />
                </div>
              </div>
              <div class="auto-fields">
                <BaseInput
                  v-model.number="settings.fertilizerBuyCheckIntervalMinutes"
                  data-fertilizer-field="fertilizerBuyCheckIntervalMinutes"
                  label="检测间隔 (分钟)"
                  type="number"
                  min="1"
                  max="1440"
                />
              </div>
              <p class="auto-note is-cost">
                {{ templateMode ? '方案应用到在线账号后' : '在线时' }}，新开启的肥料会先检查一次，再按间隔补购。库存低于阈值才购买，两种都缺时先购有机化肥。
              </p>
            </div>
          </section>
        </div>
      </div>

      <div :hidden="section !== 'friends'" class="auto-stack" data-auto-pane="friends">
        <section class="auto-block">
          <h4 class="auto-title auto-heading">
            <span class="auto-icon"><span aria-hidden="true" class="i-carbon-user-multiple" /></span>
            好友互动
          </h4>
          <BaseSwitch v-model="settings.automation.friend" label="自动好友互动" />
          <div v-if="settings.automation.friend" class="auto-columns border-t pt-2" style="border-color: var(--surface-border)">
            <div class="auto-list">
              <BaseSwitch v-model="settings.automation.friend_steal" label="自动偷菜" />
              <BaseSwitch v-model="settings.automation.friend_help" label="自动帮忙" />
              <BaseSwitch v-model="settings.automation.friend_bad" label="自动捣乱" />
              <BaseSwitch v-model="settings.automation.friend_golden_bug" label="自动放黄金虫" />
              <BaseSwitch v-model="settings.automation.friend_help_exp_limit" label="经验满只帮护主犬" />
            </div>
            <div class="auto-stack">
              <div v-if="settings.automation.friend_golden_bug" class="auto-fields">
                <BaseInput
                  v-model.number="settings.goldenBugKeepCount"
                  label="黄金虫保留数量"
                  type="number"
                  min="0"
                  max="9999"
                />
                <BaseInput
                  v-model.number="settings.goldenBugRoundLimit"
                  label="黄金虫单轮上限"
                  type="number"
                  min="1"
                  max="100"
                />
              </div>
              <div>
                <BaseInput
                  v-model.number="settings.autoAcceptFriendMinLevel"
                  label="自动通过好友最低等级"
                  type="number"
                  min="0"
                  max="200"
                />
                <p class="auto-caption">
                  设为 0 时，自动通过好友申请不限制等级。
                </p>
              </div>
            </div>
          </div>
          <p v-else class="auto-muted">
            开启后可以分别设置偷菜、帮忙、捣乱和通过好友申请的条件。
          </p>
        </section>
        <FriendBadTarget
          v-if="!templateMode && currentAccountId && settings.friendBadTarget !== undefined
            && ((settings.automation.friend && settings.automation.friend_bad) || settings.friendBadTarget)"
          :key="String(currentAccountId)"
          v-model="settings.friendBadTarget"
          :account-id="String(currentAccountId)"
          :disabled="saving"
        />
      </div>

      <div :hidden="section !== 'login'" class="auto-stack" data-auto-pane="login">
        <section class="auto-block space-y-3">
          <h4 class="auto-title">
            <span class="auto-icon"><span aria-hidden="true" class="i-carbon-renew" /></span>
            微信断线自动恢复
          </h4>
          <div class="auto-columns">
            <div>
              <BaseSwitch v-model="autoCodeRefresh.enabled" :label="templateMode ? '启用' : '微信断线自动恢复'" />
              <p class="auto-muted">
                微信会先尝试重连，重试耗尽或被顶号时再自动换 Code。QQ 只重试连接。在线时无需手动重连。
              </p>
            </div>
            <div class="auto-fields">
              <BaseInput
                v-model.number="autoCodeRefresh.intervalMinutes"
                label="断线重试(分钟)"
                type="number"
                min="1"
                max="1440"
                placeholder="60"
              />
              <BaseButton
                v-if="showRunAutoCodeRefresh"
                variant="secondary"
                size="sm"
                class="min-h-11"
                :loading="autoCodeRefreshing"
                :disabled="saving"
                @click="emit('runAutoCodeRefresh')"
              >
                <span class="i-carbon-renew mr-1" />
                手动换 Code 重连
              </BaseButton>
            </div>
          </div>
        </section>
        <section class="auto-block space-y-3">
          <BaseSwitch v-if="templateMode" v-model="includeKickoutRelogin" label="将重登延迟纳入默认方案" />
          <div v-if="!templateMode || includeKickoutRelogin" class="space-y-3">
            <h4 class="auto-title">
              <span class="auto-icon"><span aria-hidden="true" class="i-carbon-user-access" /></span>
              被顶号后自定义重登延迟
            </h4>
            <div class="auto-fields">
              <BaseInput
                v-model.number="settings.kickoutRelogin.delayMinutes"
                label="重登延迟 (分钟)"
                type="number"
                min="0"
                max="4320"
                placeholder="0=默认规则"
              />
              <BaseInput
                v-model.number="settings.kickoutRelogin.maxAttempts"
                label="每日接管次数上限"
                type="number"
                min="0"
                max="50"
                placeholder="0=默认 5 次"
              />
              <label class="flex flex-col gap-1.5">
                设置有效期至
                <input v-model="settings.kickoutRelogin.validUntil" type="datetime-local" class="w-full px-3">
              </label>
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <button
                type="button"
                class="auto-button"
                @click="addKickoutValidMinutes(360)"
              >
                +6小时
              </button>
              <button
                type="button"
                class="auto-button"
                @click="addKickoutValidMinutes(1440)"
              >
                +24小时
              </button>
              <button
                type="button"
                class="auto-button"
                @click="settings.kickoutRelogin.validUntil = ''"
              >
                不限期
              </button>
              <p v-if="kickoutValidRemainText" class="text-xs text-orange-500">
                设置剩余有效：{{ kickoutValidRemainText }}
              </p>
            </div>
            <p class="auto-note">
              延迟填 0 或过期后按 5 分钟、30 分钟、1 小时、3 小时逐步重试。有效期内按自定义延迟重登。
              每日接管次数填 0 时默认 5 次，最多可设 50 次，北京时间零点重置。
            </p>
          </div>
        </section>
      </div>

      <footer class="auto-savebar">
        <div v-if="purchaseIssue" class="auto-row auto-note is-cost grow basis-full text-sm">
          <span role="alert">{{ purchaseIssue.message }}</span>
          <button type="button" class="auto-button" @click="focusPurchaseIssue">
            去修改
          </button>
        </div>
        <span v-else-if="purchaseChanges && !templateMode" class="auto-note is-cost grow basis-full text-xs">
          {{ purchaseChanges }}
        </span>
        <span v-if="dirty" class="auto-pending" role="status">有未保存的修改</span>
        <span v-else class="auto-muted">{{ templateMode ? '只修改默认方案' : '一次保存全部分组' }}</span>
        <BaseButton
          variant="primary"
          size="sm"
          :loading="saving"
          :disabled="!!purchaseIssue"
          @click="emit('save')"
        >
          {{ saveLabel }}
        </BaseButton>
      </footer>
    </div>

    <div :hidden="section !== 'fertilizer'">
      <ScheduledRipenCard
        v-if="currentAccountId && !templateMode"
        :key="String(currentAccountId)"
        :account-id="String(currentAccountId)"
      />
    </div>
  </div>
</template>

<style scoped>
.selected-land {
  color: var(--auto-muted);
  background: var(--surface-3);
}

.selected-land:has(:checked) {
  color: var(--auto-accent);
  background: var(--auto-tint);
}
</style>
