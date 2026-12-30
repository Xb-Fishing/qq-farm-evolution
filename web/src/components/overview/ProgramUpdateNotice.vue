<script lang="ts">
const dismissedVersions = new Set<string>()
</script>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { RouterLink } from 'vue-router'
import api from '@/api'
import { useUserStore } from '@/stores/user'

const user = useUserStore()
const latestVersion = ref('')
const storageKey = (version: string) => `program-update-dismissed:${version}`

function isDismissed(version: string) {
  if (dismissedVersions.has(version))
    return true
  try { return localStorage.getItem(storageKey(version)) === '1' }
  catch { return false }
}

function dismiss() {
  const version = latestVersion.value
  latestVersion.value = ''
  dismissedVersions.add(version)
  try { localStorage.setItem(storageKey(version), '1') }
  catch { /* The notice remains dismissed in this tab. */ }
}

watch([() => user.token, () => user.userInfo?.role, () => user.username], async ([token, role, username], _, onCleanup) => {
  latestVersion.value = ''
  if (!token || (role !== 'admin' && role !== 'super_admin'))
    return
  let active = true
  onCleanup(() => { active = false })
  try {
    const { data } = await api.get('/api/admin/release-notice', { errorFeedback: 'consumer' })
    const version = data?.notice?.latestVersion
    if (active && user.token === token && user.userInfo?.role === role && user.username === username
      && data?.ok === true && typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) && !isDismissed(version))
      latestVersion.value = version
  }
  catch { /* The dashboard remains usable when the notice cannot be read. */ }
}, { immediate: true })
</script>

<template>
  <div v-if="latestVersion" class="ui-card flex flex-wrap items-center justify-between gap-3 border rounded-xl px-4 py-3 text-sm" role="status">
    <p>程序新版本 <strong>v{{ latestVersion }}</strong> 已发布</p>
    <div class="flex items-center gap-4">
      <RouterLink :to="{ name: 'admin', query: { section: 'program-update' } }" class="underline">
        查看程序更新
      </RouterLink>
      <button type="button" class="opacity-75 hover:opacity-100" @click="dismiss">
        关闭提醒
      </button>
    </div>
  </div>
</template>
