<script setup lang="ts">
import type { OfflineConfigSavePayload, ReminderScope } from '@/stores/setting'
import { computed } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSelect from '@/components/ui/BaseSelect.vue'
import { useAccountStore } from '@/stores/account'
import { useSettingStore } from '@/stores/setting'

defineProps<{
  channelOptions: { label: string, value: string | number }[]
  currentChannelDocUrl: string
  saving: boolean
  testing: boolean
}>()

const emit = defineEmits<{
  openDocs: []
  test: []
  save: []
}>()

const config = defineModel<OfflineConfigSavePayload>('config', { required: true })
const account = useAccountStore()
const store = useSettingStore()
const ready = computed(() => config.value.accountId === String(account.currentAccountId || '')
  && config.value.accountId === store.settings.offlineLoadedFor)
const owned = computed(() => ready.value && !!config.value.accountId
  && store.settings.offlineAccountId === config.value.accountId)
const independent = computed(() => owned.value && !!store.settings.offlineAccountReminder)
const scopes = computed<{ label: string, value: ReminderScope }[]>(() => [
  { label: '默认提醒', value: 'user' },
  { label: '仅此账号', value: 'account' },
  ...(independent.value ? [{ label: '恢复默认', value: 'inherit' as const }] : []),
])
const hasEndpoint = computed(() => ['gocqhttp', 'onebot', 'webhook'].includes(config.value.channel))
const route = computed(() => {
  try {
    const url = new URL(config.value.endpoint)
    const action = url.pathname.match(/\/send_(private_|group_)?msg\/?$/)
    const target = action?.[1]?.replace('_', '') || url.searchParams.get('message_type')
      || (url.searchParams.has('group_id') ? 'group' : url.searchParams.has('user_id') ? 'private' : '')
    return { action, target }
  }
  catch { return { action: null, target: '' } }
})
const qq = computed(() => ['gocqhttp', 'onebot'].includes(config.value.channel)
  || (config.value.channel === 'webhook' && !!route.value.action))
const targetType = computed({
  get: () => route.value.target || config.value.goCqHttpTarget || 'private',
  set: (target: string) => { config.value.goCqHttpTarget = target },
})

function selectScope(scope: ReminderScope) {
  if (scope === config.value.scope)
    return
  const selected = (scope === 'account' && store.settings.offlineAccountReminder) || store.settings.offlineReminder
  config.value = { ...selected, scope, accountId: config.value.accountId, offlineDeleteSec: scope === 'user' ? selected.offlineDeleteSec : 0 }
}

function selectChannel(value: string | number) {
  const channel = String(value)
  if (channel !== config.value.channel) {
    config.value = { ...config.value, channel, endpoint: '', token: '', goCqHttpBotQq: '', goCqHttpTarget: '', webhookTokenMode: 'body' }
  }
}

function changeEndpoint(value: string | number | undefined) {
  const endpoint = String(value || '')
  if (config.value.endpoint && config.value.endpoint !== endpoint)
    config.value.token = ''
  config.value.endpoint = endpoint
  if (route.value.target)
    config.value.goCqHttpTarget = route.value.target
}
</script>

