<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'

const props = defineProps<{
  id?: string
  ariaLabel?: string
  ariaDescribedby?: string
  autocomplete?: string
  required?: boolean
  type?: string
  placeholder?: string
  label?: string
  disabled?: boolean
  clearable?: boolean
  min?: string | number
  max?: string | number
  step?: string | number
}>()
const emit = defineEmits<{
  (e: 'clear'): void
}>()
const [model, modelModifiers] = defineModel<string | number>()
const fallbackId = useId()
const inputId = computed(() => props.id || fallbackId)
const field = ref<HTMLInputElement>()
const fieldName = computed(() => props.label || props.ariaLabel || (props.type === 'password' ? '密码' : '输入内容'))
const showPassword = ref(false)
const inputType = computed(() => {
  if (props.type === 'password' && showPassword.value) {
    return 'text'
  }
  return props.type || 'text'
})

watch([() => props.disabled, () => props.type, inputId], () => {
  showPassword.value = false
})

function clearField() {
  if (props.disabled)
    return
  model.value = ''
  emit('clear')
  field.value?.focus?.()
}

function updateModel(event: Event) {
  const value = (event.target as HTMLInputElement).value
  model.value = (props.type === 'number' || modelModifiers.number) && value !== ''
    ? Number(value)
    : value
}
</script>

<template>
  <div class="flex flex-col gap-1.5">
    <label v-if="label" :for="inputId" class="text-sm text-gray-700 font-medium dark:text-gray-300">
      {{ label }}
    </label>
    <div class="relative">
      <input
        :id="inputId"
        ref="field"
        :aria-label="ariaLabel"
        :aria-describedby="ariaDescribedby"
        :autocomplete="autocomplete"
        :required="required"
        :value="model"
        :type="inputType"
        :placeholder="placeholder"
        :disabled="disabled"
        :min="min"
        :max="max"
        :step="step"
        class="base-input w-full border border-gray-200 rounded-lg px-3 py-2 text-sm outline-none transition-all duration-200 dark:border-gray-700 disabled:bg-gray-50 dark:text-white disabled:text-gray-400 focus:ring-2 dark:disabled:bg-gray-800/50"
        :class="{ 'has-action': type === 'password' || clearable }"
        @input="updateModel"
      >
      <button
        v-if="type === 'password'"
        type="button"
        :disabled="disabled"
        :aria-controls="inputId"
        class="input-action"
        :aria-label="`${showPassword ? '隐藏' : '显示'}${fieldName}`"
        @click="showPassword = !showPassword"
      >
        <div v-if="showPassword" class="i-carbon-view-off" aria-hidden="true" />
        <div v-else class="i-carbon-view" aria-hidden="true" />
      </button>

      <button
        v-else-if="clearable && model"
        type="button"
        :disabled="disabled"
        :aria-controls="inputId"
        class="input-action"
        :aria-label="`清空${fieldName}`"
        @click="clearField"
      >
        <div class="i-carbon-close" aria-hidden="true" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.base-input::-ms-reveal,
.base-input::-ms-clear {
  display: none;
}

.base-input {
  background: var(--input-bg);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28);
}

.base-input::placeholder {
  color: var(--muted-text);
  opacity: 1;
}

.base-input:focus {
  border-color: var(--theme-primary);
  box-shadow:
    0 0 0 3px color-mix(in srgb, var(--theme-primary) 18%, transparent),
    inset 0 1px 0 rgba(255, 255, 255, 0.32);
}

.base-input.has-action {
  min-height: 2.75rem;
  padding-inline-end: 3rem;
}

.input-action {
  position: absolute;
  inset-block: 0;
  inset-inline-end: 0;
  width: 2.75rem;
  display: grid;
  place-items: center;
  border-radius: 0.65rem;
  color: var(--muted-text);
  font-size: 1rem;
  touch-action: manipulation;
}

.input-action:not(:disabled):hover {
  color: var(--theme-text);
  background-color: var(--panel-glow);
}

.input-action:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
</style>
