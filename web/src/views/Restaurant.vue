<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import ConfirmModal from '@/components/ConfirmModal.vue'
import RestaurantHistory from '@/components/RestaurantHistory.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import { groups, localTime, staffRoles, useRestaurant, views } from '@/composables/useRestaurant'
import { useAccountStore } from '@/stores/account'

const account = useAccountStore()
const {
  accountId,
  online,
  view,
  visitors,
  friend,
  state,
  automation,
  draft,
  quote,
  receipt,
  swapReceipt,
  entries,
  busy,
  loading,
  saving,
  posting,
  saved,
  loadingPolicy,
  readError,
  policyError,
  budgetValid,
  canSave,
  canCheck,
  checkItem,
  checked,
  consent,
  staffValid,
  tuitionValid,
  needsStudyConsent,
  needsHireConsent,
  needsMoochConsent,
  needsMoochRepeatConsent,
  reviewCheck,
  dirty,
  expired,
  load,
  refresh,
  settings,
  review,
  operate,
} = useRestaurant()

const edit = ref(false)
const showHistory = ref(false)
const query = ref('')
const actionable = ref(false)
const friendName = ref('')
const pageSize = 20
const limit = ref(pageSize)
const profile = computed(() => state.value?.profile)
const roster = computed(() => visitors.value && !friend.value)
const rows = computed(() => entries.value.filter(row =>
  (!actionable.value || row.action) && (!query.value || row.label.includes(query.value) || row.detail?.includes(query.value)),
))
const friends = computed(() => state.value?.friends?.filter(person => !query.value || person.name.includes(query.value)) ?? [])
const count = computed(() => roster.value ? friends.value.length : rows.value.length)
const emptyMessage = computed(() => {
  if (count.value)
    return ''
  if (query.value || actionable.value)
    return '没有符合筛选的项目。'
  if (roster.value)
    return '本次没有可访问的好友。'
  if (state.value?.shopUnconfirmed) {
    if (view.value === 'menu' || view.value === 'staff' || (view.value === 'events' && state.value.note))
      return ''
    return `本次没有可显示的${views[view.value]}。`
  }
  return '本次没有可显示的项目。'
})
const actionCount = computed(() => entries.value.filter(row => row.action).length)
const selectedAccount = computed(() => account.currentAccount?.name || '当前账号')
const confirmMooch = computed(() => needsMoochConsent.value || needsMoochRepeatConsent.value)
const moochRisk = computed(() => needsMoochRepeatConsent.value
  ? `账号「${selectedAccount.value}」\n多次自动偷吃不设每日次数上限。每次仍需游戏许可，同一好友至少间隔 30 分钟。遇到守卫可能损失物品，损失种类和数量无法预知。遇到守卫、损失或未确认结果后自动关闭此项。\n物品损失不受美食金币保底保护。`
  : `账号「${selectedAccount.value}」\n遇到守卫可能损失物品，损失种类和数量无法预知。每天最多自动偷吃一次，遇到守卫、损失或未确认结果后自动关闭此项。\n物品损失不受美食金币保底保护。`)
