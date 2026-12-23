<script setup lang="ts">
import type { NapcatLoginConfig } from '@/composables/settings/useNapcatLoginSettings'
import type { NeedsRescanAccount, WxLoginReminderConfig } from '@/composables/settings/useWxLoginReminder'
import type { OfflineConfigSavePayload } from '@/stores/setting'
import { computed, ref } from 'vue'
import DeviceProtocolCard from '@/components/settings/DeviceProtocolCard.vue'
import NapcatQqLoginCard from '@/components/settings/NapcatQqLoginCard.vue'
import OfflineReminderCard from '@/components/settings/OfflineReminderCard.vue'
import PasswordChangeCard from '@/components/settings/PasswordChangeCard.vue'
import WxLoginReminderCard from '@/components/settings/WxLoginReminderCard.vue'
import AutomationSections from '@/components/ui/AutomationSections.vue'

interface SelectOption<T = string | number> {
  label: string
  value: T
}

interface DeviceProtocolConfig {
  enabled: boolean
  userAgent: string
  deviceModel: string
  deviceBrand: string
  deviceMac: string
  deviceId: string
  imei: string
}

interface PasswordForm {
  old: string
  new: string
  confirm: string
}

const props = defineProps<{
  deviceProtocolReady: boolean
  wxReminderReady: boolean
  wxReminderLoading: boolean
  deviceProtocolLoading: boolean
  deviceProtocolSaving: boolean
  deviceProtocolPresetOptions: SelectOption[]
  passwordSaving: boolean
  channelOptions: SelectOption[]
  currentChannelDocUrl: string
  offlineSaving: boolean
  offlineReadFailed?: boolean
  offlineTesting: boolean
  wxReminderSaving: boolean
  wxReminderTesting: boolean
  needsRescanAccounts: NeedsRescanAccount[]
  napcatLoginLoading: boolean
  napcatLoginReady: boolean
  napcatLoginSaving: boolean
  napcatLoginAdminOnly: boolean
}>()

const emit = defineEmits<{
  retryOffline: []
  retryWxReminder: []
  retryDeviceProtocol: []
  retryNapcatLogin: []
  saveNapcatLogin: []
  applyDevicePreset: [value: string | number | undefined]
  randomMac: []
  randomDeviceId: []
  randomImei: []
  saveDeviceProtocol: []
  changePassword: []
  openDocs: []
  testOffline: []
  saveOffline: []
  saveWxReminder: []
  testWxReminder: []
}>()

const deviceProtocolForm = defineModel<DeviceProtocolConfig>('deviceProtocolForm', { required: true })
const selectedDevicePreset = defineModel<string>('selectedDevicePreset', { required: true })
const passwordForm = defineModel<PasswordForm>('passwordForm', { required: true })
const offlineConfig = defineModel<OfflineConfigSavePayload>('offlineConfig', { required: true })
const wxReminderConfig = defineModel<WxLoginReminderConfig>('wxReminderConfig', { required: true })
const napcatConfig = defineModel<NapcatLoginConfig>('napcatConfig', { required: true })

const section = ref(props.needsRescanAccounts.length ? 'wx' : 'alerts')
const sections = computed(() => [
  { key: 'alerts', label: '下线', icon: 'i-carbon-notification', detail: '下线提醒' },
  { key: 'wx', label: '重扫', icon: 'i-carbon-qr-code', detail: props.needsRescanAccounts.length ? '有账号需重扫' : '微信重扫提醒' },
  { key: 'napcat', label: '扫码', icon: 'i-carbon-qr-code', detail: 'QQ 扫码取码' },
  { key: 'device', label: '设备', icon: 'i-carbon-mobile', detail: '设备协议' },
  { key: 'password', label: '密码', icon: 'i-carbon-locked', detail: '修改登录密码' },
])
</script>

<template>
  <div class="auto-surface auto-stack">
    <div class="auto-row">
      <h3 class="auto-title">
        用户管理
      </h3>
      <button v-if="needsRescanAccounts.length && section !== 'wx'" type="button" class="auto-button" @click="section = 'wx'">
        {{ needsRescanAccounts.length }} 个账号需重扫
        <span class="i-carbon-arrow-right" aria-hidden="true" />
      </button>
    </div>
    <AutomationSections v-model="section" label="用户管理分组" :sections="sections" scope="user" />
    <div v-if="section === 'alerts'" data-auto-pane="alerts">
      <div v-if="offlineReadFailed" class="auto-block auto-row">
        <p role="alert" class="auto-muted">
          未能读取下线提醒，原设置已保留。
        </p>
        <button type="button" class="auto-button" @click="emit('retryOffline')">
          重新读取
        </button>
      </div>
      <OfflineReminderCard
        v-else
        v-model:config="offlineConfig"
        :channel-options="channelOptions"
        :current-channel-doc-url="currentChannelDocUrl"
        :saving="offlineSaving"
        :testing="offlineTesting"
        @open-docs="emit('openDocs')"
        @test="emit('testOffline')"
        @save="emit('saveOffline')"
      />
    </div>
    <div v-else-if="section === 'wx'" data-auto-pane="wx">
      <WxLoginReminderCard
        :ready="wxReminderReady"
        :loading="wxReminderLoading"
        @retry="emit('retryWxReminder')"
        v-model:config="wxReminderConfig"
        :saving="wxReminderSaving"
        :testing="wxReminderTesting"
        :needs-rescan-accounts="needsRescanAccounts"
        @save="emit('saveWxReminder')"
        @test="emit('testWxReminder')"
      />
    </div>
    <div v-else-if="section === 'napcat'" data-auto-pane="napcat">
      <div class="user-form">
        <NapcatQqLoginCard
          v-model:config="napcatConfig"
          :loading="napcatLoginLoading"
          :ready="napcatLoginReady"
          :saving="napcatLoginSaving"
          :admin-only="napcatLoginAdminOnly"
          @retry="emit('retryNapcatLogin')"
          @save="emit('saveNapcatLogin')"
        />
      </div>
    </div>
    <div v-else-if="section === 'device'" data-auto-pane="device">
      <div v-if="!deviceProtocolLoading && !deviceProtocolReady" class="auto-block auto-row">
        <p role="alert" class="auto-muted">
          设备设置读取失败，原配置已保留。
        </p>
        <button type="button" class="auto-button" @click="emit('retryDeviceProtocol')">
          重新读取
        </button>
      </div>
      <div v-else class="user-form">
        <DeviceProtocolCard
          v-model:form="deviceProtocolForm"
          v-model:selected-preset="selectedDevicePreset"
          :loading="deviceProtocolLoading"
          :saving="deviceProtocolSaving"
          :preset-options="deviceProtocolPresetOptions"
          @apply-preset="value => emit('applyDevicePreset', value)"
          @random-mac="emit('randomMac')"
          @random-device-id="emit('randomDeviceId')"
          @random-imei="emit('randomImei')"
          @save="emit('saveDeviceProtocol')"
        />
      </div>
    </div>
    <fieldset v-else class="user-form" data-auto-pane="password" :disabled="passwordSaving">
      <PasswordChangeCard
        v-model:form="passwordForm"
        :saving="passwordSaving"
        @save="emit('changePassword')"
      />
    </fieldset>
  </div>
</template>

<style scoped>
.user-form {
  min-width: 0;
  border: 0;
  padding: 0;
}
.user-form > :first-child {
  border-radius: 1rem;
  border-color: var(--surface-border);
  background: var(--surface-1);
  padding: var(--auto-space);
}
.auto-surface :deep(button) {
  min-height: 2.75rem;
}
.auto-surface :deep(p) {
  line-height: 1.65;
}
</style>
