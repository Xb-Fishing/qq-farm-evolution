<script setup lang="ts">
import type { NeedsRescanAccount, WxLoginReminderConfig } from '@/composables/settings/useWxLoginReminder'
import { useRouter } from 'vue-router'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'

defineProps<{
  ready: boolean
  loading: boolean
  saving: boolean
  testing: boolean
  needsRescanAccounts: NeedsRescanAccount[]
}>()

const emit = defineEmits<{
  retry: []
  save: []
  test: []
}>()

const config = defineModel<WxLoginReminderConfig>('config', { required: true })

const router = useRouter()

function openHelp(accountId: string) {
  router.push({ name: 'wxLoginHelp', query: { accountId } })
}
</script>

<template>
  <section class="auto-block">
    <h4 class="mb-1 flex items-center gap-2 text-base text-gray-900 font-bold dark:text-gray-100">
      <div class="i-carbon-notification" />
      微信重扫提醒（Bark）
    </h4>
    <p class="mb-3 text-xs text-gray-500 dark:text-gray-400">
      微信需要重扫时向 iPhone 推送二维码。正常续期或临时断网时不打扰。
      另可选按自设周期的「扫码维护参考计划」到点自动推送新二维码，方便你及时重扫。
    </p>

    <div
      v-if="needsRescanAccounts.length"
      class="mb-3 border border-amber-300 rounded bg-amber-50 p-3 text-sm dark:border-amber-700 dark:bg-amber-900/20"
    >
      <div class="mb-1 text-amber-800 font-medium dark:text-amber-300">
        以下账号需要重新扫码：
      </div>
      <div class="flex flex-wrap gap-2">
        <BaseButton
          v-for="account in needsRescanAccounts"
          :key="account.id"
          variant="secondary"
          size="sm"
          @click="openHelp(account.id)"
        >
          {{ account.name }} 去扫码
        </BaseButton>
      </div>
    </div>

    <p v-if="loading" role="status" class="auto-muted">
      正在读取重扫提醒设置…
    </p>
    <div v-else-if="!ready" class="auto-row auto-note is-cost">
      <span role="alert">未读取到完整的重扫提醒设置，原配置已保留。</span>
      <button type="button" class="auto-button" @click="emit('retry')">
        重新读取
      </button>
    </div>
    <fieldset v-else :disabled="saving || testing" class="min-w-0 space-y-3">
      <BaseSwitch v-model="config.enabled" label="启用提醒" />

      <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
        <BaseInput
          v-model="config.barkServer"
          label="Bark 服务器"
          type="text"
          placeholder="https://api.day.app（自建可改）"
        />
        <BaseInput
          v-model="config.deviceKey"
          label="设备 Key"
          type="password"
          placeholder="Bark 复制的 Key，或直接粘贴完整推送链接"
        />
      </div>

      <BaseInput
        v-model="config.serverUrl"
        label="面板访问地址（手机可打开）"
        type="text"
        placeholder="如 http://farm.example.com:3007"
      />
      <p class="text-xs text-gray-500 dark:text-gray-400">
        手机必须能访问这个地址（不能用 localhost / 127.0.0.1）。
        它用于推送里的二维码图片与自助链接；推送二维码时手机无需已在面板页面。
      </p>

      <div class="mt-3 border-t pt-3 space-y-3 dark:border-gray-700">
        <BaseSwitch v-model="config.advanceEnabled" label="扫码维护参考计划" />
        <p class="text-xs text-gray-500 dark:text-gray-400">
          以你上次成功扫码的时间为基线，按自设周期计算参考维护时间，到期前自动把一张新的二维码推送到你的
          Bark（通知只有二维码图片，无标题和文字）。
          这是你自行调整的计划参考，<b>不是</b>微信官方到期时间，也不能保证零断线。
          同次扫码只自动推送一张二维码；若尚未提前推送，实际失效时再推一张，成功重扫后开始下一轮。
          仅当最近 24 小时内观察到「已在其他终端登录」的踢下线记录（作为手机进场参考）时才会发送
          周期推送；到点如已有可用二维码则不重复推送，也不会改动正在运行的账号。
        </p>
        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <BaseInput
            v-model="config.maintenanceCycleHours"
            label="维护周期（小时，4–168）"
            type="number"
            min="4"
            max="168"
            step="1"
          />
          <BaseInput
            v-model="config.advanceMinutes"
            label="提前提醒（分钟，≥5 且小于周期）"
            type="number"
            min="5"
            step="1"
          />
        </div>
        <p class="text-xs text-gray-600 dark:text-gray-300">
          关闭后不发周期提前推送；若该次扫码尚未提前推送过，实际失效时仍会推送一张二维码。
          计划进度可在账号的「微信重新扫码」页面查看。
        </p>
      </div>
    </fieldset>

    <div v-if="ready" class="auto-savebar mt-4">
      <span class="auto-muted save-tip">测试通知使用已保存的配置</span>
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
        保存提醒设置
      </BaseButton>
    </div>

    <p class="mt-2 text-xs text-gray-600 dark:text-gray-300">
      Apple Watch 的显示取决于 iPhone 通知镜像设置；二维码图片与按钮以 iPhone 实际收到为准。
    </p>
  </section>
</template>
