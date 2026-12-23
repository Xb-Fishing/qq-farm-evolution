<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'

type ModalType = 'primary' | 'danger' | 'success' | 'secondary'

const props = withDefaults(defineProps<{
  show: boolean
  title?: string
  message?: string
  confirmText?: string
  cancelText?: string
  loading?: boolean
  isAlert?: boolean
  type?: ModalType
  confirmationCode?: string
  returnFocus?: HTMLElement | null
}>(), {
  title: '\u786E\u8BA4\u64CD\u4F5C',
  message: '\u786E\u5B9A\u8981\u6267\u884C\u6B64\u64CD\u4F5C\u5417\uFF1F',
  confirmText: '\u786E\u5B9A',
  cancelText: '\u53D6\u6D88',
  loading: false,
  isAlert: false,
  type: 'primary',
  confirmationCode: '',
})

const emit = defineEmits<{
  (e: 'confirm'): void
  (e: 'cancel'): void
  (e: 'close'): void
}>()

const dialog = ref<HTMLElement | null>(null)
const content = ref<HTMLElement | null>(null)
let previousFocus: HTMLElement | null = null
let openedDialog: HTMLElement | null = null
watch([() => props.show, () => props.loading], async ([show, loading], [wasShown]) => {
  if (show && !wasShown) {
    if (typeof document !== 'undefined')
      previousFocus = props.returnFocus ?? (document.activeElement as HTMLElement | null)
    await nextTick()
    if (props.show) {
      openedDialog = dialog.value
      openedDialog?.querySelector?.<HTMLElement>('button:not([disabled])')?.focus?.()
    }
    return
  }
  if (show || loading || !previousFocus)
    return

  await nextTick()
  if (props.show || props.loading)
    return
  const target = previousFocus
  const active = document.activeElement
  if (target?.isConnected && (!active || active === document.body || openedDialog?.contains?.(active)))
    target.focus({ preventScroll: true })
  previousFocus = null
  openedDialog = null
})
function handleKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeModal(); return }
  if (event.key !== 'Tab') return
  const focusable = [...(dialog.value?.querySelectorAll<HTMLElement>('button:not([disabled])') || [])]
  const scroller = content.value
  if (scroller && scroller.scrollHeight > scroller.clientHeight)
    focusable.unshift(scroller)
  event.preventDefault()
  if (!focusable.length) return
  const current = focusable.indexOf(document.activeElement as HTMLElement)
  const next = event.shiftKey
    ? (current > 0 ? current - 1 : focusable.length - 1)
    : (current + 1) % focusable.length
  focusable[next]?.focus()
}

const confirmDisabled = computed(() => {
  if (props.loading)
    return true
  return false
})
const confirmVariant = computed<ModalType>(() => props.type || 'primary')
const modalTone = computed(() => props.type || 'primary')
const iconClass = computed(() => {
  if (props.isAlert)
    return props.type === 'danger' ? 'i-carbon-warning' : 'i-carbon-information'
  if (props.type === 'danger')
    return 'i-carbon-warning-alt'
  if (props.type === 'success')
    return 'i-carbon-checkmark'
  return 'i-carbon-help'
})

function closeModal() {
  if (props.loading)
    return
  emit('close')
}

function cancel() {
  if (props.loading)
    return
  emit('cancel')
}

function confirm() {
  if (confirmDisabled.value)
    return
  emit('confirm')
}
</script>

<template>
  <Transition name="confirm-modal">
    <div
      v-if="show"
      class="confirm-modal-overlay"
      @click="closeModal"
    >
      <div
        ref="dialog"
        class="confirm-modal"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        @keydown="handleKeydown"
        :data-tone="modalTone"
        @click.stop
      >
        <div class="confirm-modal-icon">
          <div :class="iconClass" />
        </div>

        <div ref="content" class="confirm-modal-content" tabindex="-1">
          <h3 class="confirm-modal-title">
            {{ title }}
          </h3>
          <p class="confirm-modal-message">
            {{ message }}
          </p>
        </div>

        <div class="confirm-modal-actions" :class="{ 'is-alert': isAlert }">
          <BaseButton
            v-if="!isAlert"
            class="confirm-modal-button"
            variant="secondary"
            :disabled="loading"
            @click="cancel"
          >
            {{ cancelText }}
          </BaseButton>
          <BaseButton
            class="confirm-modal-button"
            :variant="confirmVariant"
            :loading="loading"
            :disabled="confirmDisabled"
            @click="confirm"
          >
            {{ confirmText }}
          </BaseButton>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.confirm-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  padding: max(16px, env(safe-area-inset-top))
    max(16px, env(safe-area-inset-right))
    max(16px, env(safe-area-inset-bottom))
    max(16px, env(safe-area-inset-left));
  background: rgba(15, 23, 42, 0.34);
  backdrop-filter: blur(4px);
}

