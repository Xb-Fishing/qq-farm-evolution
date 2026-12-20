<script setup lang="ts">
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSelect from '@/components/ui/BaseSelect.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'

interface DeviceProtocolConfig {
  enabled: boolean
  userAgent: string
  deviceModel: string
  deviceBrand: string
  deviceMac: string
  deviceId: string
  imei: string
}

defineProps<{
  loading: boolean
  saving: boolean
  presetOptions: { label: string, value: string | number }[]
}>()

const emit = defineEmits<{
  applyPreset: [value: string | number | undefined]
  randomMac: []
  randomDeviceId: []
  randomImei: []
  save: []
}>()

const form = defineModel<DeviceProtocolConfig>('form', { required: true })
const selectedPreset = defineModel<string | number>('selectedPreset', { required: true })

function handleUserAgent(event: Event) {
  const input = event.target as HTMLTextAreaElement
  // 换行由界面折行处理，保存的请求头保持为单行。
  input.value = input.value.replace(/[\r\n]/g, '')
  form.value.userAgent = input.value
}
</script>

<template>
  <div class="auto-block">
    <h4 class="mb-3 flex items-center gap-2 text-base text-gray-900 font-bold dark:text-gray-100">
      <div class="i-carbon-mobile" />
      设备协议配置
    </h4>

    <div v-if="loading" class="py-6 text-center text-sm text-gray-500">
      <div class="i-svg-spinners-ring-resize mx-auto mb-2 text-2xl" />
      <p>加载中...</p>
    </div>

    <fieldset v-else :disabled="saving" class="min-w-0 space-y-3">
      <div class="rounded-lg bg-gray-50 p-3 dark:bg-gray-700/40">
        <BaseSwitch
          v-model="form.enabled"
          label="启用自定义设备协议"
        />
        <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
          启用后会使用这里配置的设备参数发起登录。修改后建议重新登录相关账号。
        </p>
      </div>

      <BaseSelect
        v-model="selectedPreset"
        label="快速选择热门机型"
        :options="presetOptions"
        @update:model-value="emit('applyPreset', $event)"
      />

      <label class="grid min-w-0 gap-1.5 text-sm">
        协议头 (User-Agent，可留空)
        <textarea
          :value="form.userAgent"
          class="protocol-agent"
          :spellcheck="false"
          rows="3"
          placeholder="手机 QQ 预设留空，不发送此请求头"
          @input="handleUserAgent"
        />
      </label>

      <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
        <BaseInput
          v-model="form.deviceBrand"
          label="设备品牌"
          type="text"
          placeholder="如 Apple / Huawei / Xiaomi"
        />
        <BaseInput
          v-model="form.deviceModel"
          label="设备型号"
          type="text"
          placeholder="如 iPhone 15 Pro Max"
        />
      </div>

      <div class="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div class="flex items-end gap-2">
          <BaseInput
            v-model="form.deviceMac"
            class="flex-1"
            label="设备 MAC 地址"
            type="text"
            placeholder="XX:XX:XX:XX:XX:XX"
          />
          <BaseButton variant="secondary" size="sm" @click="emit('randomMac')">
            随机
          </BaseButton>
        </div>
        <div class="flex items-end gap-2">
          <BaseInput
            v-model="form.deviceId"
            class="flex-1"
            label="设备 ID"
            type="text"
            placeholder="16位设备 ID"
          />
          <BaseButton variant="secondary" size="sm" @click="emit('randomDeviceId')">
            随机
          </BaseButton>
        </div>
        <div class="flex items-end gap-2">
          <BaseInput
            v-model="form.imei"
            class="flex-1"
            label="IMEI 编码"
            type="text"
            placeholder="15位 IMEI"
          />
          <BaseButton variant="secondary" size="sm" @click="emit('randomImei')">
            随机
          </BaseButton>
        </div>
      </div>

      <p class="text-xs text-gray-500 dark:text-gray-400">
        这组配置按当前用户保存，不区分单个账号。仅在登录兼容性或风控需要时启用即可。
      </p>

      <div class="auto-savebar">
        <BaseButton
          variant="primary"
          size="sm"
          :loading="saving"
          @click="emit('save')"
        >
          保存设备协议配置
        </BaseButton>
      </div>
    </fieldset>
  </div>
</template>

<style scoped>
.protocol-agent {
  min-width: 0;
  padding: 0.625rem 0.75rem;
  border-radius: 0.75rem;
  resize: vertical;
  font-size: 1rem;
  line-height: 1.5;
  overflow-wrap: anywhere;
  color: var(--theme-text);
  background-color: var(--surface-1);
  border: 1px solid var(--surface-border);
}

.protocol-agent::placeholder {
  color: var(--muted-text);
  opacity: 1;
}

.protocol-agent:focus-visible {
  outline: 2px solid var(--auto-accent);
}
</style>