const consentTitle = computed(() => {
  if (needsStudyConsent.value)
    return confirmMooch.value || needsHireConsent.value ? '确认托管风险和偷师学费？' : '允许付费偷师？'
  if (needsHireConsent.value)
    return confirmMooch.value ? '允许自动偷吃和雇佣？' : '允许自动雇佣？'
  return needsMoochRepeatConsent.value ? '允许多次自动偷吃？' : '允许自动偷吃？'
})
const consentMessage = computed(() => {
  const policy = consent.value
  const intro = confirmMooch.value ? moochRisk.value : `账号「${selectedAccount.value}」`
  if (!policy)
    return intro
  const study = needsStudyConsent.value
    ? `\n每次偷师最多 ${policy.studyMaxCoins} 美食金币。派遣先预留，收回时按实际学费结算。自动付款仅限本账号托管派出的任务。手动派遣需付费时请手动收回，免费任务可按收回开关自动处理。`
    : ''
  const budget = `每日共用上限 ${policy.dailyCoins}，余额至少保留 ${policy.reserveCoins}。`
  if (!needsHireConsent.value)
    return study ? `${intro}${study}\n${budget}` : intro
  const roles = staffRoles.map(([key, label]) => `${label} ${policy[key]} 人`).join('、')
  const scope = policy.hireFriends ? '系统员工和允许互动的好友' : '仅系统员工'
  const terms = `${roles}，每次雇佣 ${policy.hireHours} 小时。${scope}。\n首次缺人和到期后自动补岗，可能更换员工。每人最多 ${policy.hireMaxCoins} 美食金币。`
  return study ? `${intro}\n${budget}\n${terms}${study}` : `${intro}\n${terms}\n${budget}`
})
const prompt = computed(() => {
  if (!quote.value)
    return ''
  const target = friend.value ? `，好友「${friendName.value}」` : ''
  const risk = quote.value.kind === 'mooch' ? '\n物品损失不受美食金币保底保护。' : ''
  if (quote.value.tuitionMax)
    return `${selectedAccount.value}${target}。\n${quote.value.detail}\n当前仅预留额度。若完成时需付费，请手动收回并确认学费。免费任务可按收回开关自动处理。`
  return `${selectedAccount.value}${target}。\n${quote.value.detail}\n本次消耗 ${quote.value.cost} 美食金币。${risk}`
})
function pendingCost(item: { cost: number, costUnclear?: boolean }) {
  const amount = `已占用 ${item.cost} 美食金币额度`
  if (!item.costUnclear)
    return amount
  return item.cost ? `费用未确认，${amount}` : '费用未确认，请在小游戏核对实际扣费'
}
const checkPrompt = computed(() => {
  const item = checkItem.value
  if (!item)
    return ''
  if (item === automation.value?.tuitionItem)
    return `${selectedAccount.value} · 北京时间 ${localTime(item.at)}\n确认已在小游戏处理这次偷师？将结束 ${item.cost} 美食金币的预留，关闭餐厅托管和付费偷师，今天暂停付费。不会提交结算或记入支出。`
  return `${selectedAccount.value} · 北京时间 ${localTime(item.at)}\n${item.label}\n${pendingCost(item)}。\n核对后会关闭餐厅总托管，不会重发操作或退还额度。冷却期仍生效，再次操作前请手动核实。\n如付费结果存疑，今天暂停所有付费操作。`
})
const statusLine = computed(() => {
  if (policyError.value)
    return '托管设置待核对'
  if (!automation.value)
    return '正在读取托管设置'
  if (!automation.value.policy.enabled)
    return '托管已关闭'
  return automation.value.nextAt ? `下次检查 ${localTime(automation.value.nextAt)}` : '托管已开启，暂未安排检查'
})

watch([accountId, online, () => account.currentAccount?.gid], () => {
  edit.value = false
  showHistory.value = false
  friendName.value = ''
  query.value = ''
  actionable.value = false
}, { flush: 'sync' })
watch([view, friend, () => state.value?.shopUnconfirmed === true], () => {
  query.value = ''
  actionable.value = false
})
watch([query, actionable, view, friend], () => {
  limit.value = pageSize
})

function visit(gid: string, name: string) {
  if (busy.value || loading.value)
    return
  friendName.value = name
  void load(view.value, gid)
}
</script>

