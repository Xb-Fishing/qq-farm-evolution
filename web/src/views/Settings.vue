<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import api from '@/api'
import ConfirmModal from '@/components/ConfirmModal.vue'
import AccountSettingsTab from '@/components/settings/AccountSettingsTab.vue'
import AutomationSettingsTab from '@/components/settings/AutomationSettingsTab.vue'
import DefaultPlanSettingsTab from '@/components/settings/DefaultPlanSettingsTab.vue'
import StrategySettingsTab from '@/components/settings/StrategySettingsTab.vue'
import UserSettingsTab from '@/components/settings/UserSettingsTab.vue'
import { useAccountSettings } from '@/composables/settings/useAccountSettings'
import { useAutomationSettings } from '@/composables/settings/useAutomationSettings'
import { useNapcatLoginSettings } from '@/composables/settings/useNapcatLoginSettings'
import { useStrategySettings } from '@/composables/settings/useStrategySettings'
import { useUserSettings } from '@/composables/settings/useUserSettings'
import { useWxLoginReminder } from '@/composables/settings/useWxLoginReminder'
import { useSettingStore } from '@/stores/setting'

const settingStore = useSettingStore()
const route = useRoute()

type SettingsTabKey = 'account' | 'strategy' | 'automation' | 'default-plan' | 'user'

function getInitialSettingsTab(): SettingsTabKey {
  const requested = String(route.query.tab || '')
  if (requested === 'account' || requested === 'strategy' || requested === 'automation' || requested === 'default-plan' || requested === 'user')
    return requested
  const saved = localStorage.getItem('settings-active-tab')
  return saved === 'strategy' || saved === 'automation' || saved === 'default-plan' || saved === 'user'
    ? saved
    : 'account'
}

const activeTab = ref<SettingsTabKey>(getInitialSettingsTab())
const planDirty = ref(false)
const settingsTabsNav = ref<HTMLElement | null>(null)

async function scrollActiveTabIntoView() {
  await nextTick()
  const button = settingsTabsNav.value?.querySelector<HTMLElement>(`[data-settings-tab="${activeTab.value}"]`)
  button?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
}

watch(activeTab, (newTab) => {
  localStorage.setItem('settings-active-tab', newTab)
  void scrollActiveTabIntoView()
})

const tabs = [
  { key: 'account', label: '账号管理', icon: 'i-carbon-user-settings' },
  { key: 'strategy', label: '策略设置', icon: 'i-carbon-branch' },
  { key: 'automation', label: '自动控制', icon: 'i-carbon-toggle-on' },
  { key: 'default-plan', label: '默认方案', icon: 'i-carbon-settings-adjust' },
  { key: 'user', label: '用户管理', icon: 'i-carbon-user' },
] as const

const modalVisible = ref(false)
const modalReturnFocus = ref<HTMLElement | null>(null)
let lastSettingsFocus: HTMLElement | null = null
const defaultPlanApplyingId = ref('')
const modalConfig = ref({
  title: '',
  message: '',
  type: 'primary' as 'primary' | 'danger',
  isAlert: true,
})

function rememberSettingsFocus(event: FocusEvent) {
  if (!modalVisible.value && typeof HTMLElement !== 'undefined' && event.target instanceof HTMLElement)
    lastSettingsFocus = event.target
}

function showAlert(message: string, type: 'primary' | 'danger' = 'primary') {
  // Saving disables the button while the reply is pending.
  modalReturnFocus.value = typeof document !== 'undefined' && document.activeElement === document.body
    ? lastSettingsFocus
    : null
  modalConfig.value = {
    title: type === 'danger' ? '错误' : '提示',
    message,
    type,
    isAlert: true,
  }
  modalVisible.value = true
}

const {
  passwordSaving,
  offlineSaving,
  offlineTesting,
  deviceProtocolLoading,
  deviceProtocolReady,
  deviceProtocolSaving,
  passwordForm,
  deviceProtocolPresetOptions,
  selectedDevicePreset,
  deviceProtocolForm,
  localOffline,
  channelOptions,
  currentChannelDocUrl,
  openChannelDocs,
  fillRandomDeviceMac,
  fillRandomDeviceId,
  fillRandomImei,
  applyDevicePreset,
  fetchDeviceProtocol,
  syncLocalOfflineSettings,
  handleSaveDeviceProtocol,
  handleChangePassword,
  handleSaveOffline,
  handleTestOffline,
} = useUserSettings(showAlert)

