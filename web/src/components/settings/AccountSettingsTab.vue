<script setup lang="ts">
import type { Account } from '@/stores/account'
import { nextTick, ref } from 'vue'
import AccountDialog from '@/components/AccountDialog'
import ConfirmModal from '@/components/ConfirmModal.vue'
import HarvestLinkSettings from '@/components/settings/HarvestLinkSettings.vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import { getPlatformClass, getPlatformLabel } from '@/stores/account'
import { accountConnectionLabel, canStopAccount } from '@/utils/accountRecovery'

defineProps<{
  accounts: Account[]
  accountsLoading: boolean
  currentAccountId: string | number | null | undefined
  userIsAdmin: boolean
  stoppedAccountsCount: number
  showModal: boolean
  editingAccount: any
  showDeleteConfirm: boolean
  deleteLoading: boolean
  accountToDelete: any
  showClearStoppedConfirm: boolean
  clearStoppedLoading: boolean
  refreshWxCodesLoading: boolean
  defaultPlanApplyingId: string
}>()

const emit = defineEmits<{
  add: []
  clearStopped: []
  refreshWxCodes: []
  select: [account: any]
  toggle: [account: any]
  holdOffline: [account: any]
  settings: [account: any]
  applyDefaultPlan: [account: any]
  edit: [account: any]
  delete: [account: any]
  saved: []
  closeModal: []
  closeDeleteConfirm: []
  confirmDelete: []
  closeClearStoppedConfirm: []
  confirmClearStopped: []
}>()

const harvestLinkAccountId = ref('')

async function openRelatedHarvestLink(accountId: string) {
  harvestLinkAccountId.value = accountId
  await nextTick()
  document.getElementById(`harvest-link-button-${accountId}`)?.focus()
}

function accountAvatar(acc: any) {
  const direct = String(acc?.avatar || acc?.avatarUrl || acc?.avatar_url || '').trim()
  if (direct)
    return direct
  const qq = String(acc?.uin || acc?.qq || '').trim()
  if (/^\d+$/.test(qq))
    return `https://q1.qlogo.cn/g?b=qq&nk=${qq}&s=100`
  return ''
}
</script>

