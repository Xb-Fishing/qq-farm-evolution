<script setup lang="ts">
import LandCard from '@/components/LandCard.vue'

type FriendActionType = 'steal' | 'water' | 'weed' | 'bug' | 'bad'

const props = defineProps<{
  friends: any[]
  totalFriends: number
  totalPages: number
  pageSize: number
  blacklistGidSet: Set<number>
  watchlistGidSet: Set<number>
  autoBadGidSet: Set<number>
  autoBadTarget?: string
  knownFriendGidSet: Set<number>
  deleteDisabled: boolean
  expandedFriends: Set<string>
  friendLands: Record<string, any[]>
  friendLandsLoading: Record<string, boolean>
  isQqAccount: boolean
  canShowFriendAvatar: (friend: any) => boolean
  getFriendAvatar: (friend: any) => string
  getFriendLevel: (friend: any) => number
  getFriendGold: (friend: any) => number
  formatFriendGold: (value: unknown) => string
  getFriendStatusText: (friend: any) => string
  getFriendStatusHint: (friend: any) => string
}>()

const emit = defineEmits<{
  (e: 'toggleFriend', friendId: string): void
  (e: 'operate', friendId: string, type: FriendActionType, event: Event): void
  (e: 'toggleBlacklist', friend: any, event: Event): void
  (e: 'toggleWatchlist', friend: any, event: Event): void
  (e: 'toggleAutoBad', friend: any, event: Event): void
  (e: 'deleteFriend', friend: any): void
  (e: 'removeKnownFriendGid', friend: any, event: Event): void
  (e: 'friendAvatarError', friend: any): void
}>()

const currentPage = defineModel<number>('currentPage', { required: true })

function excludedFromBad(gid: number) {
  return Boolean(props.autoBadTarget && props.autoBadTarget !== String(gid))
}

function goToPage(page: number) {
  currentPage.value = Math.max(1, Math.min(page, props.totalPages))
}

function formatActiveAgo(atMs: number) {
  const minutes = Math.max(1, Math.round((Date.now() - atMs) / 60000))
  if (minutes < 60)
    return `${minutes}分钟前`
  return `${Math.floor(minutes / 60)}小时前`
}

function formatLastLogin(at: unknown) {
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0 || at > Date.now())
    return '暂无登录时间'
  return new Date(at).toLocaleString('zh-CN', { hour12: false })
}
</script>