const {
  loading: napcatLoginLoading,
  ready: napcatLoginReady,
  saving: napcatLoginSaving,
  adminOnly: napcatLoginAdminOnly,
  config: napcatLoginConfig,
  fetchConfig: fetchNapcatLoginConfig,
  saveConfig: saveNapcatLoginConfig,
} = useNapcatLoginSettings(showAlert)

const {
  accounts,
  accountsLoading,
  currentAccountId,
  currentAccountName,
  userIsAdmin,
  showModal,
  showDeleteConfirm,
  deleteLoading,
  editingAccount,
  accountToDelete,
  showClearStoppedConfirm,
  clearStoppedLoading,
  refreshWxCodesLoading,
  stoppedAccountsCount,
  fetchAccounts,
  selectFirstAccountIfNeeded,
  openSettings,
  openAddModal,
  openEditModal,
  handleDelete,
  confirmDelete,
  toggleAccount,
  holdAccountOffline,
  refreshWxCodesNow,
  handleSaved,
  selectAccount,
  openClearStoppedConfirm,
  confirmClearStopped,
} = useAccountSettings(showAlert)

const {
  configLoading: wxReminderLoading,
  configReady: wxReminderReady,
  configSaving: wxReminderSaving,
  testing: wxReminderTesting,
  reminderConfig: wxReminderConfig,
  needsRescanAccounts,
  fetchReminderConfig,
  handleSaveReminder,
  handleTestReminder,
  syncNeedsRescanAccounts,
} = useWxLoginReminder(showAlert, () => accounts.value)

// 从既有账号列表派生当前账号严格运行态：账号缺失、未运行或未选择都暂停背包种子读取。
// 复用 accounts 已有的轮询刷新，不新增状态请求；列表对象整体替换不影响该布尔值。
const currentAccountRunning = computed(() => {
  const current = accounts.value.find(item => String(item.id) === String(currentAccountId.value ?? ''))
  return current?.running === true
})

const {
  localAutomationSettings,
  localAutoCodeRefresh,
  automationDirty,
  purchaseChanges,
  automationSaving,
  autoCodeRefreshing,
  fertilizerLandTypeOptions,
  fertilizerOptions,
  syncLocalAutomationSettings,
  saveAutomationSettings,
  runAutoCodeRefreshNow,
} = useAutomationSettings({
  currentAccountId,
  showAlert,
})

const {
  settingsLoading,
  strategyDirty,
  autoSeedOrder,
  strategySaving,
  localStrategySettings,
  plantingStrategyOptions,
  bagFallbackStrategyOptions,
  bagSeeds,
  bagSeedsLoading,
  bagSeedsError,
  sortedBagSeeds,
  unplannedBagSeeds,
  preferredSeedOptions,
  strategyPreviewLabel,
  resetBagSeedPriority,
  moveBagSeed,
  removeBagSeedPriority,
  addBagSeedToPriority,
  addAllBagSeedsToPriority,
  startBagSeedDrag,
  dragOverBagSeed,
  dropBagSeed,
  loadStrategyData,
  saveStrategySettings,
  resetStrategyState,
} = useStrategySettings({
  currentAccountId,
  currentAccountRunning,
  showAlert,
})

const readState = ref<'idle' | 'loading' | 'ready' | 'failed'>('idle')
let readEpoch = 0

async function readSelectedSettings() {
  const epoch = ++readEpoch
  const accountId = String(currentAccountId.value ?? '')
  readState.value = 'loading'
  const loaded = await (accountId ? loadStrategyData() : settingStore.fetchOfflineDefaults()).catch(() => false)
  if (epoch !== readEpoch || accountId !== String(currentAccountId.value ?? ''))
    return
  if (!loaded) {
    readState.value = 'failed'
    return
  }
  if (accountId)
    syncLocalAutomationSettings()
  syncLocalOfflineSettings()
  readState.value = 'ready'
}