<template>
  <section class="restaurant auto-surface auto-stack" aria-label="餐厅经营">
    <div v-if="!online" class="auto-block py-10 text-center" role="status">
      <span class="i-fas-utensils mb-2 inline-block text-2xl opacity-60" aria-hidden="true" />
      <p>{{ !accountId ? '请先选择账号。' : '账号尚未连接，连接后会自动读取餐厅。' }}</p>
    </div>
    <template v-else>
      <header class="shopfront ui-card">
        <div class="auto-row">
          <div class="min-w-0 flex-1">
            <p class="auto-muted">
              {{ selectedAccount }} · {{ state ? `北京时间 ${localTime(state.readAt)}` : '餐厅经营' }}
            </p>
            <h1 class="mt-1 flex flex-wrap items-center gap-2 text-lg font-bold sm:text-xl">
              <span class="accent i-fas-utensils" aria-hidden="true" />
              {{ profile?.name || '我的餐厅' }}
              <span v-if="profile?.level" class="badge">Lv.{{ profile.level }}</span>
            </h1>
          </div>
          <BaseButton variant="secondary" :disabled="busy" :loading="loading" @click="refresh">
            <span v-if="!loading" class="i-carbon-renew mr-1.5" aria-hidden="true" />
            {{ loading ? '读取中' : '刷新' }}
          </BaseButton>
        </div>
        <dl v-if="profile" class="metrics">
          <div>
            <dt>当前订单</dt><dd>{{ profile.orders ?? '—' }}</dd>
          </div>
          <div>
            <dt>剩余份数</dt><dd>{{ profile.stock ?? '—' }}</dd>
          </div>
          <div>
            <dt>经验</dt><dd>{{ profile.exp ?? '—' }}</dd>
          </div>
          <div>
            <dt>预计售罄</dt><dd>{{ localTime(profile.sellOutAt) }}</dd>
          </div>
        </dl>
        <button type="button" class="manage auto-row" :aria-expanded="edit" aria-controls="restaurant-settings" @click="edit = !edit">
          <span class="flex flex-wrap items-center gap-2">
            <span class="accent i-carbon-settings text-lg" aria-hidden="true" />
            <strong>托管与预算</strong>
            <span class="auto-muted">{{ statusLine }}</span>
            <span v-if="automation?.pending" class="auto-pending">{{ automation.pending }} 项待核对</span>
            <span v-if="dirty" class="auto-pending">未保存</span>
          </span>
          <span :class="edit ? 'i-carbon-chevron-up' : 'i-carbon-chevron-down'" aria-hidden="true" />
        </button>
        <button
          v-if="automation?.history" type="button" class="manage auto-row" :aria-expanded="showHistory"
          aria-controls="restaurant-history" @click="showHistory = !showHistory"
        >
          <span class="flex flex-wrap items-center gap-2">
            <span class="accent i-carbon-chart-bar text-lg" aria-hidden="true" />
            <strong>经营记录</strong>
            <span class="auto-muted">操作明细与近 7 天统计</span>
          </span>
          <span :class="showHistory ? 'i-carbon-chevron-up' : 'i-carbon-chevron-down'" aria-hidden="true" />
        </button>
      </header>
      <RestaurantHistory v-if="automation?.history && showHistory" :history="automation.history" :pending="automation.pending" />

      <div v-if="policyError" role="alert" class="auto-note is-cost auto-row">
        <span>{{ policyError }}</span>
        <BaseButton v-if="!edit" variant="secondary" :disabled="busy || loadingPolicy" @click="settings()">
          重新读取设置
        </BaseButton>
      </div>
      <div v-if="checked" class="auto-note" role="status">
        {{ checked }}
      </div>
      <p v-if="automation?.paymentBlocked" class="auto-note is-cost" role="status">
        已暂停所有付费操作，包括手动操作。
        <span v-if="automation.paymentPending !== false">待核的扣费记录会跨天保留，请先在小游戏核对。</span>
        <span v-if="automation.paymentHeldToday">
          当天暂停持续到北京时间次日零点。届时如无待核费用，付费限制解除。总托管若已关闭，需手动开启。
        </span>
      </p>
      <div v-if="automation?.tuitionHeld" class="auto-note auto-row" role="status">
        <div>
          <strong>偷师预留 {{ automation.tuitionHeld }} 美食金币</strong>
          <p>预留额暂时不能用于其他操作。确认扣费后才计入支出。</p>
        </div>
        <button
          v-if="automation.tuitionItem" type="button" class="auto-button"
          :disabled="busy || !canCheck || !automation.tuitionItem.canCheck" @click="reviewCheck(automation.tuitionItem)"
        >
          已在游戏处理学费
        </button>
      </div>
      <div v-if="automation?.moochStop" class="auto-note is-cost" role="status">
        <strong>最近停用自动偷吃 · 北京时间 {{ localTime(automation.moochStop.at) }}</strong>
        <p>{{ automation.moochStop.message }}</p>
      </div>
      <section v-if="automation?.pending" class="auto-block" aria-label="待核对记录">
        <p class="auto-title">
          请在小游戏核对 {{ automation.pending }} 项操作
        </p>
        <p class="auto-caption mt-1">
          免费换菜可在读取「菜品」时自动核对已上架的目标菜。开启总托管后会定期核对可确认的任务、活动和菜品，不重发原操作。扣费不明的操作仍需在小游戏确认。
        </p>
        <p class="auto-caption mt-1">
          {{ dirty ? '请先保存或放弃设置更改，再标记核对结果。' : '核对前请勿重复操作。标记后会关闭餐厅总托管，不重发操作，也不退还额度。' }}
        </p>
        <ul v-if="automation.pendingItems?.length" class="rows">
          <li v-for="item in automation.pendingItems" :key="item.id">
            <div class="min-w-0 flex-1">
              <strong>{{ item.label }}</strong>
              <p class="auto-caption">
                北京时间 {{ localTime(item.at) }} · {{ pendingCost(item) }}
              </p>
            </div>
            <button v-if="item.view" type="button" class="auto-button" :disabled="!canCheck || busy" @click="load(item.view)">
              重新核对{{ views[item.view] }}
            </button>
            <button v-if="item.canCheck" type="button" class="auto-button" :disabled="!canCheck || busy" @click="reviewCheck(item)">
              标记已核对
            </button>
            <span v-else class="auto-muted">暂不可标记，请稍后刷新。</span>
          </li>
        </ul>
      </section>

      <section v-if="edit" id="restaurant-settings" class="auto-block auto-stack" aria-label="托管与预算">
        <template v-if="automation && draft">
          <div>
            <BaseSwitch v-model="draft.enabled" :disabled="busy || loadingPolicy" label="开启餐厅托管" />
            <p class="auto-muted">
              只执行已勾选的项目。关闭托管后仍可手动操作。
            </p>
          </div>
          <div class="choices">
            <section v-for="group in groups" :key="group.title">
              <h3 class="accent font-semibold">
                {{ group.title }}
              </h3>
              <BaseSwitch
                v-for="[key, label] in group.options" :key="key"
                v-model="draft[key]" :label="label" :disabled="busy || loadingPolicy"
              />
            </section>
          </div>
          <div v-if="draft.friendClean" class="auto-stack">
            <BaseSwitch v-model="draft.friendCleanStopNoExp" :disabled="busy || loadingPolicy" label="无经验时暂停帮扫" />
            <p class="auto-muted">
              打扫成功后，回执明确给出 0 经验，或连续两次未列出经验时，暂停当天的自动帮扫。次日恢复，仍可手动打扫。
            </p>
            <p v-if="automation.friendCleanPaused" class="auto-caption" role="status">
              今日已暂停自动帮扫。
            </p>
            <p v-else-if="automation.policy.friendCleanStopNoExp && automation.friendCleanNoExp === 1" class="auto-caption">
              上次帮扫成功，回执未列出经验。
            </p>
          </div>
          <div v-if="draft.mooch" class="auto-stack">
            <BaseSwitch v-model="draft.moochBatch" :disabled="busy || loadingPolicy" label="先按好友名单筛选" />
            <p class="auto-muted">
              开启后，微信一次查整表，QQ 每轮最多查 35 人。每轮最多进一家，进店后再确认资格。
              名单未标明可偷吃时会跳过偷吃。关闭后恢复逐店确认。
            </p>
            <BaseSwitch v-model="draft.moochRepeat" :disabled="busy || loadingPolicy" label="按资格多次尝试" />
            <p class="auto-muted">
              默认每天最多尝试一次。开启多次后不设每日次数上限，每次仍需游戏许可，同一好友至少间隔 30 分钟。游戏拒绝后当天暂停。
            </p>
            <p v-if="automation.moochPaused" class="auto-caption" role="status">
              今日已暂停自动偷吃，修改次数设置不会重置。
            </p>
            <p v-else-if="automation.moochUsed && !automation.policy.moochRepeat" class="auto-caption" role="status">
              今日已尝试一次。
            </p>
          </div>
          <p class="auto-muted">
            好友互动遵循好友开关、黑名单和静默设置。默认只偷师免学费的菜品。要自动派遣和收回，请同时开启两项。偷吃可能损失物品，不受美食金币保底保护。手动偷吃需逐次确认。
          </p>
          <div>
            <h3 class="auto-title mb-2">
              美食金币预算
            </h3>
            <div class="auto-fields">
              <BaseInput v-model="draft.dailyCoins" label="每日最多使用" type="number" :min="0" :max="100000000" :step="1" :disabled="busy || loadingPolicy" />
              <BaseInput v-model="draft.reserveCoins" label="余额至少保留" type="number" :min="0" :max="100000000" :step="1" :disabled="busy || loadingPolicy" />
            </div>
            <p class="auto-caption">
              手动和托管共用预算。每日上限为 0 时仅处理免费项目。今日已用 {{ automation.spent }}，含待核对金额。
            </p>
            <p v-if="!budgetValid" class="auto-note is-cost mt-2" role="alert">
              请输入 0 到 1 亿之间的整数。
            </p>
          </div>
          <section class="hire-settings" aria-label="员工补岗">
            <BaseSwitch v-model="draft.hire" :disabled="busy || loadingPolicy" label="自动雇佣，补齐空岗" />
            <p class="auto-muted">
              按岗位目标补人，首次缺员和员工到期都生效。每轮最多雇一人，优先低价，同价优先系统员工。
            </p>
            <template v-if="draft.hire">
              <div class="role-fields">
                <BaseInput
                  v-for="[key, label] in staffRoles" :key="key" v-model="draft[key]" type="number" :label="`${label}目标人数`"
                  :min="0" :max="20" :step="1" :disabled="busy || loadingPolicy"
                />
              </div>
              <div class="auto-fields">
                <BaseInput v-model="draft.hireMaxCoins" label="每人最多花费美食金币" type="number" :min="0" :max="100000000" :step="1" :disabled="busy || loadingPolicy" />
                <div>
                  <p class="auto-caption mb-1">
                    每次雇佣时长
                  </p>
                  <div class="hours" role="group" aria-label="雇佣时长">
                    <button
                      v-for="hours in [6, 12, 24]" :key="hours" class="filter" type="button"
                      :disabled="busy || loadingPolicy" :aria-pressed="draft.hireHours === hours" @click="draft.hireHours = hours"
                    >
                      {{ hours }} 小时
                    </button>
                  </div>
                </div>
              </div>
              <BaseSwitch v-model="draft.hireFriends" :disabled="busy || loadingPolicy" label="允许雇佣好友" />
              <p class="auto-caption">
                默认仅雇系统员工。可雇好友受名单、黑名单和互动时段限制。自动雇佣受单笔上限和共用预算限制，0 表示只雇免费员工。
              </p>
              <p v-if="!staffValid" class="auto-note is-cost" role="alert">
                每个岗位填 0 到 20 的整数，至少一项大于 0。每人花费上限填 0 到 1 亿的整数。
              </p>
            </template>
          </section>
          <section class="hire-settings" aria-label="偷师学费">
            <BaseSwitch v-model="draft.studyTuition" label="允许付费偷师" :disabled="busy || loadingPolicy" />
            <p class="auto-muted">
              只使用美食金币。自动派遣需开启偷师和收回，派遣前核对余额并预留学费，完成后按实际费用结算。手动派遣需付费时请手动收回，免费任务可按收回开关自动处理。
            </p>
            <template v-if="draft.studyTuition">
              <BaseInput v-model="draft.studyMaxCoins" label="每次偷师最多花费美食金币" type="number" :min="1" :max="100000000" :step="1" :disabled="busy || loadingPolicy" />
              <p v-if="!tuitionValid" class="auto-note is-cost" role="alert">
                请设置 1 到 1 亿之间的整数上限。
              </p>
              <p v-else-if="!draft.dailyCoins || !draft.recall || !draft.study" class="auto-caption">
                付费托管需要每日预算大于 0，同时开启「偷师未学菜品」和「收回偷师」。
              </p>
            </template>
          </section>
          <div v-if="automation.last" class="auto-note" :class="{ 'is-cost': !automation.last.confirmed }">
            <strong>最近操作 · {{ localTime(automation.last.at) }}</strong>
            <p>{{ automation.last.message }}</p>
          </div>
          <footer class="auto-savebar">
            <span class="auto-muted" role="status">{{ dirty ? '更改尚未生效' : saved ? '设置已保存' : '当前账号的设置' }}</span>
            <button type="button" class="auto-button" :disabled="busy || loadingPolicy" @click="settings('reload')">
              {{ dirty ? '放弃更改并重读' : '重新读取' }}
            </button>
            <button class="auto-button is-primary" type="button" :disabled="busy || !canSave" @click="settings('save')">
              {{ saving && !checkItem ? '保存中' : '保存设置' }}
            </button>
          </footer>
        </template>
        <BaseButton v-else variant="secondary" :loading="loadingPolicy" :disabled="busy" @click="settings()">
          重新读取设置
        </BaseButton>
      </section>

      <div class="auto-block">
        <nav class="sections" aria-label="餐厅功能">
          <button
            v-for="(name, key) in views" :key="key" type="button" :aria-pressed="view === key"
            :disabled="busy" @click="view !== key && load(key)"
          >
            {{ name }}
          </button>
        </nav>
        <div v-if="receipt" class="auto-note mt-3" :class="{ 'is-cost': !receipt.confirmed }" role="status">
          <template v-if="swapReceipt === 'reread'">
            <strong>上次换菜的原始回执未确认</strong>
            <p>已重新读取菜品，请以当前槽位和最新核对记录为准。</p>
          </template>
          <template v-else>
            <strong>{{ receipt.confirmed ? '操作已确认' : '操作未确认' }}</strong>
            <p>{{ receipt.message }}</p>
          </template>
          <span v-for="(item, i) in receipt.rewards" :key="i" class="mr-3">{{ item.name }} × {{ item.count }}</span>
          <p v-if="!receipt.confirmed && !state && !loading">
            操作不会自动重发，请刷新状态后核对。
          </p>
          <p v-if="receipt.sceneRecoveryRequired && !state">
            正在恢复农场连接，请稍后刷新。
          </p>
        </div>
        <div v-if="loading" role="status" class="auto-muted py-8 text-center">
          正在读取{{ views[view] }}…
        </div>
        <div v-else-if="!state" class="auto-row mt-3">
          <p v-if="readError" role="alert">
            {{ readError }}
          </p>
          <BaseButton v-if="visitors && friend" variant="secondary" :disabled="busy" @click="load(view)">
            返回好友列表
          </BaseButton>
          <BaseButton :disabled="busy" @click="refresh">
            重新读取
          </BaseButton>
        </div>
        <template v-else>
          <div v-if="expired || state.sceneRecoveryRequired" class="auto-note is-cost auto-row mt-3" role="status">
            <span>{{ expired ? '操作信息已过期，请刷新后再确认。' : '农场场景正在恢复，请稍后刷新。' }}</span>
            <BaseButton variant="secondary" :disabled="busy" @click="refresh">
              刷新状态
            </BaseButton>
          </div>
          <div v-if="visitors && friend" class="auto-row mt-3">
            <h2 class="auto-title">
              {{ friendName }}的餐厅
            </h2>
            <BaseButton variant="secondary" :disabled="busy" @click="load(view)">
              返回好友列表
            </BaseButton>
          </div>
          <p v-if="state.shopUnconfirmed" class="auto-note mt-3" role="status">
            暂未确认开店状态。你仍可查看任务和活动，暂时不能领奖。请在小游戏里确认开店后刷新。
          </p>
          <p v-else-if="view === 'menu' || view === 'staff'" class="mt-4">
            <span class="i-fas-coins mr-1.5 inline-block text-amber-500" aria-hidden="true" />
            可用美食金币 <strong>{{ state.coins ?? '暂未读到余额' }}</strong>
          </p>
          <p v-if="state.note" class="auto-note mt-3">
            {{ state.note }}
          </p>
          <div v-if="state.studyHost && !expired && !state.sceneRecoveryRequired" class="auto-note auto-row mt-3">
            <span>派遣店主：{{ state.studyHost.name }}</span>
            <BaseButton variant="secondary" :disabled="busy" @click="visit(state.studyHost.gid, state.studyHost.name)">
              前往{{ state.studyHost.name }}的餐厅
            </BaseButton>
          </div>
          <p v-if="roster" class="auto-caption mt-3">
            选择一位好友后才会进入对方餐厅。
          </p>
          <div v-if="roster || entries.length > 6 || query || actionable" class="auto-row mt-3">
            <BaseInput v-model="query" clearable :aria-label="roster ? '搜索好友' : '搜索当前列表'" :placeholder="roster ? '搜索好友' : '搜索当前列表'" class="min-w-0 flex-1" />
            <button v-if="!roster && !state.shopUnconfirmed" type="button" :aria-pressed="actionable" class="filter" @click="actionable = !actionable">
              仅可操作 · {{ actionCount }}
            </button>
          </div>
          <div v-if="roster" class="friend-list mt-3">
            <button v-for="person in friends.slice(0, limit)" :key="person.gid" type="button" :disabled="busy" @click="visit(person.gid, person.name)">
              <span class="i-carbon-user-avatar" aria-hidden="true" />
              <span>{{ person.name }}</span>
              <span class="i-carbon-chevron-right" aria-hidden="true" />
            </button>
          </div>
          <ul v-else class="rows">
            <li v-for="(row, index) in rows.slice(0, limit)" :key="index">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <strong class="text-base">{{ row.label }}</strong>
                  <span v-if="row.status" class="badge">{{ row.status }}</span>
                </div>
                <p v-if="row.detail" class="auto-caption">
                  {{ row.detail }}
                </p>
                <div v-if="row.progress != null && row.total && row.total > 0" class="progress">
                  <progress :aria-label="row.label" :max="row.total" :value="row.progress" />
                  <span>{{ row.progress }} / {{ row.total }}</span>
                </div>
                <div v-if="row.rewards?.length" class="rewards">
                  <span v-for="(item, i) in row.rewards" :key="i">{{ item.name }} × {{ item.count }}</span>
                </div>
              </div>
              <button v-if="row.action" type="button" class="auto-button is-primary" :disabled="busy" @click="review(row.action)">
                {{ row.action.label }}<span v-if="row.action.cost"> · {{ row.action.cost }} 美食金币</span>
              </button>
            </li>
          </ul>
          <p v-if="emptyMessage" class="auto-muted py-6 text-center">
            {{ emptyMessage }}
          </p>
          <BaseButton v-else-if="count > limit" variant="secondary" block @click="limit += pageSize">
            显示更多（剩余 {{ count - limit }}）
          </BaseButton>
        </template>
      </div>
      <Teleport to="body">
        <ConfirmModal
          :show="!!quote" :title="quote?.label" :message="prompt" :loading="posting"
          :type="quote?.manualOnly || quote?.kind === 'mooch' ? 'danger' : 'primary'" confirm-text="确认执行"
          @close="quote = undefined" @cancel="quote = undefined" @confirm="operate"
        />
        <ConfirmModal
          :show="!!checkItem" title="确认已在小游戏核对？" :message="checkPrompt" :loading="saving"
          type="danger" confirm-text="已在小游戏核对"
          @close="checkItem = undefined" @cancel="checkItem = undefined" @confirm="settings('check')"
        />
        <ConfirmModal
          :show="!!consent" :title="consentTitle" :message="consentMessage" :loading="saving"
          type="danger" confirm-text="接受风险并保存"
          @close="consent = undefined" @cancel="consent = undefined" @confirm="settings('accept')"
        />
      </Teleport>
    </template>
  </section>