.confirm-modal {
  display: flex;
  flex-direction: column;
  width: min(100%, 430px);
  max-height: 100%;
  border: 1px solid rgba(102, 187, 106, 0.22);
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.97);
  box-shadow:
    0 18px 56px rgba(46, 125, 50, 0.14),
    0 8px 28px rgba(15, 23, 42, 0.14);
  padding: 28px;
  text-align: center;
}

.confirm-modal-icon {
  display: inline-flex;
  flex: none;
  align-self: center;
  width: 56px;
  height: 56px;
  align-items: center;
  justify-content: center;
  border: 2px solid #66bb6a;
  border-radius: 50%;
  background: #e8f5e9;
  color: #43a047;
  font-size: 1.6rem;
  box-shadow: 0 6px 18px rgba(102, 187, 106, 0.16);
}

.confirm-modal[data-tone='danger'] {
  border-color: rgba(239, 68, 68, 0.24);
}

.confirm-modal[data-tone='danger'] .confirm-modal-icon {
  border-color: #ef9a9a;
  background: #ffebee;
  color: #d32f2f;
  box-shadow: 0 6px 18px rgba(239, 68, 68, 0.12);
}

.confirm-modal[data-tone='success'] .confirm-modal-icon {
  border-color: #66bb6a;
  background: #e8f5e9;
  color: #2e7d32;
}

.confirm-modal-content {
  margin-top: 16px;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior-y: contain;
}

.confirm-modal-content:focus-visible {
  outline: 2px solid var(--theme-primary);
  outline-offset: 2px;
}

.confirm-modal-title {
  margin: 0;
  overflow-wrap: anywhere;
  color: #2e7d32;
  font-size: 1.25rem;
  font-weight: 700;
  line-height: 1.25;
}

.confirm-modal[data-tone='danger'] .confirm-modal-title {
  color: #c62828;
}

.confirm-modal-message {
  margin: 12px 0 0;
  white-space: pre-line;
  overflow-wrap: anywhere;
  color: #546e5a;
  font-size: 0.92rem;
  line-height: 1.65;
}

.confirm-modal-actions {
  display: grid;
  flex: none;
  gap: 12px;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  margin-top: 24px;
}

.confirm-modal-actions.is-alert {
  grid-template-columns: minmax(0, 1fr);
}

.confirm-modal-button {
  min-height: 44px;
  overflow-wrap: anywhere;
  border-radius: 10px;
  font-weight: 700;
}

.confirm-modal-enter-active,
.confirm-modal-leave-active {
  transition: opacity 0.2s ease;
}

.confirm-modal-enter-from,
.confirm-modal-leave-to {
  opacity: 0;
}

.confirm-modal-enter-active .confirm-modal,
.confirm-modal-leave-active .confirm-modal {
  transition: transform 0.2s ease;
}

.confirm-modal-enter-from .confirm-modal,
.confirm-modal-leave-to .confirm-modal {
  transform: translateY(8px) scale(0.97);
}

/* 与 DefaultLayout 的底部导航断点一致，预留导航按钮、上下内边距和边框。 */
@media (width < 1024px) and (height >= 32rem) {
  .confirm-modal-overlay {
    padding-bottom: calc(16px + 3.64rem + 1px + env(safe-area-inset-bottom));
  }
}

@media (max-width: 480px) {
  .confirm-modal {
    padding: 24px 22px 22px;
  }
}

@media (height < 32rem) {
  .confirm-modal {
    padding: 16px;
  }

  .confirm-modal-icon {
    width: 40px;
    height: 40px;
  }

  .confirm-modal-content,
  .confirm-modal-actions {
    margin-top: 12px;
  }
}

@media (height < 16rem) {
  .confirm-modal-overlay {
    align-items: flex-start;
    overflow-y: auto;
    overscroll-behavior-y: contain;
  }

  .confirm-modal {
    max-height: none;
  }
}
</style>
