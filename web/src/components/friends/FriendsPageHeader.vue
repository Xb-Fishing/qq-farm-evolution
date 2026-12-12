<script setup lang="ts">
import type { FriendTabKey } from './FriendsTabs.vue'

defineProps<{
  activeTab: FriendTabKey
  friendsCount: number
  filteredFriendsCount: number
  blacklistCount: number
  interactRecordsCount: number
  filteredInteractRecordsCount: number
}>()

const searchKeyword = defineModel<string>('searchKeyword', { required: true })
</script>

<template>
  <div class="mb-4 min-w-0 flex flex-wrap items-center justify-between gap-3">
    <h2 class="inline-flex items-center gap-2 text-xl font-bold">
      {{ activeTab === 'friends' ? '好友管理' : activeTab === 'blacklist' ? '好友黑名单' : '最近访客' }}
      <span v-if="activeTab === 'friends' && friendsCount" class="text-sm text-[var(--muted-text)] font-medium" aria-live="polite">{{ filteredFriendsCount }} / {{ friendsCount }} 人</span>
      <span v-if="activeTab === 'blacklist'" class="text-sm text-[var(--muted-text)] font-medium">共 {{ blacklistCount }} 人</span>
      <span v-if="activeTab === 'visitors' && interactRecordsCount" class="text-sm text-[var(--muted-text)] font-medium">共 {{ filteredInteractRecordsCount }}/{{ interactRecordsCount }} 条记录</span>
    </h2>
    <div v-if="activeTab === 'friends'" class="relative min-w-0 w-full sm:w-80">
      <span class="i-carbon-search absolute left-3 top-1/2 text-[var(--muted-text)] -translate-y-1/2" />
      <input
        v-model="searchKeyword" type="search" aria-label="搜索好友" placeholder="搜索昵称、GID 或狗狗"
        class="ui-card min-h-11 w-full rounded-xl py-2 pl-10 pr-3 text-sm focus:outline-2 focus:outline-[var(--theme-primary)]"
      >
    </div>
  </div>
</template>
