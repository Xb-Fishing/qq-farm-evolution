<script setup lang="ts">
import FarmLandscape from './FarmLandscape.vue'

defineProps<{ title: string, level?: number | string, state: string, active: boolean, ranch?: boolean }>()
</script>

<template>
  <section class="farm-header" :class="{ 'is-ranch': ranch }">
    <FarmLandscape :ranch="ranch" />
    <div class="farm-caption">
      <div class="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <span class="farm-indicator" :class="{ active }" role="status"><span />{{ state }}</span>
        <slot name="hint" />
      </div>
      <div class="mt-2 min-w-0 flex items-center gap-2.5">
        <h1 class="min-w-0 truncate text-xl font-bold leading-tight tracking-tight sm:text-2xl" :title="title">
          {{ title }}
        </h1>
        <span v-if="level" class="farm-level">Lv.{{ level }}</span>
      </div>
      <slot />
    </div>
    <div v-if="$slots.actions" class="farm-controls">
      <slot name="actions" />
    </div>
  </section>
</template>

<style scoped>
.farm-header {
  --meadow: color-mix(in srgb, var(--surface-1) 83%, #8bd2b0);
  position: relative;
  isolation: isolate;
  min-width: 0;
  overflow: hidden;
  border: 1px solid var(--surface-border);
  border-radius: 1.25rem;
  background: linear-gradient(
    113deg,
    var(--meadow) 8%,
    color-mix(in srgb, var(--surface-1) 82%, #dff0a7) 51%,
    color-mix(in srgb, #97d5f1 58%, var(--surface-1))
  );
  padding: clamp(1rem, 3cqi, 1.6rem);
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 1rem;
  container-type: inline-size;
}
.farm-header.is-ranch {
  --meadow: color-mix(in srgb, var(--surface-1) 71%, #f9ce7f);
}
.dark .farm-header {
  background: linear-gradient(113deg, color-mix(in srgb, var(--surface-1) 85%, #2d9966), var(--surface-1) 50%, #305563);
}
.dark .farm-header.is-ranch {
  background: linear-gradient(113deg, color-mix(in srgb, var(--surface-1) 85%, #a77035), var(--surface-1) 50%, #444b60);
}
.farm-caption,
.farm-controls {
  position: relative;
  width: 60%;
  min-width: 0;
  z-index: 1;
}
.farm-indicator,
.farm-level {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  flex: none;
  font-size: 0.75rem;
  font-weight: 650;
  background: color-mix(in srgb, var(--surface-1) 76%, transparent);
  border-radius: 2rem;
  padding: 0.22rem 0.56rem;
  line-height: 1.35;
}
.farm-indicator {
  color: var(--muted-text);
}
.farm-indicator span {
  width: 0.45rem;
  height: 0.45rem;
  background: currentColor;
  border-radius: 50%;
}
.farm-indicator.active {
  color: #137049;
}
.dark .farm-indicator.active {
  color: #80eabc;
}
.farm-level {
  background: var(--theme-gradient);
  color: white;
  font-variant-numeric: tabular-nums;
}
.farm-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  width: fit-content;
  max-width: 68%;
}
.farm-controls :deep(.farm-action) {
  display: inline-flex;
  flex-shrink: 0;
  justify-content: center;
  align-items: center;
  gap: 0.35rem;
  border-radius: 0.7rem;
  border: 1px solid var(--surface-border);
  background-color: color-mix(in srgb, var(--surface-1) 96%, transparent);
  padding: 0.5rem 0.72rem;
  color: var(--theme-text);
  font-size: 0.8rem;
  font-weight: 550;
  min-height: 2.25rem;
}
.farm-controls :deep(.farm-action:hover) {
  border-color: var(--theme-primary);
  color: var(--theme-primary);
}
.farm-controls :deep(.farm-action:disabled) {
  opacity: 0.65;
  cursor: wait;
}
.farm-controls :deep(.farm-action.primary) {
  background: var(--theme-gradient);
  color: white;
  border-color: transparent;
}
@container (max-width: 32rem) {
  .farm-caption {
    width: 100%;
  }
  .farm-caption h1 {
    max-width: 71%;
  }
  .landscape {
    width: 52%;
  }
  .farm-controls {
    max-width: 100%;
    gap: 0.4rem;
  }
  .farm-controls :deep(.farm-action) {
    padding: 0.55rem 0.55rem;
    font-size: 0.76rem;
  }
}
@container (max-width: 21rem) {
  .landscape {
    width: 57%;
    opacity: 0.63;
  }
}
</style>
