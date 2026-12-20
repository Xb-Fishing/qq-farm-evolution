<script setup lang="ts">
interface Section {
  key: string
  label: string
  icon: string
  detail?: string
}

defineProps<{
  label: string
  sections: Section[]
  scope: string
}>()

const selected = defineModel<string>({ required: true })

function move(event: KeyboardEvent) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End']
  if (event.altKey || event.metaKey || event.ctrlKey || !keys.includes(event.key))
    return
  const buttons = Array.from((event.currentTarget as HTMLElement).querySelectorAll('button'))
  const current = buttons.indexOf(event.target as HTMLButtonElement)
  if (current < 0)
    return
  event.preventDefault()
  const offset = event.key === 'ArrowLeft' ? -1 : 1
  const index = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (current + offset + buttons.length) % buttons.length
  buttons[index]?.focus()
  buttons[index]?.click()
}
</script>

<template>
  <div
    class="auto-nav" role="group" :aria-label="label" :data-automation-nav="scope"
    @keydown="move"
  >
    <button
      v-for="part in sections" :key="part.key" type="button"
      :aria-pressed="part.key === selected"
      :data-section="part.key"
      :data-ranch-group="scope === 'ranch' ? part.key : undefined"
      @click="selected = part.key"
    >
      <span :class="part.icon" aria-hidden="true" />
      <span class="nav-copy">
        <span>{{ part.label }}</span>
        <small v-if="part.detail">{{ part.detail }}</small>
      </span>
    </button>
  </div>
</template>

<style scoped>
.auto-nav {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 0.25rem;
  padding: 0.25rem;
  background: var(--surface-3);
  border-radius: 1rem;
  container-type: inline-size;
}

.auto-nav button {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0.7rem;
  min-width: 0;
  min-height: 3rem;
  padding: 0.65rem 0.3rem;
  color: var(--auto-muted);
  border: 1px solid transparent;
  border-radius: 0.8rem;
  line-height: 1.4;
  text-align: left;
  font-size: 0.9rem;
  font-weight: 600;
  touch-action: manipulation;
}

.auto-nav [aria-hidden] {
  flex: none;
  font-size: 1.25rem;
}

.auto-nav button:hover {
  color: var(--auto-accent);
  background: var(--surface-2);
}

.auto-nav button[aria-pressed='true'] {
  background: var(--surface-1);
  color: var(--auto-accent);
  border-color: var(--surface-border);
  box-shadow: 0 2px 5px rgb(16 42 68 / 8%);
}

.nav-copy {
  display: grid;
  min-width: 0;
  gap: 0.1rem;
}

.nav-copy small {
  font-size: 0.75rem;
  font-weight: 400;
  color: var(--auto-muted);
  line-height: 1.5;
  overflow-wrap: anywhere;
}

@container (max-width: 47rem) {
  .auto-nav button {
    gap: 0.4rem;
  }
  .nav-copy small {
    display: none;
  }
}
@container (max-width: 34rem) {
  .auto-nav button {
    flex-direction: column;
    text-align: center;
    gap: 0.25rem;
    padding: 0.5rem 0;
    font-size: 0.8125rem;
    text-wrap: balance;
  }
  .auto-nav [aria-hidden] {
    font-size: 1.125rem;
  }
}
@container (max-width: 21rem) {
  .auto-nav[data-automation-nav='ranch']:has(button:nth-child(6)) {
    grid-auto-flow: row;
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .auto-nav[data-automation-nav='ranch']:has(button:nth-child(6)) button {
    flex-direction: row;
    gap: 0.35rem;
    min-height: 2.75rem;
  }
}
@container (max-width: 18rem) {
  .auto-nav button {
    font-size: 0.75rem;
  }
}
</style>