</template>

<style scoped>
.restaurant {
  container: restaurant / inline-size;
  font-variant-numeric: tabular-nums;
  --accent: var(--theme-primary);
}
.accent {
  color: var(--accent);
}
.shopfront {
  padding: calc(var(--auto-space) + 0.4rem) var(--auto-space) 0;
  position: relative;
  overflow: hidden;
  border-radius: 1rem;
  background: linear-gradient(110deg, var(--surface-1), color-mix(in srgb, var(--surface-1) 85%, #e9b550));
}
.shopfront::before {
  content: '';
  position: absolute;
  inset: 0 0 auto;
  height: 0.38rem;
  background: repeating-linear-gradient(90deg, var(--accent) 0 1.3rem, transparent 1.3rem 2.6rem);
  opacity: 0.72;
}
.metrics {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr)) minmax(9rem, 1fr);
  gap: 0.8rem;
  margin: 1rem 0 0.85rem;
}
.metrics dt {
  color: var(--auto-muted);
  font-size: 0.8125rem;
}
.metrics dd {
  font-size: 1.05rem;
  margin-top: 0.15rem;
  font-weight: 650;
}
.manage {
  border-top: 1px solid var(--surface-border);
  padding: 0.7rem 0;
  margin-top: 0.8rem;
  width: 100%;
  min-height: 3rem;
  text-align: left;
}
.manage + .manage {
  margin-top: 0;
}
.restaurant .auto-savebar {
  position: static;
}
.hire-settings {
  display: grid;
  gap: 0.65rem;
  border-top: 1px solid var(--surface-border);
  padding-top: 0.7rem;
}
.role-fields,
.hours {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.5rem;
}
.role-fields {
  align-items: end;
}
.hours {
  background: var(--surface-3);
  border-radius: 0.75rem;
  padding: 0.15rem;
}
.choices,
.friend-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
  gap: 0.7rem;
}
.choices section,
.friend-list button {
  background: var(--surface-2);
  border: 1px solid var(--surface-border);
  padding: 0.75rem;
  border-radius: 0.85rem;
}
.friend-list button {
  display: grid;
  text-align: left;
  grid-template-columns: 1.25rem 1fr auto;
  align-items: center;
  gap: 0.6rem;
  min-height: 2.8rem;
}
.friend-list button:hover {
  border-color: var(--accent);
}
.sections {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  background: var(--surface-3);
  padding: 0.25rem;
  border-radius: 0.9rem;
}
.sections button,
.filter {
  padding: 0.4rem;
  min-height: 2.65rem;
  font-weight: 600;
  color: var(--auto-muted);
  border-radius: 0.65rem;
}
.sections button[aria-pressed='true'],
.filter[aria-pressed='true'] {
  background: var(--surface-1);
  box-shadow: var(--surface-shadow-soft);
  color: var(--accent);
}
.filter {
  border: 1px solid var(--surface-border);
}
.filter[aria-pressed='true'] {
  border-color: var(--accent);
}
.rows li {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.8rem;
  padding: 1rem 0;
}
.rows li > div {
  flex-basis: min(100%, 13rem);
}
.rows li + li {
  border-top: 1px solid var(--surface-border);
}
.rows li:last-child {
  padding-bottom: 0.25rem;
}
.badge {
  display: inline-block;
  font-size: 0.7625rem;
  color: var(--accent);
  background: var(--auto-tint);
  padding: 0.125rem 0.5rem;
  border-radius: 0.55rem;
}
.progress,
.rewards {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  margin-top: 0.5rem;
  gap: 0.4rem 0.8rem;
  font-size: 0.8125rem;
  color: var(--auto-muted);
}
.progress progress {
  height: 0.42rem;
  width: min(100%, 10rem);
  overflow: hidden;
  border-radius: 1rem;
  appearance: none;
  border: 0;
  background: var(--surface-3);
  accent-color: var(--accent);
}
.progress progress::-webkit-progress-bar {
  background: var(--surface-3);
}
.progress progress::-webkit-progress-value {
  background: var(--accent);
  border-radius: 1rem;
}
@container restaurant (min-width: 36rem) and (max-width: 69rem) {
  .choices {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@container restaurant (max-width: 32rem) {
  .sections {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .metrics {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .rows li > div {
    flex-basis: 100%;
  }
  .rows li > button {
    width: 100%;
  }
}
</style>
