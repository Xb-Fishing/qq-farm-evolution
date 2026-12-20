<script setup lang="ts">
import type { Account } from '@/stores/account'
import { isAxiosError } from 'axios'
import { computed, onMounted, onUnmounted, ref } from 'vue'
import api from '@/api'
import BaseButton from '@/components/ui/BaseButton.vue'

interface HarvestLink {
  mainAccountId: string | null
  altAccountIds: string[]
  eligibleMainAccountIds: string[]
}

interface HarvestLinkResponse {
  ok: boolean
  data?: HarvestLink
  error?: string
}

const props = defineProps<{
  accountId: string
  accounts: Account[]
}>()

const emit = defineEmits<{
  openAccount: [accountId: string]
}>()

const link = ref<HarvestLink>()
const chosenMain = ref('')
const loading = ref(true)
const saving = ref(false)
const error = ref('')
const notice = ref('')
const controller = new AbortController()

const endpoint = computed(() => `/api/accounts/${encodeURIComponent(props.accountId)}/harvest-link`)
const selectableMainIds = computed(() => link.value?.eligibleMainAccountIds ?? [])
const canSave = computed(() => Boolean(link.value
  && link.value.altAccountIds.length === 0
  && chosenMain.value !== link.value.mainAccountId
  && selectableMainIds.value.includes(chosenMain.value)
  && !saving.value))

function accountLabel(id: string) {
  const account = props.accounts.find(item => String(item.id) === id)
  const name = account?.name || account?.nick
  return name ? `${name} (#${id})` : `账号 #${id}`
}

function applyLink(response: HarvestLinkResponse, fallback: string) {
  if (!response.ok || !response.data)
    throw new Error(response.error || fallback)
  link.value = response.data
  chosenMain.value = response.data.mainAccountId || ''
}

function errorMessage(cause: unknown, fallback: string) {
  if (isAxiosError<HarvestLinkResponse>(cause))
    return cause.response?.data?.error || fallback
  return cause instanceof Error ? cause.message : fallback
}

async function loadLink() {
  const fallback = '读取关联失败，请重试'
  loading.value = true
  error.value = ''
  notice.value = ''
  link.value = undefined
  try {
    const { data } = await api.get<HarvestLinkResponse>(endpoint.value, {
      errorFeedback: 'consumer',
      signal: controller.signal,
    })
    applyLink(data, fallback)
  }
  catch (cause: unknown) {
    if (!controller.signal.aborted)
      error.value = errorMessage(cause, fallback)
  }
  finally {
    loading.value = false
  }
}

async function saveLink(mainAccountId: string | null) {
  if (mainAccountId === null ? !link.value?.mainAccountId || saving.value : !canSave.value)
    return

  const fallback = mainAccountId ? '保存关联失败，请重试' : '解除关联失败，请重试'
  saving.value = true
  error.value = ''
  notice.value = ''
  try {
    const { data } = await api.put<HarvestLinkResponse>(endpoint.value, { mainAccountId }, { errorFeedback: 'consumer' })
    applyLink(data, fallback)
    notice.value = mainAccountId ? '收获关联已保存' : '已解除关联，小号恢复原有收获规则'
  }
  catch (cause: unknown) {
    error.value = errorMessage(cause, fallback)
  }
  finally {
    saving.value = false
  }
}

onMounted(loadLink)
onUnmounted(() => controller.abort())
</script>

<template>
  <section class="auto-surface auto-stack auto-block mt-3 cursor-default" aria-label="收获关联">
    <p v-if="loading" role="status" class="text-gray-500 dark:text-gray-400">
      正在读取收获关联…
    </p>
    <p v-if="error" role="alert" class="mb-2 text-red-600 dark:text-red-400">
      {{ error }}
    </p>
    <BaseButton v-if="error && !saving" variant="text" @click="loadLink">
      重新读取
    </BaseButton>

    <template v-if="link">
      <p class="text-gray-900 font-semibold dark:text-gray-100">
        当前角色：{{ link.mainAccountId ? '小号' : link.altAccountIds.length ? '大号' : '未关联' }}
      </p>
      <p v-if="link.mainAccountId" class="mt-1 break-all">
        关联大号：{{ accountLabel(link.mainAccountId) }}
      </p>
      <div v-if="link.altAccountIds.length" class="mt-2">
        <p>关联小号（{{ link.altAccountIds.length }}）</p>
        <ul class="mt-1 list-disc pl-5 space-y-1">
          <li v-for="id in link.altAccountIds" :key="id" class="break-all">
            <BaseButton v-if="accounts.some(account => String(account.id) === id)" variant="text" class="text-left" @click="emit('openAccount', id)">
              {{ accountLabel(id) }}
            </BaseButton>
            <span v-else>{{ accountLabel(id) }}</span>
          </li>
        </ul>
      </div>
      <div class="auto-muted space-y-2">
        <p>
          账号默认未关联。关联后，请开启大号的好友巡查和偷菜。大号离线或尚未偷到这批作物时，小号会继续等待自动收获。解除关联后恢复原有收获规则。
        </p>
        <p>
          大号关闭自动种植且有空地时，小号会收到帮种提醒。双方达到四级密友且大号已开放权限后，小号可在官方游戏内使用自己的种子补种。
        </p>
      </div>

      <form v-if="!link.altAccountIds.length" class="space-y-2" @submit.prevent="saveLink(chosenMain)">
        <p v-if="!link.mainAccountId && selectableMainIds.length" class="text-xs text-gray-600 dark:text-gray-400">
          选择大号并保存后，当前账号会成为小号。一个大号可关联多个小号。
        </p>
        <label v-if="selectableMainIds.length" class="flex flex-col gap-1.5 font-medium">
          大号账号
          <select
            v-model="chosenMain"
            :disabled="saving"
            class="w-full border border-gray-200 rounded-lg bg-white px-3 py-2 text-sm dark:border-gray-700 dark:bg-gray-800"
          >
            <option value="" disabled>
              选择大号
            </option>
            <option v-for="id in selectableMainIds" :key="id" :value="id">
              {{ accountLabel(id) }}
            </option>
          </select>
        </label>
        <p class="text-xs text-gray-600 dark:text-gray-400">
          {{ selectableMainIds.length ? '可选择相同平台、归同一面板用户所有的账号。大号需能访问小号的好友农场。' : '暂无符合条件的大号。可关联的大号须与小号平台相同，并归同一面板用户所有。' }}
        </p>
        <div class="link-actions flex flex-wrap gap-2">
          <BaseButton v-if="selectableMainIds.length" type="submit" variant="primary" size="sm" :disabled="!canSave">
            保存关联
          </BaseButton>
          <BaseButton v-if="link.mainAccountId" variant="outline" size="sm" :disabled="saving" @click="saveLink(null)">
            解除关联
          </BaseButton>
        </div>
      </form>
      <p v-if="saving || notice" role="status" class="mt-2 text-gray-600 dark:text-gray-400">
        {{ saving ? '正在保存收获关联…' : notice }}
      </p>
    </template>
  </section>
</template>

<style scoped>
.link-actions > :deep(button) {
  min-height: 2.75rem;
  flex-grow: 1;
}
</style>
