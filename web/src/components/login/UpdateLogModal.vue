<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useAppStore } from '@/stores/app'
import { renderUpdateLog } from '@/utils/update-log'
import changeLog from '../../../../docs/CHANGELOG.md?raw'

const props = defineProps<{
  show: boolean
  title?: string
  markdown?: string
}>()

const emit = defineEmits<{
  close: []
}>()

const appStore = useAppStore()

const dialogTitle = computed(() => props.title || '更新日志')
const renderedContent = computed(() => renderUpdateLog(props.markdown ?? changeLog))

const closeButton = ref<HTMLButtonElement>()
const footerButton = ref<HTMLButtonElement>()

watch(closeButton, button => button?.focus?.(), { flush: 'post' })

function handleKeydown(event: KeyboardEvent) {
  if (!props.show)
    return
  if (event.key === 'Escape') {
    emit('close')
    return
  }
  if (event.key !== 'Tab')
    return
  if (event.shiftKey && event.target === closeButton.value) {
    event.preventDefault()
    footerButton.value?.focus()
  }
  else if (!event.shiftKey && event.target === footerButton.value) {
    event.preventDefault()
    closeButton.value?.focus()
  }
}

onMounted(() => window.addEventListener('keydown', handleKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', handleKeydown))
</script>

<template>
  <Teleport to="body">
    <Transition name="update-log-modal">
      <div
        v-if="show"
        class="update-log-overlay"
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-log-title"
        @click.self="emit('close')"
      >
        <section class="update-log-panel">
          <header class="update-log-header">
            <div>
              <h2 id="update-log-title">
                {{ dialogTitle }}
              </h2>
              <p v-if="markdown === undefined">
                {{ appStore.loginPageConfig.title || 'QQ农场智能助手' }}版本记录
              </p>
            </div>
            <button
              ref="closeButton"
              type="button"
              class="update-log-close"
              :aria-label="`关闭${dialogTitle}`"
              title="关闭"
              @click="emit('close')"
            >
              <span class="i-carbon-close" aria-hidden="true" />
            </button>
          </header>

          <div class="update-log-body" tabindex="0" role="region" :aria-label="dialogTitle">
            <article class="markdown-content" v-html="renderedContent" />
          </div>

          <footer class="update-log-footer">
            <button ref="footerButton" type="button" @click="emit('close')">
              关闭
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.update-log-overlay {
  position: fixed;
  inset: 0;
  z-index: 1100;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(15, 23, 42, 0.38);
  backdrop-filter: blur(5px);
}

.update-log-panel {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  width: min(720px, 100%);
  max-height: min(82vh, 760px);
  overflow-wrap: anywhere;
  overflow: hidden;
  background: var(--surface-1);
  border: 1px solid var(--surface-border);
  border-radius: 1rem;
  box-shadow: 0 24px 72px rgba(15, 23, 42, 0.22);
}

.update-log-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  padding: 20px 22px 16px;
  border-bottom: 1px solid var(--surface-border);
}

.update-log-header h2 {
  margin: 0;
  color: var(--theme-text);
  font-size: 1.2rem;
  line-height: 1.4;
}

.update-log-header p {
  margin: 3px 0 0;
  color: var(--muted-text);
  font-size: 0.8rem;
}

.update-log-close {
  display: inline-flex;
  flex: 0 0 44px;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  padding: 0;
  color: var(--muted-text);
  cursor: pointer;
  background: transparent;
  border: 1px solid transparent;
  border-radius: 6px;
  transition: 0.2s ease;
}

.update-log-close:hover {
  color: var(--theme-text);
  background: var(--surface-3);
  border-color: var(--surface-border);
}

.update-log-body {
  min-height: 0;
  padding: 4px 22px 20px;
  overflow-y: auto;
  overscroll-behavior: contain;
}

.markdown-content {
  color: var(--theme-text);
  font-size: 0.9rem;
  line-height: 1.72;
}

.markdown-content :deep(h1) {
  margin: 18px 0 8px;
  color: var(--theme-primary);
  font-size: 1.35rem;
}

.markdown-content :deep(h2) {
  margin: 24px 0 10px;
  padding-bottom: 7px;
  color: var(--theme-text);
  font-size: 1.05rem;
  border-bottom: 1px solid var(--surface-border);
}

.markdown-content :deep(h2:first-child) {
  margin-top: 0.8rem;
  color: var(--theme-primary);
}

.markdown-content :deep(h3) {
  margin: 1.1rem 0 0.4rem;
  font-size: 0.98rem;
  font-weight: 650;
}

.markdown-content :deep(p) {
  margin: 8px 0;
}

.markdown-content :deep(ul) {
  display: grid;
  gap: 7px;
  margin: 8px 0;
  padding-left: 20px;
  list-style: disc;
}

.markdown-content :deep(li::marker) {
  color: var(--theme-primary);
}

.markdown-content :deep(code) {
  padding: 2px 5px;
  color: var(--theme-text);
  background: var(--surface-3);
  border-radius: 4px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 0.84em;
}

.markdown-content :deep(a) {
  color: var(--theme-primary);
  text-decoration: underline;
}

.update-log-panel :is(button, a, [tabindex]):focus-visible {
  outline: 2px solid var(--theme-primary);
  outline-offset: -2px;
}

.update-log-footer {
  display: flex;
  justify-content: flex-end;
  padding: 14px 22px;
  background: var(--surface-2);
  border-top: 1px solid var(--surface-border);
}

.update-log-footer button {
  min-width: 84px;
  min-height: 44px;
  padding: 9px 16px;
  color: var(--theme-on-primary);
  font-size: 0.875rem;
  font-weight: 700;
  cursor: pointer;
  background: var(--theme-primary);
  border: 0;
  border-radius: 6px;
}

.update-log-footer button:hover {
  filter: brightness(0.94);
}

.update-log-modal-enter-active,
.update-log-modal-leave-active {
  transition: opacity 0.2s ease;
}

.update-log-modal-enter-active .update-log-panel,
.update-log-modal-leave-active .update-log-panel {
  transition: transform 0.2s ease;
}

.update-log-modal-enter-from,
.update-log-modal-leave-to {
  opacity: 0;
}

.update-log-modal-enter-from .update-log-panel,
.update-log-modal-leave-to .update-log-panel {
  transform: translateY(10px);
}

@media (max-width: 640px) {
  .update-log-overlay {
    align-items: flex-end;
    padding: 0;
  }

  .update-log-panel {
    width: 100%;
    max-height: 90vh;
    max-height: 90dvh;
    border-right: 0;
    border-bottom: 0;
    border-left: 0;
    border-radius: 1rem 1rem 0 0;
  }

  .update-log-header,
  .update-log-footer {
    padding-right: 18px;
    padding-left: 18px;
  }

  .update-log-body {
    padding-right: 18px;
    padding-left: 18px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .update-log-modal-enter-active,
  .update-log-modal-leave-active,
  .update-log-modal-enter-active .update-log-panel,
  .update-log-modal-leave-active .update-log-panel {
    transition: none;
  }
}
</style>