<template>
  <section class="auto-block">
    <h4 class="mb-3 flex items-center gap-2 text-base text-gray-900 font-bold dark:text-gray-100">
      <div class="i-carbon-notification" />
      下线提醒
    </h4>

    <div v-if="!ready" class="text-sm text-gray-500">
      请先读取当前账号的提醒设置
    </div>
    <div v-else-if="owned" class="auto-note mb-4">
      <div class="mb-2 flex items-center justify-between gap-2 text-sm">
        <span class="truncate font-medium">{{ account.currentAccount?.name || '当前账号' }}</span>
        <span class="shrink-0 text-xs text-emerald-800 dark:text-emerald-200">
          {{ independent ? '正在使用独立提醒' : '正在使用默认提醒' }}
        </span>
      </div>
      <div role="group" aria-label="提醒范围" class="reminder-scopes">
        <button
          v-for="item in scopes" :key="item.value" type="button"
          :disabled="saving || testing" :aria-pressed="config.scope === item.value"
          class="reminder-choice"
          @click="selectScope(item.value)"
        >
          {{ item.label }}
        </button>
      </div>
      <p class="mt-2 text-xs text-gray-600 leading-relaxed dark:text-gray-300">
        <template v-if="config.scope === 'user'">
          所有未单独配置的本人账号共用这份提醒。
        </template>
        <template v-else-if="config.scope === 'account'">
          保存后仅对当前账号生效，其他账号保持原样。
        </template>
        <template v-else>
          确认后删除这个账号的独立设置，重新使用默认提醒。
        </template>
      </p>
    </div>
    <p v-else class="mb-3 text-sm text-gray-500">
      正在修改本人的默认提醒。选择本人游戏账号后可单独设置。
    </p>

    <fieldset v-if="ready && config.scope !== 'inherit'" :disabled="saving || testing" class="min-w-0 space-y-3">
      <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
        <div class="flex flex-col gap-1.5">
          <div class="flex items-center justify-between">
            <span class="text-sm text-gray-700 font-medium dark:text-gray-300">推送渠道</span>
            <BaseButton
              variant="text"
              size="sm"
              :disabled="!currentChannelDocUrl"
              @click="emit('openDocs')"
            >
              官网
            </BaseButton>
          </div>
          <BaseSelect
            :model-value="config.channel"
            :options="channelOptions"
            @change="selectChannel"
          />
        </div>
        <BaseInput
          v-if="config.channel === 'smtp'"
          v-model.number="config.smtpPort"
          label="SMTP 端口"
          type="number"
          min="1"
          max="65535"
          placeholder="465"
        />
      </div>

      <template v-if="config.channel === 'smtp'">
        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <BaseInput
            v-model="config.smtpHost"
            label="SMTP 服务器地址"
            type="text"
            placeholder="如 smtp.qq.com"
          />
          <BaseInput
            v-model="config.smtpUser"
            label="邮箱账号"
            type="text"
            placeholder="发件人邮箱地址"
          />
        </div>

        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <BaseInput
            v-model="config.smtpPass"
            label="授权码"
            type="password"
            placeholder="SMTP 授权码"
          />
          <BaseInput
            v-model="config.recipientEmail"
            label="收件人邮箱"
            type="text"
            placeholder="接收通知的邮箱地址"
          />
        </div>

        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <BaseInput
            v-model="config.senderName"
            label="发件人名称"
            type="text"
            placeholder="发件人显示名称"
          />
          <BaseInput
            v-model="config.emailContent"
            label="发信内容"
            type="text"
            placeholder="掉线提醒的自定义内容"
          />
        </div>
      </template>

      <template v-else>
        <BaseInput
          v-if="hasEndpoint"
          :model-value="config.endpoint"
          label="接口地址"
          type="text"
          :placeholder="config.channel === 'webhook' ? 'Webhook 接收地址' : '机器人 HTTP 地址，可带 /send_private_msg'"
          @update:model-value="changeEndpoint"
        />
        <div v-if="qq" class="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <BaseSelect
            v-model="targetType"
            label="接收类型"
            :disabled="!!route.target"
            :options="[{ label: 'QQ 私聊', value: 'private' }, { label: 'QQ群', value: 'group' }]"
          />
          <BaseInput
            v-model="config.goCqHttpBotQq"
            :label="targetType === 'group' ? '接收群号' : '接收 QQ 号'"
            placeholder="填号码，地址中已写可留空"
          />
        </div>
        <BaseSelect
          v-else-if="config.channel === 'webhook'"
          v-model="config.webhookTokenMode"
          label="Token 传递方式"
          :options="[{ label: 'JSON 正文 · token', value: 'body' }, { label: '请求头 · Bearer', value: 'bearer' }]"
        />
        <BaseInput
          v-model="config.token"
          :label="config.channel === 'feishu' ? 'Webhook 地址 / Token' : 'Token'"
          type="password"
          :placeholder="hasEndpoint ? '未开启鉴权时可留空' : '接收端 Token'"
        />
        <p v-if="hasEndpoint" class="text-xs text-gray-500 leading-relaxed dark:text-gray-400">
          {{ qq ? '自动填入消息和接收号码，Token 通过 Bearer 请求头发送。' : '普通 Webhook 发送 JSON。填写 QQ 发信接口时自动识别私聊或群聊。' }}
          修改地址后请重新填写 Token。
        </p>

        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <BaseInput
            v-model="config.title"
            label="标题"
            type="text"
            placeholder="提醒标题"
          />
        </div>

        <BaseInput
          v-model="config.msg"
          label="内容"
          type="text"
          placeholder="提醒内容"
        />
      </template>
      <details v-if="config.scope === 'user'" class="auto-note" :class="{ 'is-cost': config.offlineDeleteSec > 0 }">
        <summary class="min-h-11 cursor-pointer py-3 font-semibold">
          离线自动删除 · {{ config.offlineDeleteSec > 0 ? `${config.offlineDeleteSec} 秒后删除` : '已关闭' }}
        </summary>
        <p class="mb-2">
          适用于本人的全部账号。填 0 保留离线账号。
        </p>
        <BaseInput
          v-model.number="config.offlineDeleteSec" label="全部本人账号（秒）"
          type="number" min="0" placeholder="0 表示不删除"
        />
      </details>
    </fieldset>

    <div v-if="ready" class="auto-savebar mt-4">
      <span v-if="config.scope === 'user' && config.offlineDeleteSec > 0" class="auto-note is-cost">
        本人的所有账号离线 {{ config.offlineDeleteSec }} 秒后自动删除
      </span>
      <BaseButton
        variant="secondary"
        size="sm"
        :loading="testing"
        :disabled="saving"
        @click="emit('test')"
      >
        测试通知
      </BaseButton>
      <BaseButton
        variant="primary"
        size="sm"
        :loading="saving"
        :disabled="testing"
        @click="emit('save')"
      >
        {{ config.scope === 'inherit' ? '确认恢复默认' : config.scope === 'account' ? '保存独立提醒' : '保存默认提醒' }}
      </BaseButton>
    </div>
  </section>
</template>

<style scoped>
.reminder-scopes {
  display: grid;
  gap: 0.25rem;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 4.75rem), 1fr));
}

.reminder-choice {
  min-height: 2.75rem;
  color: var(--auto-muted);
  font-size: 0.875rem;
  font-weight: 550;
  border: 1px solid var(--surface-border);
  border-radius: 0.75rem;
  padding: 0.5rem;
  background: var(--surface-1);
}
.reminder-choice[aria-pressed='true'] {
  background: var(--auto-accent);
  color: var(--theme-on-primary);
  border-color: transparent;
}
</style>
