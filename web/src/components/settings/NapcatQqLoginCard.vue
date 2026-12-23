<script setup lang="ts">
import type { NapcatLoginConfig } from '@/composables/settings/useNapcatLoginSettings'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'

defineProps<{
  loading: boolean
  saving: boolean
  adminOnly: boolean
  ready: boolean
}>()

const emit = defineEmits<{
  save: []
  retry: []
}>()

const config = defineModel<NapcatLoginConfig>('config', { required: true })
</script>

<template>
  <div class="auto-block">
    <h4 class="mb-3 flex items-center gap-2 text-base text-gray-900 font-bold dark:text-gray-100">
      <div class="i-carbon-qr-code" />
      QQ 扫码取码（NapCat）
    </h4>

    <div v-if="loading" class="py-6 text-center text-sm text-gray-500">
      <div class="i-svg-spinners-ring-resize mx-auto mb-2 text-2xl" />
      <p>加载中...</p>
    </div>

    <div v-else-if="adminOnly" class="rounded-lg bg-gray-50 p-3 text-sm text-gray-600 dark:bg-gray-700/40 dark:text-gray-300">
      仅管理员可以配置 QQ 扫码取码设置。
    </div>

    <div v-else-if="!ready" class="auto-block auto-row">
      <p role="alert" class="auto-muted">
        未能读取 QQ 扫码配置，原设置已保留。
      </p>
      <button type="button" class="auto-button" @click="emit('retry')">
        重新读取
      </button>
    </div>

    <fieldset v-else :disabled="saving" class="min-w-0 space-y-5">
      <div class="space-y-3">
        <div class="rounded-lg bg-gray-50 p-3 dark:bg-gray-700/40">
          <BaseSwitch
            v-model="config.enabled"
            label="启用 NapCat 扫码取码"
          />
          <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
            仅管理员可用。请使用独立且未登录的 NapCat 实例，取码后会请求重启它。扫码成功后请核对账号再保存。
          </p>
        </div>

        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <BaseInput
            v-model="config.napcatBase"
            label="NapCat 地址"
            type="text"
            placeholder="WebUI 地址和端口"
          />
          <BaseInput
            v-model="config.napcatToken"
            label="NapCat Token"
            type="password"
            autocomplete="off"
            placeholder="NapCat WebUI 登录 Token"
          />
        </div>

        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <BaseInput
            v-model="config.packetBase"
            label="HTTP 服务器地址"
            type="text"
            placeholder="取码服务地址和端口"
          />
          <BaseInput
            v-model="config.packetToken"
            label="HTTP 服务器 Token"
            type="password"
            autocomplete="off"
            placeholder="HTTP 服务器 Token"
          />
        </div>

        <p class="text-xs text-gray-500 dark:text-gray-400">
          请使用 HTTPS 或可信本地网络。保存后不显示密钥。地址不变时，Token 和签名留空可沿用原值，更换地址需重新填写。
        </p>
      </div>

      <div class="border-t pt-4 space-y-3" style="border-color: var(--surface-border)">
        <h5 class="flex items-center gap-2 text-sm text-gray-900 font-semibold dark:text-gray-100">
          <div class="i-carbon-qr-code" />
          QQ 扫码（可选授权网关）
        </h5>
        <div class="rounded-lg bg-gray-50 p-3 dark:bg-gray-700/40">
          <BaseSwitch
            v-model="config.gatewayEnabled"
            label="启用授权网关扫码"
          />
          <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
            未启用 NapCat 时可通过授权网关获取二维码。网关使用 HTTPS，同机回环地址可使用 HTTP。
            随机签名至少 32 字符且不能使用默认值。
          </p>
        </div>
        <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
          <BaseInput
            v-model="config.gatewayEndpoint"
            label="授权网关根地址"
            type="text"
            placeholder="网关根地址，本机回环可使用 HTTP"
          />
          <BaseInput
            v-model="config.gatewaySignature"
            label="随机签名"
            type="password"
            autocomplete="off"
            placeholder="与网关一致的随机签名，至少 32 字符"
          />
        </div>
      </div>

      <div class="auto-savebar">
        <BaseButton
          variant="primary"
          size="sm"
          :loading="saving"
          @click="emit('save')"
        >
          保存 QQ 扫码配置
        </BaseButton>
      </div>
    </fieldset>
  </div>
</template>
