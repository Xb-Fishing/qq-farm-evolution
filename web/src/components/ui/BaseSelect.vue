<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, useId, watch } from 'vue'

const props = defineProps<{
  label?: string
  options?: { label: string, value: string | number, disabled?: boolean }[]
  disabled?: boolean
  placeholder?: string
}>()

const emit = defineEmits<{
  (e: 'change', value: string | number): void
}>()

const model = defineModel<string | number>()

const controlId = useId()
const menuId = `${controlId}-list`
const active = ref(-1)
const trigger = ref<HTMLButtonElement | null>(null)
const menu = ref<HTMLElement | null>(null)
const above = ref(false)
const room = ref(240)
const isOpen = ref(false)
const containerRef = ref<HTMLElement | null>(null)

const selectedLabel = computed(() => {
  const selected = props.options?.find(opt => opt.value === model.value)
  return selected ? selected.label : (props.placeholder || '请选择')
})

function highlight(index: number) {
  active.value = index
  void nextTick(() => {
    const list = menu.value
    const row = list?.children[active.value] as HTMLElement | undefined
    if (!list || !row)
      return
    if (row.offsetTop < list.scrollTop)
      list.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight
  })
}

function move(step: 1 | -1, edge = false) {
  const rows = props.options || []
  const from = edge || active.value < 0 ? (step > 0 ? -1 : rows.length) : active.value
  for (let offset = 1; offset <= rows.length; ++offset) {
    const i = (from + step * offset + rows.length) % rows.length
    if (!rows[i]?.disabled) {
      highlight(i)
      return
    }
  }
  active.value = -1
}

function openDropdown(step: 1 | -1 = 1) {
  if (props.disabled)
    return
  const rect = trigger.value?.getBoundingClientRect?.()
  if (rect && typeof window !== 'undefined') {
    const below = window.innerHeight - rect.bottom - 88
    const over = rect.top - 72
    above.value = below < 180 && over > below
    room.value = Math.min(280, Math.max(96, above.value ? over : below))
  }
  isOpen.value = true
  const selected = props.options?.findIndex(opt => opt.value === model.value && !opt.disabled) ?? -1
  if (selected >= 0)
    highlight(selected)
  else
    move(step, true)
}

function toggleDropdown() {
  if (isOpen.value)
    isOpen.value = false
  else
    openDropdown()
}

function selectOption(index: number) {
  const option = props.options?.[index]
  if (props.disabled || !option || option.disabled)
    return
  model.value = option.value
  isOpen.value = false
  emit('change', option.value)
  trigger.value?.focus?.({ preventScroll: true })
}

function onKey(event: KeyboardEvent) {
  if (props.disabled || event.isComposing)
    return
  const key = event.key
  if (key === 'Tab') {
    isOpen.value = false
    return
  }
  if (key === 'Escape' && isOpen.value) {
    event.preventDefault()
    event.stopPropagation()
    isOpen.value = false
    return
  }
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) {
    event.preventDefault()
    const step = key === 'ArrowUp' || key === 'End' ? -1 : 1
    const edge = key === 'Home' || key === 'End'
    if (!isOpen.value)
      openDropdown(step)
    else if (!edge)
      move(step)
    if (edge)
      move(step, true)
  }
  else if (key === ' ' || key === 'Enter') {
    event.preventDefault()
    if (event.repeat)
      return
    if (isOpen.value)
      selectOption(active.value)
    else
      openDropdown()
  }
}

watch(() => props.disabled, (disabled) => {
  if (disabled)
    isOpen.value = false
})
watch(() => props.options, () => {
  if (isOpen.value)
    openDropdown()
})

function closeDropdown(e: MouseEvent) {
  if (containerRef.value && !containerRef.value.contains(e.target as Node)) {
    isOpen.value = false
  }
}

onMounted(() => {
  document.addEventListener('click', closeDropdown)
})

onUnmounted(() => {
  document.removeEventListener('click', closeDropdown)
})
</script>

