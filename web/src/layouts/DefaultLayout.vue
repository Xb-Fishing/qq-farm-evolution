<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useAccountDialogHost } from '@/components/AccountDialog'
import AccountModal from '@/components/AccountModal.vue'
import MysteryMerchantBanner from '@/components/shop/MysteryMerchantBanner.vue'
import Sidebar from '@/components/Sidebar.vue'
import TopAccountMenu from '@/components/TopAccountMenu.vue'
import { menuRoutes } from '@/router/menu'
import { useAppStore } from '@/stores/app'

const appStore = useAppStore()
const { dialog, close: closeDialog, setPending } = useAccountDialogHost()
const { sidebarOpen } = storeToRefs(appStore)
const route = useRoute()
const viewport = ref<HTMLElement | null>(null)
const page = computed(() => menuRoutes.find(item => item.name === route.name))
const mobileTabs = menuRoutes.filter(item => !item.adminOnly && ['dashboard', 'personal', 'ranch', 'restaurant', 'activity'].includes(item.name))
watch(() => route.path, () => {
  viewport.value?.scrollTo?.({ top: 0 })
  appStore.closeSidebar()
})
</script>

<template>
  <div class="app-shell fixed inset-0 flex overflow-clip">
    <!-- Mobile Sidebar Overlay -->
    <div
      v-if="sidebarOpen"
      class="fixed inset-0 z-40 bg-gray-950/55 backdrop-blur-md transition-opacity lg:hidden"
      @click="appStore.closeSidebar"
    />

    <Sidebar />

    <main class="relative h-full min-h-0 min-w-0 flex flex-1 flex-col overflow-clip">
      <header class="app-topbar">
        <div class="min-w-0 flex items-center gap-2.5">
          <button
            type="button" class="menu-trigger lg:hidden" aria-label="打开导航菜单"
            :aria-expanded="sidebarOpen" @click="appStore.toggleSidebar"
          >
            <span class="i-carbon-menu text-xl" />
          </button>
          <span v-if="page" class="page-icon hidden lg:grid" aria-hidden="true"><span :class="page.icon" /></span>
          <span class="truncate text-base font-bold tracking-tight sm:text-lg">{{ page?.label }}</span>
        </div>
        <TopAccountMenu />
      </header>

      <!-- Main Content Area -->
      <div class="min-h-0 flex flex-1 flex-col overflow-clip">
        <MysteryMerchantBanner />
        <div ref="viewport" class="custom-scrollbar min-h-0 flex flex-1 flex-col overflow-y-auto p-3 sm:p-4 md:px-6 md:py-5">
          <RouterView v-slot="{ Component, route: displayedRoute }">
            <Transition name="slide-fade" mode="out-in">
              <div :key="displayedRoute.path" class="min-w-0 flex-1">
                <component :is="Component" />
              </div>
            </Transition>
          </RouterView>
        </div>
      </div>
      <nav aria-label="常用页面" class="mobile-tabs lg:hidden">
        <RouterLink
          v-for="item in mobileTabs" :key="item.name"
          :to="item.path ? `/${item.path}` : '/'" class="tab-link"
        >
          <span class="text-xl" :class="item.icon" />{{ item.label }}
        </RouterLink>
        <button class="tab-link" type="button" aria-label="更多页面" :aria-expanded="sidebarOpen" @click="appStore.toggleSidebar">
          <span class="i-carbon-overflow-menu-horizontal text-xl" />更多
        </button>
      </nav>
    </main>
    <Teleport v-if="dialog" to="body">
      <AccountModal
        :show="true" :edit-data="dialog.editData" :initial-tab="dialog.initialTab"
        @wx-pending="setPending" @close="closeDialog" @saved="dialog.saved"
      />
    </Teleport>
  </div>
</template>

<style scoped>
.app-shell {
  height: 100dvh; /* 跟随移动端地址栏变化，让顶栏独立于文档滚动。 */
  background: var(--app-bg);
}

.app-topbar {
  position: relative;
  z-index: 30;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  min-height: 4.4rem;
  flex: none;
  padding: 0.35rem 1.5rem;
  background: var(--surface-1);
  border-bottom: 1px solid var(--surface-border);
}
.page-icon {
  place-items: center;
  color: var(--theme-primary);
  font-size: 1.3rem;
}
@media (width < 1024px) {
  .app-topbar {
    min-height: 3.6rem;
    padding: 0.2rem 0.65rem;
  }
  .menu-trigger {
    width: 2.5rem;
    height: 2.5rem;
    flex: none;
    display: grid;
    place-items: center;
    border-radius: 0.75rem;
    background: var(--surface-3);
  }
  .mobile-tabs {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    flex: none;
    align-items: center;
    padding: 0.32rem 0.6rem calc(0.32rem + env(safe-area-inset-bottom));
    border-top: 1px solid var(--surface-border);
    background-color: var(--surface-1);
  }
  .tab-link {
    border-radius: 0.8rem;
    min-height: 3rem;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.2rem;
    font-size: 0.69rem;
    font-weight: 550;
    color: var(--muted-text);
  }
  .tab-link.router-link-exact-active {
    background: color-mix(in srgb, var(--theme-primary) 9%, transparent);
    color: var(--theme-primary);
  }
}
@media (height < 32rem) {
  .mobile-tabs {
    display: none;
  }
}

/* 弹窗动画 */
.modal-fade-enter-active {
  animation: modal-in 0.4s ease-out;
}

.modal-fade-leave-active {
  animation: modal-out 0.3s ease-in;
}

@keyframes modal-in {
  0% {
    opacity: 0;
    transform: scale(0.9);
  }
  100% {
    opacity: 1;
    transform: scale(1);
  }
}

@keyframes modal-out {
  0% {
    opacity: 1;
    transform: scale(1);
  }
  100% {
    opacity: 0;
    transform: scale(0.9);
  }
}

/* 弹窗样式 */
.warning-modal {
  animation: float 3s ease-in-out infinite;
}

@keyframes float {
  0%,
  100% {
    transform: translateY(0);
  }
  50% {
    transform: translateY(-5px);
  }
}

/* 水波纹背景 */
.ripple-bg {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 100%;
  height: 100%;
  overflow: hidden;
  pointer-events: none;
}

.ripple {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  border-radius: 50%;
  background: radial-gradient(circle, rgba(239, 68, 68, 0.1) 0%, transparent 70%);
  animation: ripple-effect 4s ease-out infinite;
}

.ripple-1 {
  width: 200px;
  height: 200px;
  animation-delay: 0s;
}

.ripple-2 {
  width: 300px;
  height: 300px;
  animation-delay: 1.3s;
}

.ripple-3 {
  width: 400px;
  height: 400px;
  animation-delay: 2.6s;
}

/* Slide Fade Transition */
.slide-fade-enter-active,
.slide-fade-leave-active {
  transition: all 0.2s ease-out;
}

.slide-fade-enter-from {
  opacity: 0;
  transform: translateY(10px);
}

.slide-fade-leave-to {
  opacity: 0;
  transform: translateY(-10px);
}

.custom-scrollbar::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}
.custom-scrollbar::-webkit-scrollbar-track {
  background: transparent;
}
.custom-scrollbar::-webkit-scrollbar-thumb {
  background-color: rgba(156, 163, 175, 0.3);
  border-radius: 3px;
}
.custom-scrollbar:hover::-webkit-scrollbar-thumb {
  background-color: rgba(156, 163, 175, 0.5);
}

.custom-scrollbar {
  -webkit-overflow-scrolling: touch;
  overscroll-behavior: contain;
}
</style>
