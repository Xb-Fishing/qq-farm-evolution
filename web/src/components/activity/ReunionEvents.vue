<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { useActivityStore } from '@/stores/activity'

const props = defineProps<{ accountId: string }>()
const store = useActivityStore()
const read = computed(() => store.updateReads.reunion)
const start = Date.parse('2026-12-28T10:00:00+08:00')
const end = Date.parse('2027-01-04T00:00:00+08:00')
const now = ref(Date.now())
const inSeason = computed(() => now.value >= start && now.value < end)
const current = computed(() => inSeason.value && read.value?.data?.active === true ? read.value.data : null)
const time = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
let timer: ReturnType<typeof setTimeout> | undefined

function syncTime() {
  clearTimeout(timer)
  now.value = Date.now()
  const next = now.value < start ? start : end
  if (now.value < next)
    timer = setTimeout(syncTime, Math.min(next - now.value, 2_147_483_647))
}
async function refresh() {
  syncTime()
  if (inSeason.value)
    await store.loadUpdate('reunion', props.accountId)
  now.value = Date.now()
}
onMounted(() => {
  syncTime()
  globalThis.document?.addEventListener?.('visibilitychange', syncTime)
})
onBeforeUnmount(() => {
  clearTimeout(timer)
  globalThis.document?.removeEventListener?.('visibilitychange', syncTime)
})
</script>

<template>
  <section v-if="inSeason" class="events bg-white text-slate-800 dark:bg-slate-800 dark:text-slate-100" aria-label="本期活动">
    <div class="heading">
      <BaseButton variant="secondary" :disabled="!accountId" :loading="read?.loading" @click="refresh">
        {{ current ? '刷新' : '查看' }}餐厅相聚与新手红包
      </BaseButton>
      <span>本期活动于北京时间 1 月 3 日 23:59 结束</span>
    </div>
    <p>
      这里可查「餐厅相聚」活动规则。经营任务、补餐、学菜和打扫可在餐厅页操作，餐厅托管需单独开启。
      <RouterLink class="friend-link" to="/restaurant">
        去餐厅
      </RouterLink>
    </p>
    <p v-if="read?.error" role="alert">
      活动列表读取失败，请稍后重试。
    </p>
    <p v-else-if="read?.data?.active === false">当前不在活动期。</p>
    <div v-else-if="current" aria-live="polite">
      <p>当前账号的活动列表 · 北京时间 {{ time.format(current.readAt) }}</p>
      <div class="cards">
        <article>
          <h3>餐厅相聚</h3>
          <p v-if="current.reunion === 'absent'">本次列表未显示餐厅相聚。</p>
          <p v-else-if="current.reunion === 'incomplete'">本次未读到完整的餐厅相聚入口。</p>
          <p v-else-if="!current.rules">已列出餐厅相聚，本次未读到完整规则。可在小游戏内查看当期玩法。</p>
          <template v-else>
            <p>在小游戏内召回老友或邀请新玩家。受邀好友加入或回归后提升餐厅等级，就能帮你完成任务。</p>
            <p><strong>{{ current.rules.tiers }} 档相聚任务，每档最多 {{ current.rules.perTier }} 次。</strong>个人进度请在餐厅页的「活动」中查看，互动礼包以小游戏为准。成功回归后有 {{ current.rules.cooldownDays }} 天召回冷却期。</p>
            <p>和新手或回归玩家互访，浇水、除草、除虫都有机会获得互动礼包。活跃玩家每天最多 {{ current.rules.activeDaily }} 次，新手和回归玩家每天最多 {{ current.rules.bonusDaily }} 次，每天零点重置。</p>
            <RouterLink class="friend-link" to="/friends">去好友农场</RouterLink>
          </template>
        </article>
        <article>
          <h3>新手红包</h3>
          <template v-if="current.packet === 'listed'">
            <p v-if="current.packetProgress">
              <strong>红包任务进度 {{ current.packetProgress.current }} / {{ current.packetProgress.target }}</strong>
            </p>
            <p v-else>
              本期列表已显示新手红包，本次未读到完整的任务进度。
            </p>
            <p>红包资格和领取结果请在小游戏的「新手红包」中查看。</p>
          </template>
          <p v-else-if="current.packet === 'absent'">本次列表未显示新手红包。</p>
          <p v-else>本次未读到完整的新手红包入口。</p>
          <template v-if="current.rules">
            <h3>餐厅相聚 · 新手与回归福利</h3>
            <p>活动期间新注册或符合回归条件的玩家，登录后可在小游戏查看专属礼包。身份生效期间，收获作物有额外经验。</p>
            <p>相聚活动结束后，已解锁但未领取的奖励会通过游戏邮件补发。可在本页的「游戏更新与邮箱」中查看。</p>
          </template>
        </article>
      </div>
    </div>
  </section>
</template>

<style scoped>
.events { min-width: 0; padding: 0.875rem 1rem; border: 1px solid #94a3b855; border-radius: 1rem; overflow-wrap: anywhere; font-size: 0.875rem; }
.heading { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 0.65rem; }
.heading span { font-size: 0.8125rem; opacity: 0.85; }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 18rem), 1fr)); gap: 0.75rem; margin-top: 0.625rem; }
article { padding: 0.875rem; border-radius: 0.75rem; background: #0d94800d; border: 1px solid #0d948042; }
h3 { font-size: 1rem; font-weight: 650; }
p { line-height: 1.65; margin: 0.375rem 0 0; }
p + h3 { margin-top: 1rem; }
.friend-link { display: inline-block; padding: 0.625rem 0; font-weight: 600; text-decoration: underline; text-underline-offset: 0.2em; }
</style>
