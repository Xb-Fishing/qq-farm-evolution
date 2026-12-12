<script setup lang="ts">
import { computed } from 'vue'
import SessionRuntimeStatus from '@/components/SessionRuntimeStatus.vue'

interface ReadQuota { count: number, limit: number }
interface RequestProfile {
  enabled: boolean
  policySupported?: boolean
  rosterSize?: number
  effectiveTotalLimit: number
  effectiveFriendLimit: number
  perMethodLimit: number
  windowCount: number
  friendCount: number
  watchModeActive?: boolean
  watchModeBoost?: number
  rosterReads?: { farm?: ReadQuota, ranch?: ReadQuota }
}
const props = defineProps<{
  profile?: RequestProfile
  runtime?: InstanceType<typeof SessionRuntimeStatus>['$props']['runtime']
  upgrading?: boolean
}>()
const quotas = computed(() => {
  const p = props.profile
  if (!p?.enabled)
    return []
  const values = [
    { label: '总请求', count: p.windowCount, limit: p.effectiveTotalLimit },
    { label: '好友请求', count: p.friendCount, limit: p.effectiveFriendLimit },
    { label: '农场摘要', ...p.rosterReads?.farm },
    { label: '牧场名单', ...p.rosterReads?.ranch },
  ]
  return values.filter(q => Number.isFinite(q.count) && Number(q.limit) > 0)
})
const atLimit = computed(() => quotas.value.some(q => Number(q.count) >= Number(q.limit)))
</script>

<template>
  <section v-if="profile?.policySupported || runtime" class="profile ui-card" aria-label="连接详情">
    <details v-if="profile?.policySupported">
      <summary>
        <span class="i-carbon-meter text-base" />
        <strong :class="{ warn: !profile.enabled || atLimit }">{{ !profile.enabled ? '通信限流已关闭' : atLimit ? '请求已达限额' : '通信限流已开启' }}</strong>
        <span>近 60 秒 {{ profile.windowCount }} 次<span v-if="profile.enabled"> / {{ profile.effectiveTotalLimit }}</span></span>
        <span v-if="profile.watchModeActive" class="warn">热点窗口</span>
        <span class="expand"><span class="i-carbon-chevron-down" /></span>
      </summary>
      <div v-if="quotas.length" class="quota-grid">
        <div v-for="quota in quotas" :key="quota.label">
          <div class="flex flex-wrap justify-between gap-1">
            <span>{{ quota.label }}</span><strong>{{ quota.count }}/{{ quota.limit }}</strong>
          </div>
          <progress :value="quota.count" :max="quota.limit" :aria-label="quota.label" />
        </div>
      </div>
      <p class="my-2 leading-5">
        好友请求 {{ profile.friendCount }} 次
        <template v-if="profile.rosterSize">
          · {{ profile.rosterSize }} 位好友
        </template>
        <template v-if="profile.enabled">
          · 单接口限额 {{ profile.perMethodLimit }}
        </template>
        <template v-if="profile.watchModeActive">
          · 热点窗口内总量及好友限额 ×1.5，进门及读地 ×{{ profile.watchModeBoost }}
        </template>
        <template v-if="profile.enabled && !profile.rosterReads && upgrading">
          · 重启账号进程后启用农牧场名单分额
        </template>
        <template v-if="profile.enabled && upgrading && profile.rosterSize === undefined">
          · 好友增量将在连接更新后生效
        </template>
      </p>
    </details>
    <SessionRuntimeStatus v-if="runtime" :runtime="runtime" />
  </section>
</template>

<style scoped>
.profile {
  font-size: 0.78rem;
  color: var(--muted-text);
  padding: 0.7rem 1rem;
  border-radius: 0.9rem;
}
summary {
  cursor: pointer;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 0.4rem 0.6rem;
  list-style: none;
}
summary::-webkit-details-marker {
  display: none;
}
summary strong {
  color: var(--theme-text);
  font-weight: 600;
}
.expand {
  margin-left: auto;
  display: flex;
}
details[open] .expand {
  transform: rotate(180deg);
}
.warn {
  color: #b45309;
}
.dark .warn {
  color: #fcd34d;
}
.quota-grid {
  margin-block: 1rem;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(11rem, 100%), 1fr));
  gap: 1rem;
}
progress {
  display: block;
  width: 100%;
  height: 0.45rem;
  margin-top: 0.45rem;
  accent-color: var(--theme-primary);
}
</style>