async function applyDefaultPlan(account: any) {
  if (!account?.id || defaultPlanApplyingId.value)
    return
  const accountId = String(account.id)
  defaultPlanApplyingId.value = accountId
  try {
    const { data } = await api.post('/api/settings/default-plan/apply', {}, {
      headers: { 'x-account-id': accountId },
    })
    if (!data?.ok)
      throw new Error(data?.error || '应用失败')
    if (String(currentAccountId.value || '') === accountId) {
      settingStore.clearSettingsState()
      resetStrategyState()
      await readSelectedSettings()
    }
    showAlert(`已将默认方案应用到 ${account.name || account.id}`)
  }
  catch (error: any) {
    showAlert(error.response?.data?.error || error.message || '应用默认方案失败', 'danger')
  }
  finally {
    defaultPlanApplyingId.value = ''
  }
}

// 字符串/数字形式的同一选择按统一标识观察：类型变化不触发重置、
// 配置重载或种子重新读取（与 composable 内的 String() 归一化一致）。
watch(
  () => (currentAccountId.value == null ? '' : String(currentAccountId.value)),
  async () => {
    settingStore.clearSettingsState()
    resetStrategyState()
    await readSelectedSettings()
  },
)

watch(() => accounts.value.map(account => [account.id, account.name, account.platform, account.needsWxRescan]), syncNeedsRescanAccounts)

onMounted(async () => {
  // The user-level panels load independently of farm data and each other.
  void fetchDeviceProtocol()
  void fetchReminderConfig()
  void fetchNapcatLoginConfig()
  await fetchAccounts()
  syncNeedsRescanAccounts()
  selectFirstAccountIfNeeded()
  await nextTick()
  if (readState.value === 'idle')
    await readSelectedSettings()
  await scrollActiveTabIntoView()
})
</script>