<template>
  <div
    v-for="friend in friends"
    :key="friend.gid"
    class="friend-card ui-card overflow-hidden rounded-2xl"
  >
    <div
      class="friend-card-layout grid cursor-pointer gap-3 p-3 transition hover:bg-gray-50 sm:p-4 dark:hover:bg-gray-700/50"
      @click="emit('toggleFriend', friend.gid)"
    >
      <div
        class="min-w-0 flex items-start gap-3 rounded-xl" role="button" tabindex="0"
        :aria-expanded="expandedFriends.has(friend.gid)" :aria-label="`查看${friend.name}的农场`"
        @keydown.enter.prevent="emit('toggleFriend', friend.gid)" @keydown.space.prevent="emit('toggleFriend', friend.gid)"
      >
        <div class="h-10 w-10 flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-gray-200 ring-1 ring-gray-100 dark:bg-gray-600 dark:ring-gray-700">
          <img
            v-if="canShowFriendAvatar(friend)"
            :src="getFriendAvatar(friend)"
            class="h-full w-full object-cover"
            loading="lazy"
            @error="emit('friendAvatarError', friend)"
          >
          <span v-else class="text-[var(--theme-primary)] font-semibold">{{ String(friend.name || '友').slice(0, 1) }}</span>
        </div>
        <div class="[overflow-wrap:anywhere] min-w-0">
          <div class="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span class="min-w-0 font-bold">{{ friend.name }}</span>
            <span class="text-xs text-gray-600 dark:text-gray-300">({{ friend.gid }})</span>
          </div>
          <div class="friend-card-badges mt-1 flex flex-wrap items-center gap-1.5 empty:hidden">
            <span v-if="blacklistGidSet.has(Number(friend.gid))" class="rounded bg-gray-200 px-1.5 py-0.5 text-xs text-gray-500 dark:bg-gray-700 dark:text-gray-400">已屏蔽</span>
            <span v-if="friend.online" class="inline-flex items-center gap-1 rounded bg-green-100 px-1.5 py-0.5 text-xs text-green-600 dark:bg-green-900/30 dark:text-green-400">
              <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-green-500" />
              在线
            </span>
            <span
              v-else-if="friend.activeAt && Date.now() - friend.activeAt < 30 * 60 * 1000"
              class="rounded bg-emerald-50 px-1.5 py-0.5 text-xs text-emerald-600 dark:bg-emerald-900/20 dark:text-emerald-400"
              :title="`证据：${friend.activeSource || ''}`"
            >
              {{ formatActiveAgo(friend.activeAt) }}活跃
            </span>
            <span v-if="watchlistGidSet.has(Number(friend.gid))" class="rounded bg-yellow-100 px-1.5 py-0.5 text-xs text-yellow-600 dark:bg-yellow-900/30 dark:text-yellow-400">重点监控</span>
            <span v-if="autoBadGidSet.has(Number(friend.gid))" class="rounded bg-purple-100 px-1.5 py-0.5 text-xs text-purple-600 dark:bg-purple-900/30 dark:text-purple-400">
              {{ excludedFromBad(friend.gid) ? '范围外 · 已暂停' : '在线捣乱' }}
            </span>
            <span v-if="autoBadTarget === String(friend.gid)" class="rounded bg-blue-100 px-1.5 py-0.5 text-xs text-blue-700 dark:bg-blue-900/30 dark:text-blue-300">指定捣乱对象</span>
            <span v-if="Number(friend?.dogId) === 90021" class="rounded bg-red-100 px-1.5 py-0.5 text-xs text-red-600 dark:bg-red-900/30 dark:text-red-400">护主犬</span>
          </div>
          <div class="mt-1 flex flex-wrap items-center gap-2 text-xs text-gray-400">
            <span
              v-if="getFriendLevel(friend) > 0"
              class="rounded bg-gray-100 px-1.5 py-0.5 text-gray-500 dark:bg-gray-700 dark:text-gray-300"
            >
              Lv.{{ getFriendLevel(friend) }}
            </span>
            <span
              v-if="getFriendGold(friend) > 0"
              class="rounded bg-amber-50 px-1.5 py-0.5 text-amber-700 dark:bg-amber-900/20 dark:text-amber-300"
            >
              金币 {{ formatFriendGold(friend.gold) }}
            </span>
            <span
              v-if="friend.dogName && (friend.dogName !== '护主犬' || Number(friend.dogId) !== 90021)"
              class="rounded bg-gray-100 px-1.5 py-0.5 text-gray-500 dark:bg-gray-700 dark:text-gray-300"
            >
              {{ friend.dogName }}
            </span>
            <span v-if="friend.lastSeenAt > (friend.lastLoginAt || 0)" :title="friend.lastLoginAt ? `游戏最近登录 ${formatLastLogin(friend.lastLoginAt)}` : '根据游戏回包确认的在线时间'">
              最近在线 <span>{{ formatLastLogin(friend.lastSeenAt) }}</span>
            </span>
            <span v-else :title="friend.lastLoginAt == null ? '当前游戏名单未提供可用的最近登录时间' : undefined">
              最近登录 <span>{{ formatLastLogin(friend.lastLoginAt) }}</span>
            </span>
          </div>
          <div class="text-sm" :class="getFriendStatusText(friend) !== '无操作' ? 'text-green-500 font-medium' : 'text-gray-400'">
            {{ getFriendStatusText(friend) }}
          </div>
          <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">
            {{ getFriendStatusHint(friend) }}
          </div>
        </div>
      </div>

      <div class="friend-card-actions min-w-0 flex flex-wrap gap-1.5">
        <button
          class="rounded bg-blue-100 px-3 py-2 text-sm text-blue-700 transition hover:bg-blue-200"
          @click="emit('operate', friend.gid, 'steal', $event)"
        >
          偷取
        </button>
        <button
          class="rounded bg-cyan-100 px-3 py-2 text-sm text-cyan-700 transition hover:bg-cyan-200"
          @click="emit('operate', friend.gid, 'water', $event)"
        >
          浇水
        </button>
        <button
          class="rounded bg-green-100 px-3 py-2 text-sm text-green-700 transition hover:bg-green-200"
          @click="emit('operate', friend.gid, 'weed', $event)"
        >
          除草
        </button>
        <button
          class="rounded bg-orange-100 px-3 py-2 text-sm text-orange-700 transition hover:bg-orange-200"
          @click="emit('operate', friend.gid, 'bug', $event)"
        >
          除虫
        </button>
        <button
          class="rounded bg-red-100 px-3 py-2 text-sm text-red-700 transition hover:bg-red-200"
          @click="emit('operate', friend.gid, 'bad', $event)"
        >
          捣乱
        </button>
        <button
          class="rounded px-3 py-2 text-sm transition"
          :class="watchlistGidSet.has(Number(friend.gid))
            ? 'bg-yellow-100 text-yellow-700 hover:bg-yellow-200 dark:bg-yellow-900/30 dark:text-yellow-400 dark:hover:bg-yellow-900/50'
            : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-700/50 dark:text-gray-400 dark:hover:bg-gray-700'"
          :title="watchlistGidSet.has(Number(friend.gid)) ? '取消重点监控' : '重点监控：更敏感盯梢、成熟优先偷、提前60秒布控'"
          @click="emit('toggleWatchlist', friend, $event)"
        >
          <span :class="watchlistGidSet.has(Number(friend.gid)) ? 'i-carbon-star-filled' : 'i-carbon-star'" />
          {{ watchlistGidSet.has(Number(friend.gid)) ? ' 已重点' : ' 重点监控' }}
        </button>
        <button
          v-if="!excludedFromBad(friend.gid) || autoBadGidSet.has(Number(friend.gid))"
          class="rounded px-3 py-2 text-sm transition"
          :class="autoBadGidSet.has(Number(friend.gid))
            ? 'bg-purple-100 text-purple-700 hover:bg-purple-200 dark:bg-purple-900/30 dark:text-purple-400 dark:hover:bg-purple-900/50'
            : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-700/50 dark:text-gray-400 dark:hover:bg-gray-700'"
          :title="autoBadGidSet.has(Number(friend.gid)) ? '取消在线自动捣乱' : '检测到该好友上线时自动捣乱一次：随机地块随机数量放虫+放草'"
          @click="emit('toggleAutoBad', friend, $event)"
        >
          <span :class="autoBadGidSet.has(Number(friend.gid)) ? 'i-carbon-misuse-alt' : 'i-carbon-misuse'" />
          {{ excludedFromBad(friend.gid) ? ' 移出在线名单' : autoBadGidSet.has(Number(friend.gid)) ? ' 已开启捣乱' : ' 在线捣乱' }}
        </button>
        <button
          class="rounded px-3 py-2 text-sm transition"
          :class="blacklistGidSet.has(Number(friend.gid))
            ? 'bg-gray-200 text-gray-600 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600'
            : 'bg-gray-100 text-gray-500 hover:bg-gray-200 dark:bg-gray-700/50 dark:text-gray-400 dark:hover:bg-gray-700'"
          @click="emit('toggleBlacklist', friend, $event)"
        >
          {{ blacklistGidSet.has(Number(friend.gid)) ? '移出黑名单' : '加入黑名单' }}
        </button>
        <button
          v-if="isQqAccount && knownFriendGidSet.has(Number(friend.gid))"
          class="rounded bg-amber-100 px-3 py-2 text-sm text-amber-700 transition dark:bg-amber-900/30 hover:bg-amber-200 dark:text-amber-400 dark:hover:bg-amber-900/50"
          @click="emit('removeKnownFriendGid', friend, $event)"
        >
          移出同步列表
        </button>
        <button
          type="button"
          class="border border-red-200 rounded px-3 py-2 text-sm text-red-700 transition disabled:cursor-not-allowed dark:border-red-900 hover:bg-red-50 dark:text-red-300 disabled:opacity-60 focus-visible:outline-red-600 dark:hover:bg-red-900/30"
          :disabled="deleteDisabled"
          @click.stop="emit('deleteFriend', friend)"
        >
          删除好友
        </button>
      </div>
    </div>

    <div v-if="expandedFriends.has(friend.gid)" class="border-t bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-900/50">
      <div v-if="friendLandsLoading[friend.gid]" class="flex justify-center py-4">
        <div class="i-svg-spinners-90-ring-with-bg text-2xl text-blue-500" />
      </div>
      <div v-else-if="!friendLands[friend.gid] || friendLands[friend.gid]?.length === 0" class="py-4 text-center text-gray-500">
        当前没有返回土地数据，可稍后重试或先确认该好友农场是否可访问。
      </div>
      <div v-else class="grid grid-cols-2 gap-2 lg:grid-cols-8 md:grid-cols-5 sm:grid-cols-4">
        <LandCard
          v-for="land in friendLands[friend.gid]"
          :key="land.id"
          :land="land"
          :show-actions="false"
        />
      </div>
    </div>
  </div>

  <div v-if="totalFriends > pageSize" class="mt-4 flex flex-wrap items-center justify-center gap-2">
    <button
      class="border border-gray-200 rounded bg-white px-3 py-1.5 text-sm text-gray-600 transition dark:border-gray-600 dark:bg-gray-800 hover:bg-gray-50 dark:text-gray-300 disabled:opacity-50 dark:hover:bg-gray-700"
      :disabled="currentPage === 1"
      @click="goToPage(1)"
    >
      首页
    </button>
    <button
      class="border border-gray-200 rounded bg-white px-3 py-1.5 text-sm text-gray-600 transition dark:border-gray-600 dark:bg-gray-800 hover:bg-gray-50 dark:text-gray-300 disabled:opacity-50 dark:hover:bg-gray-700"
      :disabled="currentPage === 1"
      @click="goToPage(currentPage - 1)"
    >
      上一页
    </button>
    <div class="flex items-center gap-1">
      <template v-for="p in totalPages" :key="p">
        <button
          v-if="p === 1 || p === totalPages || (p >= currentPage - 1 && p <= currentPage + 1)"
          class="h-8 w-8 rounded text-sm transition"
          :class="p === currentPage
            ? 'text-white'
            : 'border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'"
          :style="p === currentPage ? { backgroundColor: 'var(--theme-primary)' } : {}"
          @click="goToPage(p)"
        >
          {{ p }}
        </button>
        <span
          v-else-if="p === currentPage - 2 || p === currentPage + 2"
          class="px-1 text-gray-400"
        >...</span>
      </template>
    </div>
    <button
      class="border border-gray-200 rounded bg-white px-3 py-1.5 text-sm text-gray-600 transition dark:border-gray-600 dark:bg-gray-800 hover:bg-gray-50 dark:text-gray-300 disabled:opacity-50 dark:hover:bg-gray-700"
      :disabled="currentPage === totalPages"
      @click="goToPage(currentPage + 1)"
    >
      下一页
    </button>
    <button
      class="border border-gray-200 rounded bg-white px-3 py-1.5 text-sm text-gray-600 transition dark:border-gray-600 dark:bg-gray-800 hover:bg-gray-50 dark:text-gray-300 disabled:opacity-50 dark:hover:bg-gray-700"
      :disabled="currentPage === totalPages"
      @click="goToPage(totalPages)"
    >
      末页
    </button>
    <span class="text-sm text-gray-500 dark:text-gray-400">
      共 {{ totalFriends }} 位好友
    </span>
  </div>
</template>

<style scoped>
.friend-card {
  container: friend-card / inline-size;
}

.friend-card-layout {
  grid-template-columns: minmax(0, 1fr);
}

.friend-card-badges > span {
  white-space: nowrap;
}

.friend-card-actions > button {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  gap: 0.25rem;
  min-height: 2.5rem;
  border-radius: 0.65rem;
  font-weight: 500;
  font-size: 0.8rem;
  white-space: nowrap;
}

@container friend-card (max-width: 36rem) {
  .friend-card-actions > button {
    min-height: 2.75rem;
    padding-inline: 0.6rem;
    flex-grow: 1;
  }
  .friend-card-badges > span {
    white-space: normal;
    overflow-wrap: anywhere;
  }
}

@container friend-card (min-width: 50rem) {
  .friend-card-layout {
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr);
    align-items: center;
  }

  .friend-card-actions {
    justify-content: flex-end;
  }
}
</style>