<template>
  <div ref="containerRef" class="flex flex-col gap-1.5">
    <label v-if="label" :for="controlId" class="text-sm text-gray-700 font-medium dark:text-gray-300">
      {{ label }}
    </label>
    <div class="relative">
      <!-- Trigger -->
      <button
        :id="controlId"
        ref="trigger"
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        :aria-controls="isOpen ? menuId : undefined"
        :aria-expanded="isOpen"
        :aria-activedescendant="isOpen && active >= 0 ? `${menuId}-${active}` : undefined"
        :aria-label="label ? undefined : placeholder || selectedLabel"
        :disabled="disabled"
        class="base-select-trigger w-full flex cursor-pointer items-center justify-between border border-gray-200 rounded-lg px-3 py-2 text-left text-sm outline-none transition-all duration-200 dark:border-gray-700 dark:text-white"
        :class="{
          'bg-gray-50 text-gray-400 cursor-not-allowed dark:bg-gray-800/50': disabled,
          'is-open': isOpen,
        }"
        @click="toggleDropdown"
        @keydown="onKey"
      >
        <span class="truncate">{{ selectedLabel }}</span>
        <span aria-hidden="true" class="i-carbon-chevron-down text-lg text-gray-400 transition-transform duration-200" :class="{ 'rotate-180': isOpen }" />
      </button>

      <!-- Dropdown Menu -->
      <Transition
        enter-active-class="transition duration-100 ease-out"
        enter-from-class="transform scale-95 opacity-0"
        enter-to-class="transform scale-100 opacity-100"
        leave-active-class="transition duration-75 ease-in"
        leave-from-class="transform scale-100 opacity-100"
        leave-to-class="transform scale-95 opacity-0"
      >
        <div
          v-if="isOpen"
          :id="menuId"
          ref="menu"
          role="listbox"
          :aria-label="label || placeholder || selectedLabel"
          class="glass-panel absolute left-0 right-0 z-50 overflow-auto overscroll-contain rounded-xl py-1"
          :class="above ? 'bottom-full mb-1' : 'top-full mt-1'"
          :style="{ maxHeight: `${room}px` }"
          @mousedown.prevent
        >
          <template v-if="options?.length">
            <div
              v-for="(opt, index) in options"
              :id="`${menuId}-${index}`"
              role="option"
              :aria-selected="model === opt.value"
              :aria-disabled="opt.disabled || undefined"
              :data-active="active === index"
              :key="opt.value"
              class="min-h-11 flex cursor-pointer items-center break-words px-3 py-2 text-sm transition-colors hover:bg-gray-100 dark:hover:bg-gray-700/50"
              :class="{
                'text-primary': model === opt.value,
                'text-gray-400 cursor-not-allowed hover:bg-transparent dark:text-gray-500': opt.disabled,
                'text-gray-700 dark:text-gray-200': model !== opt.value && !opt.disabled,
              }"
              @click="selectOption(index)"
              @mousemove="!opt.disabled && (active = index)"
            >
              <slot name="option" :option="opt" :selected="model === opt.value">
                {{ opt.label }}
              </slot>
            </div>
          </template>
          <div v-else class="px-3 py-2 text-center text-sm text-gray-400">
            暂无选项
          </div>
        </div>
      </Transition>
    </div>
  </div>
</template>

<style scoped>
.base-select-trigger {
  background: var(--input-bg);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28);
}

[role='option'][data-active='true'] {
  box-shadow: inset 3px 0 0 var(--theme-primary);
  background: color-mix(in srgb, var(--theme-primary) 11%, var(--surface-1));
}

.base-select-trigger:focus-visible,
.base-select-trigger.is-open {
  border-color: var(--theme-primary);
  box-shadow:
    0 0 0 3px color-mix(in srgb, var(--theme-primary) 18%, transparent),
    inset 0 1px 0 rgba(255, 255, 255, 0.32);
}

.text-primary {
  background: color-mix(in srgb, var(--theme-primary) 10%, transparent);
  color: var(--theme-primary);
}
</style>