<template>
  <div class="settings-page" @focusin="rememberSettingsFocus">
    <h1 class="sr-only">
      设置
    </h1>
    <div class="settings-shell">
      <nav ref="settingsTabsNav" class="settings-topics" aria-label="设置分类">
        <button
          v-for="tab in tabs"
          :key="tab.key"
          type="button"
          :data-settings-tab="tab.key"
          :aria-current="activeTab === tab.key ? 'page' : undefined"
          @click="activeTab = tab.key"
        >
          <span :class="tab.icon" aria-hidden="true" />
          {{ tab.label }}
          <span v-if="(tab.key === 'automation' && automationDirty) || (tab.key === 'strategy' && strategyDirty) || (tab.key === 'default-plan' && planDirty)" class="draft-mark">
            <span class="sr-only">有未保存的修改</span>
          </span>
        </button>
      </nav>

      <div class="settings-content">
        <!-- 账号管理 -->
        <AccountSettingsTab
          v-if="activeTab === 'account'"
          :accounts="accounts"
          :accounts-loading="accountsLoading"
          :current-account-id="currentAccountId"
          :user-is-admin="userIsAdmin"
          :stopped-accounts-count="stoppedAccountsCount"
          :show-modal="showModal"
          :editing-account="editingAccount"
          :show-delete-confirm="showDeleteConfirm"
          :delete-loading="deleteLoading"
          :account-to-delete="accountToDelete"
          :show-clear-stopped-confirm="showClearStoppedConfirm"
          :clear-stopped-loading="clearStoppedLoading"
          :refresh-wx-codes-loading="refreshWxCodesLoading"
          :default-plan-applying-id="defaultPlanApplyingId"
          @add="openAddModal"
          @clear-stopped="openClearStoppedConfirm"
          @refresh-wx-codes="refreshWxCodesNow"
          @select="selectAccount"
          @toggle="toggleAccount"
          @hold-offline="holdAccountOffline"
          @settings="openSettings"
          @apply-default-plan="applyDefaultPlan"
          @edit="openEditModal"
          @delete="handleDelete"
          @saved="handleSaved"
          @close-modal="showModal = false"
          @close-delete-confirm="showDeleteConfirm = false"
          @confirm-delete="confirmDelete"
          @close-clear-stopped-confirm="showClearStoppedConfirm = false"
          @confirm-clear-stopped="confirmClearStopped"
        />

        <div
          v-else-if="currentAccountId && (activeTab === 'strategy' || activeTab === 'automation') && readState !== 'ready'"
          class="auto-surface"
        >
          <div class="auto-block auto-row">
            <template v-if="readState === 'failed'">
              <span role="alert">未能读取当前账号的设置。原设置已保留。</span>
              <button type="button" class="auto-button" @click="readSelectedSettings">
                重新读取
              </button>
            </template>
            <span v-else role="status" class="auto-muted">正在读取当前账号的设置…</span>
          </div>
        </div>

        <StrategySettingsTab
          v-else-if="activeTab === 'strategy'"
          v-model:settings="localStrategySettings"
          :current-account-name="currentAccountName"
          :current-account-id="currentAccountId"
          :loading="settingsLoading && !strategySaving"
          :dirty="strategyDirty"
          :auto-seed-order="autoSeedOrder"
          :saving="strategySaving"
          :planting-strategy-options="plantingStrategyOptions"
          :preferred-seed-options="preferredSeedOptions"
          :bag-fallback-strategy-options="bagFallbackStrategyOptions"
          :strategy-preview-label="strategyPreviewLabel"
          :bag-seeds="bagSeeds"
          :sorted-bag-seeds="sortedBagSeeds"
          :unplanned-bag-seeds="unplannedBagSeeds"
          :bag-seeds-loading="bagSeedsLoading"
          :bag-seeds-error="bagSeedsError"
          @reset-bag-seed-priority="resetBagSeedPriority"
          @move-bag-seed="moveBagSeed"
          @remove-bag-seed="removeBagSeedPriority"
          @add-bag-seed="addBagSeedToPriority"
          @add-all-bag-seeds="addAllBagSeedsToPriority"
          @start-bag-seed-drag="startBagSeedDrag"
          @drag-over-bag-seed="dragOverBagSeed"
          @drop-bag-seed="dropBagSeed"
          @save="saveStrategySettings"
        />

        <!-- 自动控制 -->
        <AutomationSettingsTab
          v-else-if="activeTab === 'automation'"
          :initial-section="route.query.section === 'supply' ? 'supply' : 'farm'"
          v-model:settings="localAutomationSettings"
          v-model:auto-code-refresh="localAutoCodeRefresh"
          :current-account-name="currentAccountName"
          :current-account-id="currentAccountId"
          :loading="settingsLoading && !automationSaving"
          :dirty="automationDirty"
          :purchase-changes="purchaseChanges"
          :saving="automationSaving"
          :auto-code-refreshing="autoCodeRefreshing"
          :fertilizer-land-type-options="fertilizerLandTypeOptions"
          :fertilizer-options="fertilizerOptions"
          @run-auto-code-refresh="runAutoCodeRefreshNow"
          @save="saveAutomationSettings"
        />

        <DefaultPlanSettingsTab
          v-if="activeTab === 'default-plan' || planDirty"
          v-show="activeTab === 'default-plan'"
          @draft="planDirty = $event"
          :current-account-id="currentAccountId"
          :current-account-name="currentAccountName"
          :planting-strategy-options="plantingStrategyOptions"
          :preferred-seed-options="preferredSeedOptions"
          :bag-fallback-strategy-options="bagFallbackStrategyOptions"
          :bag-seeds="bagSeeds"
          :bag-seeds-loading="bagSeedsLoading"
          :bag-seeds-error="bagSeedsError"
          :fertilizer-land-type-options="fertilizerLandTypeOptions"
          :fertilizer-options="fertilizerOptions"
          @notify="showAlert"
        />

        <UserSettingsTab
          v-if="activeTab === 'user'"
          v-model:device-protocol-form="deviceProtocolForm"
          v-model:selected-device-preset="selectedDevicePreset"
          v-model:password-form="passwordForm"
          v-model:offline-config="localOffline"
          v-model:wx-reminder-config="wxReminderConfig"
          v-model:napcat-config="napcatLoginConfig"
          :device-protocol-ready="deviceProtocolReady"
          :napcat-login-loading="napcatLoginLoading"
          :napcat-login-ready="napcatLoginReady"
          :napcat-login-saving="napcatLoginSaving"
          :napcat-login-admin-only="napcatLoginAdminOnly"
          :wx-reminder-loading="wxReminderLoading"
          :wx-reminder-ready="wxReminderReady"
          :offline-read-failed="readState === 'failed'"
          @retry-wx-reminder="fetchReminderConfig"
          @retry-device-protocol="fetchDeviceProtocol"
          :device-protocol-loading="deviceProtocolLoading"
          :device-protocol-saving="deviceProtocolSaving"
          :device-protocol-preset-options="deviceProtocolPresetOptions"
          :password-saving="passwordSaving"
          :channel-options="channelOptions"
          :current-channel-doc-url="currentChannelDocUrl"
          :offline-saving="offlineSaving"
          @retry-offline="readSelectedSettings"
          :offline-testing="offlineTesting"
          :wx-reminder-saving="wxReminderSaving"
          :wx-reminder-testing="wxReminderTesting"
          :needs-rescan-accounts="needsRescanAccounts"
          @retry-napcat-login="fetchNapcatLoginConfig"
          @save-napcat-login="saveNapcatLoginConfig"
          @apply-device-preset="applyDevicePreset"
          @random-mac="fillRandomDeviceMac"
          @random-device-id="fillRandomDeviceId"
          @random-imei="fillRandomImei"
          @save-device-protocol="handleSaveDeviceProtocol"
          @change-password="handleChangePassword"
          @open-docs="openChannelDocs"
          @test-offline="handleTestOffline"
          @save-offline="handleSaveOffline"
          @save-wx-reminder="handleSaveReminder"
          @test-wx-reminder="handleTestReminder"
        />
      </div>
    </div>

    <ConfirmModal
      :show="modalVisible"
      :title="modalConfig.title"
      :message="modalConfig.message"
      :type="modalConfig.type"
      :is-alert="modalConfig.isAlert"
      :return-focus="modalReturnFocus"
      confirm-text="知道了"
      @confirm="modalVisible = false"
      @close="modalVisible = false"
      @cancel="modalVisible = false"
    />
  </div>
