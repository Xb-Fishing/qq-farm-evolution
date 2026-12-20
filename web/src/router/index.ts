import { useStorage } from '@vueuse/core'
import NProgress from 'nprogress'
import { createRouter, createWebHistory } from 'vue-router'
import { clearRouteChunkRetry, recoverRouteChunk } from './chunk-recovery'
import { menuRoutes } from './menu'
import { ensurePanelSession } from './panel-session'
import 'nprogress/nprogress.css'

NProgress.configure({ showSpinner: false })

const adminToken = useStorage('admin_token', '')
const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes: [
    {
      path: '/',
      component: () => import('@/layouts/DefaultLayout.vue'),
      children: menuRoutes.map(route => ({
        path: route.path,
        name: route.name,
        component: route.component,
      })),
    },
    {
      path: '/login',
      name: 'login',
      component: () => import('@/views/Login.vue'),
    },
  ],
})

router.beforeEach(async (to) => {
  NProgress.start()

  // Keep the intended page (including a rescan deep link) while reconnecting.
  const signedIn = await ensurePanelSession(adminToken)
  if (to.name === 'login')
    return signedIn ? { name: 'dashboard' } : true
  if (!signedIn)
    return { name: 'login', query: { redirect: to.fullPath } }
  return true
})

router.onError((error, to) => {
  NProgress.done()
  try {
    recoverRouteChunk(error, router.resolve(to).href, window.sessionStorage, path => window.location.replace(path))
  }
  catch {
    // Browsers can deny access to sessionStorage itself.
  }
})

router.afterEach((_to, _from, failure) => {
  NProgress.done()
  if (!failure) {
    try {
      clearRouteChunkRetry(window.sessionStorage)
    }
    catch {}
  }
})

export default router