<template>
  <div class="auto-surface auto-stack account-settings">
    <div class="auto-row account-head">
      <h3 class="auto-title">
        账号管理
      </h3>
      <div class="account-tools flex flex-wrap gap-2">
        <BaseButton
          variant="outline"
          size="sm"
          :loading="refreshWxCodesLoading"
          :disabled="accountsLoading || accounts.length === 0"
          @click="emit('refreshWxCodes')"
        >
          <div class="i-carbon-renew mr-2" />
          <span class="hidden sm:inline">{{ userIsAdmin ? '刷新全部微信Code' : '刷新我的微信Code' }}</span>
          <span class="sm:hidden">刷新Code</span>
        </BaseButton>
        <BaseButton
          v-if="userIsAdmin"
          variant="secondary"
          size="sm"
          :disabled="clearStoppedLoading || stoppedAccountsCount === 0"
          @click="emit('clearStopped')"
        >
          <div class="i-carbon-trash-can mr-2" />
          <span class="hidden sm:inline">一键清理</span>
          <span class="sm:hidden">清理</span>
          ({{ stoppedAccountsCount }})
        </BaseButton>
        <BaseButton
          variant="primary"
          size="sm"
          @click="emit('add')"
        >
          <div class="i-carbon-add mr-2" />
          添加账号
        </BaseButton>
      </div>
    </div>

    <div v-if="accountsLoading && accounts.length === 0" class="py-8 text-center text-gray-500">
      <div class="i-svg-spinners-90-ring-with-bg mb-2 inline-block text-2xl" />
      <div>加载中...</div>
    </div>

    <div v-else-if="accounts.length === 0" class="rounded-lg bg-white py-12 text-center shadow dark:bg-gray-800">
      <div class="i-carbon-user-avatar mb-4 inline-block text-4xl text-gray-400" />
      <p class="mb-4 text-gray-500">
        暂无账号
      </p>
      <BaseButton
        variant="text"
        size="sm"
        @click="emit('add')"
      >
        立即添加
      </BaseButton>
    </div>

    <div v-else class="grid gap-4" style="grid-template-columns: repeat(auto-fill, minmax(min(100%, 22rem), 1fr))">
      <div
        v-for="acc in accounts"
        :key="acc.id"
        class="auto-block account-item cursor-pointer"
        :class="{ 'is-current': String(currentAccountId) === String(acc.id) }"
        @click="emit('select', acc)"
      >
        <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          <button
            type="button"
            class="account-choice min-w-0 flex flex-1 items-center gap-3 rounded-lg"
            :aria-pressed="String(currentAccountId) === String(acc.id)"
            :aria-label="`选择账号 ${acc.name || acc.nick || acc.id}`"
            @click.stop="emit('select', acc)"
          >
            <span class="h-10 w-10 flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-gray-100 sm:h-12 sm:w-12 dark:bg-gray-700">
              <img v-if="accountAvatar(acc)" :src="accountAvatar(acc)" alt="" class="h-full w-full object-cover">
              <span v-else class="i-carbon-user text-xl text-gray-400 sm:text-2xl" />
            </span>
            <span class="min-w-0 flex-1 text-left">
              <span class="block truncate text-base font-bold sm:text-lg">
                {{ acc.name || acc.nick || acc.id }}
              </span>
              <span class="mt-0.5 flex flex-wrap items-center gap-1.5">
                <span
                  v-if="acc.platform"
                  class="rounded px-1.5 py-0.5 text-[10px] font-medium leading-tight"
                  :class="getPlatformClass(acc.platform)"
                >
                  {{ getPlatformLabel(acc.platform) }}
                </span>
                <span class="truncate text-xs text-gray-600 sm:text-sm dark:text-gray-300">
                  {{ acc.uin || '未绑定' }}
                </span>
              </span>
              <span class="mt-1 flex items-start gap-1.5 break-words text-xs text-gray-600 dark:text-gray-300">
                <span class="mt-1 h-2 w-2 shrink-0 rounded-full" :class="acc.connected ? 'bg-green-500' : (acc.recovery || acc.needsWxRescan || acc.autoLogin === false ? 'bg-amber-400' : 'bg-gray-300')" aria-hidden="true" />
                <span>{{ accountConnectionLabel(acc) }}</span>
              </span>
            </span>
          </button>
          <div class="flex flex-wrap items-center justify-end gap-2 sm:flex-col sm:items-end">
            <BaseButton
              variant="secondary"
              size="sm"
              class="min-h-[44px] whitespace-nowrap border rounded-full shadow-sm"
              :class="[canStopAccount(acc) ? 'sm:w-20 border-red-200 bg-red-50 text-red-700 hover:bg-red-100 focus:ring-red-500 active:border-red-300 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300 dark:hover:bg-red-900/30 dark:focus:ring-red-500 dark:active:border-red-700' : 'sm:w-28 border-green-200 bg-green-50 text-green-800 hover:bg-green-100 focus:ring-green-500 active:border-green-300 dark:border-green-800 dark:bg-green-900/20 dark:text-green-300 dark:hover:bg-green-900/30 dark:focus:ring-green-500 dark:active:border-green-700']"
              @click.stop="emit('toggle', acc)"
            >
              <div :class="canStopAccount(acc) ? 'i-carbon-stop-filled' : 'i-carbon-login'" class="mr-1" />
              {{ canStopAccount(acc) ? '停止' : '立即登录' }}
            </BaseButton>
            <BaseButton
              v-if="acc.autoLogin !== false"
              variant="secondary"
              size="sm"
              class="min-h-[44px] border border-amber-200 rounded-full bg-amber-50 text-amber-700 shadow-sm dark:border-amber-800 dark:bg-amber-900/20 hover:bg-amber-100 dark:text-amber-400 focus:ring-amber-500 dark:hover:bg-amber-900/30"
              title="停止并禁止自动登录，重启 bot 也不会上号"
              @click.stop="emit('holdOffline', acc)"
            >
              不登录
            </BaseButton>
          </div>
        </div>

        <div class="mt-3 flex flex-wrap items-center justify-end border-t border-gray-100 pt-3 dark:border-gray-700" @click.stop>
          <BaseButton
            :id="`harvest-link-button-${acc.id}`"
            variant="ghost"
            size="sm"
            class="mr-auto min-h-[44px] !px-1.5"
            :aria-expanded="harvestLinkAccountId === String(acc.id)"
            :aria-controls="`harvest-link-${acc.id}`"
            @click.stop="harvestLinkAccountId = harvestLinkAccountId === String(acc.id) ? '' : String(acc.id)"
          >
            <div class="i-carbon-link mr-1" aria-hidden="true" />
            收获关联
          </BaseButton>
          <BaseButton
            :data-testid="`apply-default-plan-${acc.id}`"
            variant="ghost"
            class="min-h-[44px] min-w-[44px] !p-2"
            :loading="defaultPlanApplyingId === String(acc.id)"
            :disabled="!!defaultPlanApplyingId"
            title="应用默认方案"
            :aria-label="`应用默认方案 ${acc.name || acc.nick || acc.id}`"
            @click="emit('applyDefaultPlan', acc)"
          >
            <div v-if="defaultPlanApplyingId !== String(acc.id)" class="i-carbon-document-import" />
          </BaseButton>
          <BaseButton
            variant="ghost"
            class="min-h-[44px] min-w-[44px] !p-2"
            title="设置"
            :aria-label="`设置 ${acc.name || acc.nick || acc.id}`"
            @click="emit('settings', acc)"
          >
            <div class="i-carbon-settings" />
          </BaseButton>
          <BaseButton
            variant="ghost"
            class="min-h-[44px] min-w-[44px] !p-2"
            title="编辑"
            :aria-label="`编辑 ${acc.name || acc.nick || acc.id}`"
            @click="emit('edit', acc)"
          >
            <div class="i-carbon-edit" />
          </BaseButton>
          <BaseButton
            variant="ghost"
            class="min-h-[44px] min-w-[44px] text-red-500 !p-2 dark:text-red-400 hover:text-red-600 dark:hover:text-red-300"
            title="删除"
            :aria-label="`删除 ${acc.name || acc.nick || acc.id}`"
            @click="emit('delete', acc)"
          >
            <div class="i-carbon-trash-can" />
          </BaseButton>
        </div>
        <div :id="`harvest-link-${acc.id}`" @click.stop>
          <HarvestLinkSettings
            v-if="harvestLinkAccountId === String(acc.id)"
            :account-id="String(acc.id)"
            :accounts="accounts"
            @open-account="openRelatedHarvestLink"
          />
        </div>
      </div>
    </div>

    <AccountDialog
      :show="showModal"
      :edit-data="editingAccount"
      @close="emit('closeModal')"
      @saved="emit('saved')"
    />

    <ConfirmModal
      :show="showDeleteConfirm"
      :loading="deleteLoading"
      title="删除账号"
      :message="accountToDelete ? `确定要删除账号 ${accountToDelete.name || accountToDelete.id} 吗?` : ''"
      confirm-text="删除"
      type="danger"
      @close="!deleteLoading && emit('closeDeleteConfirm')"
      @cancel="!deleteLoading && emit('closeDeleteConfirm')"
      @confirm="emit('confirmDelete')"
    />

    <ConfirmModal
      :show="showClearStoppedConfirm"
      :loading="clearStoppedLoading"
      title="一键清理已停止账号"
      :message="`确定要清理 ${stoppedAccountsCount} 个已停止的账号吗？此操作不可恢复！`"
      confirm-text="确认清理"
      type="danger"
      @close="!clearStoppedLoading && emit('closeClearStoppedConfirm')"
      @cancel="!clearStoppedLoading && emit('closeClearStoppedConfirm')"
      @confirm="emit('confirmClearStopped')"
    />
  </div>
</template>

<style scoped>
.account-tools > button,
.account-choice {
  min-height: 2.75rem;
}

.account-item.is-current {
  border-color: var(--auto-accent);
  box-shadow: inset 0 0 0 1px var(--auto-accent);
  background-color: var(--auto-tint);
}

.account-choice:focus-visible {
  outline: 2px solid var(--auto-accent);
  outline-offset: 3px;
}

.account-settings .account-item {
  min-width: 0;
}

@media (max-width: 41rem) {
  .account-head {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.5rem;
  }

  .account-tools {
    display: contents;
  }

  .account-tools > button:last-child {
    grid-column: 2;
    grid-row: 1;
  }
}
</style>