</template>

<style scoped>
.settings-shell {
  min-width: 0;
  border-radius: 1.2rem;
  background: var(--surface-1);
  border: 1px solid var(--surface-border);
  box-shadow: var(--surface-shadow-soft);
}

.settings-content {
  padding: clamp(1rem, 2vw, 1.5rem);
}

.settings-topics {
  display: flex;
  gap: 1rem;
  border-bottom: 1px solid var(--surface-border);
  padding-inline: 1.5rem;
}

.settings-topics > button {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 0.5rem;
  min-height: 3.6rem;
  padding: 0.625rem;
  color: color-mix(in srgb, var(--theme-text) 72%, var(--surface-1));
  font-size: 0.9rem;
  font-weight: 500;
  position: relative;
  touch-action: manipulation;
}

.settings-topics > button:hover,
.settings-topics > button[aria-current] {
  color: var(--theme-primary);
}

.settings-topics > button[aria-current] {
  font-weight: 650;
}

.settings-topics > button[aria-current]::after {
  content: '';
  position: absolute;
  bottom: -1px;
  inset-inline: 0.5rem;
  height: 3px;
  border-radius: 1rem 1rem 0 0;
  background: currentColor;
}

.settings-topics > button > span {
  font-size: 1.2rem;
}

.settings-topics .draft-mark {
  position: absolute;
  right: 0.1rem;
  top: 0.625rem;
  height: 0.45rem;
  width: 0.45rem;
  border-radius: 50%;
  background: #d97706;
}

@media (max-width: 50rem) {
  .settings-topics {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    padding-inline: 0.25rem;
    gap: 0;
  }

  .settings-topics > button {
    padding: 0.7rem 0;
    flex-direction: column;
    gap: 0.32rem;
    font-size: clamp(0.75rem, 3.35vw, 0.875rem);
    text-wrap: balance;
    min-width: 0;
  }

  .settings-content {
    padding: 0.75rem;
  }
}
</style>
