<script setup lang="ts">
import { ref, watch } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'

const props = defineProps<{
  show: boolean
  account?: any
}>()

const emit = defineEmits(['close', 'saved'])

const name = ref('')
const dialog = ref<HTMLDialogElement>()
const loading = ref(false)
const errorMessage = ref('')

watch(() => props.show, (val) => {
  errorMessage.value = ''
  if (val && props.account) {
    name.value = props.account.name || ''
    dialog.value?.showModal()
    dialog.value?.querySelector('input')?.focus()
  }
}, { flush: 'post' })

function cancel() {
  if (!loading.value)
    emit('close')
}

async function save() {
  if (!props.show || !props.account || loading.value)
    return
  loading.value = true
  errorMessage.value = ''
  try {
    // 使用 name 字段存储备注，只发送 id 和 name 两个字段
    const payload = {
      id: props.account.id,
      name: name.value,
    }

    const res = await api.post('/api/accounts', payload)
    if (res.data.ok) {
      emit('saved')
      emit('close')
    }
    else {
      errorMessage.value = `保存失败: ${res.data.error}`
    }
  }
  catch (e: any) {
    errorMessage.value = `保存失败: ${e.response?.data?.error || e.message}`
  }
  finally {
    loading.value = false
  }
}
</script>

<template>
  <dialog
    v-if="show"
    ref="dialog"
    aria-labelledby="remark-title"
    class="remark-dialog"
    @cancel.prevent="cancel"
  >
    <form @submit.prevent="save">
      <header class="flex items-center justify-between gap-3">
        <h3 id="remark-title" class="text-lg font-semibold">
          修改备注
        </h3>
        <BaseButton type="button" variant="ghost" aria-label="关闭备注设置" :disabled="loading" class="h-11 w-11 !p-1" @click="cancel">
          <span class="i-carbon-close text-xl" aria-hidden="true" />
        </BaseButton>
      </header>
      <p class="mb-4 break-all text-sm text-gray-600 dark:text-gray-300">
        {{ account?.nick || account?.name || '农场账号' }} · {{ account?.uin || account?.qq || account?.id }}
      </p>
      <BaseInput v-model="name" :disabled="loading" label="备注名称" placeholder="请输入备注名称" />
      <p v-if="errorMessage" role="alert" class="mt-3 break-words text-sm text-red-700 dark:text-red-300">
        {{ errorMessage }}
      </p>
      <div class="mt-5 flex justify-end gap-2">
        <BaseButton type="button" variant="outline" :disabled="loading" class="min-h-11" @click="cancel">
          取消
        </BaseButton>
        <BaseButton type="submit" variant="primary" :loading="loading" class="min-h-11">
          保存
        </BaseButton>
      </div>
    </form>
  </dialog>
</template>

<style scoped>
.remark-dialog {
  margin: auto;
  width: min(25rem, calc(100% - 2rem));
  padding: 1rem 1.25rem 1.25rem;
  color: var(--theme-text);
  background: var(--surface-1);
  border: 1px solid var(--surface-border);
  border-radius: 1rem;
  box-shadow: var(--surface-shadow);
}

.remark-dialog::backdrop {
  background: rgb(15 23 42 / 45%);
}

.remark-dialog :deep(input) {
  min-height: 2.75rem;
  font-size: 1rem;
}

.remark-dialog :focus-visible {
  outline: 2px solid var(--theme-primary);
  outline-offset: 2px;
}
</style>
